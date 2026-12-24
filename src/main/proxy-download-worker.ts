import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { IncomingMessage } from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";
import { sharedDiskWritePacer } from "./disk-write-pacer";
import {
  getProcessingBudget,
  setProcessingBudget,
  withProcessingBudget
} from "./processing-budget";
import {
  downloadWithProxySegments,
  getProxyConnectionPoolStats,
  getProxyTlsSessionCacheStats,
  getProxyTransferSnapshot,
  getProxyWriteBufferPoolStats,
  resetProxyTransferStats,
  selectFixedProxy,
  setProxyCoordinatorConnectionLimit,
  type ProxyEndpoint,
  type ProxyRepresentationSizes,
  type ProxySegmentValidationRetry,
  type ProxySegmentedDownloadResult
} from "./proxy-segmented-download";
import { markFileSparse } from "./sparse-file";

const SNAPSHOT_INTERVAL_MS = 250;
const DEFAULT_PROGRESS_INTERVAL_MS = 200;
const MIN_PROGRESS_INTERVAL_MS = 100;
const MAX_PROGRESS_INTERVAL_MS = 500;
const MAX_REDIRECTS = 10;
const MAX_ERROR_BODY_BYTES = 8192;
const MAX_SINGLE_IN_FLIGHT_WRITES = 2;
const MAX_SINGLE_PROXY_AGENTS = 32;
const SPARSE_PREALLOC_THRESHOLD_BYTES = 16 * 1024 * 1024;
const HTML_DOWNLOAD_PREFIX_RE = /^\s*(?:<script\b[\s\S]{0,256}<\/script>\s*)*(?:<!doctype\s+html\b|<html\b)/i;

interface ParentPortLike {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

interface SerializedErrorPayload {
  message: string;
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
}

interface SegmentedStartMessage {
  type: "seg-start";
  id: number;
  downloadId?: string;
  directUrl: string;
  targetPath: string;
  proxyListPath: string;
  connections: number;
  totalConnectionLimit?: number;
  reservedProxyIndex?: number;
  skipTlsVerify?: boolean;
  minSegmentBytes?: number;
  announcedTotalBytes?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  proxyAttempts?: number;
  originRetryBaseMs?: number;
  originRetryBudgetMs?: number;
  originNoProgressBudgetMs?: number;
  verifyDiskReadback?: boolean;
  slowSegmentGraceMs?: number;
  slowSegmentMinBps?: number;
  slowSegmentMinRemainingBytes?: number;
  tailSplitAfterMs?: number;
  tailSplitMinRemainingBytes?: number;
  tailSplitMinSliceBytes?: number;
  tailSplitHeadroomBytes?: number;
  tailSplitAlignBytes?: number;
  tailSplitMinEtaMs?: number;
  speedLimitBps?: number;
  paused?: boolean;
  progressIntervalMs?: number;
}

interface SegmentedCancelMessage {
  type: "seg-cancel";
  id: number;
}

interface SingleConnectMessage {
  type: "single-connect";
  id: number;
  downloadId?: string;
  url: string;
  headers: Record<string, string>;
  proxyListPath?: string;
  proxyIndex?: number;
  proxyUrl?: string;
  proxyAuthorization?: string;
  skipTlsVerify?: boolean;
  connectTimeoutMs: number;
}

interface SingleStreamMessage {
  type: "single-stream";
  id: number;
  targetPath: string;
  writeMode: "w" | "a";
  preAllocateBytes: number;
  existingBytes: number;
  expectedTotal: number;
  canFinishEarly: boolean;
  expectsHtml: boolean;
  stallTimeoutMs: number;
  lowThroughputTimeoutMs: number;
  lowThroughputMinBytes: number;
  speedLimitBps: number;
  writeBufferSize: number;
  allocationUnitSize: number;
  writeFlushTimeoutMs: number;
  streamHighWaterMark: number;
  diskBusyStatusThresholdMs: number;
  progressIntervalMs?: number;
}

interface SingleControlMessage {
  type: "single-pause" | "single-resume" | "single-limit" | "single-cancel";
  id: number;
  speedLimitBps?: number;
  reason?: string;
}

interface ConfigureMessage {
  type: "configure";
  totalConnectionLimit?: number;
  downloadWrites?: number;
  speedLimitBps?: number;
  paused?: boolean;
  activeExtractions?: number;
  maxWriteBps?: number;
}

interface SetDiskPacingMessage {
  type: "set-disk-pacing";
  activeExtractions: number;
  maxWriteBps?: number;
  downloadWrites?: number;
}

interface SetSpeedLimitMessage {
  type: "set-speed-limit";
  bytesPerSecond: number;
  downloadId?: string;
}

interface SetPausedMessage {
  type: "set-paused";
  paused: boolean;
  downloadId?: string;
}

type HostToWorkerMessage =
  | SegmentedStartMessage
  | SegmentedCancelMessage
  | SingleConnectMessage
  | SingleStreamMessage
  | SingleControlMessage
  | ConfigureMessage
  | SetDiskPacingMessage
  | SetSpeedLimitMessage
  | SetPausedMessage
  | { type: "reset-stats" }
  | { type: "request-snapshot" }
  | { type: "shutdown" };

class PauseGate {
  private paused = false;
  private readonly waiters = new Set<() => void>();

  public isPaused(): boolean {
    return this.paused;
  }

  public setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (next === this.paused) return;
    this.paused = next;
    if (!next) {
      for (const wake of [...this.waiters]) wake();
      this.waiters.clear();
    }
  }

  public async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.paused) {
      if (signal.aborted) {
        throw new Error("aborted:proxy_download");
      }
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted:proxy_download"));
          return;
        }
        if (!this.paused) {
          resolve();
          return;
        }
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          this.waiters.delete(onResume);
          if (error) reject(error);
          else resolve();
        };
        const onAbort = (): void => finish(new Error("aborted:proxy_download"));
        const onResume = (): void => finish();
        signal.addEventListener("abort", onAbort, { once: true });
        this.waiters.add(onResume);
      });
    }
    if (signal.aborted) {
      throw new Error("aborted:proxy_download");
    }
  }
}

class ByteRateLimiter {
  private limitBps = 0;
  private nextAvailableMs = 0;
  private readonly wakeups = new Set<() => void>();

  public setLimit(bytesPerSecond: number): void {
    const next = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? Math.floor(bytesPerSecond) : 0;
    if (next === this.limitBps) return;
    this.limitBps = next;
    this.nextAvailableMs = 0;
    for (const wake of [...this.wakeups]) wake();
  }

  public getLimit(): number {
    return this.limitBps;
  }

  public async throttle(bytes: number, signal: AbortSignal): Promise<void> {
    if (this.limitBps <= 0 || bytes <= 0) return;
    const rate = this.limitBps;
    const now = performance.now();
    this.nextAvailableMs = Math.max(this.nextAvailableMs, now) + (bytes * 1000) / rate;
    const targetMs = this.nextAvailableMs;
    while (!signal.aborted && this.limitBps > 0) {
      const remaining = Math.ceil(targetMs - performance.now());
      if (remaining <= 0) return;
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted:proxy_download"));
          return;
        }
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          this.wakeups.delete(onWake);
          if (error) reject(error);
          else resolve();
        };
        const onAbort = (): void => finish(new Error("aborted:proxy_download"));
        const onWake = (): void => finish();
        const timer = setTimeout(() => finish(), remaining);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
        this.wakeups.add(onWake);
      });
      if (this.limitBps !== rate) {
        return;
      }
    }
    if (signal.aborted) {
      throw new Error("aborted:proxy_download");
    }
  }
}

interface ActiveSegmentedSession {
  id: number;
  downloadId: string;
  abortController: AbortController;
  pauseGate: PauseGate;
  rateLimiter: ByteRateLimiter;
  cancelling: boolean;
  donePromise: Promise<void>;
}

interface SingleProxySession {
  id: number;
  downloadId: string;
  closed: boolean;
  req: http.ClientRequest | null;
  res: IncomingMessage | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  progressTimer: ReturnType<typeof setInterval> | null;
  limitTimer: ReturnType<typeof setTimeout> | null;
  drainTimer: ReturnType<typeof setTimeout> | null;
  pausedByMain: boolean;
  pausedByDisk: boolean;
  pausedByLimit: boolean;
  streaming: boolean;
  preparingStream: boolean;
  failing: boolean;
  cancelling: boolean;
  speedLimitBps: number;
  flushedWritten: number;
  finalUrl: string;
  preStreamError: Error | null;
  preStreamEnded: boolean;
  preStreamClosed: boolean;
  onPreStreamError: ((err: Error) => void) | null;
  onPreStreamEnd: (() => void) | null;
  onPreStreamClose: (() => void) | null;
  onReqError: ((err: Error) => void) | null;
  updateResumeState: (() => void) | null;
  cancelStream: (() => void) | null;
  donePromise: Promise<void> | null;
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort;
const globalPauseGate = new PauseGate();
const globalRateLimiter = new ByteRateLimiter();
const perDownloadPaused = new Map<string, boolean>();
const perDownloadSpeedLimits = new Map<string, number>();
const segmentedSessions = new Map<number, ActiveSegmentedSession>();
const singleSessions = new Map<number, SingleProxySession>();
const singleProxyAgents = new Map<string, HttpsProxyAgent<string>>();
let snapshotTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;
let diskPacingActiveExtractions = 0;

function applyDiskPacing(activeExtractions: number, maxWriteBps?: number): void {
  const normalizedActive = Number.isFinite(activeExtractions) && activeExtractions > 0
    ? Math.floor(activeExtractions)
    : 0;
  diskPacingActiveExtractions = normalizedActive;
  const effectiveCap = normalizedActive > 0 && typeof maxWriteBps === "number" && Number.isFinite(maxWriteBps) && maxWriteBps > 0
    ? Math.floor(maxWriteBps)
    : 0;
  sharedDiskWritePacer.setLimitBps(effectiveCap);
}

function postToHost(message: Record<string, unknown>): void {
  try {
    if (parentPort) {
      parentPort.postMessage(message);
    } else if (typeof process.send === "function") {
      process.send(message);
    }
  } catch {
  }
}

function serializeError(error: unknown): SerializedErrorPayload {
  if (error instanceof Error) {
    const err = error as NodeJS.ErrnoException;
    return {
      message: err.message || String(error),
      ...(err.code !== undefined ? { code: String(err.code) } : {}),
      ...(typeof err.errno === "number" ? { errno: err.errno } : {}),
      ...(err.syscall ? { syscall: err.syscall } : {}),
      ...(err.path ? { path: err.path } : {})
    };
  }
  return { message: String(error) };
}

function clampProgressInterval(value?: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_PROGRESS_INTERVAL_MS;
  return Math.max(MIN_PROGRESS_INTERVAL_MS, Math.min(MAX_PROGRESS_INTERVAL_MS, Math.floor(numeric)));
}

function buildWorkerSnapshot() {
  return {
    ...getProxyTransferSnapshot(),
    workerPid: process.pid,
    activeSegmentedDownloads: segmentedSessions.size,
    activeSingleDownloads: singleSessions.size,
    downloadWrites: getProcessingBudget().downloadWrites,
    diskPacing: {
      activeExtractions: diskPacingActiveExtractions,
      maxWriteBps: sharedDiskWritePacer.getLimitBps()
    },
    writeBufferPool: getProxyWriteBufferPoolStats(),
    tlsSessionCache: getProxyTlsSessionCacheStats(),
    connectionPool: getProxyConnectionPoolStats(),
    updatedAt: Date.now()
  };
}

function emitSnapshot(): void {
  postToHost({ type: "snapshot", snapshot: buildWorkerSnapshot() });
}

function syncSnapshotTimer(): void {
  const activeCount = segmentedSessions.size + singleSessions.size;
  if (activeCount > 0) {
    if (!snapshotTimer) {
      snapshotTimer = setInterval(() => {
        emitSnapshot();
      }, SNAPSHOT_INTERVAL_MS);
      snapshotTimer.unref?.();
    }
  } else if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
    emitSnapshot();
  }
}

function startSegmentedDownload(msg: SegmentedStartMessage): void {
  const abortController = new AbortController();
  const downloadId = String(msg.downloadId || msg.targetPath || msg.id);
  const pauseGate = new PauseGate();
  const rateLimiter = new ByteRateLimiter();
  const initialPaused = perDownloadPaused.has(downloadId)
    ? Boolean(perDownloadPaused.get(downloadId))
    : Boolean(msg.paused);
  pauseGate.setPaused(initialPaused);
  const initialLimit = perDownloadSpeedLimits.has(downloadId)
    ? Number(perDownloadSpeedLimits.get(downloadId) || 0)
    : Number(msg.speedLimitBps || 0);
  rateLimiter.setLimit(initialLimit);

  let pendingProgressDelta = 0;
  let latestDownloadedBytes = 0;
  let latestTotalBytes = 0;
  let hasPendingProgress = false;
  let pendingTrafficBytes = 0;
  let lastDiskActive: boolean | null = null;
  let lastOriginBackoff: boolean | null = null;

  const flushProgress = (): void => {
    if (!hasPendingProgress && pendingTrafficBytes <= 0) return;
    const deltaBytes = pendingProgressDelta;
    const downloadedBytes = latestDownloadedBytes;
    const totalBytes = latestTotalBytes;
    const hasProgress = hasPendingProgress;
    const trafficBytes = pendingTrafficBytes;
    pendingProgressDelta = 0;
    hasPendingProgress = false;
    pendingTrafficBytes = 0;
    postToHost({
      type: "seg-progress",
      id: msg.id,
      hasProgress,
      deltaBytes,
      downloadedBytes,
      totalBytes,
      trafficBytes
    });
  };

  const progressTimer = setInterval(flushProgress, clampProgressInterval(msg.progressIntervalMs));
  progressTimer.unref?.();

  const session: ActiveSegmentedSession = {
    id: msg.id,
    downloadId,
    abortController,
    pauseGate,
    rateLimiter,
    cancelling: false,
    donePromise: Promise.resolve()
  };
  segmentedSessions.set(msg.id, session);
  syncSnapshotTimer();

  session.donePromise = (async () => {
    try {
      const result: ProxySegmentedDownloadResult = await downloadWithProxySegments({
        directUrl: msg.directUrl,
        targetPath: msg.targetPath,
        proxyListPath: msg.proxyListPath,
        connections: msg.connections,
        totalConnectionLimit: msg.totalConnectionLimit,
        downloadId,
        reservedProxyIndex: msg.reservedProxyIndex,
        signal: abortController.signal,
        skipTlsVerify: msg.skipTlsVerify,
        minSegmentBytes: msg.minSegmentBytes,
        announcedTotalBytes: msg.announcedTotalBytes,
        connectTimeoutMs: msg.connectTimeoutMs,
        idleTimeoutMs: msg.idleTimeoutMs,
        proxyAttempts: msg.proxyAttempts,
        originRetryBaseMs: msg.originRetryBaseMs,
        originRetryBudgetMs: msg.originRetryBudgetMs,
        originNoProgressBudgetMs: msg.originNoProgressBudgetMs,
        verifyDiskReadback: msg.verifyDiskReadback,
        slowSegmentGraceMs: msg.slowSegmentGraceMs,
        slowSegmentMinBps: msg.slowSegmentMinBps,
        slowSegmentMinRemainingBytes: msg.slowSegmentMinRemainingBytes,
        tailSplitAfterMs: msg.tailSplitAfterMs,
        tailSplitMinRemainingBytes: msg.tailSplitMinRemainingBytes,
        tailSplitMinSliceBytes: msg.tailSplitMinSliceBytes,
        tailSplitHeadroomBytes: msg.tailSplitHeadroomBytes,
        tailSplitAlignBytes: msg.tailSplitAlignBytes,
        tailSplitMinEtaMs: msg.tailSplitMinEtaMs,
        waitWhilePaused: async () => {
          await globalPauseGate.waitIfPaused(abortController.signal);
          await pauseGate.waitIfPaused(abortController.signal);
        },
        isSpeedLimited: () => globalRateLimiter.getLimit() > 0 || rateLimiter.getLimit() > 0,
        throttle: async (bytes: number) => {
          if (globalRateLimiter.getLimit() > 0) {
            await globalRateLimiter.throttle(bytes, abortController.signal);
          }
          if (rateLimiter.getLimit() > 0) {
            await rateLimiter.throttle(bytes, abortController.signal);
          }
        },
        onTrafficBytes: (bytes: number) => {
          if (bytes > 0) {
            pendingTrafficBytes += bytes;
          }
        },
        onProgress: (deltaBytes: number, downloadedBytes: number, totalBytes: number) => {
          if (deltaBytes < 0 && hasPendingProgress && pendingProgressDelta > 0) {
            flushProgress();
          }
          pendingProgressDelta += deltaBytes;
          latestDownloadedBytes = downloadedBytes;
          latestTotalBytes = totalBytes;
          hasPendingProgress = true;
          if (deltaBytes < 0) {
            flushProgress();
          }
        },
        onDiskActivity: (active: boolean) => {
          if (lastDiskActive === active) return;
          lastDiskActive = active;
          postToHost({ type: "seg-disk-activity", id: msg.id, active });
        },
        onWaitingOnOriginBackoff: (waiting: boolean) => {
          if (lastOriginBackoff === waiting) return;
          lastOriginBackoff = waiting;
          postToHost({ type: "seg-origin-backoff", id: msg.id, waiting });
        },
        onValidationRetry: (event: ProxySegmentValidationRetry) => {
          postToHost({ type: "seg-validation-retry", id: msg.id, event });
        },
        onRepresentationRetry: (sizes?: ProxyRepresentationSizes) => {
          postToHost({ type: "seg-representation-retry", id: msg.id, sizes });
        }
      });
      clearInterval(progressTimer);
      flushProgress();
      segmentedSessions.delete(msg.id);
      syncSnapshotTimer();
      if (session.cancelling || abortController.signal.aborted) {
        postToHost({ type: "seg-cancelled", id: msg.id });
      } else {
        postToHost({ type: "seg-done", id: msg.id, result });
      }
    } catch (error) {
      clearInterval(progressTimer);
      flushProgress();
      segmentedSessions.delete(msg.id);
      syncSnapshotTimer();
      if (session.cancelling || abortController.signal.aborted || String(error).includes("aborted:proxy_download")) {
        postToHost({ type: "seg-cancelled", id: msg.id });
      } else {
        postToHost({ type: "seg-error", id: msg.id, error: serializeError(error) });
      }
    }
  })();
}

function normalizeHeaders(raw: http.IncomingHttpHeaders | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const key of Object.keys(raw)) {
    const val = raw[key];
    if (val === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(val) ? val.join(", ") : String(val);
  }
  return out;
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") continue;
    next[key] = headers[key];
  }
  return next;
}

function resolveSingleProxyEndpoint(msg: SingleConnectMessage): { status: "ok"; proxy: ProxyEndpoint } | { status: "error"; message: string } {
  if (msg.proxyUrl) {
    try {
      const parsed = new URL(msg.proxyUrl);
      const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
      let authorization = msg.proxyAuthorization || "";
      let username = "";
      let password = "";
      if (!authorization && (parsed.username || parsed.password)) {
        username = decodeURIComponent(parsed.username);
        password = decodeURIComponent(parsed.password);
        authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      }
      parsed.username = "";
      parsed.password = "";
      parsed.pathname = "";
      parsed.search = "";
      parsed.hash = "";
      return {
        status: "ok",
        proxy: {
          id: 0,
          url: parsed.toString(),
          authorization,
          username,
          password,
          hostname: parsed.hostname,
          port
        }
      };
    } catch {
      return { status: "error", message: "proxy_only_blocked:invalid_proxy_url" };
    }
  }
  const selected = selectFixedProxy(String(msg.proxyListPath || ""), Number(msg.proxyIndex || 1));
  if (selected.status !== "ok") {
    return { status: "error", message: `proxy_only_blocked:${selected.status}` };
  }
  return { status: "ok", proxy: selected.proxy };
}

function getSingleProxyAgent(proxy: ProxyEndpoint): HttpsProxyAgent<string> {
  const key = `${proxy.url}\0${proxy.authorization}`;
  let agent = singleProxyAgents.get(key);
  if (agent) {
    singleProxyAgents.delete(key);
    singleProxyAgents.set(key, agent);
    return agent;
  }
  agent = new HttpsProxyAgent(proxy.url, {
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 32,
    maxFreeSockets: 8,
    headers: proxy.authorization ? { "Proxy-Authorization": proxy.authorization } : {}
  });
  singleProxyAgents.set(key, agent);
  while (singleProxyAgents.size > MAX_SINGLE_PROXY_AGENTS) {
    const oldestKey = singleProxyAgents.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = singleProxyAgents.get(oldestKey);
    singleProxyAgents.delete(oldestKey);
    try { oldest?.destroy(); } catch {}
  }
  return agent;
}

function cleanupSingleSession(id: number): SingleProxySession | null {
  const s = singleSessions.get(id);
  if (!s) return null;
  singleSessions.delete(id);
  s.closed = true;
  if (s.connectTimer) { clearTimeout(s.connectTimer); s.connectTimer = null; }
  if (s.progressTimer) { clearInterval(s.progressTimer); s.progressTimer = null; }
  if (s.limitTimer) { clearTimeout(s.limitTimer); s.limitTimer = null; }
  if (s.drainTimer) { clearTimeout(s.drainTimer); s.drainTimer = null; }
  if (s.req) { try { s.req.destroy(); } catch {} s.req = null; }
  if (s.res) { try { s.res.destroy(); } catch {} s.res = null; }
  syncSnapshotTimer();
  return s;
}

function effectiveSingleSpeedLimit(session: SingleProxySession): number {
  const candidates = [
    globalRateLimiter.getLimit(),
    session.speedLimitBps,
    perDownloadSpeedLimits.get(session.downloadId) || 0
  ].filter((value) => value > 0);
  if (candidates.length === 0) return 0;
  return Math.min(...candidates);
}

function isSingleSessionPaused(session: SingleProxySession): boolean {
  return session.pausedByMain
    || globalPauseGate.isPaused()
    || Boolean(perDownloadPaused.get(session.downloadId));
}

function startSingleConnect(msg: SingleConnectMessage): void {
  const resolvedProxy = resolveSingleProxyEndpoint(msg);
  if (resolvedProxy.status !== "ok") {
    postToHost({ type: "single-connect-error", id: msg.id, message: resolvedProxy.message, code: "EPROXYBLOCKED" });
    return;
  }
  const agent = getSingleProxyAgent(resolvedProxy.proxy);
  const downloadId = String(msg.downloadId || msg.id);
  const session: SingleProxySession = {
    id: msg.id,
    downloadId,
    closed: false,
    req: null,
    res: null,
    connectTimer: null,
    progressTimer: null,
    limitTimer: null,
    drainTimer: null,
    pausedByMain: false,
    pausedByDisk: false,
    pausedByLimit: false,
    streaming: false,
    preparingStream: false,
    failing: false,
    cancelling: false,
    speedLimitBps: 0,
    flushedWritten: 0,
    finalUrl: msg.url,
    preStreamError: null,
    preStreamEnded: false,
    preStreamClosed: false,
    onPreStreamError: null,
    onPreStreamEnd: null,
    onPreStreamClose: null,
    onReqError: null,
    updateResumeState: null,
    cancelStream: null,
    donePromise: null
  };
  singleSessions.set(msg.id, session);
  syncSnapshotTimer();

  const connectTimeoutMs = Number(msg.connectTimeoutMs || 30_000);
  if (connectTimeoutMs > 0) {
    session.connectTimer = setTimeout(() => {
      if (session.closed) return;
      cleanupSingleSession(msg.id);
      postToHost({ type: "single-connect-error", id: msg.id, message: "connect_timeout", code: "ETIMEDOUT" });
    }, connectTimeoutMs);
    session.connectTimer.unref?.();
  }

  const requestUrl = (currentUrl: string, currentHeaders: Record<string, string>, redirectsLeft: number): void => {
    if (session.closed) return;
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch (error) {
      cleanupSingleSession(msg.id);
      postToHost({
        type: "single-connect-error",
        id: msg.id,
        message: error instanceof Error ? error.message : String(error),
        code: "ERR_INVALID_URL"
      });
      return;
    }

    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const reqHeaders: Record<string, string> = { ...currentHeaders };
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
      rejectUnauthorized: isHttps ? !msg.skipTlsVerify : undefined
    });
    session.req = req;

    req.once("error", (err: NodeJS.ErrnoException) => {
      if (session.closed) return;
      if (session.streaming) {
        session.onReqError?.(err);
        return;
      }
      cleanupSingleSession(msg.id);
      postToHost({
        type: "single-connect-error",
        id: msg.id,
        message: err.message || String(err),
        code: err.code ? String(err.code) : ""
      });
    });

    req.once("response", (res) => {
      if (session.closed) {
        try { res.destroy(); } catch {}
        return;
      }
      const status = Number(res.statusCode || 0);
      const location = res.headers.location ? String(res.headers.location) : "";
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        res.resume();
        if (redirectsLeft <= 0) {
          cleanupSingleSession(msg.id);
          postToHost({ type: "single-connect-error", id: msg.id, message: "Too many redirects", code: "ERR_TOO_MANY_REDIRECTS" });
          return;
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, parsed).toString();
        } catch (error) {
          cleanupSingleSession(msg.id);
          postToHost({
            type: "single-connect-error",
            id: msg.id,
            message: error instanceof Error ? error.message : String(error),
            code: "ERR_INVALID_URL"
          });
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
        const chunks: Buffer[] = [];
        let collected = 0;
        let finished = false;
        const finishErrorResp = (): void => {
          if (finished || session.closed) return;
          finished = true;
          const errorText = Buffer.concat(chunks).toString("utf8");
          cleanupSingleSession(msg.id);
          postToHost({
            type: "single-headers",
            id: msg.id,
            status,
            statusText,
            headers: normHeaders,
            finalUrl: currentUrl,
            errorText
          });
        };
        res.on("data", (chunk: Buffer | string) => {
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
      const onPreStreamError = (err: Error): void => {
        if (!session.streaming) session.preStreamError = err || new Error("Verbindung vor Stream-Start getrennt");
      };
      const onPreStreamEnd = (): void => {
        if (!session.streaming) session.preStreamEnded = true;
      };
      const onPreStreamClose = (): void => {
        if (!session.streaming) session.preStreamClosed = true;
      };
      session.onPreStreamError = onPreStreamError;
      session.onPreStreamEnd = onPreStreamEnd;
      session.onPreStreamClose = onPreStreamClose;
      res.once("error", onPreStreamError);
      res.once("end", onPreStreamEnd);
      res.once("close", onPreStreamClose);
      postToHost({
        type: "single-headers",
        id: msg.id,
        status,
        statusText,
        headers: normHeaders,
        finalUrl: currentUrl,
        errorText: ""
      });
    });

    req.end();
  };

  requestUrl(msg.url, msg.headers || {}, MAX_REDIRECTS);
}

async function writeBufferExact(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
  position: number,
  signal?: AbortSignal
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    if (signal?.aborted) {
      throw new Error("aborted:proxy_download");
    }
    const remaining = buffer.length - offset;
    const paceLimit = sharedDiskWritePacer.getLimitBps();
    const sliceLength = paceLimit > 0
      ? Math.min(remaining, sharedDiskWritePacer.getChunkSizeBytes(remaining))
      : remaining;
    if (paceLimit > 0) {
      await sharedDiskWritePacer.consume(sliceLength, signal);
    }
    const { bytesWritten } = await handle.write(buffer, offset, sliceLength, position + offset);
    if (bytesWritten <= 0) {
      throw new Error("proxy_disk_write_zero");
    }
    offset += bytesWritten;
  }
}

async function startSingleStream(msg: SingleStreamMessage): Promise<void> {
  const session = singleSessions.get(msg.id);
  const existingBytes = Math.max(0, Number(msg.existingBytes || 0));
  if (!session || session.closed || !session.res) {
    postToHost({ type: "single-error", id: msg.id, message: "Download-Session nicht aktiv", written: existingBytes, finalDeltaBytes: 0 });
    return;
  }

  let resolveDone!: () => void;
  session.donePromise = new Promise<void>((resolve) => { resolveDone = resolve; });
  const finishLifecycle = (): void => { resolveDone(); };

  if (session.preStreamError) {
    const preErr = session.preStreamError as NodeJS.ErrnoException;
    cleanupSingleSession(msg.id);
    postToHost({
      type: "single-error",
      id: msg.id,
      message: preErr.message || String(preErr),
      code: preErr.code ? String(preErr.code) : "ECONNRESET",
      written: msg.writeMode === "a" ? existingBytes : 0,
      finalDeltaBytes: 0
    });
    finishLifecycle();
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
    cleanupSingleSession(msg.id);
    postToHost({
      type: "single-error",
      id: msg.id,
      message: "Verbindung vor Stream-Start getrennt",
      code: "ECONNRESET",
      written: msg.writeMode === "a" ? existingBytes : 0,
      finalDeltaBytes: 0
    });
    finishLifecycle();
    return;
  }

  session.streaming = true;
  session.preparingStream = true;
  session.speedLimitBps = Number(msg.speedLimitBps || 0);
  if (session.onPreStreamError) { res.off("error", session.onPreStreamError); session.onPreStreamError = null; }
  if (session.onPreStreamEnd) { res.off("end", session.onPreStreamEnd); session.onPreStreamEnd = null; }
  if (session.onPreStreamClose) { res.off("close", session.onPreStreamClose); session.onPreStreamClose = null; }

  let written = msg.writeMode === "a" ? existingBytes : 0;
  let flushedWritten = written;
  let unreportedDeltaBytes = 0;
  session.flushedWritten = flushedWritten;
  const preAllocateBytes = Math.max(0, Number(msg.preAllocateBytes || 0));
  let preAllocated = false;
  let fileHandle: fs.promises.FileHandle | null = null;
  const writeAbortController = new AbortController();

  try {
    await fs.promises.mkdir(path.dirname(msg.targetPath), { recursive: true });
    if (msg.writeMode === "a" && existingBytes > 0) {
      try {
        fileHandle = await fs.promises.open(msg.targetPath, "r+");
      } catch (openErr) {
        if ((openErr as NodeJS.ErrnoException)?.code === "ENOENT") {
          fileHandle = await fs.promises.open(msg.targetPath, "w+");
        } else {
          throw openErr;
        }
      }
    } else {
      fileHandle = await fs.promises.open(msg.targetPath, "w+");
      if (preAllocateBytes > 0 && process.platform === "win32") {
        try {
          if (preAllocateBytes >= SPARSE_PREALLOC_THRESHOLD_BYTES) {
            await markFileSparse(msg.targetPath);
          }
          await fileHandle.truncate(preAllocateBytes);
          preAllocated = true;
        } catch {
        }
      }
    }
  } catch (error) {
    session.preparingStream = false;
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    if (session.cancelling) {
      cleanupSingleSession(msg.id);
      postToHost({ type: "single-cancelled", id: msg.id, written: flushedWritten, finalDeltaBytes: 0 });
      finishLifecycle();
      return;
    }
    cleanupSingleSession(msg.id);
    const err = error as NodeJS.ErrnoException;
    postToHost({
      type: "single-error",
      id: msg.id,
      message: err?.message || String(error),
      code: err?.code ? String(err.code) : "",
      written: flushedWritten,
      finalDeltaBytes: 0
    });
    finishLifecycle();
    return;
  }

  session.preparingStream = false;

  if (session.closed || session.cancelling) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    if (preAllocated) {
      await fs.promises.rm(msg.targetPath, { force: true }).catch(() => {});
    }
    if (session.cancelling) {
      cleanupSingleSession(msg.id);
      postToHost({ type: "single-cancelled", id: msg.id, written: flushedWritten, finalDeltaBytes: 0 });
    }
    finishLifecycle();
    return;
  }

  const writeBufferSize = Math.max(64 * 1024, Number(msg.writeBufferSize || 2 * 1024 * 1024));
  const allocationUnitSize = Math.max(4096, Number(msg.allocationUnitSize || 4096));
  const writeFlushTimeoutMs = Math.max(500, Number(msg.writeFlushTimeoutMs || 2000));
  const flushThreshold = Math.floor(writeBufferSize * 0.8);
  const stallTimeoutMs = Math.max(0, Number(msg.stallTimeoutMs || 30_000));
  const lowThroughputTimeoutMs = Math.max(0, Number(msg.lowThroughputTimeoutMs || 0));
  const lowThroughputMinBytes = Math.max(0, Number(msg.lowThroughputMinBytes || 0));
  const diskBusyStatusThresholdMs = Math.max(200, Number(msg.diskBusyStatusThresholdMs || 1500));
  const drainTimeoutMs = Math.max(30_000, Math.min(300_000, stallTimeoutMs > 0 ? stallTimeoutMs * 12 : 120_000));
  const idlePulseMs = Math.max(1500, Math.min(3500, Math.floor(stallTimeoutMs / 4) || 2000));
  const expectedTotal = Math.max(0, Number(msg.expectedTotal || 0));
  const canFinishEarly = Boolean(msg.canFinishEarly);

  const freeBufs: Buffer[] = [];
  let activeBuf: Buffer = Buffer.allocUnsafe(writeBufferSize);
  let bufPos = 0;
  let nextWritePosition = flushedWritten;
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
  let finishing = false;
  let terminalStarted = false;
  let checkedHtml = existingBytes > 0 || Boolean(msg.expectsHtml);
  let writeError: { message: string; code: string } | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const clearDrainTimer = (): void => {
    if (session.drainTimer) {
      clearTimeout(session.drainTimer);
      session.drainTimer = null;
    }
  };

  const updateResumeState = (): void => {
    if (session.closed || finishing || session.failing || session.cancelling || !session.res) return;
    if (isSingleSessionPaused(session) || session.pausedByDisk || session.pausedByLimit) {
      session.res.pause();
    } else {
      session.res.resume();
    }
  };
  session.updateResumeState = updateResumeState;

  const stopTimersAndSocket = (): void => {
    if (session.progressTimer) { clearInterval(session.progressTimer); session.progressTimer = null; }
    if (session.limitTimer) { clearTimeout(session.limitTimer); session.limitTimer = null; }
    clearDrainTimer();
    try { res.removeAllListeners("data"); } catch {}
    try { res.destroy(); } catch {}
    if (session.req) { try { session.req.destroy(); } catch {} }
  };

  const closeFileHandleCleanly = async (getTruncateBytes: (() => number) | null, removeFile: boolean): Promise<void> => {
    await writeChain.catch(() => {});
    const fh = fileHandle;
    fileHandle = null;
    if (fh) {
      const truncateBytes = getTruncateBytes ? getTruncateBytes() : null;
      if (!removeFile && truncateBytes !== null && preAllocated && truncateBytes < preAllocateBytes) {
        await fh.truncate(truncateBytes).catch(() => {});
      }
      await fh.close().catch(() => {});
    }
    if (removeFile) {
      await fs.promises.rm(msg.targetPath, { force: true }).catch(() => {});
    }
  };

  const failStream = (message: string, code: string, isHtmlBody: boolean): void => {
    if (session.closed || session.failing || session.cancelling || terminalStarted) return;
    terminalStarted = true;
    session.failing = true;
    writeAbortController.abort("error");
    const finalDelta = unreportedDeltaBytes;
    unreportedDeltaBytes = 0;
    stopTimersAndSocket();
    void (async () => {
      await closeFileHandleCleanly(isHtmlBody ? null : () => flushedWritten, isHtmlBody);
      if (session.closed) {
        finishLifecycle();
        return;
      }
      const wasCancelled = session.cancelling;
      const committed = flushedWritten;
      cleanupSingleSession(msg.id);
      if (wasCancelled) {
        postToHost({
          type: "single-cancelled",
          id: msg.id,
          written: isHtmlBody ? 0 : committed,
          finalDeltaBytes: isHtmlBody ? 0 : finalDelta
        });
      } else {
        postToHost({
          type: "single-error",
          id: msg.id,
          message: String(message || "Download fehlgeschlagen"),
          code: code ? String(code) : "",
          isHtmlBody,
          written: isHtmlBody ? 0 : committed,
          finalDeltaBytes: isHtmlBody ? 0 : finalDelta
        });
      }
      finishLifecycle();
    })();
  };

  const cancelStream = (): void => {
    if (session.closed) {
      postToHost({ type: "single-cancelled", id: msg.id, written: flushedWritten, finalDeltaBytes: 0 });
      finishLifecycle();
      return;
    }
    if (session.cancelling) return;
    session.cancelling = true;
    if (session.failing || terminalStarted) return;
    terminalStarted = true;
    writeAbortController.abort("cancelled");
    const finalDelta = unreportedDeltaBytes;
    unreportedDeltaBytes = 0;
    stopTimersAndSocket();
    void (async () => {
      await closeFileHandleCleanly(() => flushedWritten, false);
      if (session.closed) {
        finishLifecycle();
        return;
      }
      const committed = flushedWritten;
      cleanupSingleSession(msg.id);
      postToHost({
        type: "single-cancelled",
        id: msg.id,
        written: committed,
        finalDeltaBytes: finalDelta
      });
      finishLifecycle();
    })();
  };
  session.cancelStream = cancelStream;

  session.onReqError = (err: NodeJS.ErrnoException) => {
    if (finishing || session.closed || session.failing || session.cancelling) return;
    failStream(err?.message || String(err), err?.code ? String(err.code) : "", false);
  };

  const enterDiskBackpressure = (): void => {
    if (session.pausedByDisk) return;
    session.pausedByDisk = true;
    blockedOnDiskSince = Date.now();
    updateResumeState();
    clearDrainTimer();
    session.drainTimer = setTimeout(() => {
      failStream("write_drain_timeout", "ETIMEDOUT", false);
    }, drainTimeoutMs);
    session.drainTimer.unref?.();
  };

  const maybeLeaveDiskBackpressure = (): void => {
    if (!session.pausedByDisk) return;
    if (inFlightWrites >= MAX_SINGLE_IN_FLIGHT_WRITES) return;
    session.pausedByDisk = false;
    blockedOnDiskSince = 0;
    lastDataAt = Date.now();
    clearDrainTimer();
    updateResumeState();
  };

  const enqueueFlush = (final: boolean): void => {
    if (bufPos === 0) return;
    let toWrite = bufPos;
    if (!final && toWrite > allocationUnitSize) {
      toWrite = toWrite - (toWrite % allocationUnitSize);
    }
    const remainder = bufPos - toWrite;
    const flushBuf = activeBuf;
    const nextBuf = freeBufs.length > 0 ? freeBufs.pop()! : Buffer.allocUnsafe(writeBufferSize);
    if (remainder > 0) {
      flushBuf.copy(nextBuf, 0, toWrite, bufPos);
    }
    activeBuf = nextBuf;
    bufPos = remainder;
    lastFlushAt = Date.now();

    const slice = flushBuf.subarray(0, toWrite);
    const position = nextWritePosition;
    nextWritePosition += toWrite;
    inFlightWrites += 1;
    if (!final && inFlightWrites >= MAX_SINGLE_IN_FLIGHT_WRITES) {
      enterDiskBackpressure();
    }

    writeChain = writeChain.then(async () => {
      if (session.closed || session.failing || session.cancelling || !fileHandle) {
        return;
      }
      try {
        await withProcessingBudget("downloadWrites", writeAbortController.signal, async () => {
          if (!fileHandle || session.closed || session.failing || session.cancelling) return;
          await writeBufferExact(fileHandle, slice, position, writeAbortController.signal);
        });
        flushedWritten += toWrite;
        session.flushedWritten = flushedWritten;
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        const message = err?.message || String(error);
        const code = err?.code ? String(err.code) : "";
        if (!writeError) {
          writeError = { message, code };
        }
        if (!session.closed && !session.failing && !session.cancelling) {
          failStream(message, code, false);
        }
      } finally {
        inFlightWrites = Math.max(0, inFlightWrites - 1);
        if (freeBufs.length < 4 && flushBuf.byteLength === writeBufferSize) {
          freeBufs.push(flushBuf);
        }
        maybeLeaveDiskBackpressure();
      }
    });
  };

  const completeDownload = (): void => {
    if (finishing || session.closed || session.failing || session.cancelling || terminalStarted) return;
    finishing = true;
    terminalStarted = true;
    if (session.progressTimer) { clearInterval(session.progressTimer); session.progressTimer = null; }
    if (session.limitTimer) { clearTimeout(session.limitTimer); session.limitTimer = null; }
    clearDrainTimer();
    try { res.removeAllListeners("data"); } catch {}
    if (canFinishEarly && expectedTotal > 0 && written >= expectedTotal) {
      try { res.destroy(); } catch {}
    }
    enqueueFlush(true);
    void (async () => {
      await closeFileHandleCleanly(() => (writeError ? flushedWritten : written), false);
      if (session.closed || session.failing) {
        finishLifecycle();
        return;
      }
      const finalDelta = unreportedDeltaBytes;
      unreportedDeltaBytes = 0;
      const errInfo = writeError;
      const committed = flushedWritten;
      const wasCancelled = session.cancelling;
      cleanupSingleSession(msg.id);
      if (wasCancelled) {
        postToHost({
          type: "single-cancelled",
          id: msg.id,
          written: committed,
          finalDeltaBytes: finalDelta
        });
      } else if (errInfo) {
        postToHost({
          type: "single-error",
          id: msg.id,
          message: errInfo.message,
          code: errInfo.code,
          isHtmlBody: false,
          written: committed,
          finalDeltaBytes: finalDelta
        });
      } else {
        postToHost({
          type: "single-done",
          id: msg.id,
          written,
          finalDeltaBytes: finalDelta
        });
      }
      finishLifecycle();
    })();
  };

  res.once("error", (err: NodeJS.ErrnoException) => {
    if (finishing || session.closed) return;
    failStream(err?.message || String(err), err?.code ? String(err.code) : "", false);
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

  res.on("data", (chunk: Buffer | string) => {
    if (session.closed || finishing || session.failing || session.cancelling) return;
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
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
    const effectiveFlushThreshold = sharedDiskWritePacer.getLimitBps() > 0
      ? Math.min(flushThreshold, sharedDiskWritePacer.getChunkSizeBytes(writeBufferSize))
      : flushThreshold;
    while (srcOffset < len) {
      const space = writeBufferSize - bufPos;
      const toCopy = Math.min(space, len - srcOffset);
      buf.copy(activeBuf, bufPos, srcOffset, srcOffset + toCopy);
      bufPos += toCopy;
      srcOffset += toCopy;
      if (bufPos >= effectiveFlushThreshold) {
        enqueueFlush(false);
      }
    }
    if (bufPos > 0 && now - lastFlushAt >= writeFlushTimeoutMs) {
      enqueueFlush(false);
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

    const limitBps = effectiveSingleSpeedLimit(session);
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
        session.limitTimer.unref?.();
      }
    }
  });

  session.progressTimer = setInterval(() => {
    if (session.closed || finishing) return;
    const now = Date.now();
    const paused = isSingleSessionPaused(session);
    if (!paused && !session.pausedByDisk && stallTimeoutMs > 0 && now - lastDataAt >= stallTimeoutMs) {
      failStream("stall_timeout", "ETIMEDOUT", false);
      return;
    }
    if (!paused && !session.pausedByDisk && lowThroughputTimeoutMs > 0 && now - throughputWindowStarted >= lowThroughputTimeoutMs) {
      if (throughputWindowBytes < lowThroughputMinBytes) {
        failStream(`slow_throughput:${throughputWindowBytes}/${lowThroughputMinBytes}`, "ETIMEDOUT", false);
        return;
      }
      throughputWindowStarted = now;
      throughputWindowBytes = 0;
    }
    const diskBusy = Boolean(session.pausedByDisk && blockedOnDiskSince > 0 && now - blockedOnDiskSince >= diskBusyStatusThresholdMs);
    const waitingForData = !paused && !session.pausedByDisk && now - lastDataAt >= idlePulseMs;
    const delta = unreportedDeltaBytes;
    unreportedDeltaBytes = 0;
    postToHost({
      type: "single-progress",
      id: msg.id,
      written,
      diskWritten: flushedWritten,
      deltaBytes: delta,
      speedBps: diskBusy || waitingForData || paused ? 0 : currentSpeedBps,
      diskBusy,
      waitingForData,
      idleForMs: waitingForData ? now - lastDataAt : 0
    });
  }, clampProgressInterval(msg.progressIntervalMs));
  session.progressTimer.unref?.();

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

function refreshSingleSessionsState(targetDownloadId?: string): void {
  for (const session of singleSessions.values()) {
    if (session.closed) continue;
    if (targetDownloadId && session.downloadId !== targetDownloadId) continue;
    if (effectiveSingleSpeedLimit(session) <= 0 && session.pausedByLimit) {
      if (session.limitTimer) { clearTimeout(session.limitTimer); session.limitTimer = null; }
      session.pausedByLimit = false;
    }
    session.updateResumeState?.();
  }
}

async function performShutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
  const cleanups: Promise<void>[] = [];
  for (const session of segmentedSessions.values()) {
    session.cancelling = true;
    session.abortController.abort("shutdown");
    cleanups.push(session.donePromise);
  }
  for (const session of [...singleSessions.values()]) {
    if (session.cancelStream) {
      session.cancelStream();
      if (session.donePromise) cleanups.push(session.donePromise);
    } else {
      cleanupSingleSession(session.id);
    }
  }
  if (cleanups.length > 0) {
    await Promise.race([
      Promise.allSettled(cleanups),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000))
    ]);
  }
  for (const agent of singleProxyAgents.values()) {
    try { agent.destroy(); } catch {}
  }
  singleProxyAgents.clear();
  process.exit(0);
}

function handleHostMessage(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const msg = raw as HostToWorkerMessage;

  if (msg.type === "seg-start") {
    startSegmentedDownload(msg);
    return;
  }
  if (msg.type === "seg-cancel") {
    const session = segmentedSessions.get(msg.id);
    if (!session) {
      postToHost({ type: "seg-cancelled", id: msg.id });
      return;
    }
    session.cancelling = true;
    session.abortController.abort("parent_abort");
    return;
  }
  if (msg.type === "single-connect") {
    startSingleConnect(msg);
    return;
  }
  if (msg.type === "single-stream") {
    void startSingleStream(msg);
    return;
  }
  if (msg.type === "single-pause") {
    const session = singleSessions.get(msg.id);
    if (session && !session.closed) {
      session.pausedByMain = true;
      session.updateResumeState?.();
    }
    return;
  }
  if (msg.type === "single-resume") {
    const session = singleSessions.get(msg.id);
    if (session && !session.closed) {
      session.pausedByMain = false;
      session.updateResumeState?.();
    }
    return;
  }
  if (msg.type === "single-limit") {
    const session = singleSessions.get(msg.id);
    if (session && !session.closed) {
      session.speedLimitBps = Math.max(0, Math.floor(Number(msg.speedLimitBps || 0)));
      if (effectiveSingleSpeedLimit(session) <= 0 && session.pausedByLimit) {
        if (session.limitTimer) { clearTimeout(session.limitTimer); session.limitTimer = null; }
        session.pausedByLimit = false;
      }
      session.updateResumeState?.();
    }
    return;
  }
  if (msg.type === "single-cancel") {
    const session = singleSessions.get(msg.id);
    if (!session) {
      postToHost({ type: "single-cancelled", id: msg.id, written: 0, finalDeltaBytes: 0 });
    } else if (session.cancelStream) {
      session.cancelStream();
    } else if (session.preparingStream) {
      session.cancelling = true;
      if (session.res) { try { session.res.destroy(); } catch {} }
      if (session.req) { try { session.req.destroy(); } catch {} }
    } else {
      cleanupSingleSession(msg.id);
      postToHost({ type: "single-cancelled", id: msg.id, written: session.flushedWritten || 0, finalDeltaBytes: 0 });
    }
    return;
  }
  if (msg.type === "configure") {
    if (typeof msg.totalConnectionLimit === "number" && Number.isFinite(msg.totalConnectionLimit)) {
      setProxyCoordinatorConnectionLimit(msg.totalConnectionLimit);
    }
    if (typeof msg.downloadWrites === "number" && Number.isInteger(msg.downloadWrites)) {
      try { setProcessingBudget({ downloadWrites: msg.downloadWrites }); } catch {}
    }
    if (typeof msg.speedLimitBps === "number") {
      globalRateLimiter.setLimit(msg.speedLimitBps);
      refreshSingleSessionsState();
    }
    if (typeof msg.paused === "boolean") {
      globalPauseGate.setPaused(msg.paused);
      refreshSingleSessionsState();
    }
    if (typeof msg.activeExtractions === "number") {
      applyDiskPacing(msg.activeExtractions, msg.maxWriteBps);
    }
    emitSnapshot();
    return;
  }
  if (msg.type === "set-disk-pacing") {
    if (typeof msg.downloadWrites === "number" && Number.isInteger(msg.downloadWrites)) {
      try { setProcessingBudget({ downloadWrites: msg.downloadWrites }); } catch {}
    }
    applyDiskPacing(msg.activeExtractions, msg.maxWriteBps);
    emitSnapshot();
    return;
  }
  if (msg.type === "set-speed-limit") {
    const bps = Number.isFinite(msg.bytesPerSecond) && msg.bytesPerSecond > 0 ? Math.floor(msg.bytesPerSecond) : 0;
    if (msg.downloadId) {
      if (bps > 0) perDownloadSpeedLimits.set(msg.downloadId, bps);
      else perDownloadSpeedLimits.delete(msg.downloadId);
      for (const session of segmentedSessions.values()) {
        if (session.downloadId === msg.downloadId) session.rateLimiter.setLimit(bps);
      }
      refreshSingleSessionsState(msg.downloadId);
    } else {
      globalRateLimiter.setLimit(bps);
      refreshSingleSessionsState();
    }
    return;
  }
  if (msg.type === "set-paused") {
    const paused = Boolean(msg.paused);
    if (msg.downloadId) {
      if (paused) perDownloadPaused.set(msg.downloadId, true);
      else perDownloadPaused.delete(msg.downloadId);
      for (const session of segmentedSessions.values()) {
        if (session.downloadId === msg.downloadId) session.pauseGate.setPaused(paused);
      }
      refreshSingleSessionsState(msg.downloadId);
    } else {
      globalPauseGate.setPaused(paused);
      refreshSingleSessionsState();
    }
    return;
  }
  if (msg.type === "reset-stats") {
    resetProxyTransferStats();
    emitSnapshot();
    return;
  }
  if (msg.type === "request-snapshot") {
    emitSnapshot();
    return;
  }
  if (msg.type === "shutdown") {
    void performShutdown();
  }
}

process.on("uncaughtException", (error) => {
  postToHost({ type: "worker-error", error: serializeError(error) });
});

process.on("unhandledRejection", (reason) => {
  postToHost({ type: "worker-error", error: serializeError(reason) });
});

if (parentPort) {
  parentPort.on("message", (event) => handleHostMessage(event.data));
} else {
  process.on("message", (message) => handleHostMessage(message));
  process.on("disconnect", () => {
    void performShutdown();
  });
}

postToHost({ type: "ready", pid: process.pid });
emitSnapshot();
