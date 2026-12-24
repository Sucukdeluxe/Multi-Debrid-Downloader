export interface BlockingOperationSample {
  operation: string;
  startedAt: number;
  durationMs: number;
  callSite?: readonly string[];
}

export interface MainThreadStallSample {
  at: number;
  elapsedMs: number;
  timerDelayMs: number;
  maxDelayMs: number;
  cpuPercent: number;
}

export interface ShortOperationTotals {
  coveredMs: number;
  operations: ReadonlyArray<{ operation: string; count: number; totalMs: number }>;
}

const MAX_LISTED_OPERATIONS = 6;
const MIN_LISTED_SHORT_TOTAL_MS = 50;

function coveredMilliseconds(operations: readonly BlockingOperationSample[]): number {
  const ranges = operations
    .map((operation) => [operation.startedAt, operation.startedAt + operation.durationMs] as const)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let coveredUntil = Number.NEGATIVE_INFINITY;
  for (const [from, until] of ranges) {
    covered += Math.max(0, until - Math.max(from, coveredUntil));
    coveredUntil = Math.max(coveredUntil, until);
  }
  return covered;
}

function shortOperationText(short: ShortOperationTotals | undefined): string {
  const listed = (short?.operations || [])
    .filter((entry) => entry.totalMs >= MIN_LISTED_SHORT_TOTAL_MS)
    .slice(0, MAX_LISTED_OPERATIONS)
    .map((entry) => `${entry.operation} ${Math.round(entry.totalMs)} ms (${entry.count}x)`);
  return listed.length > 0 ? `, kurzeAufrufe=${listed.join("; ")}` : "";
}

export function formatMainThreadStall(sample: MainThreadStallSample, recorded: readonly BlockingOperationSample[], short?: ShortOperationTotals): string {
  const windowStart = sample.at - sample.elapsedMs;
  const inWindow = recorded.filter((operation) =>
    operation.startedAt <= sample.at && operation.startedAt + operation.durationMs >= windowStart);
  const byName = new Map<string, { count: number; totalMs: number; maxMs: number; callSite: string }>();
  for (const operation of inWindow) {
    const entry = byName.get(operation.operation) || { count: 0, totalMs: 0, maxMs: 0, callSite: "" };
    entry.count += 1;
    entry.totalMs += operation.durationMs;
    if (operation.durationMs > entry.maxMs) {
      entry.maxMs = operation.durationMs;
      entry.callSite = (operation.callSite || []).slice(0, 2).join(" < ");
    }
    byName.set(operation.operation, entry);
  }
  const listed = [...byName.entries()]
    .sort((a, b) => b[1].totalMs - a[1].totalMs)
    .slice(0, MAX_LISTED_OPERATIONS)
    .map(([name, entry]) => `${name} ${Math.round(entry.totalMs)} ms (${entry.count}x${entry.callSite ? `, ${entry.callSite}` : ""})`);
  const unexplainedMs = Math.max(0, Math.round(sample.maxDelayMs - coveredMilliseconds(inWindow) - (short?.coveredMs || 0)));
  return `Hauptthread verzögert: maxDelayMs=${sample.maxDelayMs}, timerDelayMs=${sample.timerDelayMs}, cpuPercent=${sample.cpuPercent}, `
    + `blockierend=${listed.length > 0 ? listed.join("; ") : "keine erfasste Operation"}${shortOperationText(short)}, nichtZugeordnetMs=${unexplainedMs}`;
}
