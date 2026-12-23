import {
  aggregateStatisticsHours,
  aggregateStatisticsRange,
  type StatisticsAggregate
} from "../../../shared/statistics-aggregation";
import { getProviderUsageDayKey } from "../../../shared/provider-daily-limits";
import type {
  DebridProvider,
  DownloadItem,
  DownloadSummary,
  StatisticsAccountUsage,
  StatisticsDayBucket,
  StatisticsHourBucket,
  StatisticsLedger,
  StatisticsProviderBucket,
  UiSnapshot
} from "../../../shared/types";

export type StatisticsRange = "session" | "today" | "last24" | "week" | "month" | "all";
export type StatisticsCoverage = "partial" | "unavailable";
export type StatisticsSessionState = "empty" | "idle" | "active" | "paused";
export type StatisticsProviderScope = "current-queue" | "today" | "last24" | "week" | "month" | "all";
export type StatisticsUsageKind = "providers" | "accounts";
export type StatisticsMetricTone = "danger";

export interface StatisticsMetric {
  value: number | null;
  available: boolean;
  sourceLabel: string;
  tone?: StatisticsMetricTone;
}

export interface StatisticsProviderRow {
  id: string;
  label: string;
  displayLabel?: string;
  sublabel?: string;
  color?: string;
  bytes: number;
  sharePercent?: number;
  completed: number | null;
  failed: number | null;
}

export interface StatisticsChartSegment {
  accountId: string;
  label: string;
  sublabel?: string;
  color: string;
  bytes: number;
  sharePercent: number;
}

export interface StatisticsChartBucket {
  key: string;
  label: string;
  fullLabel: string;
  totalBytes: number;
  completedFiles: number | null;
  failedFiles: number | null;
  averageSpeedBps: number | null;
  segments: StatisticsChartSegment[];
}

export interface StatisticsChartModel {
  kind: "bandwidth" | "volume";
  granularity: "live" | "hour" | "day" | "month";
  title: string;
  subtitle: string;
  buckets: StatisticsChartBucket[];
  maxBucketBytes: number;
}

export interface StatisticsMetrics {
  downloadedBytes: StatisticsMetric;
  files: StatisticsMetric;
  successRate: StatisticsMetric;
  averageSpeedBps: StatisticsMetric;
  errors: StatisticsMetric;
}

export interface StatisticsViewModel {
  range: StatisticsRange;
  coverage: StatisticsCoverage;
  message: string;
  sessionState: StatisticsSessionState;
  metrics: StatisticsMetrics;
  providerScope: StatisticsProviderScope | null;
  usageKind: StatisticsUsageKind;
  providers: StatisticsProviderRow[];
  chart: StatisticsChartModel;
  errorResetAvailable: boolean;
}

const HOUR_MS = 60 * 60 * 1_000;

const ACCOUNT_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#06b6d4",
  "#f43f5e",
  "#84cc16",
  "#f97316",
  "#6366f1",
  "#14b8a6"
];

const providerLabels: Record<DebridProvider, string> = {
  realdebrid: "Real-Debrid",
  megadebrid: "Mega-Debrid",
  "megadebrid-api": "Mega-Debrid API",
  "megadebrid-web": "Mega-Debrid Web",
  bestdebrid: "BestDebrid",
  alldebrid: "AllDebrid",
  deepbrid: "Deepbrid",
  ddownload: "DDownload",
  onefichier: "1Fichier",
  debridlink: "Debrid-Link",
  linksnappy: "LinkSnappy"
};

const shortWeekdayFormatter = new Intl.DateTimeFormat("de-DE", { weekday: "short" });
const fullDateFormatter = new Intl.DateTimeFormat("de-DE", {
  weekday: "short",
  day: "2-digit",
  month: "2-digit",
  year: "numeric"
});
const monthLabelFormatter = new Intl.DateTimeFormat("de-DE", {
  month: "short",
  year: "2-digit"
});
const fullMonthFormatter = new Intl.DateTimeFormat("de-DE", {
  month: "long",
  year: "numeric"
});

function normalizeNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function normalizeCount(value: number): number {
  return Math.floor(normalizeNonNegative(value));
}

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, "0");
}

function localHourStart(epochMs: number): number {
  const d = new Date(epochMs);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function parseDayKeyToLocalDate(dayKey: string): Date {
  const year = Number(dayKey.slice(0, 4));
  const month = Number(dayKey.slice(5, 7));
  const day = Number(dayKey.slice(8, 10));
  return new Date(year || 1970, Math.max(0, (month || 1) - 1), day || 1, 0, 0, 0, 0);
}

function formatLocalDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatDayShortLabel(date: Date, includeWeekday: boolean): string {
  const dm = `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.`;
  if (!includeWeekday) {
    return dm;
  }
  const wd = shortWeekdayFormatter.format(date).replace(/\.$/, "");
  return `${wd} ${dm}`;
}

function availableMetric(value: number, sourceLabel: string, tone?: StatisticsMetricTone): StatisticsMetric {
  return {
    value: normalizeNonNegative(value),
    available: true,
    sourceLabel,
    ...(tone ? { tone } : {})
  };
}

function unavailableMetric(sourceLabel: string): StatisticsMetric {
  return {
    value: null,
    available: false,
    sourceLabel
  };
}

function sortProviderRows(rows: StatisticsProviderRow[]): StatisticsProviderRow[] {
  return rows.sort((left, right) => right.bytes - left.bytes || left.id.localeCompare(right.id));
}

function assignColorsAndShares(rows: StatisticsProviderRow[]): StatisticsProviderRow[] {
  const totalBytes = rows.reduce((sum, row) => sum + normalizeNonNegative(row.bytes), 0);
  return rows.map((row, index) => ({
    ...row,
    color: row.color || ACCOUNT_PALETTE[index % ACCOUNT_PALETTE.length],
    sharePercent: totalBytes > 0 ? (normalizeNonNegative(row.bytes) / totalBytes) * 100 : 0
  }));
}

const nonEmptyRecordCache = new WeakMap<Record<string, unknown>, boolean>();

function hasAnyRecordKey(record: Record<string, unknown>): boolean {
  const cached = nonEmptyRecordCache.get(record);
  if (cached !== undefined) return cached;
  let hasAny = false;
  for (const _ in record) {
    hasAny = true;
    break;
  }
  nonEmptyRecordCache.set(record, hasAny);
  return hasAny;
}

function deriveSessionState(snapshot: UiSnapshot): StatisticsSessionState {
  if (snapshot.session.paused) {
    return "paused";
  }
  if (snapshot.session.running) {
    return "active";
  }
  const hasItems = hasAnyRecordKey(snapshot.session.items);
  const summary = snapshot.summary;
  const hasSummary = Boolean(summary && normalizeCount(summary.success) + normalizeCount(summary.failed) + normalizeCount(summary.cancelled) > 0);
  return hasItems || hasSummary ? "idle" : "empty";
}

interface SessionItemsProjection {
  completed: number;
  failed: number;
  providers: StatisticsProviderRow[];
}

const sessionItemsProjectionCache = new WeakMap<Record<string, DownloadItem>, SessionItemsProjection>();

function projectSessionItems(items: Record<string, DownloadItem>): SessionItemsProjection {
  const cached = sessionItemsProjectionCache.get(items);
  if (cached) return cached;
  let completed = 0;
  let failed = 0;
  const providers = new Map<DebridProvider, StatisticsProviderRow>();
  for (const key in items) {
    const item = items[key];
    if (!item) continue;
    if (item.status === "completed") {
      completed += 1;
    } else if (item.status === "failed") {
      failed += 1;
    }
    if (!item.provider) continue;
    let row = providers.get(item.provider);
    if (!row) {
      row = {
        id: item.provider,
        label: item.providerLabel?.trim() || providerLabels[item.provider],
        bytes: 0,
        completed: 0,
        failed: 0
      };
      providers.set(item.provider, row);
    }
    row.bytes += normalizeNonNegative(item.downloadedBytes);
    if (item.status === "completed") {
      row.completed = (row.completed ?? 0) + 1;
    } else if (item.status === "failed") {
      row.failed = (row.failed ?? 0) + 1;
    }
  }
  const projection: SessionItemsProjection = {
    completed,
    failed,
    providers: assignColorsAndShares(sortProviderRows([...providers.values()]))
  };
  sessionItemsProjectionCache.set(items, projection);
  return projection;
}

function countSummaryResults(summary: DownloadSummary): { completed: number; failed: number } {
  return {
    completed: normalizeCount(summary.success),
    failed: normalizeCount(summary.failed)
  };
}

function successRateMetric(completed: number, failed: number, sourceLabel: string): StatisticsMetric {
  const terminal = completed + failed;
  return terminal > 0
    ? availableMetric((completed / terminal) * 100, sourceLabel)
    : unavailableMetric("Keine abgeschlossenen oder fehlgeschlagenen Ergebnisse");
}

function deriveUsageProviders(
  usage: Partial<Record<DebridProvider, number>>,
  outcomes: Partial<Record<DebridProvider, StatisticsProviderBucket>> = {},
  outcomesAvailable = true
): StatisticsProviderRow[] {
  const rows: StatisticsProviderRow[] = [];
  const providerIds = new Set<DebridProvider>([
    ...(Object.keys(usage) as DebridProvider[]),
    ...(Object.keys(outcomes) as DebridProvider[])
  ]);
  for (const id of providerIds) {
    const rawBytes = usage[id];
    const bytes = normalizeNonNegative(rawBytes ?? 0);
    const completed = normalizeCount(outcomes[id]?.completed ?? 0);
    const failed = normalizeCount(outcomes[id]?.failed ?? 0);
    if ((bytes <= 0 && completed <= 0 && failed <= 0) || !providerLabels[id]) {
      continue;
    }
    rows.push({
      id,
      label: providerLabels[id],
      bytes,
      completed: outcomesAvailable ? completed : null,
      failed: outcomesAvailable ? failed : null
    });
  }
  return assignColorsAndShares(sortProviderRows(rows));
}

function deriveAccountRows(
  accounts: readonly StatisticsAccountUsage[],
  fallbackTotalBytes = 0,
  fallbackProviders?: Partial<Record<DebridProvider, StatisticsProviderBucket>>,
  outcomesAvailable = true
): StatisticsProviderRow[] {
  const rows: StatisticsProviderRow[] = [];
  let attributedBytes = 0;
  for (const account of accounts) {
    const bytes = normalizeNonNegative(account.bytes);
    const completed = normalizeCount(account.completed ?? 0);
    const failed = normalizeCount(account.failed ?? 0);
    if (bytes <= 0 && completed <= 0 && failed <= 0) {
      continue;
    }
    attributedBytes += bytes;
    const provLabel = providerLabels[account.provider] || account.provider;
    const isProviderFallback = account.id === `provider:${account.provider}` || account.label === provLabel;
    const hasAccountOutcome = outcomesAvailable && (completed > 0 || failed > 0);
    rows.push({
      id: account.id,
      label: isProviderFallback ? provLabel : `${provLabel} · ${account.label}`,
      displayLabel: isProviderFallback ? provLabel : account.label,
      sublabel: isProviderFallback ? undefined : provLabel,
      bytes,
      completed: hasAccountOutcome ? completed : null,
      failed: hasAccountOutcome ? failed : null
    });
  }

  const unattributedBytes = Math.max(0, normalizeNonNegative(fallbackTotalBytes) - attributedBytes);
  if (rows.length > 0 && unattributedBytes > Math.max(1024 * 1024, fallbackTotalBytes * 0.015) && fallbackProviders) {
    const topProvider = (Object.entries(fallbackProviders) as Array<[DebridProvider, StatisticsProviderBucket | undefined]>)
      .filter(([, b]) => b && b.bytes > 0)
      .sort((a, b) => (b[1]?.bytes ?? 0) - (a[1]?.bytes ?? 0))[0];
    const provId = topProvider?.[0];
    const provName = provId ? providerLabels[provId] : "Provider";
    rows.push({
      id: provId ? `unattributed:${provId}` : "unattributed",
      label: `${provName} (älter / ohne Account-Split)`,
      displayLabel: `${provName} (ohne Account-Split)`,
      sublabel: provName,
      bytes: unattributedBytes,
      completed: null,
      failed: null
    });
  }

  const sorted = rows.sort((left, right) => right.bytes - left.bytes
    || left.label.localeCompare(right.label, "de-DE", { sensitivity: "base" })
    || left.id.localeCompare(right.id));
  return assignColorsAndShares(sorted);
}

function buildColorLookup(rows: readonly StatisticsProviderRow[]): Map<string, { color: string; label: string; sublabel?: string }> {
  const map = new Map<string, { color: string; label: string; sublabel?: string }>();
  rows.forEach((row, index) => {
    map.set(row.id, {
      color: row.color || ACCOUNT_PALETTE[index % ACCOUNT_PALETTE.length],
      label: row.displayLabel || row.label,
      sublabel: row.sublabel
    });
  });
  return map;
}

function buildSegmentsFromAccounts(
  accounts: Record<string, { provider: DebridProvider; label: string; bytes: number }> | undefined,
  totalBytes: number,
  colorLookup: Map<string, { color: string; label: string; sublabel?: string }>,
  fallbackProviders?: Partial<Record<DebridProvider, StatisticsProviderBucket>>
): StatisticsChartSegment[] {
  const entries: Array<{ id: string; label: string; sublabel?: string; bytes: number }> = [];
  let attributed = 0;
  for (const [id, usage] of Object.entries(accounts ?? {})) {
    const bytes = normalizeNonNegative(usage.bytes);
    if (bytes <= 0) continue;
    attributed += bytes;
    const provLabel = providerLabels[usage.provider] || usage.provider;
    const isProviderFallback = id === `provider:${usage.provider}` || usage.label === provLabel;
    entries.push({
      id,
      label: isProviderFallback ? provLabel : usage.label,
      sublabel: isProviderFallback ? undefined : provLabel,
      bytes
    });
  }

  const remaining = Math.max(0, normalizeNonNegative(totalBytes) - attributed);
  if (entries.length === 0 && totalBytes > 0 && fallbackProviders) {
    for (const [provider, bucket] of Object.entries(fallbackProviders) as Array<[DebridProvider, StatisticsProviderBucket | undefined]>) {
      const bytes = normalizeNonNegative(bucket?.bytes ?? 0);
      if (bytes <= 0 || !providerLabels[provider]) continue;
      entries.push({
        id: provider,
        label: providerLabels[provider],
        bytes
      });
    }
  } else if (entries.length > 0 && remaining > Math.max(1024 * 1024, totalBytes * 0.015) && fallbackProviders) {
    const topProvider = (Object.entries(fallbackProviders) as Array<[DebridProvider, StatisticsProviderBucket | undefined]>)
      .filter(([, b]) => b && b.bytes > 0)
      .sort((a, b) => (b[1]?.bytes ?? 0) - (a[1]?.bytes ?? 0))[0];
    const provId = topProvider?.[0];
    const provName = provId ? providerLabels[provId] : "Provider";
    entries.push({
      id: provId ? `unattributed:${provId}` : "unattributed",
      label: `${provName} (älter / ohne Account-Split)`,
      sublabel: provName,
      bytes: remaining
    });
  }

  const effectiveTotal = Math.max(totalBytes, entries.reduce((sum, entry) => sum + entry.bytes, 0));
  if (effectiveTotal <= 0) {
    return [];
  }

  return entries
    .sort((left, right) => right.bytes - left.bytes || left.id.localeCompare(right.id))
    .map((entry) => {
      const known = colorLookup.get(entry.id);
      let color = known?.color;
      if (!color) {
        const nextColor = ACCOUNT_PALETTE[colorLookup.size % ACCOUNT_PALETTE.length];
        colorLookup.set(entry.id, { color: nextColor, label: entry.label, sublabel: entry.sublabel });
        color = nextColor;
      }
      return {
        accountId: entry.id,
        label: known?.label || entry.label,
        sublabel: known?.sublabel ?? entry.sublabel,
        color,
        bytes: entry.bytes,
        sharePercent: (entry.bytes / effectiveTotal) * 100
      };
    });
}

function buildHourlyChart(
  hours: readonly StatisticsHourBucket[],
  startHourMs: number,
  hourCount: number,
  title: string,
  subtitle: string,
  colorLookup: Map<string, { color: string; label: string; sublabel?: string }>,
  isToday: boolean
): StatisticsChartModel {
  const byHour = new Map<number, StatisticsHourBucket>();
  for (const bucket of hours) {
    byHour.set(bucket.hour, bucket);
  }
  const buckets: StatisticsChartBucket[] = [];
  let maxBucketBytes = 0;
  for (let i = 0; i < hourCount; i += 1) {
    const hourEpoch = startHourMs + (i * HOUR_MS);
    const startDate = new Date(hourEpoch);
    const endDate = new Date(hourEpoch + HOUR_MS);
    const hh = pad2(startDate.getHours());
    const nextHh = pad2(endDate.getHours());
    const entry = byHour.get(hourEpoch);
    const totalBytes = normalizeNonNegative(entry?.downloadedBytes ?? 0);
    if (totalBytes > maxBucketBytes) {
      maxBucketBytes = totalBytes;
    }
    const segments = entry
      ? buildSegmentsFromAccounts(entry.accounts, totalBytes, colorLookup)
      : [];
    const hasOutcomes = Boolean(entry && (entry.completedFiles > 0 || entry.failedFiles > 0));
    const avgSpeed = entry && entry.activeDownloadMs > 0 && entry.measuredBytes > 0
      ? Math.floor(entry.measuredBytes * 1000 / entry.activeDownloadMs)
      : null;
    const datePrefix = isToday
      ? "Heute"
      : `${pad2(startDate.getDate())}.${pad2(startDate.getMonth() + 1)}.`;
    buckets.push({
      key: String(hourEpoch),
      label: `${hh}:00`,
      fullLabel: `${datePrefix} · ${hh}:00 - ${nextHh}:00`,
      totalBytes,
      completedFiles: hasOutcomes ? entry!.completedFiles : null,
      failedFiles: hasOutcomes ? entry!.failedFiles : null,
      averageSpeedBps: avgSpeed,
      segments
    });
  }
  return {
    kind: "volume",
    granularity: "hour",
    title,
    subtitle,
    buckets,
    maxBucketBytes
  };
}

function buildDailyChart(
  days: readonly StatisticsDayBucket[],
  dayCount: number | null,
  nowMs: number,
  title: string,
  subtitle: string,
  colorLookup: Map<string, { color: string; label: string; sublabel?: string }>
): StatisticsChartModel {
  const byDay = new Map<string, StatisticsDayBucket>();
  for (const entry of days) {
    byDay.set(entry.day, entry);
  }

  let keys: string[] = [];
  if (dayCount !== null) {
    const cursor = new Date(nowMs);
    cursor.setHours(0, 0, 0, 0);
    cursor.setDate(cursor.getDate() - (dayCount - 1));
    for (let i = 0; i < dayCount; i += 1) {
      keys.push(formatLocalDayKey(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
  } else {
    const sortedRecorded = [...byDay.keys()].sort();
    if (sortedRecorded.length === 0) {
      keys = [getProviderUsageDayKey(nowMs)];
    } else {
      const firstDate = parseDayKeyToLocalDate(sortedRecorded[0]);
      const todayDate = new Date(nowMs);
      todayDate.setHours(0, 0, 0, 0);
      const totalSpanDays = Math.floor((todayDate.getTime() - firstDate.getTime()) / (24 * HOUR_MS)) + 1;

      if (totalSpanDays > 45) {
        const byMonth = new Map<string, {
          key: string;
          totalBytes: number;
          measuredBytes: number;
          completedFiles: number;
          failedFiles: number;
          activeDownloadMs: number;
          accounts: Record<string, { provider: DebridProvider; label: string; bytes: number }>;
          providers: Partial<Record<DebridProvider, StatisticsProviderBucket>>;
        }>();
        for (const day of days) {
          const monthKey = day.day.slice(0, 7);
          const target = byMonth.get(monthKey) ?? {
            key: monthKey,
            totalBytes: 0,
            measuredBytes: 0,
            completedFiles: 0,
            failedFiles: 0,
            activeDownloadMs: 0,
            accounts: {},
            providers: {}
          };
          target.totalBytes += day.downloadedBytes;
          target.measuredBytes += day.measuredBytes;
          target.completedFiles += day.completedFiles;
          target.failedFiles += day.failedFiles;
          target.activeDownloadMs += day.activeDownloadMs;
          for (const [id, acc] of Object.entries(day.accounts ?? {})) {
            const existing = target.accounts[id];
            if (existing && existing.provider === acc.provider) {
              existing.bytes += acc.bytes;
              existing.label = acc.label;
            } else {
              target.accounts[id] = { provider: acc.provider, label: acc.label, bytes: acc.bytes };
            }
          }
          for (const [prov, pb] of Object.entries(day.providers) as Array<[DebridProvider, StatisticsProviderBucket | undefined]>) {
            if (!pb) continue;
            const existing = target.providers[prov] ?? { bytes: 0, completed: 0, failed: 0 };
            existing.bytes += pb.bytes;
            existing.completed += pb.completed;
            existing.failed += pb.failed;
            target.providers[prov] = existing;
          }
          byMonth.set(monthKey, target);
        }
        const monthBuckets: StatisticsChartBucket[] = [];
        let maxBucketBytes = 0;
        for (const month of [...byMonth.values()].sort((a, b) => a.key.localeCompare(b.key))) {
          const date = parseDayKeyToLocalDate(`${month.key}-01`);
          if (month.totalBytes > maxBucketBytes) maxBucketBytes = month.totalBytes;
          const avgSpeed = month.activeDownloadMs > 0 && month.measuredBytes > 0
            ? Math.floor(month.measuredBytes * 1000 / month.activeDownloadMs)
            : null;
          monthBuckets.push({
            key: month.key,
            label: monthLabelFormatter.format(date),
            fullLabel: fullMonthFormatter.format(date),
            totalBytes: month.totalBytes,
            completedFiles: month.completedFiles,
            failedFiles: month.failedFiles,
            averageSpeedBps: avgSpeed,
            segments: buildSegmentsFromAccounts(month.accounts, month.totalBytes, colorLookup, month.providers)
          });
        }
        return {
          kind: "volume",
          granularity: "month",
          title,
          subtitle: `${monthBuckets.length} erfasste Monate`,
          buckets: monthBuckets,
          maxBucketBytes
        };
      }

      const cursor = new Date(firstDate.getTime());
      while (cursor.getTime() <= todayDate.getTime()) {
        keys.push(formatLocalDayKey(cursor));
        cursor.setDate(cursor.getDate() + 1);
      }
    }
  }

  const includeWeekday = keys.length <= 10;
  const buckets: StatisticsChartBucket[] = [];
  let maxBucketBytes = 0;
  for (const key of keys) {
    const date = parseDayKeyToLocalDate(key);
    const entry = byDay.get(key);
    const totalBytes = normalizeNonNegative(entry?.downloadedBytes ?? 0);
    if (totalBytes > maxBucketBytes) {
      maxBucketBytes = totalBytes;
    }
    const hasDetails = Boolean(entry && (entry.completedFiles > 0 || entry.failedFiles > 0 || entry.activeDownloadMs > 0));
    const avgSpeed = entry && entry.activeDownloadMs > 0 && entry.measuredBytes > 0
      ? Math.floor(entry.measuredBytes * 1000 / entry.activeDownloadMs)
      : null;
    buckets.push({
      key,
      label: formatDayShortLabel(date, includeWeekday),
      fullLabel: fullDateFormatter.format(date),
      totalBytes,
      completedFiles: hasDetails ? entry!.completedFiles : (totalBytes === 0 ? 0 : null),
      failedFiles: hasDetails ? entry!.failedFiles : (totalBytes === 0 ? 0 : null),
      averageSpeedBps: avgSpeed,
      segments: entry
        ? buildSegmentsFromAccounts(entry.accounts, totalBytes, colorLookup, entry.providers)
        : []
    });
  }

  return {
    kind: "volume",
    granularity: "day",
    title,
    subtitle,
    buckets,
    maxBucketBytes
  };
}

function aggregateMetrics(aggregate: StatisticsAggregate, sourceLabel: string, detailsAvailable = true): StatisticsMetrics {
  return {
    downloadedBytes: availableMetric(aggregate.downloadedBytes, sourceLabel),
    files: detailsAvailable ? availableMetric(aggregate.completedFiles, sourceLabel) : unavailableMetric("Nicht verfügbar"),
    successRate: detailsAvailable
      ? successRateMetric(aggregate.completedFiles, aggregate.failedFiles, sourceLabel)
      : unavailableMetric("Nicht verfügbar"),
    averageSpeedBps: !detailsAvailable
      ? unavailableMetric("Nicht verfügbar")
      : aggregate.averageSpeedBps === null
      ? unavailableMetric("Noch keine aktive Downloadzeit mit übertragenen Daten erfasst")
      : availableMetric(aggregate.averageSpeedBps, sourceLabel),
    errors: detailsAvailable ? availableMetric(
      aggregate.failedFiles,
      sourceLabel,
      aggregate.failedFiles > 0 ? "danger" : undefined
    ) : unavailableMetric("Nicht verfügbar")
  };
}

function statisticsWindowStart(nowMs: number, days: number | null): string {
  if (days === null) {
    return "0000-00-00";
  }
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - Math.max(0, days - 1));
  return getProviderUsageDayKey(date.getTime());
}

function isPureBytesOnlyWindow(
  ledger: StatisticsLedger | null | undefined,
  days: number | null,
  aggregate: StatisticsAggregate,
  nowMs: number
): boolean {
  if (aggregate.completedFiles > 0 || aggregate.failedFiles > 0 || aggregate.activeDownloadMs > 0) {
    return false;
  }
  const start = statisticsWindowStart(nowMs, days);
  const end = getProviderUsageDayKey(nowMs);
  return (ledger?.providerBytesOnlyDays ?? []).some((day) => day >= start && day <= end);
}

function recordedDaysMessage(label: string, coveredDays: number): string {
  return coveredDays === 1
    ? `${label}: 1 erfasster Tag wird bis heute zusammengefasst.`
    : `${label}: ${coveredDays} erfasste Tage werden bis heute zusammengefasst.`;
}

interface StatisticsViewModelCacheEntry {
  ledger: StatisticsLedger | null | undefined;
  rolling: UiSnapshot["stats"]["rolling24Hours"];
  sessionState: StatisticsSessionState;
  timeBucket: string | number;
  extraKey: string;
  itemsRef: Record<string, DownloadItem> | null;
  summaryRef: DownloadSummary | null;
  providerTotalUsageRef: Partial<Record<DebridProvider, number>> | null;
  result: StatisticsViewModel;
}

const statisticsViewModelCache: Partial<Record<StatisticsRange, StatisticsViewModelCacheEntry>> = {};

export function buildStatisticsViewModel(
  snapshot: UiSnapshot,
  range: StatisticsRange,
  nowMs = Date.now()
): StatisticsViewModel {
  const sessionState = deriveSessionState(snapshot);
  const ledger = snapshot.stats.statistics;
  const ledgerHours = ledger?.hours ?? [];
  const ledgerDays = ledger?.days ?? [];

  if (range === "last24") {
    const rolling = snapshot.stats.rolling24Hours;
    const minuteTrackingStartedAt = ledger?.minuteTrackingStartedAt;
    const hasFullCoverage = typeof minuteTrackingStartedAt === "number"
      && Number.isFinite(minuteTrackingStartedAt)
      && minuteTrackingStartedAt > 0
      && nowMs - minuteTrackingStartedAt >= 24 * HOUR_MS;
    const currentHourMs = localHourStart(nowMs);
    const extraKey = hasFullCoverage ? "1" : "0";
    const cached = statisticsViewModelCache.last24;
    if (
      cached
      && cached.ledger === ledger
      && cached.rolling === rolling
      && cached.sessionState === sessionState
      && cached.timeBucket === currentHourMs
      && cached.extraKey === extraKey
    ) {
      return cached.result;
    }
    const rollingPureBytesOnly = (() => {
      const start = getProviderUsageDayKey(nowMs - (24 * HOUR_MS));
      const end = getProviderUsageDayKey(nowMs);
      const flagged = (ledger?.providerBytesOnlyDays ?? []).filter((day) => day >= start && day <= end);
      if (flagged.length === 0) return false;
      const byDay = new Map(ledgerDays.map((d) => [d.day, d]));
      return flagged.every((dayKey) => {
        const d = byDay.get(dayKey);
        return !d || (d.completedFiles === 0 && d.failedFiles === 0 && d.activeDownloadMs === 0);
      }) && (rolling?.downloadedBytes ?? 0) === 0 && ledgerHours.length === 0;
    })();
    const startHourMs = currentHourMs - (23 * HOUR_MS);
    const hoursAgg = aggregateStatisticsHours(ledgerHours, startHourMs, currentHourMs);
    const mergedAccounts = hoursAgg.accounts.length > 0
      ? hoursAgg.accounts
      : (rolling?.accounts ?? []);
    const totalBytes = Math.max(
      normalizeNonNegative(rolling?.downloadedBytes ?? 0),
      normalizeNonNegative(hoursAgg.downloadedBytes)
    );
    const accountRows = rollingPureBytesOnly
      ? []
      : deriveAccountRows(mergedAccounts, totalBytes, undefined, hoursAgg.hasOutcomes);
    const colorLookup = buildColorLookup(accountRows);
    const chart = buildHourlyChart(
      rollingPureBytesOnly ? [] : ledgerHours,
      startHourMs,
      24,
      "Stündlicher Datenverlauf",
      "Letzte 24 Stunden · stündlich nach Account",
      colorLookup,
      false
    );
    const hasHourlyMetrics = !rollingPureBytesOnly && (hoursAgg.hasOutcomes || hoursAgg.activeDownloadMs > 0);
    const result: StatisticsViewModel = {
      range,
      coverage: "partial",
      message: hasFullCoverage
        ? "Account-Traffic der vergangenen 24 Stunden."
        : "Letzte 24 Stunden: Werte seit Beginn der Aufzeichnung.",
      sessionState,
      metrics: {
        downloadedBytes: rollingPureBytesOnly
          ? unavailableMetric("Nicht verfügbar")
          : availableMetric(totalBytes, "Letzte 24 Stunden"),
        files: hasHourlyMetrics
          ? availableMetric(hoursAgg.completedFiles, "Letzte 24 Stunden")
          : unavailableMetric("Dateien werden ab jetzt stündlich erfasst"),
        successRate: hasHourlyMetrics
          ? successRateMetric(hoursAgg.completedFiles, hoursAgg.failedFiles, "Letzte 24 Stunden")
          : unavailableMetric("Ergebnisse werden ab jetzt stündlich erfasst"),
        averageSpeedBps: !rollingPureBytesOnly && hoursAgg.averageSpeedBps !== null
          ? availableMetric(hoursAgg.averageSpeedBps, "Letzte 24 Stunden")
          : unavailableMetric("Aktive Downloadzeit wird ab jetzt stündlich erfasst"),
        errors: hasHourlyMetrics
          ? availableMetric(hoursAgg.failedFiles, "Letzte 24 Stunden", hoursAgg.failedFiles > 0 ? "danger" : undefined)
          : unavailableMetric("Fehler werden ab jetzt stündlich erfasst")
      },
      providerScope: "last24",
      usageKind: "accounts",
      providers: accountRows,
      chart,
      errorResetAvailable: false
    };
    statisticsViewModelCache.last24 = {
      ledger,
      rolling,
      sessionState,
      timeBucket: currentHourMs,
      extraKey,
      itemsRef: null,
      summaryRef: null,
      providerTotalUsageRef: null,
      result
    };
    return result;
  }

  if (range === "today" || range === "week" || range === "month") {
    const timeBucket = range === "today" ? localHourStart(nowMs) : getProviderUsageDayKey(nowMs);
    const cached = statisticsViewModelCache[range];
    if (
      cached
      && cached.ledger === ledger
      && cached.sessionState === sessionState
      && cached.timeBucket === timeBucket
    ) {
      return cached.result;
    }
    const days = range === "today" ? 1 : range === "week" ? 7 : 30;
    const aggregate = aggregateStatisticsRange(ledger, days, nowMs);
    const label = range === "today" ? "Heute" : range === "week" ? "Letzte sieben Tage" : "Letzte 30 Tage";
    const detailsAvailable = !isPureBytesOnlyWindow(ledger, days, aggregate, nowMs);
    const hasAccounts = aggregate.accounts.length > 0;
    const providerRows = hasAccounts
      ? deriveAccountRows(aggregate.accounts, aggregate.downloadedBytes, aggregate.providers, detailsAvailable)
      : deriveUsageProviders(
        Object.fromEntries(Object.entries(aggregate.providers).map(([provider, bucket]) => [provider, bucket?.bytes ?? 0])),
        aggregate.providers,
        detailsAvailable
      );
    const colorLookup = buildColorLookup(providerRows);

    let chart: StatisticsChartModel;
    if (range === "today") {
      const todayStart = new Date(nowMs);
      todayStart.setHours(0, 0, 0, 0);
      const currentHour = new Date(nowMs).getHours();
      const hourCount = Math.max(1, currentHour + 1);
      chart = buildHourlyChart(
        ledgerHours,
        todayStart.getTime(),
        hourCount,
        "Stündlicher Datenverlauf",
        `Heute · 00:00 bis ${pad2(currentHour)}:00`,
        colorLookup,
        true
      );
    } else {
      chart = buildDailyChart(
        ledgerDays,
        days,
        nowMs,
        "Tagesverlauf",
        range === "week" ? "Letzte 7 Tage · täglich nach Account" : "Letzte 30 Tage · täglich nach Account",
        colorLookup
      );
    }

    const result: StatisticsViewModel = {
      range,
      coverage: "partial",
      message: range === "today"
        ? "Heutige Werte stammen aus der lokalen Statistikaufzeichnung."
        : recordedDaysMessage(label, aggregate.coveredDays),
      sessionState,
      metrics: aggregateMetrics(aggregate, label, detailsAvailable),
      providerScope: range,
      usageKind: hasAccounts ? "accounts" : "providers",
      providers: providerRows,
      chart,
      errorResetAvailable: false
    };
    statisticsViewModelCache[range] = {
      ledger,
      rolling: undefined,
      sessionState,
      timeBucket,
      extraKey: "",
      itemsRef: null,
      summaryRef: null,
      providerTotalUsageRef: null,
      result
    };
    return result;
  }

  if (range === "all") {
    const dayKey = getProviderUsageDayKey(nowMs);
    const extraKey = `${snapshot.stats.totalDownloadedAllTime}:${snapshot.stats.totalFilesAllTime}`;
    const providerTotalUsage = snapshot.settings.providerTotalUsageBytes;
    const cached = statisticsViewModelCache.all;
    if (
      cached
      && cached.ledger === ledger
      && cached.sessionState === sessionState
      && cached.timeBucket === dayKey
      && cached.extraKey === extraKey
      && cached.providerTotalUsageRef === providerTotalUsage
    ) {
      return cached.result;
    }
    const aggregate = aggregateStatisticsRange(ledger, null, nowMs);
    const detailsAvailable = !isPureBytesOnlyWindow(ledger, null, aggregate, nowMs);
    const hasAccounts = aggregate.accounts.length > 0;
    const providerRows = hasAccounts
      ? deriveAccountRows(aggregate.accounts, Math.max(aggregate.downloadedBytes, snapshot.stats.totalDownloadedAllTime), aggregate.providers, detailsAvailable)
      : deriveUsageProviders(providerTotalUsage, aggregate.providers, detailsAvailable);
    const colorLookup = buildColorLookup(providerRows);
    const chart = buildDailyChart(
      ledgerDays,
      null,
      nowMs,
      "Gesamtverlauf",
      aggregate.coveredDays === 1 ? "1 erfasster Tag" : `${aggregate.coveredDays} erfasste Tage`,
      colorLookup
    );
    const recordedMetrics = aggregateMetrics(aggregate, "Seit Beginn der Statistikaufzeichnung", detailsAvailable);
    const result: StatisticsViewModel = {
      range,
      coverage: "partial",
      message: "Datenmenge und Dateien stammen aus den Gesamtzählern; Ergebnisse und Durchschnitt seit Beginn der Statistikaufzeichnung.",
      sessionState,
      metrics: {
        downloadedBytes: availableMetric(snapshot.stats.totalDownloadedAllTime, "Gesamtzähler"),
        files: availableMetric(snapshot.stats.totalFilesAllTime, "Gesamtzähler"),
        successRate: recordedMetrics.successRate,
        averageSpeedBps: recordedMetrics.averageSpeedBps,
        errors: recordedMetrics.errors
      },
      providerScope: "all",
      usageKind: hasAccounts ? "accounts" : "providers",
      providers: providerRows,
      chart,
      errorResetAvailable: false
    };
    statisticsViewModelCache.all = {
      ledger,
      rolling: undefined,
      sessionState,
      timeBucket: dayKey,
      extraKey,
      itemsRef: null,
      summaryRef: null,
      providerTotalUsageRef: providerTotalUsage,
      result
    };
    return result;
  }

  const itemsRef = snapshot.session.items;
  const runInProgress = snapshot.session.running || snapshot.session.paused;
  const extraKey = `${runInProgress ? 1 : 0}:${snapshot.stats.totalDownloaded}:${snapshot.stats.totalFilesSession}`;
  const cachedSession = statisticsViewModelCache.session;
  if (
    cachedSession
    && cachedSession.itemsRef === itemsRef
    && cachedSession.summaryRef === snapshot.summary
    && cachedSession.sessionState === sessionState
    && cachedSession.extraKey === extraKey
  ) {
    return cachedSession.result;
  }
  const projectedItems = projectSessionItems(itemsRef);
  const useSummary = !runInProgress && snapshot.summary !== null;
  const results = useSummary ? countSummaryResults(snapshot.summary as DownloadSummary) : projectedItems;
  const resultSource = useSummary ? "Letzter beendeter Lauf" : "Aktuelle Queue";
  const failed = results.failed;
  const summaryAverage = useSummary && results.completed + results.failed > 0
    ? availableMetric((snapshot.summary as DownloadSummary).averageSpeedBps, "Letzter beendeter Lauf")
    : unavailableMetric(runInProgress
      ? "Während des laufenden Durchgangs nicht als Gesamtwert verfügbar"
      : "Kein beendeter Lauf mit Ergebnissen verfügbar");

  const result: StatisticsViewModel = {
    range,
    coverage: "partial",
    message: useSummary
      ? "Sitzungszähler und Ergebnisse des zuletzt beendeten Laufs werden angezeigt."
      : "Sitzungszähler und Ergebnisse der aktuellen Queue werden angezeigt.",
    sessionState,
    metrics: {
      downloadedBytes: availableMetric(snapshot.stats.totalDownloaded, "Sitzungszähler"),
      files: availableMetric(snapshot.stats.totalFilesSession, "Sitzungszähler"),
      successRate: successRateMetric(results.completed, failed, resultSource),
      averageSpeedBps: summaryAverage,
      errors: availableMetric(failed, resultSource, failed > 0 ? "danger" : undefined)
    },
    providerScope: "current-queue",
    usageKind: "providers",
    providers: projectedItems.providers,
    chart: {
      kind: "bandwidth",
      granularity: "live",
      title: "Bandbreitenverlauf",
      subtitle: "Live aus der aktuellen Renderer-Sitzung",
      buckets: [],
      maxBucketBytes: 0
    },
    errorResetAvailable: projectedItems.failed > 0
  };
  statisticsViewModelCache.session = {
    ledger: undefined,
    rolling: undefined,
    sessionState,
    timeBucket: 0,
    extraKey,
    itemsRef,
    summaryRef: snapshot.summary,
    providerTotalUsageRef: null,
    result
  };
  return result;
}
