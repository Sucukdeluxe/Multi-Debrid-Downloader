import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { beginBackgroundDiskWork, getProcessingBudget, setProcessingBudget, withProcessingBudget } from "../src/main/processing-budget";
import { openWorkerDownload, shutdownDownloadWorkers } from "../src/main/download-worker-host";
import {
  configureProxyWorker,
  downloadSingleViaProxyInWorker,
  downloadWithProxySegmentsInWorker,
  getProxyDownloadWorkerPid,
  getProxyWorkerDiskPacingState,
  getProxyWorkerTransferSnapshot,
  openSingleProxyWorkerDownload,
  registerProxyWorkerPidHook,
  resetProxyWorkerStats,
  setProxyWorkerDiskPacing,
  setProxyWorkerDownloadPaused,
  setProxyWorkerSpeedLimits,
  shutdownProxyDownloadWorker
} from "../src/main/proxy-download-host";
import { getProxyTransferSnapshot } from "../src/main/proxy-segmented-download";

interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  delete process.env.MDD_PROXY_WORKER;
  delete process.env.MDD_PROXY_WORKER_SCRIPT;
  delete process.env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS;
  setProxyWorkerDiskPacing({ activeExtractions: 0 });
  setProxyWorkerDownloadPaused(false);
  setProxyWorkerSpeedLimits({ globalBps: 0, perDownloadBps: 0 });
  setProcessingBudget({ downloadWrites: 3, remux: 1 });
  await shutdownProxyDownloadWorker();
  await shutdownDownloadWorkers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function sha256Buffer(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function makePatternBuffer(size: number, seed = 1): Buffer {
  const buf = Buffer.allocUnsafe(size);
  let x = (seed * 0x9e3779b1) >>> 0;
  const aligned = size - (size % 4);
  for (let i = 0; i < aligned; i += 4) {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
    buf.writeUInt32LE(x, i);
  }
  for (let i = aligned; i < size; i += 1) {
    buf[i] = ((i * 31) + seed) & 0xff;
  }
  return buf;
}

async function listenServer(server: http.Server): Promise<RunningServer> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Server address unavailable");
  }
  const close = async (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { port: address.port, close };
}

async function createConnectProxy(username: string, password: string): Promise<RunningServer & { connections: number }> {
  const state = { connections: 0 };
  const server = http.createServer();
  server.on("connect", (request, clientSocket, head) => {
    const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    if (request.headers["proxy-authorization"] !== expectedAuth) {
      clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const target = new URL(`http://${request.url}`);
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      state.connections += 1;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.once("error", () => clientSocket.destroy());
    clientSocket.once("error", () => upstream.destroy());
  });
  const running = await listenServer(server);
  return {
    port: running.port,
    close: running.close,
    get connections() {
      return state.connections;
    }
  };
}

async function createRangeServer(
  content: Buffer,
  options: { chunkSize?: number; chunkDelayMs?: number } = {}
): Promise<RunningServer> {
  const chunkSize = options.chunkSize ?? 32 * 1024;
  const chunkDelayMs = options.chunkDelayMs ?? 0;
  const server = http.createServer((request, response) => {
    const rangeHeader = String(request.headers.range || "");
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      response.writeHead(200, { "Content-Length": content.length, "Accept-Ranges": "bytes" });
      response.end(content);
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), content.length - 1) : content.length - 1;
    if (start > end || start >= content.length) {
      response.writeHead(416, { "Content-Range": `bytes */${content.length}` });
      response.end();
      return;
    }
    response.writeHead(206, {
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${content.length}`,
      "Content-Length": end - start + 1
    });
    if (chunkDelayMs <= 0) {
      let pos = start;
      const pump = (): void => {
        while (pos <= end) {
          const next = Math.min(end + 1, pos + chunkSize);
          const ok = response.write(content.subarray(pos, next));
          pos = next;
          if (!ok) {
            response.once("drain", pump);
            return;
          }
        }
        response.end();
      };
      pump();
      return;
    }
    let pos = start;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sendNext = (): void => {
      if (response.destroyed) return;
      const next = Math.min(end + 1, pos + chunkSize);
      const ok = response.write(content.subarray(pos, next));
      pos = next;
      if (pos > end) {
        response.end();
        return;
      }
      if (ok) {
        timer = setTimeout(sendNext, chunkDelayMs);
      } else {
        response.once("drain", () => {
          timer = setTimeout(sendNext, chunkDelayMs);
        });
      }
    };
    response.once("close", () => {
      if (timer) clearTimeout(timer);
    });
    sendNext();
  });
  return listenServer(server);
}

async function createTempDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-proxy-host-"));
  cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createProxyFixture(dir: string, count = 4) {
  const proxies = await Promise.all(
    Array.from({ length: count }, (_, idx) => createConnectProxy(`u${idx}`, `p${idx}`))
  );
  const proxyListPath = path.join(dir, "proxies.txt");
  await fs.promises.writeFile(
    proxyListPath,
    proxies.map((proxy, idx) => `u${idx}:p${idx}@127.0.0.1:${proxy.port}`).join("\n"),
    "utf8"
  );
  return { proxies, proxyListPath };
}

describe("proxy-download-host off-main-thread worker", () => {
  it("downloads multi-segment files in a separate worker process with exact SHA-256, PID hook, batched progress, and mirrored snapshots", async () => {
    expect(getProcessingBudget().downloadWrites.limit).toBe(3);

    const content = makePatternBuffer(6 * 1024 * 1024 + 137, 11);
    const expectedHash = sha256Buffer(content);
    const origin = await createRangeServer(content, { chunkSize: 16 * 1024 });
    const dir = await createTempDir();
    const { proxies, proxyListPath } = await createProxyFixture(dir, 4);
    const targetPath = path.join(dir, "multi-segment.bin");

    const observedPids: number[] = [];
    const unsubscribePid = registerProxyWorkerPidHook((pid) => observedPids.push(pid));
    cleanups.push(async () => unsubscribePid());

    let progressCalls = 0;
    let progressDeltaSum = 0;
    let lastDownloaded = 0;
    let trafficCalls = 0;
    let trafficBytes = 0;

    configureProxyWorker({ totalConnectionLimit: 8, progressIntervalMs: 150 });
    const result = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/multi-segment.bin`,
      targetPath,
      proxyListPath,
      connections: 4,
      totalConnectionLimit: 8,
      minSegmentBytes: 512 * 1024,
      signal: new AbortController().signal,
      onTrafficBytes: (bytes) => {
        trafficCalls += 1;
        trafficBytes += bytes;
      },
      onProgress: (delta, downloaded) => {
        progressCalls += 1;
        progressDeltaSum += delta;
        lastDownloaded = downloaded;
      }
    });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") throw new Error("Expected completed");
    expect(result.totalBytes).toBe(content.length);
    expect(result.connections).toBe(4);
    expect(sha256File(targetPath)).toBe(expectedHash);

    const workerPid = getProxyDownloadWorkerPid();
    expect(workerPid).not.toBeNull();
    expect(workerPid).not.toBe(process.pid);
    expect(observedPids).toContain(workerPid);
    expect(proxies.some((proxy) => proxy.connections > 0)).toBe(true);

    expect(progressDeltaSum).toBe(content.length);
    expect(lastDownloaded).toBe(content.length);
    expect(trafficBytes).toBe(content.length + 2);
    expect(progressCalls).toBeGreaterThan(0);
    expect(progressCalls).toBeLessThanOrEqual(40);
    expect(trafficCalls).toBeLessThanOrEqual(40);

    await expect.poll(() => getProxyWorkerTransferSnapshot().leaseSuccesses, { timeout: 3000 }).toBeGreaterThan(0);
    const workerSnapshot = getProxyWorkerTransferSnapshot();
    expect(workerSnapshot.workerActive).toBe(true);
    expect(workerSnapshot.workerPid).toBe(workerPid);
    expect(workerSnapshot.downloadWrites.limit).toBe(3);
    expect(getProxyTransferSnapshot().leaseSuccesses).toBe(workerSnapshot.leaseSuccesses);

    resetProxyWorkerStats();
    await expect.poll(() => getProxyWorkerTransferSnapshot().leaseSuccesses, { timeout: 3000 }).toBe(0);

    await shutdownProxyDownloadWorker();
    expect(getProxyDownloadWorkerPid()).toBeNull();
    expect(getProxyWorkerTransferSnapshot().workerActive).toBe(false);
  }, 30_000);

  it("pauses and resumes an active segmented worker download cleanly without corrupting bytes", async () => {
    const content = makePatternBuffer(2 * 1024 * 1024 + 55, 23);
    const expectedHash = sha256Buffer(content);
    const origin = await createRangeServer(content, { chunkSize: 16 * 1024, chunkDelayMs: 6 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 3);
    const targetPath = path.join(dir, "paused-resume.bin");

    let trafficSoFar = 0;
    const downloadPromise = downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/paused-resume.bin`,
      targetPath,
      proxyListPath,
      connections: 2,
      downloadId: "pause-item-1",
      minSegmentBytes: 256 * 1024,
      progressIntervalMs: 100,
      signal: new AbortController().signal,
      onTrafficBytes: (bytes) => { trafficSoFar += bytes; }
    });

    await expect.poll(() => trafficSoFar, { timeout: 5000 }).toBeGreaterThan(32 * 1024);
    setProxyWorkerDownloadPaused(true, "pause-item-1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pausedMark = trafficSoFar;
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(trafficSoFar - pausedMark).toBeLessThan(128 * 1024);

    setProxyWorkerDownloadPaused(false, "pause-item-1");
    const result = await downloadPromise;
    expect(result.status).toBe("completed");
    expect(sha256File(targetPath)).toBe(expectedHash);
  }, 30_000);

  it("enforces worker speed limits and removes partial files cleanly on abort", async () => {
    const limitedContent = makePatternBuffer(512 * 1024, 37);
    const limitedHash = sha256Buffer(limitedContent);
    const origin = await createRangeServer(limitedContent, { chunkSize: 16 * 1024 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 4);
    const limitedTarget = path.join(dir, "limited.bin");

    const startedAt = Date.now();
    const limitedResult = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/limited.bin`,
      targetPath: limitedTarget,
      proxyListPath,
      connections: 4,
      minSegmentBytes: 64 * 1024,
      speedLimitBps: 512 * 1024,
      signal: new AbortController().signal
    });
    const elapsedMs = Date.now() - startedAt;

    expect(limitedResult.status).toBe("completed");
    expect(sha256File(limitedTarget)).toBe(limitedHash);
    expect(elapsedMs).toBeGreaterThanOrEqual(700);

    const slowContent = makePatternBuffer(2 * 1024 * 1024, 41);
    const slowOrigin = await createRangeServer(slowContent, { chunkSize: 16 * 1024, chunkDelayMs: 12 });
    const abortTarget = path.join(dir, "aborted.bin");
    const abortController = new AbortController();
    let seenTraffic = 0;

    const abortedPromise = downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${slowOrigin.port}/aborted.bin`,
      targetPath: abortTarget,
      proxyListPath,
      connections: 2,
      minSegmentBytes: 256 * 1024,
      progressIntervalMs: 100,
      signal: abortController.signal,
      onTrafficBytes: (bytes) => {
        seenTraffic += bytes;
        if (seenTraffic >= 64 * 1024 && !abortController.signal.aborted) {
          abortController.abort("user_cancel");
        }
      }
    });

    await expect(abortedPromise).rejects.toThrow(/aborted/);
    const remainingFiles = (await fs.promises.readdir(dir)).filter((name) => name.includes("aborted.bin"));
    expect(remainingFiles).toEqual([]);

    const followUpTarget = path.join(dir, "after-abort.bin");
    const followUp = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/after-abort.bin`,
      targetPath: followUpTarget,
      proxyListPath,
      connections: 2,
      minSegmentBytes: 64 * 1024,
      signal: new AbortController().signal
    });
    expect(followUp.status).toBe("completed");
    expect(sha256File(followUpTarget)).toBe(limitedHash);
  }, 30_000);

  it("supports single-proxy fallback downloads in the worker including redirects, Range resume, HTML rejection, non-2xx errors, and abort truncation", async () => {
    const payload = makePatternBuffer(1024 * 1024 + 99, 53);
    const expectedHash = sha256Buffer(payload);
    const htmlPayload = Buffer.from("<!DOCTYPE html><html><body>Denied</body></html>", "utf8");

    const origin = await listenServer(http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/file.bin" });
        res.end();
        return;
      }
      if (req.url === "/err503") {
        res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "9" });
        res.end("origin_overloaded");
        return;
      }
      if (req.url === "/html") {
        res.writeHead(200, { "Content-Length": String(htmlPayload.length), "Content-Type": "application/octet-stream" });
        res.end(htmlPayload);
        return;
      }
      if (req.url === "/slow") {
        res.writeHead(200, { "Content-Length": String(payload.length) });
        let offset = 0;
        const timer = setInterval(() => {
          if (res.destroyed || offset >= payload.length) {
            clearInterval(timer);
            if (!res.destroyed) res.end();
            return;
          }
          const next = Math.min(payload.length, offset + 32 * 1024);
          res.write(payload.subarray(offset, next));
          offset = next;
        }, 10);
        req.on("close", () => clearInterval(timer));
        return;
      }
      const match = /^bytes=(\d+)-$/.exec(String(req.headers.range || ""));
      if (match) {
        const start = Number(match[1]);
        const slice = payload.subarray(start);
        res.writeHead(206, {
          "Content-Length": String(slice.length),
          "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "Accept-Ranges": "bytes"
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" });
      res.end(payload);
    }));

    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 2);

    const errHandle = await openSingleProxyWorkerDownload({
      url: `http://127.0.0.1:${origin.port}/err503`,
      headers: {},
      proxyListPath,
      proxyIndex: 1,
      connectTimeoutMs: 5000
    });
    expect(errHandle.ok).toBe(false);
    expect(errHandle.status).toBe(503);
    expect(errHandle.headers.get("retry-after")).toBe("9");
    expect(errHandle.errorText).toBe("origin_overloaded");

    const htmlTarget = path.join(dir, "bad.rar");
    const htmlHandle = await openSingleProxyWorkerDownload({
      url: `http://127.0.0.1:${origin.port}/html`,
      headers: {},
      proxyListPath,
      proxyIndex: 1,
      connectTimeoutMs: 5000
    });
    await expect(htmlHandle.streamToFile({
      targetPath: htmlTarget,
      writeMode: "w",
      preAllocateBytes: 0,
      existingBytes: 0,
      expectedTotal: htmlPayload.length,
      canFinishEarly: false,
      expectsHtml: false,
      stallTimeoutMs: 5000,
      lowThroughputTimeoutMs: 0,
      lowThroughputMinBytes: 0,
      speedLimitBps: 0,
      writeBufferSize: 64 * 1024,
      allocationUnitSize: 4096,
      writeFlushTimeoutMs: 2000,
      streamHighWaterMark: 64 * 1024,
      diskBusyStatusThresholdMs: 1500,
      progressIntervalMs: 100
    })).rejects.toThrow("unexpected_html_body");
    expect(fs.existsSync(htmlTarget)).toBe(false);

    const resumeTarget = path.join(dir, "resumed.bin");
    const splitPoint = 128 * 1024;
    await fs.promises.writeFile(resumeTarget, payload.subarray(0, splitPoint));
    const singleResult = await downloadSingleViaProxyInWorker({
      url: `http://127.0.0.1:${origin.port}/redirect`,
      headers: { Range: `bytes=${splitPoint}-` },
      proxyListPath,
      proxyIndex: 1,
      connectTimeoutMs: 5000,
      targetPath: resumeTarget,
      writeMode: "a",
      preAllocateBytes: 0,
      existingBytes: splitPoint,
      expectedTotal: payload.length,
      canFinishEarly: true,
      expectsHtml: false,
      stallTimeoutMs: 5000,
      lowThroughputTimeoutMs: 0,
      lowThroughputMinBytes: 0,
      speedLimitBps: 0,
      writeBufferSize: 128 * 1024,
      allocationUnitSize: 4096,
      writeFlushTimeoutMs: 2000,
      streamHighWaterMark: 128 * 1024,
      diskBusyStatusThresholdMs: 1500,
      progressIntervalMs: 100
    });
    expect(singleResult.ok).toBe(true);
    expect(singleResult.status).toBe(206);
    expect(singleResult.written).toBe(payload.length);
    expect(sha256File(resumeTarget)).toBe(expectedHash);

    const cancelTarget = path.join(dir, "single-cancel.bin");
    const cancelAc = new AbortController();
    const slowHandle = await openSingleProxyWorkerDownload({
      url: `http://127.0.0.1:${origin.port}/slow`,
      headers: {},
      proxyListPath,
      proxyIndex: 1,
      connectTimeoutMs: 5000,
      signal: cancelAc.signal
    });
    setTimeout(() => cancelAc.abort("stop_single"), 80);
    await expect(slowHandle.streamToFile({
      targetPath: cancelTarget,
      writeMode: "w",
      preAllocateBytes: payload.length,
      existingBytes: 0,
      expectedTotal: payload.length,
      canFinishEarly: true,
      expectsHtml: false,
      stallTimeoutMs: 5000,
      lowThroughputTimeoutMs: 0,
      lowThroughputMinBytes: 0,
      speedLimitBps: 0,
      writeBufferSize: 64 * 1024,
      allocationUnitSize: 4096,
      writeFlushTimeoutMs: 2000,
      streamHighWaterMark: 64 * 1024,
      diskBusyStatusThresholdMs: 1500,
      progressIntervalMs: 100,
      signal: cancelAc.signal
    })).rejects.toThrow("aborted:stop_single");
    expect(fs.statSync(cancelTarget).size).toBeLessThan(payload.length);
    fs.rmSync(cancelTarget);
    expect(fs.existsSync(cancelTarget)).toBe(false);
  }, 30_000);

  it("fails in-flight downloads cleanly on unexpected worker crash and respawns with a fresh PID", async () => {
    const slowContent = makePatternBuffer(2 * 1024 * 1024, 67);
    const fastContent = makePatternBuffer(512 * 1024, 71);
    const expectedFastHash = sha256Buffer(fastContent);
    const slowOrigin = await createRangeServer(slowContent, { chunkSize: 8 * 1024, chunkDelayMs: 25 });
    const fastOrigin = await createRangeServer(fastContent, { chunkSize: 32 * 1024 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 3);

    const spawnedPids: number[] = [];
    const unsubscribe = registerProxyWorkerPidHook((pid) => spawnedPids.push(pid));
    cleanups.push(async () => unsubscribe());

    const inFlight = downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${slowOrigin.port}/crash.bin`,
      targetPath: path.join(dir, "crash.bin"),
      proxyListPath,
      connections: 2,
      minSegmentBytes: 256 * 1024,
      signal: new AbortController().signal
    });

    await expect.poll(() => getProxyDownloadWorkerPid(), { timeout: 5000 }).not.toBeNull();
    const firstPid = getProxyDownloadWorkerPid()!;
    process.kill(firstPid);

    await expect(inFlight).rejects.toMatchObject({ code: "EPROXYWORKER" });
    expect(getProxyDownloadWorkerPid()).toBeNull();

    const recoveredTarget = path.join(dir, "recovered.bin");
    const recovered = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${fastOrigin.port}/recovered.bin`,
      targetPath: recoveredTarget,
      proxyListPath,
      connections: 2,
      minSegmentBytes: 64 * 1024,
      signal: new AbortController().signal
    });

    expect(recovered.status).toBe("completed");
    expect(sha256File(recoveredTarget)).toBe(expectedFastHash);
    const secondPid = getProxyDownloadWorkerPid();
    expect(secondPid).not.toBeNull();
    expect(secondPid).not.toBe(firstPid);
    expect(spawnedPids).toContain(firstPid);
    expect(spawnedPids).toContain(secondPid);
  }, 30_000);

  it("gates 2s partial writes below 2 MB in proxy-segmented-download while supporting inline mode", async () => {
    process.env.MDD_PROXY_WORKER = "inline";
    const segmentBytes = 3 * 1024 * 1024;
    const totalBytes = segmentBytes * 2;
    const content = makePatternBuffer(totalBytes, 83);
    const expectedHash = sha256Buffer(content);
    const origin = await createRangeServer(content, { chunkSize: 128 * 1024, chunkDelayMs: 220 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 2);
    const targetPath = path.join(dir, "coalesced.bin");

    const originalOpen = fs.promises.open.bind(fs.promises);
    const writeSizes: number[] = [];
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes(".proxy-") && args[1] === "wx+") {
        const origWrite = handle.write.bind(handle);
        handle.write = (async (...writeArgs: unknown[]) => {
          writeSizes.push(Number(writeArgs[2]));
          return (origWrite as (...a: unknown[]) => Promise<unknown>)(...writeArgs);
        }) as typeof handle.write;
      }
      return handle;
    }) as typeof fs.promises.open);

    const result = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/coalesced.bin`,
      targetPath,
      proxyListPath,
      connections: 2,
      minSegmentBytes: segmentBytes,
      signal: new AbortController().signal
    });

    expect(result.status).toBe("completed");
    expect(sha256File(targetPath)).toBe(expectedHash);
    expect(getProxyDownloadWorkerPid()).toBeNull();
    expect(writeSizes.length).toBeLessThanOrEqual(4);
    expect(writeSizes.some((size) => size === 2 * 1024 * 1024)).toBe(true);
    expect(writeSizes.every((size) => size >= 1024 * 1024)).toBe(true);
  }, 30_000);

  it("executes cleanly from the tsup-bundled build/main/main/proxy-download-worker.js artifact", async () => {
    const bundlePath = path.resolve(__dirname, "../build/main/main/proxy-download-worker.js");
    if (!fs.existsSync(bundlePath)) {
      throw new Error(`Missing built bundle: ${bundlePath}`);
    }
    process.env.MDD_PROXY_WORKER_SCRIPT = bundlePath;

    const content = makePatternBuffer(2 * 1024 * 1024 + 31, 97);
    const expectedHash = sha256Buffer(content);
    const origin = await createRangeServer(content, { chunkSize: 32 * 1024 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 3);
    const targetPath = path.join(dir, "bundled-worker.bin");

    const result = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/bundled-worker.bin`,
      targetPath,
      proxyListPath,
      connections: 3,
      minSegmentBytes: 256 * 1024,
      signal: new AbortController().signal
    });

    expect(result.status).toBe("completed");
    expect(sha256File(targetPath)).toBe(expectedHash);
    expect(getProxyDownloadWorkerPid()).not.toBeNull();
    await shutdownProxyDownloadWorker();
    expect(getProxyDownloadWorkerPid()).toBeNull();
  }, 30_000);

  it("paces proxy and direct worker writes smoothly while extraction is active and restores uncapped speed immediately on release", async () => {
    const pacedContent = makePatternBuffer(3 * 1024 * 1024 + 91, 101);
    const pacedHash = sha256Buffer(pacedContent);
    const origin = await createRangeServer(pacedContent, { chunkSize: 64 * 1024 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 4);

    const capBps = 2 * 1024 * 1024;
    const pacingState = setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: capBps });
    expect(pacingState).toEqual({
      activeExtractions: 1,
      maxWriteBps: capBps,
      downloadWritesLimit: 2
    });

    const pacedTarget = path.join(dir, "paced.bin");
    const pacedStartedAt = Date.now();
    const pacedResult = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/paced.bin`,
      targetPath: pacedTarget,
      proxyListPath,
      connections: 4,
      minSegmentBytes: 256 * 1024,
      signal: new AbortController().signal
    });
    const pacedElapsedMs = Date.now() - pacedStartedAt;

    expect(pacedResult.status).toBe("completed");
    expect(sha256File(pacedTarget)).toBe(pacedHash);
    expect(pacedElapsedMs).toBeGreaterThanOrEqual(1050);
    await expect.poll(() => getProxyWorkerTransferSnapshot().diskPacing, { timeout: 3000 }).toEqual({
      activeExtractions: 1,
      maxWriteBps: capBps
    });
    expect(getProxyWorkerTransferSnapshot().downloadWrites.limit).toBe(2);

    const directTarget = path.join(dir, "direct-paced.bin");
    const directStartedAt = Date.now();
    const directHandle = await openWorkerDownload({
      url: `http://127.0.0.1:${origin.port}/direct-paced.bin`,
      headers: {},
      connectTimeoutMs: 5000
    });
    const directRes = await directHandle.streamToFile({
      targetPath: directTarget,
      writeMode: "w",
      preAllocateBytes: 0,
      existingBytes: 0,
      expectedTotal: pacedContent.length,
      canFinishEarly: true,
      expectsHtml: false,
      stallTimeoutMs: 10_000,
      lowThroughputTimeoutMs: 0,
      lowThroughputMinBytes: 0,
      speedLimitBps: 0,
      writeBufferSize: 512 * 1024,
      allocationUnitSize: 4096,
      writeFlushTimeoutMs: 2000,
      streamHighWaterMark: 512 * 1024,
      diskBusyStatusThresholdMs: 1500,
      progressIntervalMs: 100
    });
    const directElapsedMs = Date.now() - directStartedAt;
    expect(directRes.written).toBe(pacedContent.length);
    expect(sha256File(directTarget)).toBe(pacedHash);
    expect(directElapsedMs).toBeGreaterThanOrEqual(1000);

    const releaseContent = makePatternBuffer(6 * 1024 * 1024 + 47, 107);
    const releaseHash = sha256Buffer(releaseContent);
    const releaseOrigin = await createRangeServer(releaseContent, { chunkSize: 64 * 1024 });
    const releaseTarget = path.join(dir, "release-uncapped.bin");
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 512 * 1024 });

    let progressBytes = 0;
    const downloadPromise = downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${releaseOrigin.port}/release-uncapped.bin`,
      targetPath: releaseTarget,
      proxyListPath,
      connections: 4,
      minSegmentBytes: 512 * 1024,
      progressIntervalMs: 100,
      signal: new AbortController().signal,
      onProgress: (_delta, downloaded) => {
        progressBytes = downloaded;
      }
    });

    await expect.poll(() => progressBytes, { timeout: 5000 }).toBeGreaterThanOrEqual(128 * 1024);
    const releasedAt = Date.now();
    const idleState = setProxyWorkerDiskPacing({ activeExtractions: 0 });
    expect(idleState).toEqual({
      activeExtractions: 0,
      maxWriteBps: 0,
      downloadWritesLimit: 3
    });

    const releaseResult = await downloadPromise;
    const postReleaseMs = Date.now() - releasedAt;
    expect(releaseResult.status).toBe("completed");
    expect(sha256File(releaseTarget)).toBe(releaseHash);
    expect(postReleaseMs).toBeLessThan(3500);
    await expect.poll(() => getProxyWorkerTransferSnapshot().diskPacing, { timeout: 3000 }).toEqual({
      activeExtractions: 0,
      maxWriteBps: 0
    });
    expect(getProxyWorkerTransferSnapshot().downloadWrites.limit).toBe(3);

    process.env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS = "140";
    expect(setProxyWorkerDiskPacing({ activeExtractions: 1 }).maxWriteBps).toBe(140 * 1024 * 1024);
    process.env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS = "0";
    expect(setProxyWorkerDiskPacing({ activeExtractions: 1 }).maxWriteBps).toBe(0);
    setProxyWorkerDiskPacing({ activeExtractions: 0 });
  }, 30_000);

  it("drops downloadWrites from 3 to 2 during active extraction or remux and restores to 3 on release, error, and abort", async () => {
    const content = makePatternBuffer(512 * 1024, 113);
    const origin = await createRangeServer(content, { chunkSize: 32 * 1024 });
    const dir = await createTempDir();
    const { proxyListPath } = await createProxyFixture(dir, 2);

    const warmup = await downloadWithProxySegmentsInWorker({
      directUrl: `http://127.0.0.1:${origin.port}/warmup.bin`,
      targetPath: path.join(dir, "warmup.bin"),
      proxyListPath,
      connections: 2,
      minSegmentBytes: 64 * 1024,
      signal: new AbortController().signal
    });
    expect(warmup.status).toBe("completed");
    expect(getProcessingBudget().downloadWrites.limit).toBe(3);
    await expect.poll(() => getProxyWorkerTransferSnapshot().downloadWrites.limit, { timeout: 3000 }).toBe(3);

    const releaseExtract = await extractionLimiter.acquire(1);
    expect(getProcessingBudget().downloadWrites.limit).toBe(2);
    expect(getProxyWorkerDiskPacingState()).toEqual({
      activeExtractions: 1,
      maxWriteBps: 150 * 1024 * 1024,
      downloadWritesLimit: 2
    });
    await expect.poll(() => getProxyWorkerTransferSnapshot().downloadWrites.limit, { timeout: 3000 }).toBe(2);
    await expect.poll(() => getProxyWorkerTransferSnapshot().diskPacing, { timeout: 3000 }).toEqual({
      activeExtractions: 1,
      maxWriteBps: 150 * 1024 * 1024
    });

    const abortController = new AbortController();
    const waitingAcquire = extractionLimiter.acquire(1, abortController.signal);
    abortController.abort();
    await expect(waitingAcquire).rejects.toThrow("aborted:extract");
    expect(getProxyWorkerDiskPacingState().activeExtractions).toBe(1);
    expect(getProcessingBudget().downloadWrites.limit).toBe(2);

    releaseExtract();
    expect(getProcessingBudget().downloadWrites.limit).toBe(3);
    expect(getProxyWorkerDiskPacingState()).toEqual({
      activeExtractions: 0,
      maxWriteBps: 150 * 1024 * 1024,
      downloadWritesLimit: 3
    });
    await expect.poll(() => getProxyWorkerDiskPacingState(), { timeout: 3000 }).toEqual({
      activeExtractions: 0,
      maxWriteBps: 0,
      downloadWritesLimit: 3
    });
    await expect.poll(() => getProxyWorkerTransferSnapshot().downloadWrites.limit, { timeout: 3000 }).toBe(3);

    await expect(withProcessingBudget("remux", undefined, async () => {
      expect(getProcessingBudget().downloadWrites.limit).toBe(2);
      expect(getProxyWorkerDiskPacingState().activeExtractions).toBe(1);
      throw new Error("simulated_remux_error");
    })).rejects.toThrow("simulated_remux_error");
    expect(getProcessingBudget().downloadWrites.limit).toBe(3);
    expect(getProxyWorkerDiskPacingState().activeExtractions).toBe(0);

    await expect((async () => {
      const releaseWork = beginBackgroundDiskWork();
      try {
        expect(getProcessingBudget().downloadWrites.limit).toBe(2);
        expect(getProxyWorkerDiskPacingState().activeExtractions).toBe(1);
        throw new Error("simulated_extract_abort");
      } finally {
        releaseWork();
        releaseWork();
      }
    })()).rejects.toThrow("simulated_extract_abort");
    expect(getProcessingBudget().downloadWrites.limit).toBe(3);
    expect(getProxyWorkerDiskPacingState().activeExtractions).toBe(0);
    await expect.poll(() => getProxyWorkerTransferSnapshot().downloadWrites.limit, { timeout: 3000 }).toBe(3);
  }, 30_000);
});
