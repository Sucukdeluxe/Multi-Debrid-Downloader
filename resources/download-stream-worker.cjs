"use strict";

const { parentPort } = require("node:worker_threads");
const { performance } = require("node:perf_hooks");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");

if (!parentPort) {
  process.exit(1);
}

const HTML_DOWNLOAD_PREFIX_RE = /^\s*(?:<script\b[\s\S]{0,256}<\/script>\s*)*(?:<!doctype\s+html\b|<html\b)/i;
const MAX_REDIRECTS = 10;
const MAX_ERROR_BODY_BYTES = 8192;
const MAX_IN_FLIGHT_WRITES = 2;
const MIN_PACED_CHUNK_BYTES = 32 * 1024;
const MAX_PACED_CHUNK_BYTES = 1024 * 1024;
const MAX_PACED_BURST_BYTES = 4 * 1024 * 1024;

function createDiskWritePacer() {
  let rateBps = 0;
  let maxBurstBytes = MAX_PACED_CHUNK_BYTES;
  let tokens = 0;
  let lastRefillMs = performance.now();
  const queue = [];
  let timer = null;

  function getChunkSizeBytes(defaultMaxBytes) {
    const ceiling = Math.max(1, Math.floor(defaultMaxBytes));
    if (rateBps <= 0) return ceiling;
    const paced = Math.max(MIN_PACED_CHUNK_BYTES, Math.min(MAX_PACED_CHUNK_BYTES, Math.floor(rateBps / 32)));
    return Math.min(ceiling, paced);
  }

  function refill(now) {
    const elapsedMs = Math.max(0, now - lastRefillMs);
    lastRefillMs = now;
    if (rateBps <= 0 || elapsedMs <= 0) return;
    tokens = Math.min(maxBurstBytes, tokens + (rateBps * elapsedMs) / 1000);
  }

  function clearDrainTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function drain() {
    while (queue.length > 0) {
      if (rateBps <= 0) {
        const entry = queue.shift();
        entry.cleanup();
        entry.resolve();
        continue;
      }
      refill(performance.now());
      const head = queue[0];
      const needed = Math.min(head.remaining, maxBurstBytes);
      if (tokens >= needed) {
        tokens -= needed;
        head.remaining -= needed;
        if (head.remaining <= 0) {
          queue.shift();
          head.cleanup();
          head.resolve();
        }
        continue;
      }
      const deficit = needed - tokens;
      const waitMs = Math.max(1, Math.ceil((deficit * 1000) / rateBps));
      clearDrainTimer();
      timer = setTimeout(() => {
        timer = null;
        drain();
      }, waitMs);
      if (timer.unref) timer.unref();
      return;
    }
    clearDrainTimer();
  }

  return {
    getLimitBps: () => rateBps,
    getChunkSizeBytes,
    setLimitBps(bytesPerSecond) {
      const next = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? Math.floor(bytesPerSecond) : 0;
      if (next === rateBps) return;
      const now = performance.now();
      if (rateBps > 0 && next > 0) {
        refill(now);
      } else {
        tokens = 0;
        lastRefillMs = now;
      }
      rateBps = next;
      if (next > 0) {
        const chunkBytes = getChunkSizeBytes(MAX_PACED_CHUNK_BYTES);
        maxBurstBytes = Math.max(chunkBytes, Math.min(MAX_PACED_BURST_BYTES, Math.ceil(next * 0.05)));
        tokens = Math.min(tokens, maxBurstBytes);
      } else {
        maxBurstBytes = MAX_PACED_CHUNK_BYTES;
        tokens = 0;
      }
      clearDrainTimer();
      drain();
    },
    consume(bytes, signal) {
      if (signal && signal.aborted) return Promise.reject(new Error("aborted"));
      if (rateBps <= 0 || bytes <= 0) return Promise.resolve();
      const requested = Math.floor(bytes);
      if (queue.length === 0) {
        refill(performance.now());
        if (requested <= maxBurstBytes && tokens >= requested) {
          tokens -= requested;
          return Promise.resolve();
        }
      }
      return new Promise((resolve, reject) => {
        const entry = {
          remaining: requested,
          resolve,
          reject,
          cleanup: () => {
            if (signal) signal.removeEventListener("abort", onAbort);
          }
        };
        const onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) {
            queue.splice(idx, 1);
            entry.cleanup();
            reject(new Error("aborted"));
            drain();
          }
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        queue.push(entry);
        drain();
      });
    }
  };
}

const workerDiskWritePacer = createDiskWritePacer();

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 });
const httpsAgentStrict = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000, rejectUnauthorized: true });
const httpsAgentInsecure = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000, rejectUnauthorized: false });

const sessions = new Map();

function normalizeHeaders(raw) {
  const out = {};
  if (!raw) return out;
  for (const key of Object.keys(raw)) {
    const val = raw[key];
    if (val === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(val) ? val.join(", ") : String(val);
  }
  return out;
}

function stripCrossOriginHeaders(headers) {
  const next = {};
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") continue;
    next[key] = headers[key];
  }
  return next;
}

function cleanupSession(id) {
  const s = sessions.get(id);
  if (!s) return null;
  sessions.delete(id);
  s.closed = true;
  if (s.connectTimer) { clearTimeout(s.connectTimer); s.connectTimer = null; }
  if (s.progressTimer) { clearInterval(s.progressTimer); s.progressTimer = null; }
  if (s.stallTimer) { clearTimeout(s.stallTimer); s.stallTimer = null; }
  if (s.limitTimer) { clearTimeout(s.limitTimer); s.limitTimer = null; }
  if (s.drainTimer) { clearTimeout(s.drainTimer); s.drainTimer = null; }
  if (s.req) { try { s.req.destroy(); } catch {} s.req = null; }
  if (s.res) { try { s.res.destroy(); } catch {} s.res = null; }
  if (s.stream) { try { s.stream.destroy(); } catch {} s.stream = null; }
  return s;
}

function post(msg) {
  parentPort.postMessage(msg);
}

function startConnect(msg) {
  const { id, url, headers = {}, skipTlsVerify = false, connectTimeoutMs = 30000 } = msg;
  const session = {
    id,
    closed: false,
    req: null,
    res: null,
    stream: null,
    connectTimer: null,
    progressTimer: null,
    stallTimer: null,
    limitTimer: null,
    drainTimer: null,
    pausedByMain: false,
    pausedByDisk: false,
    pausedByLimit: false,
    streaming: false,
    preparingStream: false,
    failing: false,
    cancelling: false,
    cancelStream: null,
    preStreamError: null,
    preStreamEnded: false,
    preStreamClosed: false,
    targetPath: "",
    preAllocated: false,
    preAllocateBytes: 0,
    flushedWritten: 0
  };
  sessions.set(id, session);

  if (connectTimeoutMs > 0) {
    session.connectTimer = setTimeout(() => {
      if (session.closed) return;
      cleanupSession(id);
      post({ type: "connect-error", id, message: "connect_timeout", code: "ETIMEDOUT" });
    }, connectTimeoutMs);
  }

  function requestUrl(currentUrl, currentHeaders, redirectsLeft) {
    if (session.closed) return;
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch (err) {
      cleanupSession(id);
      post({ type: "connect-error", id, message: String(err && err.message ? err.message : err), code: "ERR_INVALID_URL" });
      return;
    }

    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const agent = isHttps ? (skipTlsVerify ? httpsAgentInsecure : httpsAgentStrict) : httpAgent;
    const reqHeaders = { ...currentHeaders };
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "accept-encoding")) {
      reqHeaders["Accept-Encoding"] = "identity";
    }

    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: reqHeaders,
      agent,
      rejectUnauthorized: isHttps ? !skipTlsVerify : undefined
    });
    session.req = req;

    req.once("error", (err) => {
      if (session.closed) return;
      if (session.streaming) {
        if (session.onReqError) session.onReqError(err);
        return;
      }
      cleanupSession(id);
      post({
        type: "connect-error",
        id,
        message: String(err && err.message ? err.message : err),
        code: err && err.code ? String(err.code) : ""
      });
    });

    req.once("response", (res) => {
      if (session.closed) {
        try { res.destroy(); } catch {}
        return;
      }
      const status = Number(res.statusCode || 0);
      const location = res.headers && res.headers.location ? String(res.headers.location) : "";
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        res.resume();
        if (redirectsLeft <= 0) {
          cleanupSession(id);
          post({ type: "connect-error", id, message: "Too many redirects", code: "ERR_TOO_MANY_REDIRECTS" });
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, parsed).toString();
        } catch (err) {
          cleanupSession(id);
          post({ type: "connect-error", id, message: String(err && err.message ? err.message : err), code: "ERR_INVALID_URL" });
          return;
        }
        const nextParsed = new URL(nextUrl);
        const nextHeaders = nextParsed.origin === parsed.origin
          ? currentHeaders
          : stripCrossOriginHeaders(currentHeaders);
        requestUrl(nextUrl, nextHeaders, redirectsLeft - 1);
        return;
      }

      const normHeaders = normalizeHeaders(res.headers);
      const statusText = String(res.statusMessage || "");
      if (status < 200 || status >= 300) {
        const chunks = [];
        let collected = 0;
        let finished = false;
        const finishErrorResp = () => {
          if (finished || session.closed) return;
          finished = true;
          const errorText = Buffer.concat(chunks).toString("utf8");
          cleanupSession(id);
          post({
            type: "headers",
            id,
            status,
            statusText,
            headers: normHeaders,
            finalUrl: currentUrl,
            errorText
          });
        };
        res.on("data", (chunk) => {
          if (collected >= MAX_ERROR_BODY_BYTES) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const take = Math.min(buf.length, MAX_ERROR_BODY_BYTES - collected);
          if (take > 0) {
            chunks.push(buf.subarray(0, take));
            collected += take;
          }
          if (collected >= MAX_ERROR_BODY_BYTES) {
            try { res.destroy(); } catch {}
            finishErrorResp();
          }
        });
        res.once("end", finishErrorResp);
        res.once("close", finishErrorResp);
        res.once("error", finishErrorResp);
        return;
      }

      if (session.connectTimer) {
        clearTimeout(session.connectTimer);
        session.connectTimer = null;
      }

      res.pause();
      session.res = res;
      session.finalUrl = currentUrl;
      const onPreStreamError = (err) => {
        if (!session.streaming) {
          session.preStreamError = err || new Error("Verbindung vor Stream-Start getrennt");
        }
      };
      const onPreStreamEnd = () => {
        if (!session.streaming) {
          session.preStreamEnded = true;
        }
      };
      const onPreStreamClose = () => {
        if (!session.streaming) {
          session.preStreamClosed = true;
        }
      };
      session.onPreStreamError = onPreStreamError;
      session.onPreStreamEnd = onPreStreamEnd;
      session.onPreStreamClose = onPreStreamClose;
      res.once("error", onPreStreamError);
      res.once("end", onPreStreamEnd);
      res.once("close", onPreStreamClose);
      post({
        type: "headers",
        id,
        status,
        statusText,
        headers: normHeaders,
        finalUrl: currentUrl
      });
    });

    req.end();
  }

  requestUrl(url, headers, MAX_REDIRECTS);
}

async function startStream(msg) {
  const {
    id,
    targetPath,
    writeMode = "w",
    preAllocateBytes = 0,
    existingBytes = 0,
    expectedTotal = 0,
    canFinishEarly = false,
    expectsHtml = false,
    stallTimeoutMs = 30000,
    lowThroughputTimeoutMs = 0,
    lowThroughputMinBytes = 0,
    speedLimitBps = 0,
    writeBufferSize = 2 * 1024 * 1024,
    allocationUnitSize = 4096,
    writeFlushTimeoutMs = 2000,
    streamHighWaterMark = 2 * 1024 * 1024,
    diskBusyStatusThresholdMs = 1500,
    progressIntervalMs = 200
  } = msg;

  const session = sessions.get(id);
  if (!session || session.closed || !session.res) {
    post({ type: "error", id, message: "Download-Session nicht aktiv", written: existingBytes, finalDeltaBytes: 0 });
    return;
  }

  if (session.preStreamError) {
    const preErr = session.preStreamError;
    cleanupSession(id);
    post({
      type: "error",
      id,
      message: String(preErr && preErr.message ? preErr.message : preErr),
      code: preErr && preErr.code ? String(preErr.code) : "ECONNRESET",
      written: writeMode === "a" ? Number(existingBytes || 0) : 0,
      finalDeltaBytes: 0
    });
    return;
  }

  const res = session.res;
  const alreadyEndedBeforeStream = Boolean(session.preStreamEnded || res.readableEnded);
  const closedIncompleteBeforeStream = Boolean(
    (session.preStreamClosed || res.destroyed)
    && !res.complete
    && !alreadyEndedBeforeStream
  );
  if (closedIncompleteBeforeStream) {
    cleanupSession(id);
    post({
      type: "error",
      id,
      message: "Verbindung vor Stream-Start getrennt",
      code: "ECONNRESET",
      written: writeMode === "a" ? Number(existingBytes || 0) : 0,
      finalDeltaBytes: 0
    });
    return;
  }

  session.streaming = true;
  session.preparingStream = true;
  session.speedLimitBps = Number(speedLimitBps) || 0;
  if (session.onPreStreamError) {
    res.off("error", session.onPreStreamError);
    session.onPreStreamError = null;
  }
  if (session.onPreStreamEnd) {
    res.off("end", session.onPreStreamEnd);
    session.onPreStreamEnd = null;
  }
  if (session.onPreStreamClose) {
    res.off("close", session.onPreStreamClose);
    session.onPreStreamClose = null;
  }
  let written = writeMode === "a" ? Number(existingBytes || 0) : 0;
  let flushedWritten = written;
  let unreportedDeltaBytes = 0;
  session.targetPath = targetPath;
  session.preAllocateBytes = Number(preAllocateBytes || 0);
  session.flushedWritten = flushedWritten;

  let preAllocated = false;
  try {
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    if (writeMode === "w" && preAllocateBytes > 0 && process.platform === "win32") {
      try {
        const fh = await fs.promises.open(targetPath, "w");
        try {
          await fh.truncate(preAllocateBytes);
          preAllocated = true;
        } finally {
          await fh.close();
        }
      } catch {}
    }
  } catch (err) {
    session.preparingStream = false;
    if (session.cancelling) {
      cleanupSession(id);
      post({ type: "cancelled", id, written: flushedWritten, finalDeltaBytes: 0 });
      return;
    }
    cleanupSession(id);
    post({
      type: "error",
      id,
      message: String(err && err.message ? err.message : err),
      code: err && err.code ? String(err.code) : "",
      written: flushedWritten,
      finalDeltaBytes: 0
    });
    return;
  }

  session.preparingStream = false;
  session.preAllocated = preAllocated;

  if (session.closed || session.cancelling) {
    if (preAllocated) {
      await fs.promises.rm(targetPath, { force: true }).catch(() => {});
    }
    if (session.cancelling) {
      cleanupSession(id);
      post({ type: "cancelled", id, written: flushedWritten, finalDeltaBytes: 0 });
    }
    return;
  }

  const stream = fs.createWriteStream(targetPath, {
    flags: preAllocated ? "r+" : writeMode,
    start: preAllocated ? 0 : undefined,
    highWaterMark: streamHighWaterMark
  });
  session.stream = stream;

  const flushThreshold = Math.floor(writeBufferSize * 0.8);
  const freeBufs = [];
  let activeBuf = Buffer.allocUnsafe(writeBufferSize);
  let bufPos = 0;
  let lastFlushAt = Date.now();
  let lastDataAt = Date.now();
  let windowStarted = Date.now();
  let windowBytes = 0;
  let currentSpeedBps = 0;
  let throughputWindowStarted = Date.now();
  let throughputWindowBytes = 0;
  let limitWindowStarted = Date.now();
  let limitWindowBytes = 0;
  let blockedOnDiskSince = 0;
  let inFlightWrites = 0;
  let streamNeedsDrain = false;
  let finishing = false;
  let streamFinished = false;
  let checkedHtml = existingBytes > 0 || expectsHtml;
  let pacedWriteChain = Promise.resolve();
  let pendingPacedWrites = 0;
  const writeAbort = new AbortController();
  const drainTimeoutMs = Math.max(30000, Math.min(300000, stallTimeoutMs > 0 ? stallTimeoutMs * 12 : 120000));
  const idlePulseMs = Math.max(1500, Math.min(3500, Math.floor(stallTimeoutMs / 4) || 2000));

  function updateResumeState() {
    if (session.closed || finishing || session.failing || session.cancelling || !session.res) return;
    if (session.pausedByMain || session.pausedByDisk || session.pausedByLimit) {
      session.res.pause();
    } else {
      session.res.resume();
    }
  }
  session.updateResumeState = updateResumeState;

  function stopTimersAndSocket() {
    if (session.progressTimer) { clearInterval(session.progressTimer); session.progressTimer = null; }
    if (session.stallTimer) { clearTimeout(session.stallTimer); session.stallTimer = null; }
    if (session.limitTimer) { clearTimeout(session.limitTimer); session.limitTimer = null; }
    clearDrainTimer();
    try { res.removeAllListeners("data"); } catch {}
    try { res.destroy(); } catch {}
    if (session.req) { try { session.req.destroy(); } catch {} }
  }

  function closeActiveStream(activeStream, onClosed) {
    if (activeStream && !activeStream.closed) {
      let settled = false;
      let closeTimer = null;
      const doneClose = () => {
        if (settled) return;
        settled = true;
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
        onClosed();
      };
      activeStream.once("close", doneClose);
      closeTimer = setTimeout(doneClose, 1500);
      try { activeStream.destroy(); } catch { doneClose(); }
    } else {
      onClosed();
    }
  }

  function failStream(message, code, isHtmlBody) {
    if (session.closed || session.failing || session.cancelling) return;
    session.failing = true;
    writeAbort.abort("error");
    const finalDelta = unreportedDeltaBytes;
    unreportedDeltaBytes = 0;
    stopTimersAndSocket();
    const activeStream = session.stream;
    closeActiveStream(activeStream, () => {
      void (async () => {
        const committedWritten = flushedWritten;
        if (isHtmlBody) {
          await fs.promises.rm(targetPath, { force: true }).catch(() => {});
        } else if (preAllocated && committedWritten < preAllocateBytes) {
          await fs.promises.truncate(targetPath, committedWritten).catch(() => {});
        }
        if (session.closed) return;
        const wasCancelled = session.cancelling;
        cleanupSession(id);
        if (wasCancelled) {
          post({
            type: "cancelled",
            id,
            written: isHtmlBody ? 0 : committedWritten,
            finalDeltaBytes: isHtmlBody ? 0 : finalDelta
          });
          return;
        }
        post({
          type: "error",
          id,
          message: String(message || "Download fehlgeschlagen"),
          code: code ? String(code) : "",
          isHtmlBody: Boolean(isHtmlBody),
          written: isHtmlBody ? 0 : committedWritten,
          finalDeltaBytes: isHtmlBody ? 0 : finalDelta
        });
      })();
    });
  }

  function cancelStream() {
    if (session.closed) {
      post({ type: "cancelled", id, written: flushedWritten, finalDeltaBytes: 0 });
      return;
    }
    if (session.cancelling) return;
    session.cancelling = true;
    if (session.failing) return;
    writeAbort.abort("cancelled");
    const finalDelta = unreportedDeltaBytes;
    unreportedDeltaBytes = 0;
    stopTimersAndSocket();
    const activeStream = session.stream;
    closeActiveStream(activeStream, () => {
      void (async () => {
        const committedWritten = flushedWritten;
        if (preAllocated && committedWritten < preAllocateBytes) {
          await fs.promises.truncate(targetPath, committedWritten).catch(() => {});
        }
        if (session.closed) return;
        cleanupSession(id);
        post({
          type: "cancelled",
          id,
          written: committedWritten,
          finalDeltaBytes: finalDelta
        });
      })();
    });
  }
  session.cancelStream = cancelStream;

  session.onReqError = (err) => {
    if (finishing || session.closed || session.failing || session.cancelling) return;
    failStream(err && err.message ? err.message : String(err), err && err.code ? err.code : "", false);
  };

  function clearDrainTimer() {
    if (session.drainTimer) {
      clearTimeout(session.drainTimer);
      session.drainTimer = null;
    }
  }

  function enterDiskBackpressure() {
    if (session.pausedByDisk) return;
    session.pausedByDisk = true;
    blockedOnDiskSince = Date.now();
    updateResumeState();
    clearDrainTimer();
    session.drainTimer = setTimeout(() => {
      failStream("write_drain_timeout", "ETIMEDOUT", false);
    }, drainTimeoutMs);
  }

  function maybeLeaveDiskBackpressure() {
    if (!session.pausedByDisk) return;
    if (streamNeedsDrain || inFlightWrites >= MAX_IN_FLIGHT_WRITES) return;
    session.pausedByDisk = false;
    blockedOnDiskSince = 0;
    lastDataAt = Date.now();
    clearDrainTimer();
    updateResumeState();
  }

  function flushBuffer(final) {
    if (bufPos === 0) return true;
    let toWrite = bufPos;
    if (!final && toWrite > allocationUnitSize) {
      toWrite = toWrite - (toWrite % allocationUnitSize);
    }
    const remainder = bufPos - toWrite;
    const flushBuf = activeBuf;
    const nextBuf = freeBufs.length > 0 ? freeBufs.pop() : Buffer.allocUnsafe(writeBufferSize);
    if (remainder > 0) {
      flushBuf.copy(nextBuf, 0, toWrite, bufPos);
    }
    activeBuf = nextBuf;
    bufPos = remainder;
    lastFlushAt = Date.now();

    const slice = flushBuf.subarray(0, toWrite);
    inFlightWrites += 1;
    if (workerDiskWritePacer.getLimitBps() <= 0 && pendingPacedWrites === 0) {
      const ok = stream.write(slice, (err) => {
        inFlightWrites = Math.max(0, inFlightWrites - 1);
        if (freeBufs.length < 4) {
          freeBufs.push(flushBuf);
        }
        if (err && !session.closed) {
          failStream(err.message || String(err), err.code, false);
          return;
        }
        if (!err) {
          flushedWritten += toWrite;
          session.flushedWritten = flushedWritten;
        }
        maybeLeaveDiskBackpressure();
      });
      if (!ok) {
        streamNeedsDrain = true;
      }
      if (!final && (!ok || inFlightWrites >= MAX_IN_FLIGHT_WRITES)) {
        enterDiskBackpressure();
      }
      return ok;
    }

    pendingPacedWrites += 1;
    if (!final && inFlightWrites >= MAX_IN_FLIGHT_WRITES) {
      enterDiskBackpressure();
    }
    pacedWriteChain = pacedWriteChain.then(async () => {
      try {
        let off = 0;
        while (off < slice.length) {
          if (session.closed || session.failing || session.cancelling) {
            return;
          }
          const rem = slice.length - off;
          const cap = workerDiskWritePacer.getLimitBps();
          const step = cap > 0 ? Math.min(rem, workerDiskWritePacer.getChunkSizeBytes(rem)) : rem;
          if (cap > 0) {
            await workerDiskWritePacer.consume(step, writeAbort.signal);
          }
          if (session.closed || session.failing || session.cancelling) {
            return;
          }
          const part = slice.subarray(off, off + step);
          await new Promise((resolvePart) => {
            const ok = stream.write(part, (err) => {
              if (err && !session.closed) {
                failStream(err.message || String(err), err.code, false);
              } else if (!err) {
                flushedWritten += part.length;
                session.flushedWritten = flushedWritten;
              }
              resolvePart();
            });
            if (!ok) {
              streamNeedsDrain = true;
              if (!final) enterDiskBackpressure();
            }
          });
          off += step;
        }
      } catch {
      } finally {
        pendingPacedWrites = Math.max(0, pendingPacedWrites - 1);
        inFlightWrites = Math.max(0, inFlightWrites - 1);
        if (freeBufs.length < 4) {
          freeBufs.push(flushBuf);
        }
        maybeLeaveDiskBackpressure();
      }
    });
    return inFlightWrites < MAX_IN_FLIGHT_WRITES;
  }

  function completeDownload() {
    if (finishing || session.closed || session.failing || session.cancelling) return;
    finishing = true;
    if (session.progressTimer) { clearInterval(session.progressTimer); session.progressTimer = null; }
    if (session.stallTimer) { clearTimeout(session.stallTimer); session.stallTimer = null; }
    if (session.limitTimer) { clearTimeout(session.limitTimer); session.limitTimer = null; }
    clearDrainTimer();
    try { res.removeAllListeners("data"); } catch {}
    if (canFinishEarly && expectedTotal > 0 && written >= expectedTotal) {
      try { res.destroy(); } catch {}
    }
    flushBuffer(true);
    let emittedDone = false;
    const emitDone = () => {
      if (emittedDone || session.closed || session.failing || session.cancelling) return;
      emittedDone = true;
      const finalDelta = unreportedDeltaBytes;
      unreportedDeltaBytes = 0;
      const finishPost = () => {
        if (session.closed || session.failing || session.cancelling) return;
        cleanupSession(id);
        post({
          type: "done",
          id,
          written,
          finalDeltaBytes: finalDelta
        });
      };
      if (preAllocated && written < preAllocateBytes) {
        fs.promises.truncate(targetPath, written).catch(() => {}).finally(finishPost);
        return;
      }
      finishPost();
    };
    stream.once("finish", () => {
      streamFinished = true;
      if (stream.closed) {
        emitDone();
      }
    });
    stream.once("close", () => {
      if (streamFinished) {
        emitDone();
      }
    });
    if (pendingPacedWrites > 0) {
      pacedWriteChain.finally(() => {
        if (!session.closed && !session.failing && !session.cancelling) {
          stream.end();
        }
      });
    } else {
      stream.end();
    }
  }

  stream.on("drain", () => {
    if (session.closed || finishing) return;
    streamNeedsDrain = false;
    maybeLeaveDiskBackpressure();
  });

  stream.once("error", (err) => {
    failStream(err && err.message ? err.message : String(err), err && err.code ? err.code : "", false);
  });

  res.once("error", (err) => {
    if (finishing || session.closed) return;
    failStream(err && err.message ? err.message : String(err), err && err.code ? err.code : "", false);
  });

  res.once("aborted", () => {
    if (finishing || session.closed) return;
    failStream("Verbindung vorzeitig getrennt", "ECONNRESET", false);
  });

  res.once("close", () => {
    if (finishing || session.closed) return;
    if (!res.complete) {
      failStream("Verbindung vorzeitig getrennt", "ECONNRESET", false);
    }
  });

  res.once("end", () => {
    if (finishing || session.closed) return;
    completeDownload();
  });

  res.on("data", (chunk) => {
    if (session.closed || finishing || session.failing || session.cancelling) return;
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!checkedHtml) {
      checkedHtml = true;
      const prefix = buf.subarray(0, Math.min(buf.length, 512)).toString("utf8");
      if (HTML_DOWNLOAD_PREFIX_RE.test(prefix)) {
        failStream("direct_link_retry_exhausted:unexpected_html_body", "ERR_HTML_BODY", true);
        return;
      }
    }

    if (canFinishEarly && expectedTotal > 0 && written + buf.length > expectedTotal) {
      const allowed = Math.max(0, expectedTotal - written);
      if (allowed === 0) {
        completeDownload();
        return;
      }
      buf = buf.subarray(0, allowed);
    }

    const now = Date.now();
    lastDataAt = now;
    const len = buf.length;
    let srcOffset = 0;
    const effectiveFlushThreshold = workerDiskWritePacer.getLimitBps() > 0
      ? Math.min(flushThreshold, workerDiskWritePacer.getChunkSizeBytes(writeBufferSize))
      : flushThreshold;
    while (srcOffset < len) {
      const space = writeBufferSize - bufPos;
      const toCopy = Math.min(space, len - srcOffset);
      buf.copy(activeBuf, bufPos, srcOffset, srcOffset + toCopy);
      bufPos += toCopy;
      srcOffset += toCopy;
      if (bufPos >= effectiveFlushThreshold) {
        flushBuffer(false);
      }
    }
    if (bufPos > 0 && now - lastFlushAt >= writeFlushTimeoutMs) {
      flushBuffer(false);
    }

    written += len;
    unreportedDeltaBytes += len;
    windowBytes += len;
    throughputWindowBytes += len;

    const elapsedSec = Math.max((now - windowStarted) / 1000, 0.2);
    currentSpeedBps = Math.max(0, Math.floor(windowBytes / elapsedSec));
    if (elapsedSec >= 0.5) {
      windowStarted = now;
      windowBytes = 0;
    }

    if (canFinishEarly && expectedTotal > 0 && written >= expectedTotal) {
      completeDownload();
      return;
    }

    const limitBps = session.speedLimitBps;
    if (limitBps > 0) {
      limitWindowBytes += len;
      const expectedMs = (limitWindowBytes / limitBps) * 1000;
      const actualMs = now - limitWindowStarted;
      if (actualMs >= 1000) {
        limitWindowStarted = now;
        limitWindowBytes = 0;
      } else if (expectedMs > actualMs + 15) {
        const waitMs = Math.min(500, Math.ceil(expectedMs - actualMs));
        session.pausedByLimit = true;
        updateResumeState();
        if (session.limitTimer) clearTimeout(session.limitTimer);
        session.limitTimer = setTimeout(() => {
          session.limitTimer = null;
          session.pausedByLimit = false;
          limitWindowStarted = Date.now();
          limitWindowBytes = 0;
          updateResumeState();
        }, waitMs);
      }
    }
  });

  session.progressTimer = setInterval(() => {
    if (session.closed || finishing) return;
    const now = Date.now();
    if (!session.pausedByMain && !session.pausedByDisk && stallTimeoutMs > 0 && now - lastDataAt >= stallTimeoutMs) {
      failStream("stall_timeout", "ETIMEDOUT", false);
      return;
    }
    if (!session.pausedByMain && !session.pausedByDisk && lowThroughputTimeoutMs > 0 && now - throughputWindowStarted >= lowThroughputTimeoutMs) {
      if (throughputWindowBytes < lowThroughputMinBytes) {
        failStream(`slow_throughput:${throughputWindowBytes}/${lowThroughputMinBytes}`, "ETIMEDOUT", false);
        return;
      }
      throughputWindowStarted = now;
      throughputWindowBytes = 0;
    }
    const diskBusy = Boolean(session.pausedByDisk && blockedOnDiskSince > 0 && now - blockedOnDiskSince >= diskBusyStatusThresholdMs);
    const waitingForData = !session.pausedByMain && !session.pausedByDisk && now - lastDataAt >= idlePulseMs;
    const delta = unreportedDeltaBytes;
    unreportedDeltaBytes = 0;
    post({
      type: "progress",
      id,
      written,
      diskWritten: flushedWritten,
      deltaBytes: delta,
      speedBps: diskBusy || waitingForData || session.pausedByMain ? 0 : currentSpeedBps,
      diskBusy,
      waitingForData,
      idleForMs: waitingForData ? now - lastDataAt : 0
    });
  }, Math.max(100, Number(progressIntervalMs) || 200));

  if (alreadyEndedBeforeStream || res.readableEnded) {
    completeDownload();
    return;
  }
  if (res.destroyed && !res.complete) {
    failStream("Verbindung vorzeitig getrennt", "ECONNRESET", false);
    return;
  }

  updateResumeState();
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "connect") {
    startConnect(msg);
  } else if (msg.type === "stream") {
    void startStream(msg);
  } else if (msg.type === "pause") {
    const s = sessions.get(msg.id);
    if (s && !s.closed) {
      s.pausedByMain = true;
      if (s.updateResumeState) s.updateResumeState();
    }
  } else if (msg.type === "resume") {
    const s = sessions.get(msg.id);
    if (s && !s.closed) {
      s.pausedByMain = false;
      if (s.updateResumeState) s.updateResumeState();
    }
  } else if (msg.type === "disk-pacing") {
    workerDiskWritePacer.setLimitBps(Number(msg.maxWriteBps) || 0);
  } else if (msg.type === "limit") {
    const s = sessions.get(msg.id);
    if (s && !s.closed) {
      s.speedLimitBps = Number(msg.speedLimitBps) || 0;
    }
  } else if (msg.type === "cancel") {
    const s = sessions.get(msg.id);
    if (!s) {
      post({ type: "cancelled", id: msg.id, written: 0, finalDeltaBytes: 0 });
    } else if (s.cancelStream) {
      s.cancelStream();
    } else if (s.preparingStream) {
      s.cancelling = true;
      if (s.res) { try { s.res.destroy(); } catch {} }
      if (s.req) { try { s.req.destroy(); } catch {} }
    } else {
      cleanupSession(msg.id);
      post({ type: "cancelled", id: msg.id, written: s.flushedWritten || 0, finalDeltaBytes: 0 });
    }
  }
});
