import { getProviderUsageDayKey } from "./provider-daily-limits";
import type {
  DebridProvider,
  StatisticsAccountBucket,
  StatisticsAccountUsage,
  StatisticsHourBucket,
  StatisticsLedger,
  StatisticsProviderBucket
} from "./types";

export interface StatisticsAggregate {
  downloadedBytes: number;
  measuredBytes: number;
  completedFiles: number;
  failedFiles: number;
  activeDownloadMs: number;
  averageSpeedBps: number | null;
  coveredDays: number;
  startedAt: number;
  providers: Partial<Record<DebridProvider, StatisticsProviderBucket>>;
  accounts: StatisticsAccountUsage[];
}

export interface StatisticsHoursAggregate {
  downloadedBytes: number;
  measuredBytes: number;
  completedFiles: number;
  failedFiles: number;
  activeDownloadMs: number;
  averageSpeedBps: number | null;
  coveredHours: number;
  hasOutcomes: boolean;
  accounts: StatisticsAccountUsage[];
}

function emptyProviderBucket(): StatisticsProviderBucket {
  return { bytes: 0, completed: 0, failed: 0 };
}

function localWindowStart(nowMs: number, days: number): string {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - Math.max(0, Math.floor(days) - 1));
  return getProviderUsageDayKey(date.getTime());
}

function sortAccounts(accounts: StatisticsAccountUsage[]): StatisticsAccountUsage[] {
  return accounts.sort((left, right) => right.bytes - left.bytes
    || left.label.localeCompare(right.label, "de-DE", { sensitivity: "base" })
    || left.id.localeCompare(right.id));
}

function mergeAccountBucket(
  targetMap: Map<string, StatisticsAccountUsage>,
  id: string,
  bucket: StatisticsAccountBucket
): void {
  const existing = targetMap.get(id);
  if (existing && existing.provider === bucket.provider) {
    existing.bytes += bucket.bytes;
    existing.completed = (existing.completed ?? 0) + bucket.completed;
    existing.failed = (existing.failed ?? 0) + bucket.failed;
    if (bucket.label) {
      existing.label = bucket.label;
    }
    return;
  }
  targetMap.set(id, {
    id,
    provider: bucket.provider,
    label: bucket.label,
    bytes: bucket.bytes,
    completed: bucket.completed,
    failed: bucket.failed
  });
}

export function aggregateStatisticsRange(
  ledger: StatisticsLedger | null | undefined,
  days: number | null,
  nowMs = Date.now()
): StatisticsAggregate {
  const endKey = getProviderUsageDayKey(nowMs);
  const startKey = days === null ? "0000-00-00" : localWindowStart(nowMs, days);
  const accountMap = new Map<string, StatisticsAccountUsage>();
  const aggregate: StatisticsAggregate = {
    downloadedBytes: 0,
    measuredBytes: 0,
    completedFiles: 0,
    failedFiles: 0,
    activeDownloadMs: 0,
    averageSpeedBps: null,
    coveredDays: 0,
    startedAt: Math.max(0, Number(ledger?.startedAt) || nowMs),
    providers: {},
    accounts: []
  };
  for (const day of ledger?.days ?? []) {
    if (day.day < startKey || day.day > endKey) continue;
    aggregate.coveredDays += 1;
    aggregate.downloadedBytes += day.downloadedBytes;
    aggregate.measuredBytes += day.measuredBytes;
    aggregate.completedFiles += day.completedFiles;
    aggregate.failedFiles += day.failedFiles;
    aggregate.activeDownloadMs += day.activeDownloadMs;
    for (const [provider, bucket] of Object.entries(day.providers) as Array<[DebridProvider, StatisticsProviderBucket | undefined]>) {
      if (!bucket) continue;
      const target = aggregate.providers[provider] ?? emptyProviderBucket();
      target.bytes += bucket.bytes;
      target.completed += bucket.completed;
      target.failed += bucket.failed;
      aggregate.providers[provider] = target;
    }
    for (const [id, accountBucket] of Object.entries(day.accounts ?? {})) {
      if (!accountBucket || (accountBucket.bytes <= 0 && accountBucket.completed <= 0 && accountBucket.failed <= 0)) {
        continue;
      }
      mergeAccountBucket(accountMap, id, accountBucket);
    }
  }
  if (aggregate.activeDownloadMs > 0 && aggregate.measuredBytes > 0) {
    aggregate.averageSpeedBps = Math.floor(aggregate.measuredBytes * 1000 / aggregate.activeDownloadMs);
  }
  aggregate.accounts = sortAccounts([...accountMap.values()]);
  return aggregate;
}

export function aggregateStatisticsHours(
  hours: readonly StatisticsHourBucket[] | null | undefined,
  fromHourMs: number,
  toHourMs: number
): StatisticsHoursAggregate {
  const accountMap = new Map<string, StatisticsAccountUsage>();
  const aggregate: StatisticsHoursAggregate = {
    downloadedBytes: 0,
    measuredBytes: 0,
    completedFiles: 0,
    failedFiles: 0,
    activeDownloadMs: 0,
    averageSpeedBps: null,
    coveredHours: 0,
    hasOutcomes: false,
    accounts: []
  };
  for (const bucket of hours ?? []) {
    if (bucket.hour < fromHourMs || bucket.hour > toHourMs) {
      continue;
    }
    aggregate.coveredHours += 1;
    aggregate.downloadedBytes += bucket.downloadedBytes;
    aggregate.measuredBytes += bucket.measuredBytes;
    aggregate.completedFiles += bucket.completedFiles;
    aggregate.failedFiles += bucket.failedFiles;
    aggregate.activeDownloadMs += bucket.activeDownloadMs;
    if (bucket.completedFiles > 0 || bucket.failedFiles > 0) {
      aggregate.hasOutcomes = true;
    }
    for (const [id, accountBucket] of Object.entries(bucket.accounts ?? {})) {
      if (!accountBucket || (accountBucket.bytes <= 0 && accountBucket.completed <= 0 && accountBucket.failed <= 0)) {
        continue;
      }
      mergeAccountBucket(accountMap, id, accountBucket);
    }
  }
  if (aggregate.activeDownloadMs > 0 && aggregate.measuredBytes > 0) {
    aggregate.averageSpeedBps = Math.floor(aggregate.measuredBytes * 1000 / aggregate.activeDownloadMs);
  }
  aggregate.accounts = sortAccounts([...accountMap.values()]);
  return aggregate;
}
