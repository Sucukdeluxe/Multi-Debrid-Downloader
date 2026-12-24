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

const EXTRACTION_ACTIVE_DOWNLOAD_WRITES_CAP = 2;

let baseDownloadWrites = 3;
const limits: ProcessingBudgetLimits = { downloadWrites: baseDownloadWrites, remux: 1 };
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

function computeActiveDiskExtractionCount(): number {
  return explicitDiskExtractionCount
    + extractionLimiter.snapshot().active
    + queues.remux.snapshot().active
    + backgroundDiskWorkCount;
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
  const limitChanged = nextDownloadWrites !== limits.downloadWrites;
  if (limitChanged) {
    limits.downloadWrites = nextDownloadWrites;
    queues.downloadWrites.updateLimit(limits.downloadWrites);
    notifyBudgetListeners();
  }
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
      limit: limits.downloadWrites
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
