import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

export interface WorkerDownloadHeaders {
  get(name: string): string | null;
}

export interface WorkerStreamProgress {
  written: number;
  diskWritten: number;
  deltaBytes: number;
  speedBps: number;
  diskBusy: boolean;
  waitingForData: boolean;
  idleForMs: number;
}

export interface WorkerStreamOptions {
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
  signal?: AbortSignal;
  onProgress?: (progress: WorkerStreamProgress) => void;
}

export interface WorkerDownloadHandle {
  readonly status: number;
  readonly ok: boolean;
  readonly statusText: string;
  readonly headers: WorkerDownloadHeaders;
  readonly finalUrl: string;
  readonly errorText: string;
  streamToFile(options: WorkerStreamOptions): Promise<{ written: number; finalDeltaBytes: number }>;
  pause(): void;
  resume(): void;
  setSpeedLimit(speedLimitBps: number): void;
  cancel(reason?: string): void;
}

interface WorkerMessage {
  type: string;
  id: number;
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
  deltaBytes?: number;
  finalDeltaBytes?: number;
  speedBps?: number;
  diskBusy?: boolean;
  waitingForData?: boolean;
  idleForMs?: number;
}

interface PendingSession {
  workerSlot: WorkerSlot;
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

interface WorkerSlot {
  worker: Worker;
  activeCount: number;
  lastSentWriteCapBps: number;
}

const MAX_POOL_SIZE = Math.max(2, Math.min(4, Math.floor(os.cpus().length / 2) || 2));
const pool: WorkerSlot[] = [];
const pending = new Map<number, PendingSession>();
let nextSessionId = 0;
let diskPacingActiveExtractions = 0;
let diskPacingTotalWriteCapBps = 0;

function computePerWorkerWriteCapBps(): number {
  if (diskPacingActiveExtractions <= 0 || diskPacingTotalWriteCapBps <= 0) {
    return 0;
  }
  let activeWorkers = 0;
  for (const slot of pool) {
    if (slot.activeCount > 0) activeWorkers += 1;
  }
  return Math.max(32 * 1024, Math.floor(diskPacingTotalWriteCapBps / Math.max(1, activeWorkers)));
}

function broadcastDiskPacingToPool(): void {
  const perWorkerCap = computePerWorkerWriteCapBps();
  for (const slot of pool) {
    const targetCap = slot.activeCount > 0 || perWorkerCap === 0 ? perWorkerCap : 0;
    if (slot.lastSentWriteCapBps === targetCap) continue;
    slot.lastSentWriteCapBps = targetCap;
    try {
      slot.worker.postMessage({ type: "disk-pacing", maxWriteBps: targetCap });
    } catch {
    }
  }
}

export function setDownloadWorkerDiskPacing(config: { activeExtractions: number; maxWriteBps?: number }): void {
  diskPacingActiveExtractions = Number.isFinite(config.activeExtractions) && config.activeExtractions > 0
    ? Math.floor(config.activeExtractions)
    : 0;
  diskPacingTotalWriteCapBps = diskPacingActiveExtractions > 0
    && typeof config.maxWriteBps === "number"
    && Number.isFinite(config.maxWriteBps)
    && config.maxWriteBps > 0
    ? Math.floor(config.maxWriteBps)
    : 0;
  broadcastDiskPacingToPool();
}

function workerScriptPath(): string {
  const runtime = process as NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean };
  if (runtime.resourcesPath && !runtime.defaultApp) {
    return path.join(runtime.resourcesPath, "download-stream-worker.cjs");
  }
  const source = path.basename(path.dirname(__dirname)) === "src";
  return path.resolve(__dirname, source ? "../.." : "../../..", "resources", "download-stream-worker.cjs");
}

function handleWorkerMessage(msg: WorkerMessage): void {
  const session = pending.get(msg.id);
  if (!session) return;

  if (msg.type === "headers") {
    const resolve = session.resolveConnect;
    session.resolveConnect = undefined;
    session.rejectConnect = undefined;
    const status = Number(msg.status || 0);
    if (status < 200 || status >= 300) {
      finishSession(msg.id);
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

  if (msg.type === "connect-error") {
    const reject = session.rejectConnect;
    finishSession(msg.id);
    const err = Object.assign(new Error(msg.message || "Verbindungsfehler"), { code: msg.code || "" });
    reject?.(err);
    return;
  }

  if (msg.type === "progress") {
    session.onProgress?.({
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

  if (msg.type === "done") {
    const resolve = session.resolveStream;
    const reject = session.rejectStream;
    const wasCancelling = session.cancelling;
    const cancelReason = session.cancelReason || "aborted";
    finishSession(msg.id);
    if (wasCancelling) {
      const err = Object.assign(
        new Error(cancelReason.startsWith("aborted:") ? cancelReason : `aborted:${cancelReason}`),
        {
          code: "ABORT_ERR",
          written: Number(msg.written || 0),
          finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
        }
      );
      reject?.(err);
      return;
    }
    resolve?.({
      written: Number(msg.written || 0),
      finalDeltaBytes: Number(msg.finalDeltaBytes || 0)
    });
    return;
  }

  if (msg.type === "cancelled") {
    const rejectConnect = session.rejectConnect;
    const rejectStream = session.rejectStream;
    const reason = session.cancelReason || "aborted";
    finishSession(msg.id);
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

  if (msg.type === "error") {
    const reject = session.rejectStream;
    const wasCancelling = session.cancelling;
    const cancelReason = session.cancelReason || "aborted";
    finishSession(msg.id);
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

function finishSession(id: number): void {
  const session = pending.get(id);
  if (!session) return;
  pending.delete(id);
  if (session.cancelFallbackTimer) {
    clearTimeout(session.cancelFallbackTimer);
    session.cancelFallbackTimer = undefined;
  }
  if (!session.closed) {
    session.closed = true;
    session.workerSlot.activeCount = Math.max(0, session.workerSlot.activeCount - 1);
    broadcastDiskPacingToPool();
  }
}

function failWorkerSlot(slot: WorkerSlot, reason: string): void {
  const idx = pool.indexOf(slot);
  if (idx >= 0) pool.splice(idx, 1);
  const err = Object.assign(new Error(reason), { code: "EDOWNLOADWORKER" });
  for (const [id, session] of [...pending.entries()]) {
    if (session.workerSlot !== slot) continue;
    finishSession(id);
    session.rejectConnect?.(err);
    session.rejectStream?.(err);
  }
  broadcastDiskPacingToPool();
}

function acquireWorkerSlot(): WorkerSlot {
  if (pool.length < MAX_POOL_SIZE) {
    const worker = new Worker(workerScriptPath());
    const slot: WorkerSlot = { worker, activeCount: 0, lastSentWriteCapBps: 0 };
    worker.on("message", handleWorkerMessage);
    worker.on("error", (err) => failWorkerSlot(slot, err.message || "Download-Worker-Fehler"));
    worker.on("exit", (code) => {
      if (pool.includes(slot)) {
        failWorkerSlot(slot, `Download-Worker beendet (${code})`);
      }
    });
    worker.unref();
    pool.push(slot);
    slot.activeCount += 1;
    broadcastDiskPacingToPool();
    return slot;
  }

  let best = pool[0];
  for (let i = 1; i < pool.length; i += 1) {
    if (pool[i].activeCount < best.activeCount) {
      best = pool[i];
    }
  }
  best.activeCount += 1;
  broadcastDiskPacingToPool();
  return best;
}

export function downloadWorkerEnabled(): boolean {
  if (process.env.MDD_DOWNLOAD_WORKER === "inline") return false;
  return Boolean(process.versions.electron) || process.env.MDD_DOWNLOAD_WORKER === "worker";
}

export async function shutdownDownloadWorkers(): Promise<void> {
  const slots = [...pool];
  pool.length = 0;
  for (const slot of slots) {
    failWorkerSlot(slot, "aborted:shutdown");
    try {
      await slot.worker.terminate();
    } catch {
    }
  }
}

export async function openWorkerDownload(options: {
  url: string;
  headers: Record<string, string>;
  skipTlsVerify?: boolean;
  connectTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<WorkerDownloadHandle> {
  if (options.signal?.aborted) {
    throw new Error(String(options.signal.reason || "aborted"));
  }
  const slot = acquireWorkerSlot();
  const id = ++nextSessionId;
  const session: PendingSession = { workerSlot: slot, cancelling: false, closed: false };
  pending.set(id, session);

  const cancelSession = (reason = "aborted"): void => {
    if (session.closed || session.cancelling) return;
    session.cancelling = true;
    session.cancelReason = reason;
    const rejectStream = session.rejectStream;
    if (rejectStream) {
      try {
        slot.worker.postMessage({ type: "cancel", id, reason });
      } catch {
        finishSession(id);
        rejectStream(new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`));
        return;
      }
      session.cancelFallbackTimer = setTimeout(() => {
        if (session.closed) return;
        const reject = session.rejectStream;
        finishSession(id);
        reject?.(new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`));
      }, 2500);
      session.cancelFallbackTimer.unref?.();
      return;
    }
    try {
      slot.worker.postMessage({ type: "cancel", id, reason });
    } catch {
    }
    const rejectConnect = session.rejectConnect;
    finishSession(id);
    const err = new Error(reason.startsWith("aborted:") ? reason : `aborted:${reason}`);
    rejectConnect?.(err);
  };

  const onConnectAbort = (): void => {
    cancelSession(String(options.signal?.reason || "aborted"));
  };
  options.signal?.addEventListener("abort", onConnectAbort, { once: true });

  const headerResult = await new Promise<{ status: number; statusText: string; headers: Record<string, string>; finalUrl: string; errorText: string }>((resolve, reject) => {
    session.resolveConnect = resolve;
    session.rejectConnect = reject;
    slot.worker.postMessage({
      type: "connect",
      id,
      url: options.url,
      headers: options.headers,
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
        slot.worker.postMessage({
          type: "stream",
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
          progressIntervalMs: streamOpts.progressIntervalMs ?? 200
        });
      }).finally(() => {
        streamOpts.signal?.removeEventListener("abort", onStreamAbort);
      });
    },
    pause: () => {
      if (!session.closed) {
        try { slot.worker.postMessage({ type: "pause", id }); } catch {}
      }
    },
    resume: () => {
      if (!session.closed) {
        try { slot.worker.postMessage({ type: "resume", id }); } catch {}
      }
    },
    setSpeedLimit: (speedLimitBps: number) => {
      if (!session.closed) {
        try { slot.worker.postMessage({ type: "limit", id, speedLimitBps }); } catch {}
      }
    },
    cancel: (reason?: string) => cancelSession(reason)
  };
}
