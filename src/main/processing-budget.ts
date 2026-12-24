import { extractionLimiter, ExtractionLimiter } from "./extraction-limiter";
import { runtimePerformance } from "./runtime-performance";

type Stage = "downloadWrites" | "remux";
export interface ProcessingBudgetLimits {
  downloadWrites: number;
  remux: number;
}
export interface ExternalDownloadWritesSnapshot {
  active: number;
  waiting: number;
}

export type DownloadsWritingState = "unknown" | "writing" | "idle";

const EXTRACTION_ACTIVE_DOWNLOAD_WRITES_CAP = 2;
const BUSY_DISK_REMUX_LIMIT = 1;
const QUIET_DISK_REMUX_LIMIT = 2;
const DOWNLOADS_WRITING_END_DELAY_MS = 3_000;

let baseDownloadWrites = 3;
const limits: ProcessingBudgetLimits = { downloadWrites: baseDownloadWrites, remux: BUSY_DISK_REMUX_LIMIT };
const queues = {
  downloadWrites: new ExtractionLimiter("aborted", 32),
  remux: new ExtractionLimiter("aborted", 4)
};
let externalDownloadWritesProvider: (() => ExternalDownloadWritesSnapshot | null) | null = null;
const budgetChangeListeners = new Set<(current: ProcessingBudgetLimits) => void>();
const diskExtractionCountListeners = new Set<(activeExtractions: number) => void>();
let explicitDiskExtractionCount = 0;
let backgroundDiskWorkCount = 0;
let lastNotifiedExtractionCount = 0;
let remuxLimitSetOnPurpose = false;
let downloadsWritingState: DownloadsWritingState = "unknown";
let downloadsWritingEndTimer: NodeJS.Timeout | null = null;
const downloadsWritingListeners = new Set<(active: boolean) => void>();

function activeExtractionCountWithoutRemux(): number {
  return explicitDiskExtractionCount
    + extractionLimiter.snapshot().active
    + backgroundDiskWorkCount;
}

function computeActiveDiskExtractionCount(): number {
  return activeExtractionCountWithoutRemux() + queues.remux.snapshot().active;
}

function adaptRemuxLimit(): boolean {
  if (remuxLimitSetOnPurpose) return false;
  const next = downloadsWritingState === "idle" && activeExtractionCountWithoutRemux() === 0
    ? QUIET_DISK_REMUX_LIMIT
    : BUSY_DISK_REMUX_LIMIT;
  if (next === limits.remux) return false;
  limits.remux = next;
  return true;
}

function notifyBudgetListeners(): void {
  const snapshot: ProcessingBudgetLimits = { ...limits };
  for (const listener of [...budgetChangeListeners]) {
    try { listener(snapshot); } catch {}
  }
}

function syncDiskExtractionActivity(): void {
  const activeCount = computeActiveDiskExtractionCount();
  const nextDownloadWrites = activeCount > 0
    ? Math.min(baseDownloadWrites, EXTRACTION_ACTIVE_DOWNLOAD_WRITES_CAP)
    : baseDownloadWrites;
  const downloadWritesChanged = nextDownloadWrites !== limits.downloadWrites;
  limits.downloadWrites = nextDownloadWrites;
  const remuxChanged = adaptRemuxLimit();
  if (downloadWritesChanged) queues.downloadWrites.updateLimit(limits.downloadWrites);
  if (remuxChanged) queues.remux.updateLimit(limits.remux);
  if (downloadWritesChanged || remuxChanged) notifyBudgetListeners();
  if (activeCount !== lastNotifiedExtractionCount) {
    lastNotifiedExtractionCount = activeCount;
    for (const listener of [...diskExtractionCountListeners]) {
      try { listener(activeCount); } catch {}
    }
  }
}

extractionLimiter.onChange(() => {
  syncDiskExtractionActivity();
});

queues.remux.onChange(() => {
  syncDiskExtractionActivity();
});

export function getActiveDiskExtractionCount(): number {
  return computeActiveDiskExtractionCount();
}

function applyDownloadsWritingState(next: DownloadsWritingState): void {
  if (next === downloadsWritingState) return;
  downloadsWritingState = next;
  syncDiskExtractionActivity();
  for (const listener of [...downloadsWritingListeners]) {
    try { listener(next === "writing"); } catch {}
  }
}

function cancelDownloadsWritingEnd(): void {
  if (!downloadsWritingEndTimer) return;
  clearTimeout(downloadsWritingEndTimer);
  downloadsWritingEndTimer = null;
}

export function setDownloadsWriting(active: boolean): void {
  if (active) {
    cancelDownloadsWritingEnd();
    applyDownloadsWritingState("writing");
    return;
  }
  if (downloadsWritingState === "idle" || downloadsWritingEndTimer) return;
  downloadsWritingEndTimer = setTimeout(() => {
    downloadsWritingEndTimer = null;
    applyDownloadsWritingState("idle");
  }, DOWNLOADS_WRITING_END_DELAY_MS);
  downloadsWritingEndTimer.unref();
}

export function areDownloadsWriting(): boolean {
  return downloadsWritingState === "writing";
}

export function getDownloadsWritingState(): DownloadsWritingState {
  return downloadsWritingState;
}

export function isDiskBusyBesides(ownExtractions: number): boolean {
  const writes = getProcessingBudget().downloadWrites;
  return downloadsWritingState === "writing"
    || writes.active + writes.waiting > 0
    || computeActiveDiskExtractionCount() > ownExtractions;
}

export function onDownloadsWritingChange(listener: (active: boolean) => void): () => void {
  downloadsWritingListeners.add(listener);
  return () => downloadsWritingListeners.delete(listener);
}

export function setExplicitDiskExtractionCount(count: number): number {
  const normalized = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  explicitDiskExtractionCount = normalized;
  syncDiskExtractionActivity();
  return computeActiveDiskExtractionCount();
}

export function beginBackgroundDiskWork(): () => void {
  backgroundDiskWorkCount += 1;
  syncDiskExtractionActivity();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    backgroundDiskWorkCount = Math.max(0, backgroundDiskWorkCount - 1);
    syncDiskExtractionActivity();
  };
}

export function onDiskExtractionCountChange(listener: (activeExtractions: number) => void): () => void {
  diskExtractionCountListeners.add(listener);
  return () => diskExtractionCountListeners.delete(listener);
}

export function registerExternalDownloadWritesProvider(provider: (() => ExternalDownloadWritesSnapshot | null) | null): void {
  externalDownloadWritesProvider = provider;
}

export function onProcessingBudgetChange(listener: (current: ProcessingBudgetLimits) => void): () => void {
  budgetChangeListeners.add(listener);
  return () => budgetChangeListeners.delete(listener);
}

export function getProcessingBudget() {
  const localDownloadWrites = queues.downloadWrites.snapshot();
  const externalDownloadWrites = externalDownloadWritesProvider?.();
  return {
    downloadWrites: {
      active: localDownloadWrites.active + (externalDownloadWrites?.active || 0),
      waiting: localDownloadWrites.waiting + (externalDownloadWrites?.waiting || 0),
      limit: limits.downloadWrites,
      baseLimit: baseDownloadWrites
    },
    remux: { ...queues.remux.snapshot(), limit: limits.remux }
  };
}

export function setProcessingBudget(patch: Partial<ProcessingBudgetLimits>) {
  for (const stage of ["downloadWrites", "remux"] as const) {
    const value = patch[stage];
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > (stage === "remux" ? 4 : 32))) {
      throw new Error("Ungültiges I/O-Limit.");
    }
  }
  if (patch.downloadWrites !== undefined) {
    baseDownloadWrites = patch.downloadWrites;
    limits.downloadWrites = computeActiveDiskExtractionCount() > 0
      ? Math.min(baseDownloadWrites, EXTRACTION_ACTIVE_DOWNLOAD_WRITES_CAP)
      : baseDownloadWrites;
  }
  if (patch.remux !== undefined) {
    remuxLimitSetOnPurpose = true;
    limits.remux = patch.remux;
  }
  queues.downloadWrites.updateLimit(limits.downloadWrites);
  queues.remux.updateLimit(limits.remux);
  notifyBudgetListeners();
  return getProcessingBudget();
}

export async function withProcessingBudget<T>(stage: Stage, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  const release = await runtimePerformance.measure(`io.${stage}.wait`, () => queues[stage].acquire(limits[stage], signal));
  try {
    if (signal?.aborted) throw new Error("aborted");
    return await action();
  } finally {
    release();
  }
}
