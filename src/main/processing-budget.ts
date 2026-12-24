import { ExtractionLimiter } from "./extraction-limiter";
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

const limits: ProcessingBudgetLimits = { downloadWrites: 3, remux: 1 };
const queues = {
  downloadWrites: new ExtractionLimiter("aborted", 32),
  remux: new ExtractionLimiter("aborted", 4)
};
let externalDownloadWritesProvider: (() => ExternalDownloadWritesSnapshot | null) | null = null;
const budgetChangeListeners = new Set<(current: ProcessingBudgetLimits) => void>();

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
  for (const stage of ["downloadWrites", "remux"] as const) {
    if (patch[stage] !== undefined) limits[stage] = patch[stage];
  }
  queues.downloadWrites.updateLimit(limits.downloadWrites);
  queues.remux.updateLimit(limits.remux);
  const snapshot: ProcessingBudgetLimits = { ...limits };
  for (const listener of budgetChangeListeners) {
    try { listener(snapshot); } catch {}
  }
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
