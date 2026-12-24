import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { HttpsProxyAgent } from "https-proxy-agent";
import { resolveDefaultExtractWriteCapBps, sharedDiskWritePacer } from "./disk-write-pacer";
import { setDownloadWorkerDiskPacing, type WorkerDownloadHandle, type WorkerDownloadHeaders, type WorkerStreamOptions, type WorkerStreamProgress } from "./download-worker-host";
import {
  getActiveDiskExtractionCount,
  getProcessingBudget,
  onDiskExtractionCountChange,
  onProcessingBudgetChange,
  registerExternalDownloadWritesProvider,
  setExplicitDiskExtractionCount,
  setProcessingBudget,
  withProcessingBudget
} from "./processing-budget";
import {
  downloadWithProxySegments,
  getProxyConnectionPoolStats,
  getProxyTlsSessionCacheStats,
  getProxyTransferSnapshot,
  getProxyWriteBufferPoolStats,
  registerProxyTransferSnapshotProvider,
  resetProxyTransferStats,
  selectFixedProxy,
  setProxyCoordinatorConnectionLimit,
  type ProxyEndpoint,
  type ProxyRepresentationSizes,
  type ProxySegmentValidationRetry,
  type ProxySegmentedDownloadOptions,
  type ProxySegmentedDownloadResult,
  type ProxyTransferSnapshot
} from "./proxy-segmented-download";
import { markFileSparse } from "./sparse-file";

export type ProxyWorkerMode = "utility-process" | "child-process" | "inline";
export type ProxyWorkerPidHook = (pid: number) => void;

export interface ProxyWorkerDiskPacingConfig {
  activeExtractions: number;
  maxWriteBps?: number;
}

export interface ProxyWorkerDiskPacingState {
  activeExtractions: number;
  maxWriteBps: number;
  downloadWritesLimit: number;
}

export interface ProxyWorkerConfiguration {
  totalConnectionLimit?: number;
  downloadWrites?: number;
  speedLimitBps?: number;
  paused?: boolean;
  progressIntervalMs?: number;
  diskPacing?: ProxyWorkerDiskPacingConfig;
  onWorkerPid?: ProxyWorkerPidHook;
}

export interface ProxySegmentedWorkerDownloadOptions extends ProxySegmentedDownloadOptions {
  speedLimitBps?: number;
  paused?: boolean;
  progressIntervalMs?: number;
  onWorkerPid?: ProxyWorkerPidHook;
}

export interface ProxySingleOpenOptions {
  url: string;
  headers: Record<string, string>;
  proxyListPath?: string;
  proxyIndex?: number;
  proxyUrl?: string;
  proxyAuthorization?: string;
  downloadId?: string;
  skipTlsVerify?: boolean;
  connectTimeoutMs: number;
  signal?: AbortSignal;
  onWorkerPid?: ProxyWorkerPidHook;
}

export interface ProxySingleDownloadOptions extends ProxySingleOpenOptions, WorkerStreamOptions {}

export interface ProxySingleDownloadResult {
  status: number;
  ok: boolean;
  statusText: string;
  headers: Record<string, string>;
  finalUrl: string;
  errorText: string;
  written: number;
  finalDeltaBytes: number;
}

export interface ProxyWorkerTransferSnapshot extends ProxyTransferSnapshot {
  workerActive: boolean;
  workerMode: ProxyWorkerMode;
  workerPid: number | null;
  activeSegmentedDownloads: number;
  activeSingleDownloads: number;
  downloadWrites: { active: number; waiting: number; limit: number };
  diskPacing: { activeExtractions: number; maxWriteBps: number };
  writeBufferPool: { pooled: number; allocated: number; reused: number; inUse: number };
  tlsSessionCache: { size: number; hits: number; stores: number };
  connectionPool: { entries: number; destroyedAgents: number };
  updatedAt: number;
}

interface WorkerSnapshotPayload extends ProxyTransferSnapshot {
  workerPid: number;
  activeSegmentedDownloads: number;
  activeSingleDownloads: number;
  downloadWrites: { active: number; waiting: number; limit: number };
  diskPacing?: { activeExtractions: number; maxWriteBps: number };
  writeBufferPool: { pooled: number; allocated: number; reused: number; inUse: number };
  tlsSessionCache: { size: number; hits: number; stores: number };
  connectionPool: { entries: number; destroyedAgents: number };
  updatedAt: number;
}

interface SerializedErrorPayload {
  message?: string;
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
}

interface WorkerOutboundMessage {
  type: string;
  id?: number;
  pid?: number;
  snapshot?: WorkerSnapshotPayload;
  hasProgress?: boolean;
  deltaBytes?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  trafficBytes?: number;
  active?: boolean;
  waiting?: boolean;
  event?: ProxySegmentValidationRetry;
  sizes?: ProxyRepresentationSizes;
  result?: ProxySegmentedDownloadResult;
  error?: SerializedErrorPayload;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  finalUrl?: string;
  errorText?: string;
  message?: string;
  code?: string;
  isHtmlBody?: boolean;
  written?: number;
  diskWritten?: number;
  finalDeltaBytes?: number;
  speedBps?: number;
  diskBusy?: boolean;
  waitingForData?: boolean;
  idleForMs?: number;
}

interface UtilityProcessLike {
  pid?: number;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "spawn", listener: () => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  on(event: "error", listener: (type: string, location: string, report: string) => void): unknown;
}

interface WorkerProcessInstance {
  mode: "utility-process" | "child-process";
  pid: number | null;
  notifiedPid: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  send(message: Record<string, unknown>): void;
  kill(): void;
  setActiveRef(hasActiveWork: boolean): void;
}

interface PendingSegmentedSession {
  id: number;
  worker: WorkerProcessInstance;
  resolve: (result: ProxySegmentedDownloadResult) => void;
  reject: (error: Error) => void;
  options: ProxySegmentedWorkerDownloadOptions;
  cancelling: boolean;
  cancelFallbackTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface PendingSingleSession {
  id: number;
  worker: WorkerProcessInstance;
  resolveConnect?: (result: { status: number; statusText: string; headers: Record<string, string>; finalUrl: string; errorText: string }) => void;
  rejectConnect?: (err: Error) => void;
  resolveStream?: (result: { written: number; finalDeltaBytes: number }) => void;
  rejectStream?: (err: Error & { isHtmlBody?: boolean; code?: string; written?: number; finalDeltaBytes?: number }) => void;
  onProgress?: (progress: WorkerStreamProgress) => void;
  cancelling: boolean;
  cancelReason?: string;
  cancelFallbackTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

const CANCEL_FALLBACK_TIMEOUT_MS = 5_000;
const SHUTDOWN_GRACE_TIMEOUT_MS = 3_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 200;
const MAX_INLINE_REDIRECTS = 10;
const MAX_INLINE_ERROR_BODY_BYTES = 8192;
const SPARSE_PREALLOC_THRESHOLD_BYTES = 16 * 1024 * 1024;
const HTML_DOWNLOAD_PREFIX_RE = /^\s*(?:<script\b[\s\S]{0,256}<\/script>\s*)*(?:<!doctype\s+html\b|<html\b)/i;

let activeWorker: WorkerProcessInstance | null = null;
let cachedWorkerSnapshot: WorkerSnapshotPayload | null = null;
let nextRequestId = 0;
const pendingSegmented = new Map<number, PendingSegmentedSession>();
const pendingSingle = new Map<number, PendingSingleSession>();
const pidHooks = new Set<ProxyWorkerPidHook>();
const perDownloadSpeedLimits = new Map<string, number>();
const perDownloadPaused = new Map<string, boolean>();
let configuredTotalConnectionLimit: number | undefined;
let configuredProgressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS;
let globalSpeedLimitBps = 0;
let globalPaused = false;
let configuredDiskPacingMaxWriteBps: number | undefined;
let inlinePauseWaiters = new Set<() => void>();
let inlineNextAvailableMs = 0;
let inlineRateWakeups = new Set<() => void>();

function resolveEffectiveDiskWriteCapBps(activeExtractions: number): number {
  if (activeExtractions <= 0) return 0;
  if (configuredDiskPacingMaxWriteBps !== undefined) {
    return configuredDiskPacingMaxWriteBps;
  }
  return resolveDefaultExtractWriteCapBps();
}

function syncDiskPacingState(): ProxyWorkerDiskPacingState {
  const activeExtractions = getActiveDiskExtractionCount();
  const maxWriteBps = resolveEffectiveDiskWriteCapBps(activeExtractions);
  const downloadWritesLimit = getProcessingBudget().downloadWrites.limit;
  sharedDiskWritePacer.setLimitBps(maxWriteBps);
  setDownloadWorkerDiskPacing({ activeExtractions, maxWriteBps });
  if (activeWorker && !activeWorker.exited) {
    activeWorker.send({
      type: "set-disk-pacing",
      activeExtractions,
      maxWriteBps,
      downloadWrites: downloadWritesLimit
    });
  }
  return { activeExtractions, maxWriteBps, downloadWritesLimit };
}

export function setProxyWorkerDiskPacing(config: ProxyWorkerDiskPacingConfig): ProxyWorkerDiskPacingState {
  const normalizedActive = Number.isFinite(config.activeExtractions) && config.activeExtractions > 0
    ? Math.floor(config.activeExtractions)
    : 0;
  if (config.maxWriteBps !== undefined) {
    configuredDiskPacingMaxWriteBps = Number.isFinite(config.maxWriteBps) && config.maxWriteBps > 0
      ? Math.floor(config.maxWriteBps)
      : 0;
  } else if (normalizedActive === 0) {
    configuredDiskPacingMaxWriteBps = undefined;
  }
  setExplicitDiskExtractionCount(normalizedActive);
  return syncDiskPacingState();
}

export function getProxyWorkerDiskPacingState(): ProxyWorkerDiskPacingState {
  const activeExtractions = getActiveDiskExtractionCount();
  return {
    activeExtractions,
    maxWriteBps: resolveEffectiveDiskWriteCapBps(activeExtractions),
    downloadWritesLimit: getProcessingBudget().downloadWrites.limit
  };
}

registerProxyTransferSnapshotProvider(() => {
  if (!cachedWorkerSnapshot || !proxyDownloadWorkerEnabled()) return null;
  return {
    configuredConnections: cachedWorkerSnapshot.configuredConnections,
    effectiveConnections: cachedWorkerSnapshot.effectiveConnections,
    activeConnections: cachedWorkerSnapshot.activeConnections,
    waitingConnections: cachedWorkerSnapshot.waitingConnections,
    downloadGroups: cachedWorkerSnapshot.downloadGroups,
    cooldownWakeAt: cachedWorkerSnapshot.cooldownWakeAt,
    throttledAt: cachedWorkerSnapshot.throttledAt,
    originLimits: cachedWorkerSnapshot.originLimits.map((entry) => ({ ...entry })),
    coolingProxies: cachedWorkerSnapshot.coolingProxies,
    measuredProxies: cachedWorkerSnapshot.measuredProxies,
    leaseSuccesses: cachedWorkerSnapshot.leaseSuccesses,
    leaseFailures: cachedWorkerSnapshot.leaseFailures,
    failureReasons: { ...cachedWorkerSnapshot.failureReasons },
    originResponses: { ...cachedWorkerSnapshot.originResponses },
    readback: { ...cachedWorkerSnapshot.readback },
    sparseAllocations: { ...cachedWorkerSnapshot.sparseAllocations },
    representationChanges: cachedWorkerSnapshot.representationChanges.map((entry) => ({ ...entry }))
  };
});

registerExternalDownloadWritesProvider(() => {
  if (!activeWorker || activeWorker.exited || !cachedWorkerSnapshot || !proxyDownloadWorkerEnabled()) {
    return null;
  }
  return {
    active: cachedWorkerSnapshot.downloadWrites.active,
    waiting: cachedWorkerSnapshot.downloadWrites.waiting
  };
});

onProcessingBudgetChange((limits) => {
  if (activeWorker && !activeWorker.exited) {
    activeWorker.send({ type: "configure", downloadWrites: limits.downloadWrites });
  }
});

onDiskExtractionCountChange(() => {
  syncDiskPacingState();
});

export function proxyDownloadWorkerEnabled(): boolean {
  return process.env.MDD_PROXY_WORKER !== "inline";
}

export function getProxyDownloadWorkerPid(): number | null {
  return activeWorker && !activeWorker.exited ? activeWorker.pid : null;
}

export function registerProxyWorkerPidHook(hook: ProxyWorkerPidHook): () => void {
  pidHooks.add(hook);
  const currentPid = getProxyDownloadWorkerPid();
  if (currentPid !== null) {
    try { hook(currentPid); } catch {}
  }
  return () => {
    pidHooks.delete(hook);
  };
}

function notifyPidHooks(pid: number, extraHook?: ProxyWorkerPidHook): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  for (const hook of [...pidHooks]) {
    try { hook(pid); } catch {}
  }
  if (extraHook && !pidHooks.has(extraHook)) {
    try { extraHook(pid); } catch {}
  }
}

function restoreSerializedError(payload?: SerializedErrorPayload, fallback = "Proxy-Download fehlgeschlagen"): Error {
  const err = new Error(payload?.message || fallback) as NodeJS.ErrnoException;
  if (payload?.code) err.code = payload.code;
  if (typeof payload?.errno === "number") err.errno = payload.errno;
  if (payload?.syscall) err.syscall = payload.syscall;
  if (payload?.path) err.path = payload.path;
  return err;
}

function getElectronUtilityProcess(): { fork(modulePath: string, args?: string[], options?: Record<string, unknown>): UtilityProcessLike } | null {
  if (process.env.MDD_PROXY_WORKER === "fork") return null;
  const runtime = process as NodeJS.Process & { type?: string };
  if (!process.versions.electron || runtime.type !== "browser") return null;
  try {
    const electronMod = require("electron") as {
      utilityProcess?: { fork(modulePath: string, args?: string[], options?: Record<string, unknown>): UtilityProcessLike };
      app?: { isReady?: () => boolean };
    };
    if (electronMod && typeof electronMod === "object" && electronMod.utilityProcess && typeof electronMod.utilityProcess.fork === "function") {
      if (electronMod.app && typeof electronMod.app.isReady === "function" && !electronMod.app.isReady()) {
        return null;
      }
      return electronMod.utilityProcess;
    }
  } catch {
  }
  return null;
}

function resolveWorkerLaunch(): { scriptPath: string; execArgv: string[] } {
  const explicitScript = String(process.env.MDD_PROXY_WORKER_SCRIPT || "").trim();
  if (explicitScript) {
    const resolved = path.resolve(explicitScript);
    if (resolved.endsWith(".ts")) {
      return { scriptPath: resolved, execArgv: resolveTsxExecArgv() };
    }
    return { scriptPath: resolved, execArgv: [] };
  }

  const isSourceTree = path.basename(path.dirname(__dirname)) === "src";
  if (!isSourceTree) {
    const siblingJs = path.join(__dirname, "proxy-download-worker.js");
    return { scriptPath: siblingJs, execArgv: [] };
  }

  const tsWorker = path.join(__dirname, "proxy-download-worker.ts");
  const tsxExecArgv = resolveTsxExecArgv();
  if (fs.existsSync(tsWorker) && tsxExecArgv.length > 0) {
    return { scriptPath: tsWorker, execArgv: tsxExecArgv };
  }

  const builtWorker = path.resolve(__dirname, "../../build/main/main/proxy-download-worker.js");
  return { scriptPath: builtWorker, execArgv: [] };
}

function resolveTsxExecArgv(): string[] {
  const repoRoot = path.resolve(__dirname, "../..");
  const preflight = path.join(repoRoot, "node_modules", "tsx", "dist", "preflight.cjs");
  const loader = path.join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs");
  if (fs.existsSync(preflight) && fs.existsSync(loader)) {
    return ["--require", preflight, "--import", pathToFileURL(loader).href];
  }
  return [];
}

function updateWorkerRefState(): void {
  if (!activeWorker || activeWorker.exited) return;
  activeWorker.setActiveRef(pendingSegmented.size + pendingSingle.size > 0);
}

function finishSegmentedSession(id: number): PendingSegmentedSession | null {
  const session = pendingSegmented.get(id);
  if (!session) return null;
  pendingSegmented.delete(id);
  session.closed = true;
  if (session.cancelFallbackTimer) {
    clearTimeout(session.cancelFallbackTimer);
    session.cancelFallbackTimer = undefined;
  }
  updateWorkerRefState();
  return session;
}

function finishSingleSession(id: number): PendingSingleSession | null {
  const session = pendingSingle.get(id);
  if (!session) return null;
  pendingSingle.delete(id);
  session.closed = true;
  if (session.cancelFallbackTimer) {
    clearTimeout(session.cancelFallbackTimer);
    session.cancelFallbackTimer = undefined;
  }
  updateWorkerRefState();
  return session;
}

function failWorkerInstance(instance: WorkerProcessInstance, reason: string, code = "EPROXYWORKER"): void {
  instance.exited = true;
  if (activeWorker === instance) {
    activeWorker = null;
  }
  if (cachedWorkerSnapshot) {
    cachedWorkerSnapshot = {
      ...cachedWorkerSnapshot,
      activeConnections: 0,
      waitingConnections: 0,
      downloadGroups: 0,
      activeSegmentedDownloads: 0,
      activeSingleDownloads: 0,
      downloadWrites: {
        ...cachedWorkerSnapshot.downloadWrites,
        active: 0,
        waiting: 0
      },
      updatedAt: Date.now()
    };
  }
  const error = Object.assign(new Error(reason), { code });
  for (const [id, session] of [...pendingSegmented.entries()]) {
    if (session.worker !== instance) continue;
    finishSegmentedSession(id);
    session.reject(error);
  }
  for (const [id, session] of [...pendingSingle.entries()]) {
    if (session.worker !== instance) continue;
    finishSingleSession(id);
    session.rejectConnect?.(error);
    session.rejectStream?.(error);
  }
}

function handleWorkerMessage(instance: WorkerProcessInstance, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const msg = raw as WorkerOutboundMessage;

  if (msg.type === "ready") {
    if (typeof msg.pid === "number" && msg.pid > 0) {
      instance.pid = msg.pid;
      if (!instance.notifiedPid) {
        instance.notifiedPid = true;
        notifyPidHooks(msg.pid);
      }
    }
    return;
  }

  if (msg.type === "snapshot" && msg.snapshot) {
    if (activeWorker === instance) {
      cachedWorkerSnapshot = msg.snapshot;
    }
    return;
  }

  if (msg.type === "seg-progress" && typeof msg.id === "number") {
    const session = pendingSegmented.get(msg.id);
    if (!session || session.closed) return;
    if (typeof msg.trafficBytes === "number" && msg.trafficBytes > 0) {
      try { session.options.onTrafficBytes?.(msg.trafficBytes); } catch {}
    }
    if (msg.hasProgress) {
      try {
        session.options.onProgress?.(
          Number(msg.deltaBytes || 0),
          Number(msg.downloadedBytes || 0),
          Number(msg.totalBytes || 0)
        );
      } catch {}
    }
    return;
  }

  if (msg.type === "seg-disk-activity" && typeof msg.id === "number") {
    const session = pendingSegmented.get(msg.id);
    if (session && !session.closed) {
      try { session.options.onDiskActivity?.(Boolean(msg.active)); } catch {}
    }
    return;
  }

  if (msg.type === "seg-origin-backoff" && typeof msg.id === "number") {
    const session = pendingSegmented.get(msg.id);
    if (session && !session.closed) {
      try { session.options.onWaitingOnOriginBackoff?.(Boolean(msg.waiting)); } catch {}
    }
    return;
  }

  if (msg.type === "seg-validation-retry" && typeof msg.id === "number" && msg.event) {
    const session = pendingSegmented.get(msg.id);
    if (session && !session.closed) {
      try { session.options.onValidationRetry?.(msg.event); } catch {}
    }
    return;
  }

  if (msg.type === "seg-representation-retry" && typeof msg.id === "number") {
    const session = pendingSegmented.get(msg.id);
    if (session && !session.closed) {
      try { session.options.onRepresentationRetry?.(msg.sizes); } catch {}
    }
    return;
  }

  if (msg.type === "seg-done" && typeof msg.id === "number") {
    const session = finishSegmentedSession(msg.id);
    if (!session) return;
    if (session.cancelling) {
      session.reject(new Error("aborted:proxy_download"));
      return;
    }
    if (msg.result) {
      session.resolve(msg.result);
    } else {
      session.reject(new Error("Proxy-Download-Ergebnis fehlt"));
    }
    return;
  }

  if (msg.type === "seg-cancelled" && typeof msg.id === "number") {
    const session = finishSegmentedSession(msg.id);
    if (!session) return;
    session.reject(new Error("aborted:proxy_download"));
    return;
  }

  if (msg.type === "seg-error" && typeof msg.id === "number") {
    const session = finishSegmentedSession(msg.id);
    if (!session) return;
    if (session.cancelling) {
      session.reject(new Error("aborted:proxy_download"));
      return;
    }
    session.reject(restoreSerializedError(msg.error));
    return;
  }

  if (typeof msg.id !== "number") return;
  const single = pendingSingle.get(msg.id);
  if (!single) return;

  if (msg.type === "single-headers") {
    const resolve = single.resolveConnect;
    single.resolveConnect = undefined;
    single.rejectConnect = undefined;
    const status = Number(msg.status || 0);
    if (status < 200 || status >= 300) {
      finishSingleSession(msg.id);
    }
    resolve?.({
      status,
      statusText: msg.statusText || "",
      headers: msg.headers || {},
      finalUrl: msg.finalUrl || "",
      errorText: msg.errorText || ""
    });
    return;
  }

  if (msg.type === "single-connect-error") {
    const reject = single.rejectConnect;
    finishSingleSession(msg.id);
    reject?.(Object.assign(new Error(msg.message || "Verbindungsfehler"), { code: msg.code || "" }));
    return;
  }

  if (msg.type === "single-progress") {
    single.onProgress?.({
      written: Number(msg.written || 0),
      diskWritten: Number(msg.diskWritten ?? msg.written ?? 0),
      deltaBytes: Number(msg.deltaBytes || 0),
      speedBps: Number(msg.speedBps || 0),
      diskBusy: Boolean(msg.diskBusy),
      waitingForData: Boolean(msg.waitingForData),
      idleForMs: Number(msg.idleForMs || 0)
    });
    return;
  }

  if (msg.type === "single-done") {
    const resolve = single.resolveStream;
    const reject = single.rejectStream;
    const wasCancelling = single.cancelling;
    const cancelReason = single.cancelReason || "aborted";
    finishSingleSession(msg.id);
    if (wasCancelling) {
      reject?.(Object.assign(
        new Error(cancelReason.startsWith("aborted:") ? cancelReason : `aborted:${cancelReason}`),
        {
          code: "ABORT_ERR",
          written: Number(msg.written || 0),
          finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
        }
      ));
      return;
    }
    resolve?.({
      written: Number(msg.written || 0),
      finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
    });
    return;
  }

  if (msg.type === "single-cancelled") {
    const rejectConnect = single.rejectConnect;
    const rejectStream = single.rejectStream;
    const reason = single.cancelReason || "aborted";
    finishSingleSession(msg.id);
    const err = Object.assign(
      new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`),
      {
        code: "ABORT_ERR",
        written: Number(msg.written || 0),
        finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
      }
    );
    rejectConnect?.(err);
    rejectStream?.(err);
    return;
  }

  if (msg.type === "single-error") {
    const reject = single.rejectStream;
    const wasCancelling = single.cancelling;
    const cancelReason = single.cancelReason || "aborted";
    finishSingleSession(msg.id);
    const err = wasCancelling
      ? Object.assign(
        new Error(cancelReason.startsWith("aborted:") ? cancelReason : `aborted:${cancelReason}`),
        {
          code: "ABORT_ERR",
          isHtmlBody: Boolean(msg.isHtmlBody),
          written: Number(msg.written || 0),
          finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
        }
      )
      : Object.assign(new Error(msg.message || "Download fehlgeschlagen"), {
        code: msg.code || "",
        isHtmlBody: Boolean(msg.isHtmlBody),
        written: Number(msg.written || 0),
        finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
      });
    reject?.(err);
  }
}

function replayWorkerConfiguration(instance: WorkerProcessInstance): void {
  const diskPacing = getProxyWorkerDiskPacingState();
  instance.send({
    type: "configure",
    totalConnectionLimit: configuredTotalConnectionLimit,
    downloadWrites: diskPacing.downloadWritesLimit,
    speedLimitBps: globalSpeedLimitBps,
    paused: globalPaused,
    activeExtractions: diskPacing.activeExtractions,
    maxWriteBps: diskPacing.maxWriteBps
  });
  for (const [downloadId, bps] of perDownloadSpeedLimits) {
    instance.send({ type: "set-speed-limit", bytesPerSecond: bps, downloadId });
  }
  for (const [downloadId, paused] of perDownloadPaused) {
    instance.send({ type: "set-paused", paused, downloadId });
  }
}

function ensureWorker(onWorkerPid?: ProxyWorkerPidHook): WorkerProcessInstance {
  if (activeWorker && !activeWorker.exited) {
    if (onWorkerPid && activeWorker.pid !== null) {
      try { onWorkerPid(activeWorker.pid); } catch {}
    }
    return activeWorker;
  }

  const { scriptPath, execArgv } = resolveWorkerLaunch();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || "16",
    MDD_PROCESS_HOST: "inline",
    MDD_PROXY_WORKER_PROCESS: "1"
  };

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
  const electronUtility = getElectronUtilityProcess();
  let instance: WorkerProcessInstance;

  if (electronUtility) {
    const child = electronUtility.fork(scriptPath, [], {
      serviceName: "MDD Proxy Download Worker",
      stdio: "pipe",
      env: childEnv
    });
    child.stdout?.resume();
    child.stderr?.resume();
    instance = {
      mode: "utility-process",
      pid: typeof child.pid === "number" && child.pid > 0 ? child.pid : null,
      notifiedPid: false,
      exited: false,
      exitPromise,
      send: (message) => {
        if (!instance.exited) {
          try { child.postMessage(message); } catch {}
        }
      },
      kill: () => {
        try { child.kill(); } catch {}
      },
      setActiveRef: () => {}
    };
    const recordPid = (): void => {
      if (typeof child.pid === "number" && child.pid > 0) {
        instance.pid = child.pid;
        if (!instance.notifiedPid) {
          instance.notifiedPid = true;
          notifyPidHooks(child.pid, onWorkerPid);
        }
      }
    };
    child.on("spawn", recordPid);
    child.on("message", (msg) => handleWorkerMessage(instance, msg));
    child.on("error", (type, location) => {
      failWorkerInstance(instance, `Proxy-Download-Worker Fehler (${type}: ${location})`);
    });
    child.on("exit", (code) => {
      resolveExit();
      if (!instance.exited) {
        failWorkerInstance(instance, `Proxy-Download-Worker beendet (${code})`);
      }
    });
    recordPid();
  } else {
    const child: ChildProcess = fork(scriptPath, [], {
      execArgv,
      env: childEnv,
      silent: true
    });
    child.stdout?.resume();
    child.stderr?.resume();
    instance = {
      mode: "child-process",
      pid: typeof child.pid === "number" && child.pid > 0 ? child.pid : null,
      notifiedPid: false,
      exited: false,
      exitPromise,
      send: (message) => {
        if (!instance.exited && child.connected) {
          try { child.send(message); } catch {}
        }
      },
      kill: () => {
        try { child.kill(); } catch {}
      },
      setActiveRef: (hasActiveWork) => {
        if (hasActiveWork) {
          child.ref();
        } else {
          child.unref();
        }
      }
    };
    const recordPid = (): void => {
      if (typeof child.pid === "number" && child.pid > 0) {
        instance.pid = child.pid;
        if (!instance.notifiedPid) {
          instance.notifiedPid = true;
          notifyPidHooks(child.pid, onWorkerPid);
        }
      }
    };
    child.on("spawn", recordPid);
    child.on("message", (msg) => handleWorkerMessage(instance, msg));
    child.on("error", (err) => {
      resolveExit();
      failWorkerInstance(instance, err.message || "Proxy-Download-Worker Fehler");
    });
    child.on("exit", (code, signal) => {
      resolveExit();
      if (!instance.exited) {
        failWorkerInstance(instance, `Proxy-Download-Worker beendet (${code ?? signal ?? "exit"})`);
      }
    });
    recordPid();
    child.unref();
  }

  activeWorker = instance;
  replayWorkerConfiguration(instance);
  return instance;
}

export function configureProxyWorker(config: ProxyWorkerConfiguration): void {
  if (config.onWorkerPid) {
    registerProxyWorkerPidHook(config.onWorkerPid);
  }
  if (typeof config.totalConnectionLimit === "number" && Number.isFinite(config.totalConnectionLimit)) {
    configuredTotalConnectionLimit = config.totalConnectionLimit;
    setProxyCoordinatorConnectionLimit(config.totalConnectionLimit);
  }
  if (typeof config.downloadWrites === "number" && Number.isInteger(config.downloadWrites)) {
    setProcessingBudget({ downloadWrites: config.downloadWrites });
  }
  if (typeof config.speedLimitBps === "number") {
    setProxyWorkerSpeedLimit(config.speedLimitBps);
  }
  if (typeof config.paused === "boolean") {
    setProxyWorkerDownloadPaused(config.paused);
  }
  if (typeof config.progressIntervalMs === "number" && Number.isFinite(config.progressIntervalMs) && config.progressIntervalMs > 0) {
    configuredProgressIntervalMs = Math.max(100, Math.min(500, Math.floor(config.progressIntervalMs)));
  }
  if (config.diskPacing) {
    setProxyWorkerDiskPacing(config.diskPacing);
  }
  if (activeWorker && !activeWorker.exited) {
    const diskPacing = getProxyWorkerDiskPacingState();
    activeWorker.send({
      type: "configure",
      totalConnectionLimit: configuredTotalConnectionLimit,
      downloadWrites: diskPacing.downloadWritesLimit,
      speedLimitBps: globalSpeedLimitBps,
      paused: globalPaused,
      activeExtractions: diskPacing.activeExtractions,
      maxWriteBps: diskPacing.maxWriteBps
    });
  }
}

export function setProxyWorkerSpeedLimit(bytesPerSecond: number, downloadId?: string): void {
  const normalized = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? Math.floor(bytesPerSecond) : 0;
  if (downloadId) {
    if (normalized > 0) perDownloadSpeedLimits.set(downloadId, normalized);
    else perDownloadSpeedLimits.delete(downloadId);
  } else {
    globalSpeedLimitBps = normalized;
    inlineNextAvailableMs = 0;
    for (const wake of [...inlineRateWakeups]) wake();
  }
  if (activeWorker && !activeWorker.exited) {
    activeWorker.send({
      type: "set-speed-limit",
      bytesPerSecond: normalized,
      ...(downloadId ? { downloadId } : {})
    });
  }
}

export function setProxyWorkerDownloadPaused(paused: boolean, downloadId?: string): void {
  const next = Boolean(paused);
  if (downloadId) {
    if (next) perDownloadPaused.set(downloadId, true);
    else perDownloadPaused.delete(downloadId);
  } else {
    globalPaused = next;
  }
  if (!next) {
    for (const wake of [...inlinePauseWaiters]) wake();
    inlinePauseWaiters.clear();
  }
  if (activeWorker && !activeWorker.exited) {
    activeWorker.send({
      type: "set-paused",
      paused: next,
      ...(downloadId ? { downloadId } : {})
    });
  }
}

export function resetProxyWorkerStats(): void {
  resetProxyTransferStats();
  if (cachedWorkerSnapshot) {
    cachedWorkerSnapshot = {
      ...cachedWorkerSnapshot,
      leaseSuccesses: 0,
      leaseFailures: 0,
      failureReasons: {},
      originResponses: {},
      sparseAllocations: { ok: 0, failed: 0 },
      representationChanges: [],
      updatedAt: Date.now()
    };
  }
  if (activeWorker && !activeWorker.exited) {
    activeWorker.send({ type: "reset-stats" });
  }
}

export function getProxyWorkerTransferSnapshot(): ProxyWorkerTransferSnapshot {
  const running = Boolean(activeWorker && !activeWorker.exited);
  const hostDiskPacing = getProxyWorkerDiskPacingState();
  if (cachedWorkerSnapshot && proxyDownloadWorkerEnabled()) {
    return {
      ...cachedWorkerSnapshot,
      originLimits: cachedWorkerSnapshot.originLimits.map((entry) => ({ ...entry })),
      failureReasons: { ...cachedWorkerSnapshot.failureReasons },
      originResponses: { ...cachedWorkerSnapshot.originResponses },
      readback: { ...cachedWorkerSnapshot.readback },
      sparseAllocations: { ...cachedWorkerSnapshot.sparseAllocations },
      representationChanges: cachedWorkerSnapshot.representationChanges.map((entry) => ({ ...entry })),
      downloadWrites: { ...cachedWorkerSnapshot.downloadWrites },
      diskPacing: cachedWorkerSnapshot.diskPacing
        ? { ...cachedWorkerSnapshot.diskPacing }
        : { activeExtractions: hostDiskPacing.activeExtractions, maxWriteBps: hostDiskPacing.maxWriteBps },
      writeBufferPool: { ...cachedWorkerSnapshot.writeBufferPool },
      tlsSessionCache: { ...cachedWorkerSnapshot.tlsSessionCache },
      connectionPool: { ...cachedWorkerSnapshot.connectionPool },
      workerActive: running,
      workerMode: running && activeWorker ? activeWorker.mode : "child-process",
      workerPid: running && activeWorker ? activeWorker.pid : null
    };
  }
  const local = getProxyTransferSnapshot();
  return {
    ...local,
    workerActive: false,
    workerMode: proxyDownloadWorkerEnabled() ? "child-process" : "inline",
    workerPid: null,
    activeSegmentedDownloads: 0,
    activeSingleDownloads: 0,
    downloadWrites: getProcessingBudget().downloadWrites,
    diskPacing: { activeExtractions: hostDiskPacing.activeExtractions, maxWriteBps: hostDiskPacing.maxWriteBps },
    writeBufferPool: getProxyWriteBufferPoolStats(),
    tlsSessionCache: getProxyTlsSessionCacheStats(),
    connectionPool: getProxyConnectionPoolStats(),
    updatedAt: Date.now()
  };
}

export async function shutdownProxyDownloadWorker(): Promise<void> {
  const worker = activeWorker;
  activeWorker = null;
  if (!worker || worker.exited) {
    return;
  }
  worker.send({ type: "shutdown" });
  await Promise.race([
    worker.exitPromise,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, SHUTDOWN_GRACE_TIMEOUT_MS);
      timer.unref?.();
    })
  ]);
  if (!worker.exited) {
    worker.kill();
    await Promise.race([
      worker.exitPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        timer.unref?.();
      })
    ]);
  }
  failWorkerInstance(worker, "aborted:shutdown", "ABORT_ERR");
}

async function waitInlinePaused(downloadId: string, signal: AbortSignal): Promise<void> {
  while (globalPaused || Boolean(perDownloadPaused.get(downloadId))) {
    if (signal.aborted) throw new Error("aborted:proxy_download");
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted:proxy_download"));
        return;
      }
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        inlinePauseWaiters.delete(onResume);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => finish(new Error("aborted:proxy_download"));
      const onResume = (): void => finish();
      signal.addEventListener("abort", onAbort, { once: true });
      inlinePauseWaiters.add(onResume);
    });
  }
}

async function throttleInline(bytes: number, downloadId: string, initialLimitBps: number, signal: AbortSignal): Promise<void> {
  const limits = [globalSpeedLimitBps, perDownloadSpeedLimits.get(downloadId) || 0, initialLimitBps].filter((v) => v > 0);
  if (limits.length === 0 || bytes <= 0) return;
  const rate = Math.min(...limits);
  const now = performance.now();
  inlineNextAvailableMs = Math.max(inlineNextAvailableMs, now) + (bytes * 1000) / rate;
  const remaining = Math.ceil(inlineNextAvailableMs - now);
  if (remaining <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted:proxy_download"));
      return;
    }
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      inlineRateWakeups.delete(onWake);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = (): void => finish(new Error("aborted:proxy_download"));
    const onWake = (): void => finish();
    const timer = setTimeout(() => finish(), remaining);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    inlineRateWakeups.add(onWake);
  });
}

export async function downloadWithProxySegmentsInWorker(
  options: ProxySegmentedWorkerDownloadOptions
): Promise<ProxySegmentedDownloadResult> {
  if (options.signal.aborted) {
    throw new Error("aborted:proxy_download");
  }

  if (!proxyDownloadWorkerEnabled()) {
    const downloadId = String(options.downloadId || options.targetPath);
    const initialLimitBps = Math.max(0, Math.floor(Number(options.speedLimitBps || 0)));
    if (typeof options.paused === "boolean") {
      setProxyWorkerDownloadPaused(options.paused, downloadId);
    }
    try {
      return await downloadWithProxySegments({
        ...options,
        waitWhilePaused: options.waitWhilePaused ?? (() => waitInlinePaused(downloadId, options.signal)),
        isSpeedLimited: options.isSpeedLimited ?? (() => (
          globalSpeedLimitBps > 0 || (perDownloadSpeedLimits.get(downloadId) || 0) > 0 || initialLimitBps > 0
        )),
        throttle: options.throttle ?? ((bytes) => throttleInline(bytes, downloadId, initialLimitBps, options.signal))
      });
    } finally {
      if (typeof options.paused === "boolean") {
        perDownloadPaused.delete(downloadId);
      }
    }
  }

  const worker = ensureWorker(options.onWorkerPid);
  const id = ++nextRequestId;

  return new Promise<ProxySegmentedDownloadResult>((resolve, reject) => {
    const session: PendingSegmentedSession = {
      id,
      worker,
      resolve,
      reject,
      options,
      cancelling: false,
      closed: false
    };
    pendingSegmented.set(id, session);
    updateWorkerRefState();

    const cancelSession = (): void => {
      if (session.closed || session.cancelling) return;
      session.cancelling = true;
      if (worker.exited) {
        finishSegmentedSession(id);
        reject(new Error("aborted:proxy_download"));
        return;
      }
      worker.send({ type: "seg-cancel", id });
      session.cancelFallbackTimer = setTimeout(() => {
        if (session.closed) return;
        finishSegmentedSession(id);
        reject(new Error("aborted:proxy_download"));
      }, CANCEL_FALLBACK_TIMEOUT_MS);
      session.cancelFallbackTimer.unref?.();
    };

    const onAbort = (): void => {
      cancelSession();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const cleanupAndResolve = (result: ProxySegmentedDownloadResult): void => {
      options.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const cleanupAndReject = (error: Error): void => {
      options.signal.removeEventListener("abort", onAbort);
      reject(error);
    };
    session.resolve = cleanupAndResolve;
    session.reject = cleanupAndReject;

    worker.send({
      type: "seg-start",
      id,
      downloadId: options.downloadId,
      directUrl: options.directUrl,
      targetPath: options.targetPath,
      proxyListPath: options.proxyListPath,
      connections: options.connections,
      totalConnectionLimit: options.totalConnectionLimit,
      reservedProxyIndex: options.reservedProxyIndex,
      skipTlsVerify: options.skipTlsVerify,
      minSegmentBytes: options.minSegmentBytes,
      announcedTotalBytes: options.announcedTotalBytes,
      connectTimeoutMs: options.connectTimeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      proxyAttempts: options.proxyAttempts,
      originRetryBaseMs: options.originRetryBaseMs,
      originRetryBudgetMs: options.originRetryBudgetMs,
      originNoProgressBudgetMs: options.originNoProgressBudgetMs,
      verifyDiskReadback: options.verifyDiskReadback,
      slowSegmentGraceMs: options.slowSegmentGraceMs,
      slowSegmentMinBps: options.slowSegmentMinBps,
      slowSegmentMinRemainingBytes: options.slowSegmentMinRemainingBytes,
      tailSplitAfterMs: options.tailSplitAfterMs,
      tailSplitMinRemainingBytes: options.tailSplitMinRemainingBytes,
      tailSplitMinSliceBytes: options.tailSplitMinSliceBytes,
      tailSplitHeadroomBytes: options.tailSplitHeadroomBytes,
      tailSplitAlignBytes: options.tailSplitAlignBytes,
      tailSplitMinEtaMs: options.tailSplitMinEtaMs,
      speedLimitBps: options.speedLimitBps,
      paused: options.paused,
      progressIntervalMs: options.progressIntervalMs ?? configuredProgressIntervalMs
    });
  });
}

function resolveInlineProxy(options: ProxySingleOpenOptions): ProxyEndpoint {
  if (options.proxyUrl) {
    const parsed = new URL(options.proxyUrl);
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    let authorization = options.proxyAuthorization || "";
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
    return { id: 0, url: parsed.toString(), authorization, username, password, hostname: parsed.hostname, port };
  }
  const selected = selectFixedProxy(String(options.proxyListPath || ""), Number(options.proxyIndex || 1));
  if (selected.status !== "ok") {
    throw Object.assign(new Error(`proxy_only_blocked:${selected.status}`), { code: "EPROXYBLOCKED" });
  }
  return selected.proxy;
}

async function openInlineSingleProxyDownload(options: ProxySingleOpenOptions): Promise<WorkerDownloadHandle> {
  const proxy = resolveInlineProxy(options);
  const agent = new HttpsProxyAgent(proxy.url, {
    keepAlive: true,
    keepAliveMsecs: 15_000,
    headers: proxy.authorization ? { "Proxy-Authorization": proxy.authorization } : {}
  });
  let activeRes: http.IncomingMessage | null = null;
  let activeReq: http.ClientRequest | null = null;
  let paused = false;
  let speedLimitBps = 0;
  let cancelled = false;
  let cancelReason = "aborted";
  const closeAbort = new AbortController();

  const connectResult = await new Promise<{ status: number; statusText: string; headers: Record<string, string>; finalUrl: string; errorText: string }>((resolve, reject) => {
    let settled = false;
    const timer = options.connectTimeoutMs > 0
      ? setTimeout(() => {
        if (settled) return;
        settled = true;
        try { activeReq?.destroy(); } catch {}
        agent.destroy();
        reject(Object.assign(new Error("connect_timeout"), { code: "ETIMEDOUT" }));
      }, options.connectTimeoutMs)
      : null;

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { activeReq?.destroy(); } catch {}
      agent.destroy();
      reject(new Error(String(options.signal?.reason || "aborted")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const done = (err: Error | null, res?: { status: number; statusText: string; headers: Record<string, string>; finalUrl: string; errorText: string }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (err) {
        agent.destroy();
        reject(err);
      } else if (res) {
        resolve(res);
      }
    };

    const runRequest = (url: string, reqHeaders: Record<string, string>, redirectsLeft: number): void => {
      const parsed = new URL(url);
      const isHttps = parsed.protocol === "https:";
      const mod = isHttps ? https : http;
      const mergedHeaders: Record<string, string> = { ...reqHeaders };
      if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === "accept-encoding")) {
        mergedHeaders["Accept-Encoding"] = "identity";
      }
      const req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: mergedHeaders,
        agent,
        rejectUnauthorized: isHttps ? !options.skipTlsVerify : undefined
      });
      activeReq = req;
      req.once("error", (err) => done(err));
      req.once("response", (res) => {
        const status = Number(res.statusCode || 0);
        const location = res.headers.location ? String(res.headers.location) : "";
        if ([301, 302, 303, 307, 308].includes(status) && location) {
          res.resume();
          if (redirectsLeft <= 0) {
            done(Object.assign(new Error("Too many redirects"), { code: "ERR_TOO_MANY_REDIRECTS" }));
            return;
          }
          const nextUrl = new URL(location, parsed).toString();
          const nextParsed = new URL(nextUrl);
          const nextHeaders = nextParsed.origin === parsed.origin
            ? reqHeaders
            : Object.fromEntries(Object.entries(reqHeaders).filter(([k]) => !["authorization", "cookie", "proxy-authorization"].includes(k.toLowerCase())));
          runRequest(nextUrl, nextHeaders, redirectsLeft - 1);
          return;
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        }
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          let collected = 0;
          const finishErr = (): void => {
            agent.destroy();
            done(null, { status, statusText: String(res.statusMessage || ""), headers, finalUrl: url, errorText: Buffer.concat(chunks).toString("utf8") });
          };
          res.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const take = Math.min(buf.length, MAX_INLINE_ERROR_BODY_BYTES - collected);
            if (take > 0) {
              chunks.push(buf.subarray(0, take));
              collected += take;
            }
          });
          res.once("end", finishErr);
          res.once("close", finishErr);
          res.once("error", finishErr);
          return;
        }
        res.pause();
        activeRes = res;
        done(null, { status, statusText: String(res.statusMessage || ""), headers, finalUrl: url, errorText: "" });
      });
      req.end();
    };

    runRequest(options.url, options.headers || {}, MAX_INLINE_REDIRECTS);
  });

  const headersWrapper: WorkerDownloadHeaders = {
    get: (name: string) => {
      const value = connectResult.headers[name.toLowerCase()];
      return value === undefined ? null : value;
    }
  };

  return {
    status: connectResult.status,
    ok: connectResult.status >= 200 && connectResult.status < 300,
    statusText: connectResult.statusText,
    headers: headersWrapper,
    finalUrl: connectResult.finalUrl,
    errorText: connectResult.errorText,
    pause: () => {
      paused = true;
      activeRes?.pause();
    },
    resume: () => {
      paused = false;
      activeRes?.resume();
    },
    setSpeedLimit: (bps: number) => {
      speedLimitBps = Math.max(0, Math.floor(bps || 0));
    },
    cancel: (reason = "aborted") => {
      cancelled = true;
      cancelReason = reason;
      closeAbort.abort(reason);
      try { activeRes?.destroy(); } catch {}
      try { activeReq?.destroy(); } catch {}
      agent.destroy();
    },
    streamToFile: async (streamOpts: WorkerStreamOptions) => {
      const res = activeRes;
      if (!res) {
        agent.destroy();
        throw new Error("Download-Session bereits geschlossen");
      }
      speedLimitBps = Number(streamOpts.speedLimitBps || 0);
      await fs.promises.mkdir(path.dirname(streamOpts.targetPath), { recursive: true });
      let fh: fs.promises.FileHandle;
      let preAllocated = false;
      if (streamOpts.writeMode === "a" && streamOpts.existingBytes > 0) {
        fh = await fs.promises.open(streamOpts.targetPath, "r+");
      } else {
        fh = await fs.promises.open(streamOpts.targetPath, "w+");
        if (streamOpts.preAllocateBytes > 0 && process.platform === "win32") {
          try {
            if (streamOpts.preAllocateBytes >= SPARSE_PREALLOC_THRESHOLD_BYTES) {
              await markFileSparse(streamOpts.targetPath);
            }
            await fh.truncate(streamOpts.preAllocateBytes);
            preAllocated = true;
          } catch {}
        }
      }
      let written = streamOpts.writeMode === "a" ? streamOpts.existingBytes : 0;
      let checkedHtml = streamOpts.existingBytes > 0 || streamOpts.expectsHtml;
      let isHtmlBody = false;
      const onStreamAbort = (): void => {
        cancelled = true;
        cancelReason = String(streamOpts.signal?.reason || "aborted");
        closeAbort.abort(cancelReason);
        try { res.destroy(); } catch {}
      };
      streamOpts.signal?.addEventListener("abort", onStreamAbort, { once: true });
      try {
        res.resume();
        for await (const rawChunk of res) {
          if (cancelled || streamOpts.signal?.aborted) {
            throw Object.assign(new Error(cancelReason.startsWith("aborted:") ? cancelReason : `aborted:${cancelReason}`), { code: "ABORT_ERR", written, finalDeltaBytes: 0 });
          }
          let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (!checkedHtml) {
            checkedHtml = true;
            if (HTML_DOWNLOAD_PREFIX_RE.test(buf.subarray(0, Math.min(buf.length, 512)).toString("utf8"))) {
              isHtmlBody = true;
              throw Object.assign(new Error("direct_link_retry_exhausted:unexpected_html_body"), { code: "ERR_HTML_BODY", isHtmlBody: true, written: 0, finalDeltaBytes: 0 });
            }
          }
          if (streamOpts.canFinishEarly && streamOpts.expectedTotal > 0 && written + buf.length > streamOpts.expectedTotal) {
            buf = buf.subarray(0, Math.max(0, streamOpts.expectedTotal - written));
          }
          if (buf.length > 0) {
            const pos = written;
            await withProcessingBudget("downloadWrites", closeAbort.signal, async () => {
              let off = 0;
              while (off < buf.length) {
                const remaining = buf.length - off;
                const paceLimit = sharedDiskWritePacer.getLimitBps();
                const step = paceLimit > 0
                  ? Math.min(remaining, sharedDiskWritePacer.getChunkSizeBytes(remaining))
                  : remaining;
                if (paceLimit > 0) {
                  await sharedDiskWritePacer.consume(step, closeAbort.signal);
                }
                const w = await fh.write(buf, off, step, pos + off);
                if (w.bytesWritten <= 0) throw new Error("proxy_disk_write_zero");
                off += w.bytesWritten;
              }
            });
            written += buf.length;
            streamOpts.onProgress?.({
              written,
              diskWritten: written,
              deltaBytes: buf.length,
              speedBps: 0,
              diskBusy: false,
              waitingForData: false,
              idleForMs: 0
            });
            if (speedLimitBps > 0) {
              await throttleInline(buf.length, options.downloadId || "", speedLimitBps, closeAbort.signal);
            }
            if (paused || globalPaused) {
              await waitInlinePaused(options.downloadId || "", closeAbort.signal);
            }
          }
          if (streamOpts.canFinishEarly && streamOpts.expectedTotal > 0 && written >= streamOpts.expectedTotal) {
            try { res.destroy(); } catch {}
            break;
          }
        }
        if (preAllocated && written < streamOpts.preAllocateBytes) {
          await fh.truncate(written).catch(() => {});
        }
        await fh.close();
        agent.destroy();
        return { written, finalDeltaBytes: 0 };
      } catch (err) {
        if (!isHtmlBody && preAllocated && written < streamOpts.preAllocateBytes) {
          await fh.truncate(written).catch(() => {});
        }
        await fh.close().catch(() => {});
        if (isHtmlBody) {
          await fs.promises.rm(streamOpts.targetPath, { force: true }).catch(() => {});
        }
        agent.destroy();
        throw err;
      } finally {
        streamOpts.signal?.removeEventListener("abort", onStreamAbort);
      }
    }
  };
}

export async function openSingleProxyWorkerDownload(
  options: ProxySingleOpenOptions
): Promise<WorkerDownloadHandle> {
  if (options.signal?.aborted) {
    throw new Error(String(options.signal.reason || "aborted"));
  }
  if (!proxyDownloadWorkerEnabled()) {
    return openInlineSingleProxyDownload(options);
  }

  const worker = ensureWorker(options.onWorkerPid);
  const id = ++nextRequestId;
  const session: PendingSingleSession = {
    id,
    worker,
    cancelling: false,
    closed: false
  };
  pendingSingle.set(id, session);
  updateWorkerRefState();

  const cancelSession = (reason = "aborted"): void => {
    if (session.closed || session.cancelling) return;
    session.cancelling = true;
    session.cancelReason = reason;
    const rejectStream = session.rejectStream;
    if (rejectStream) {
      if (worker.exited) {
        finishSingleSession(id);
        rejectStream(new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`));
        return;
      }
      worker.send({ type: "single-cancel", id, reason });
      session.cancelFallbackTimer = setTimeout(() => {
        if (session.closed) return;
        const reject = session.rejectStream;
        finishSingleSession(id);
        reject?.(new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`));
      }, CANCEL_FALLBACK_TIMEOUT_MS);
      session.cancelFallbackTimer.unref?.();
      return;
    }
    worker.send({ type: "single-cancel", id, reason });
    const rejectConnect = session.rejectConnect;
    finishSingleSession(id);
    rejectConnect?.(new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`));
  };

  const onConnectAbort = (): void => {
    cancelSession(String(options.signal?.reason || "aborted"));
  };
  options.signal?.addEventListener("abort", onConnectAbort, { once: true });

  const headerResult = await new Promise<{ status: number; statusText: string; headers: Record<string, string>; finalUrl: string; errorText: string }>((resolve, reject) => {
    session.resolveConnect = resolve;
    session.rejectConnect = reject;
    worker.send({
      type: "single-connect",
      id,
      downloadId: options.downloadId,
      url: options.url,
      headers: options.headers,
      proxyListPath: options.proxyListPath,
      proxyIndex: options.proxyIndex,
      proxyUrl: options.proxyUrl,
      proxyAuthorization: options.proxyAuthorization,
      skipTlsVerify: Boolean(options.skipTlsVerify),
      connectTimeoutMs: options.connectTimeoutMs
    });
  }).finally(() => {
    options.signal?.removeEventListener("abort", onConnectAbort);
  });

  const headersMap = headerResult.headers;
  const headersWrapper: WorkerDownloadHeaders = {
    get: (name: string) => {
      const value = headersMap[name.toLowerCase()];
      return value === undefined ? null : value;
    }
  };

  return {
    status: headerResult.status,
    ok: headerResult.status >= 200 && headerResult.status < 300,
    statusText: headerResult.statusText,
    headers: headersWrapper,
    finalUrl: headerResult.finalUrl,
    errorText: headerResult.errorText,
    streamToFile: (streamOpts: WorkerStreamOptions) => {
      if (session.closed) {
        return Promise.reject(new Error("Download-Session bereits geschlossen"));
      }
      if (streamOpts.signal?.aborted) {
        cancelSession(String(streamOpts.signal.reason || "aborted"));
        return Promise.reject(new Error(String(streamOpts.signal.reason || "aborted")));
      }
      session.onProgress = streamOpts.onProgress;
      const onStreamAbort = (): void => {
        cancelSession(String(streamOpts.signal?.reason || "aborted"));
      };
      streamOpts.signal?.addEventListener("abort", onStreamAbort, { once: true });
      return new Promise<{ written: number; finalDeltaBytes: number }>((resolve, reject) => {
        session.resolveStream = resolve;
        session.rejectStream = reject;
        worker.send({
          type: "single-stream",
          id,
          targetPath: streamOpts.targetPath,
          writeMode: streamOpts.writeMode,
          preAllocateBytes: streamOpts.preAllocateBytes,
          existingBytes: streamOpts.existingBytes,
          expectedTotal: streamOpts.expectedTotal,
          canFinishEarly: streamOpts.canFinishEarly,
          expectsHtml: streamOpts.expectsHtml,
          stallTimeoutMs: streamOpts.stallTimeoutMs,
          lowThroughputTimeoutMs: streamOpts.lowThroughputTimeoutMs,
          lowThroughputMinBytes: streamOpts.lowThroughputMinBytes,
          speedLimitBps: streamOpts.speedLimitBps,
          writeBufferSize: streamOpts.writeBufferSize,
          allocationUnitSize: streamOpts.allocationUnitSize,
          writeFlushTimeoutMs: streamOpts.writeFlushTimeoutMs,
          streamHighWaterMark: streamOpts.streamHighWaterMark,
          diskBusyStatusThresholdMs: streamOpts.diskBusyStatusThresholdMs,
          progressIntervalMs: streamOpts.progressIntervalMs ?? configuredProgressIntervalMs
        });
      }).finally(() => {
        streamOpts.signal?.removeEventListener("abort", onStreamAbort);
      });
    },
    pause: () => {
      if (!session.closed) {
        worker.send({ type: "single-pause", id });
      }
    },
    resume: () => {
      if (!session.closed) {
        worker.send({ type: "single-resume", id });
      }
    },
    setSpeedLimit: (speedLimitBps: number) => {
      if (!session.closed) {
        worker.send({ type: "single-limit", id, speedLimitBps });
      }
    },
    cancel: (reason?: string) => cancelSession(reason)
  };
}

export async function downloadSingleViaProxyInWorker(
  options: ProxySingleDownloadOptions
): Promise<ProxySingleDownloadResult> {
  const handle = await openSingleProxyWorkerDownload(options);
  const rawHeaders: Record<string, string> = {};
  for (const key of ["content-length", "content-range", "content-type", "content-disposition", "accept-ranges", "retry-after", "etag"]) {
    const val = handle.headers.get(key);
    if (val !== null) rawHeaders[key] = val;
  }
  if (!handle.ok) {
    return {
      status: handle.status,
      ok: false,
      statusText: handle.statusText,
      headers: rawHeaders,
      finalUrl: handle.finalUrl,
      errorText: handle.errorText,
      written: options.writeMode === "a" ? options.existingBytes : 0,
      finalDeltaBytes: 0
    };
  }
  try {
    const streamed = await handle.streamToFile(options);
    return {
      status: handle.status,
      ok: true,
      statusText: handle.statusText,
      headers: rawHeaders,
      finalUrl: handle.finalUrl,
      errorText: handle.errorText,
      written: streamed.written,
      finalDeltaBytes: streamed.finalDeltaBytes
    };
  } finally {
    handle.cancel("cleanup");
  }
}
