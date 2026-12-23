import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { runtimePerformance } from "./runtime-performance";
import { getProviderUsageDayKey } from "../shared/provider-daily-limits";
import type {
  DebridProvider,
  StatisticsAccountBucket,
  StatisticsAccountMinuteUsage,
  StatisticsAccountUsage,
  StatisticsDayBucket,
  StatisticsHourBucket,
  StatisticsLedger,
  StatisticsMinuteBucket,
  StatisticsProviderBucket,
  StatisticsRolling24Hours
} from "../shared/types";
export { aggregateStatisticsHours, aggregateStatisticsRange } from "../shared/statistics-aggregation";

const providers = new Set<DebridProvider>([
  "realdebrid",
  "megadebrid",
  "megadebrid-api",
  "megadebrid-web",
  "bestdebrid",
  "alldebrid",
  "deepbrid",
  "ddownload",
  "onefichier",
  "debridlink",
  "linksnappy"
]);

const renameRetryDelaysMs = [15, 40, 90];
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const rollingWindowMs = 24 * hourMs;
const retainedMinuteCount = 48 * 60;
const retainedHourCount = 48;
const maximumAccountIdLength = 128;
const maximumAccountLabelLength = 96;
const maximumMemoEntries = 512;
const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const labelCollator = new Intl.Collator("de-DE", { sensitivity: "base" });
const validAccountIdCache = new Map<string, string | null>();
const safeAccountLabelCache = new Map<string, string>();
let cachedLocalDayStart = Number.NaN;
let cachedLocalDayEnd = Number.NaN;
let cachedLocalDayKey = "";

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

function finiteNonNegative(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}

function finiteInteger(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(number)));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function minuteStart(epochMs: number): number {
  return Math.floor(finiteNonNegative(epochMs) / minuteMs) * minuteMs;
}

function hourStart(epochMs: number): number {
  return Math.floor(finiteNonNegative(epochMs) / hourMs) * hourMs;
}

function minimumRetainedHour(now: number): number {
  return hourStart(now) - ((retainedHourCount - 1) * hourMs);
}

function ensureLocalDayBounds(epochMs: number): void {
  if (epochMs >= cachedLocalDayStart && epochMs < cachedLocalDayEnd) {
    return;
  }
  const startDate = new Date(epochMs);
  startDate.setHours(0, 0, 0, 0);
  const startMs = startDate.getTime();
  const endDate = new Date(startMs);
  endDate.setHours(24, 0, 0, 0);
  cachedLocalDayStart = startMs;
  cachedLocalDayEnd = endDate.getTime();
  const year = startDate.getFullYear();
  const month = String(startDate.getMonth() + 1).padStart(2, "0");
  const day = String(startDate.getDate()).padStart(2, "0");
  cachedLocalDayKey = `${year}-${month}-${day}`;
}

function dayKeyForEpoch(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    return getProviderUsageDayKey(epochMs);
  }
  ensureLocalDayBounds(epochMs);
  return cachedLocalDayKey;
}

function setBoundedMemoEntry<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= maximumMemoEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(key, value);
}

function validAccountId(value: unknown): string | null {
  if (typeof value === "string") {
    if (value.length <= maximumAccountIdLength + 32) {
      const cached = validAccountIdCache.get(value);
      if (cached !== undefined) {
        return cached;
      }
      const id = value.trim();
      const validated = id.length > 0
        && id.length <= maximumAccountIdLength
        && ACCOUNT_ID_RE.test(id)
        ? id
        : null;
      setBoundedMemoEntry(validAccountIdCache, value, validated);
      return validated;
    }
    const id = value.trim();
    return id.length > 0
      && id.length <= maximumAccountIdLength
      && ACCOUNT_ID_RE.test(id)
      ? id
      : null;
  }
  const id = String(value || "").trim();
  return id.length > 0
    && id.length <= maximumAccountIdLength
    && ACCOUNT_ID_RE.test(id)
    ? id
    : null;
}

function maskEmailLikeLabel(value: string): string {
  const match = /^([^@\s]+)@([^@\s]+)$/.exec(value);
  if (!match) {
    return value;
  }
  const local = match[1];
  const hidden = "*".repeat(Math.max(3, Math.min(8, local.length - 1)));
  return `${local.slice(0, 1)}${hidden}@${match[2]}`;
}

function safeAccountLabel(value: unknown, provider: DebridProvider): string {
  if (value === undefined || value === null || value === "") {
    return providerLabels[provider];
  }
  if (typeof value === "string" && value.length <= maximumAccountLabelLength * 2) {
    const cacheKey = `${provider}\0${value}`;
    const cached = safeAccountLabelCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const clean = value
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maximumAccountLabelLength);
    const label = maskEmailLikeLabel(clean || providerLabels[provider]);
    setBoundedMemoEntry(safeAccountLabelCache, cacheKey, label);
    return label;
  }
  const clean = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maximumAccountLabelLength);
  return maskEmailLikeLabel(clean || providerLabels[provider]);
}

function fallbackAccountId(provider: DebridProvider): string {
  return `provider:${provider}`;
}

function normalizeMinuteAccounts(value: unknown): { accounts: Record<string, StatisticsAccountMinuteUsage>; downloadedBytes: number; count: number } {
  const accounts: Record<string, StatisticsAccountMinuteUsage> = {};
  const record = asRecord(value);
  let downloadedBytes = 0;
  let count = 0;
  if (!record) {
    return { accounts, downloadedBytes, count };
  }
  for (const rawId in record) {
    const id = validAccountId(rawId);
    const usage = asRecord(record[rawId]);
    if (!id || !usage) {
      continue;
    }
    const provider = (typeof usage.provider === "string" ? usage.provider : String(usage.provider || "")) as DebridProvider;
    const rawBytes = usage.bytes;
    const bytes = typeof rawBytes === "number"
      ? (Number.isFinite(rawBytes) && rawBytes > 0 ? Math.floor(rawBytes) : 0)
      : finiteNonNegative(rawBytes);
    if (!providers.has(provider) || bytes <= 0) {
      continue;
    }
    accounts[id] = {
      provider,
      label: safeAccountLabel(usage.label, provider),
      bytes
    };
    downloadedBytes += bytes;
    count += 1;
  }
  return { accounts, downloadedBytes, count };
}

function minimumRetainedMinute(now: number): number {
  return minuteStart(now) - ((retainedMinuteCount - 1) * minuteMs);
}

function normalizeMinutes(value: unknown, now: number): StatisticsMinuteBucket[] {
  if (!Array.isArray(value) || value.length === 0) {
    return [];
  }
  const currentMinute = minuteStart(now);
  const minimumMinute = minimumRetainedMinute(now);
  const ordered: StatisticsMinuteBucket[] = [];
  let buckets: Map<number, StatisticsMinuteBucket> | null = null;
  let lastMinute = -1;
  for (let i = 0; i < value.length; i += 1) {
    const record = asRecord(value[i]);
    if (!record) {
      continue;
    }
    const minute = minuteStart(Number(record.minute));
    if (minute < minimumMinute || minute > currentMinute) {
      continue;
    }
    const normalizedAccounts = normalizeMinuteAccounts(record.accounts);
    if (normalizedAccounts.count === 0) {
      continue;
    }
    if (buckets === null && minute > lastMinute) {
      ordered.push({
        minute,
        downloadedBytes: normalizedAccounts.downloadedBytes,
        accounts: normalizedAccounts.accounts
      });
      lastMinute = minute;
      continue;
    }
    if (buckets === null) {
      buckets = new Map<number, StatisticsMinuteBucket>();
      for (let j = 0; j < ordered.length; j += 1) {
        buckets.set(ordered[j].minute, ordered[j]);
      }
      ordered.length = 0;
    }
    let target = buckets.get(minute);
    if (!target) {
      buckets.set(minute, {
        minute,
        downloadedBytes: normalizedAccounts.downloadedBytes,
        accounts: normalizedAccounts.accounts
      });
      continue;
    }
    for (const id in normalizedAccounts.accounts) {
      if (!Object.prototype.hasOwnProperty.call(normalizedAccounts.accounts, id)) continue;
      const usage = normalizedAccounts.accounts[id];
      const existing = target.accounts[id];
      if (existing && existing.provider === usage.provider) {
        existing.bytes += usage.bytes;
        existing.label = usage.label;
      } else {
        target.accounts[id] = { ...usage };
      }
    }
    let totalBytes = 0;
    for (const id in target.accounts) {
      if (!Object.prototype.hasOwnProperty.call(target.accounts, id)) continue;
      totalBytes += target.accounts[id].bytes;
    }
    target.downloadedBytes = totalBytes;
  }
  if (buckets === null) {
    return ordered.length > retainedMinuteCount ? ordered.slice(-retainedMinuteCount) : ordered;
  }
  return [...buckets.values()]
    .sort((left, right) => left.minute - right.minute)
    .slice(-retainedMinuteCount);
}

function normalizeAccountBuckets(value: unknown): { accounts: Record<string, StatisticsAccountBucket>; count: number; totalBytes: number } {
  const accounts: Record<string, StatisticsAccountBucket> = {};
  const record = asRecord(value);
  let count = 0;
  let totalBytes = 0;
  if (!record) {
    return { accounts, count, totalBytes };
  }
  for (const rawId in record) {
    if (!Object.prototype.hasOwnProperty.call(record, rawId)) continue;
    const id = validAccountId(rawId);
    const usage = asRecord(record[rawId]);
    const provider = String(usage?.provider || "") as DebridProvider;
    const bytes = finiteNonNegative(usage?.bytes);
    const completed = finiteNonNegative(usage?.completed);
    const failed = finiteNonNegative(usage?.failed);
    if (!id || !providers.has(provider) || (bytes <= 0 && completed <= 0 && failed <= 0)) {
      continue;
    }
    accounts[id] = {
      provider,
      label: safeAccountLabel(usage?.label, provider),
      bytes,
      completed,
      failed
    };
    count += 1;
    totalBytes += bytes;
  }
  return { accounts, count, totalBytes };
}

function normalizeHours(
  value: unknown,
  minutes: readonly StatisticsMinuteBucket[],
  now: number,
  minuteSumsOverride?: Map<number, Record<string, StatisticsAccountMinuteUsage>>
): StatisticsHourBucket[] {
  const currentHour = hourStart(now);
  const minimumHour = minimumRetainedHour(now);
  const buckets = new Map<number, StatisticsHourBucket>();
  const rawHours = Array.isArray(value) ? value : [];
  for (let i = 0; i < rawHours.length; i += 1) {
    const record = asRecord(rawHours[i]);
    if (!record) {
      continue;
    }
    const hour = hourStart(Number(record.hour));
    if (hour < minimumHour || hour > currentHour) {
      continue;
    }
    const normalizedAccounts = normalizeAccountBuckets(record.accounts);
    const downloadedBytes = finiteNonNegative(record.downloadedBytes);
    const measuredBytes = finiteNonNegative(record.measuredBytes);
    const completedFiles = finiteNonNegative(record.completedFiles);
    const failedFiles = finiteNonNegative(record.failedFiles);
    const activeDownloadMs = finiteNonNegative(record.activeDownloadMs);
    if (
      normalizedAccounts.count === 0
      && downloadedBytes <= 0
      && completedFiles <= 0
      && failedFiles <= 0
      && activeDownloadMs <= 0
    ) {
      continue;
    }
    const existingBucket = buckets.get(hour);
    if (!existingBucket) {
      buckets.set(hour, {
        hour,
        downloadedBytes: Math.max(downloadedBytes, normalizedAccounts.totalBytes),
        measuredBytes,
        completedFiles,
        failedFiles,
        activeDownloadMs,
        accounts: normalizedAccounts.accounts
      });
      continue;
    }
    existingBucket.downloadedBytes += downloadedBytes;
    existingBucket.measuredBytes += measuredBytes;
    existingBucket.completedFiles += completedFiles;
    existingBucket.failedFiles += failedFiles;
    existingBucket.activeDownloadMs += activeDownloadMs;
    for (const id in normalizedAccounts.accounts) {
      if (!Object.prototype.hasOwnProperty.call(normalizedAccounts.accounts, id)) continue;
      const usage = normalizedAccounts.accounts[id];
      const existing = existingBucket.accounts[id];
      if (existing && existing.provider === usage.provider) {
        existing.bytes += usage.bytes;
        existing.completed += usage.completed;
        existing.failed += usage.failed;
        existing.label = usage.label;
      } else {
        existingBucket.accounts[id] = { ...usage };
      }
    }
    let accountsBytes = 0;
    for (const id in existingBucket.accounts) {
      if (!Object.prototype.hasOwnProperty.call(existingBucket.accounts, id)) continue;
      accountsBytes += existingBucket.accounts[id].bytes;
    }
    existingBucket.downloadedBytes = Math.max(existingBucket.downloadedBytes, accountsBytes);
  }

  let minuteSumsByHour = minuteSumsOverride;
  if (!minuteSumsByHour) {
    minuteSumsByHour = new Map<number, Record<string, StatisticsAccountMinuteUsage>>();
    for (let i = 0; i < minutes.length; i += 1) {
      const minuteBucket = minutes[i];
      const hour = hourStart(minuteBucket.minute);
      if (hour < minimumHour || hour > currentHour) {
        continue;
      }
      let hourMap = minuteSumsByHour.get(hour);
      if (!hourMap) {
        hourMap = {};
        minuteSumsByHour.set(hour, hourMap);
      }
      for (const id in minuteBucket.accounts) {
        if (!Object.prototype.hasOwnProperty.call(minuteBucket.accounts, id)) continue;
        const usage = minuteBucket.accounts[id];
        const existing = hourMap[id];
        if (existing && existing.provider === usage.provider) {
          existing.bytes += usage.bytes;
          existing.label = usage.label;
        } else {
          hourMap[id] = { provider: usage.provider, label: usage.label, bytes: usage.bytes };
        }
      }
    }
  }

  for (const [hour, minuteAccounts] of minuteSumsByHour.entries()) {
    const target = buckets.get(hour) ?? {
      hour,
      downloadedBytes: 0,
      measuredBytes: 0,
      completedFiles: 0,
      failedFiles: 0,
      activeDownloadMs: 0,
      accounts: {}
    };
    for (const id in minuteAccounts) {
      if (!Object.prototype.hasOwnProperty.call(minuteAccounts, id)) continue;
      const usage = minuteAccounts[id];
      const existing = target.accounts[id];
      if (existing && existing.provider === usage.provider) {
        if (usage.bytes > existing.bytes) {
          existing.bytes = usage.bytes;
        }
        existing.label = usage.label;
      } else {
        target.accounts[id] = {
          provider: usage.provider,
          label: usage.label,
          bytes: usage.bytes,
          completed: 0,
          failed: 0
        };
      }
    }
    let accountsBytes = 0;
    for (const id in target.accounts) {
      if (!Object.prototype.hasOwnProperty.call(target.accounts, id)) continue;
      accountsBytes += target.accounts[id].bytes;
    }
    target.downloadedBytes = Math.max(target.downloadedBytes, accountsBytes);
    buckets.set(hour, target);
  }

  return [...buckets.values()]
    .sort((left, right) => left.hour - right.hour)
    .slice(-retainedHourCount);
}

function emptyProviderBucket(): StatisticsProviderBucket {
  return { bytes: 0, completed: 0, failed: 0 };
}

function emptyDay(day: string): StatisticsDayBucket {
  return {
    day,
    downloadedBytes: 0,
    measuredBytes: 0,
    completedFiles: 0,
    failedFiles: 0,
    activeDownloadMs: 0,
    providers: {}
  };
}

function normalizeProviderBucket(value: unknown): StatisticsProviderBucket {
  const record = asRecord(value);
  return {
    bytes: finiteNonNegative(record?.bytes),
    completed: finiteNonNegative(record?.completed),
    failed: finiteNonNegative(record?.failed)
  };
}

function normalizeProviderSeedBaseline(value: unknown): Partial<Record<DebridProvider, number>> | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const baseline: Partial<Record<DebridProvider, number>> = {};
  for (const [provider, bytes] of Object.entries(record)) {
    if (providers.has(provider as DebridProvider)) {
      baseline[provider as DebridProvider] = finiteInteger(bytes);
    }
  }
  return baseline;
}

function normalizeDay(value: unknown): StatisticsDayBucket | null {
  const record = asRecord(value);
  const day = String(record?.day || "");
  if (!DAY_KEY_RE.test(day)) {
    return null;
  }
  const rawProviders = asRecord(record?.providers);
  const normalizedProviders: Partial<Record<DebridProvider, StatisticsProviderBucket>> = {};
  if (rawProviders) {
    for (const provider in rawProviders) {
      if (!Object.prototype.hasOwnProperty.call(rawProviders, provider)) continue;
      if (providers.has(provider as DebridProvider)) {
        normalizedProviders[provider as DebridProvider] = normalizeProviderBucket(rawProviders[provider]);
      }
    }
  }
  const normalizedAccounts = normalizeAccountBuckets(record?.accounts);
  return {
    day,
    downloadedBytes: finiteNonNegative(record?.downloadedBytes),
    measuredBytes: finiteNonNegative(record?.measuredBytes),
    completedFiles: finiteNonNegative(record?.completedFiles),
    failedFiles: finiteNonNegative(record?.failedFiles),
    activeDownloadMs: finiteNonNegative(record?.activeDownloadMs),
    providers: normalizedProviders,
    ...(normalizedAccounts.count > 0 ? { accounts: normalizedAccounts.accounts } : {})
  };
}

function isPureBytesOnlyDay(day: StatisticsDayBucket): boolean {
  return day.completedFiles === 0 && day.failedFiles === 0 && day.activeDownloadMs === 0;
}

export function createStatisticsLedger(now = Date.now()): StatisticsLedger {
  return { version: 2, startedAt: now, minuteTrackingStartedAt: now, days: [], minutes: [] };
}

function normalizeStatisticsLedgerInternal(value: unknown, now: number, includeMinutes: boolean): StatisticsLedger {
  const record = asRecord(value);
  if (!record) {
    return createStatisticsLedger(now);
  }
  const byDay = new Map<string, StatisticsDayBucket>();
  const rawDays = Array.isArray(record.days) ? record.days : [];
  for (let i = 0; i < rawDays.length; i += 1) {
    const day = normalizeDay(rawDays[i]);
    if (day) {
      byDay.set(day.day, day);
    }
  }
  const daysNeedingBackfill = new Map<string, StatisticsDayBucket>();
  for (const [dayKey, day] of byDay.entries()) {
    if (!day.accounts) {
      daysNeedingBackfill.set(dayKey, day);
    }
  }

  let normalizedMinutes: StatisticsMinuteBucket[] = [];
  let normalizedHours: StatisticsHourBucket[];

  if (includeMinutes) {
    normalizedMinutes = normalizeMinutes(record.minutes, now);
    normalizedHours = normalizeHours(record.hours, normalizedMinutes, now);
    if (daysNeedingBackfill.size > 0 && normalizedMinutes.length > 0) {
      const backfilledByDay = new Map<string, Record<string, StatisticsAccountBucket>>();
      for (let i = 0; i < normalizedMinutes.length; i += 1) {
        const minuteBucket = normalizedMinutes[i];
        const dayKey = dayKeyForEpoch(minuteBucket.minute);
        if (!daysNeedingBackfill.has(dayKey)) {
          continue;
        }
        let accounts = backfilledByDay.get(dayKey);
        if (!accounts) {
          accounts = {};
          backfilledByDay.set(dayKey, accounts);
        }
        for (const id in minuteBucket.accounts) {
          if (!Object.prototype.hasOwnProperty.call(minuteBucket.accounts, id)) continue;
          const usage = minuteBucket.accounts[id];
          const existing = accounts[id];
          if (existing && existing.provider === usage.provider) {
            existing.bytes += usage.bytes;
            existing.label = usage.label;
          } else {
            accounts[id] = {
              provider: usage.provider,
              label: usage.label,
              bytes: usage.bytes,
              completed: 0,
              failed: 0
            };
          }
        }
      }
      for (const [dayKey, accounts] of backfilledByDay.entries()) {
        const day = daysNeedingBackfill.get(dayKey);
        if (day) {
          day.accounts = accounts;
        }
      }
    }
  } else {
    const rawMinutes = Array.isArray(record.minutes) ? record.minutes : [];
    const currentMinute = minuteStart(now);
    const minimumMinute = minimumRetainedMinute(now);
    const currentHour = hourStart(now);
    const minimumHour = minimumRetainedHour(now);
    const minuteSumsByHour = new Map<number, Record<string, StatisticsAccountMinuteUsage>>();
    const needDayBackfill = daysNeedingBackfill.size > 0;
    const backfilledByDay = needDayBackfill ? new Map<string, Record<string, StatisticsAccountBucket>>() : null;
    let cachedHour = -1;
    let cachedHourMap: Record<string, StatisticsAccountMinuteUsage> | undefined;
    let cachedHourRawLabels: Record<string, unknown> | undefined;
    for (let i = 0; i < rawMinutes.length; i += 1) {
      const entry = asRecord(rawMinutes[i]);
      if (!entry) continue;
      const rawMin = entry.minute;
      const minute = typeof rawMin === "number" && Number.isFinite(rawMin) && rawMin >= 0
        ? Math.floor(rawMin / minuteMs) * minuteMs
        : minuteStart(Number(rawMin));
      if (minute < minimumMinute || minute > currentMinute) continue;
      const rawAccounts = asRecord(entry.accounts);
      if (!rawAccounts) continue;
      const hour = Math.floor(minute / hourMs) * hourMs;
      const inHourWindow = hour >= minimumHour && hour <= currentHour;
      let dayKey = "";
      let dayAccounts: Record<string, StatisticsAccountBucket> | undefined;
      if (needDayBackfill) {
        dayKey = dayKeyForEpoch(minute);
        if (daysNeedingBackfill.has(dayKey)) {
          dayAccounts = backfilledByDay!.get(dayKey);
        } else {
          dayKey = "";
        }
      }
      if (!inHourWindow && !dayKey) continue;
      let hourMap: Record<string, StatisticsAccountMinuteUsage> | undefined;
      let hourRawLabels: Record<string, unknown> | undefined;
      if (inHourWindow) {
        if (hour === cachedHour) {
          hourMap = cachedHourMap;
          hourRawLabels = cachedHourRawLabels;
        } else {
          hourMap = minuteSumsByHour.get(hour);
          cachedHour = hour;
          cachedHourMap = hourMap;
          cachedHourRawLabels = undefined;
          hourRawLabels = undefined;
        }
      }
      for (const rawId in rawAccounts) {
        const id = validAccountId(rawId);
        const usage = asRecord(rawAccounts[rawId]);
        if (!id || !usage) continue;
        const provider = (typeof usage.provider === "string" ? usage.provider : String(usage.provider || "")) as DebridProvider;
        const rawBytes = usage.bytes;
        const bytes = typeof rawBytes === "number"
          ? (Number.isFinite(rawBytes) && rawBytes > 0 ? Math.floor(rawBytes) : 0)
          : finiteNonNegative(rawBytes);
        if (!providers.has(provider) || bytes <= 0) continue;
        const rawLabel = usage.label;
        if (inHourWindow) {
          if (!hourMap) {
            hourMap = {};
            minuteSumsByHour.set(hour, hourMap);
            cachedHourMap = hourMap;
          }
          if (!hourRawLabels) {
            hourRawLabels = {};
            cachedHourRawLabels = hourRawLabels;
          }
          const existing = hourMap[id];
          if (existing && existing.provider === provider) {
            existing.bytes += bytes;
            if (hourRawLabels[id] !== rawLabel) {
              existing.label = safeAccountLabel(rawLabel, provider);
              hourRawLabels[id] = rawLabel;
            }
          } else {
            hourMap[id] = { provider, label: safeAccountLabel(rawLabel, provider), bytes };
            hourRawLabels[id] = rawLabel;
          }
        }
        if (dayKey) {
          const label = inHourWindow && hourMap ? hourMap[id].label : safeAccountLabel(rawLabel, provider);
          if (!dayAccounts) {
            dayAccounts = {};
            backfilledByDay!.set(dayKey, dayAccounts);
          }
          const existingDay = dayAccounts[id];
          if (existingDay && existingDay.provider === provider) {
            existingDay.bytes += bytes;
            existingDay.label = label;
          } else {
            dayAccounts[id] = { provider, label, bytes, completed: 0, failed: 0 };
          }
        }
      }
    }
    if (backfilledByDay) {
      for (const [dayKey, accounts] of backfilledByDay.entries()) {
        const day = daysNeedingBackfill.get(dayKey);
        if (day) {
          day.accounts = accounts;
        }
      }
    }
    normalizedHours = normalizeHours(record.hours, [], now, minuteSumsByHour);
  }

  const providerSeedSuppressedDay = DAY_KEY_RE.test(String(record.providerSeedSuppressedDay || ""))
    ? String(record.providerSeedSuppressedDay)
    : undefined;
  const providerBytesOnlyDays = [...new Set(
    (Array.isArray(record.providerBytesOnlyDays) ? record.providerBytesOnlyDays : [])
      .map((day) => String(day || ""))
      .filter((day) => {
        if (!DAY_KEY_RE.test(day)) return false;
        const entry = byDay.get(day);
        return Boolean(entry && isPureBytesOnlyDay(entry));
      })
  )].sort();
  return {
    version: 2,
    startedAt: finiteNonNegative(record.startedAt) || now,
    minuteTrackingStartedAt: Math.min(finiteNonNegative(record.minuteTrackingStartedAt) || now, now),
    providerSeedSuppressedDay,
    providerSeedBaselineBytes: providerSeedSuppressedDay
      ? normalizeProviderSeedBaseline(record.providerSeedBaselineBytes)
      : undefined,
    providerBytesOnlyDays: providerBytesOnlyDays.length > 0 ? providerBytesOnlyDays : undefined,
    days: [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day)),
    ...(normalizedHours.length > 0 ? { hours: normalizedHours } : {}),
    minutes: normalizedMinutes
  };
}

export function normalizeStatisticsLedger(value: unknown, now = Date.now()): StatisticsLedger {
  return normalizeStatisticsLedgerInternal(value, now, true);
}

export function projectStatisticsLedger(ledger: StatisticsLedger, now = Date.now()): StatisticsLedger {
  return normalizeStatisticsLedgerInternal(ledger, now, false);
}

function mutableHour(ledger: StatisticsLedger, epochMs: number): StatisticsHourBucket {
  const hour = hourStart(epochMs);
  if (!ledger.hours) {
    ledger.hours = [];
  }
  const last = ledger.hours[ledger.hours.length - 1];
  if (last && last.hour === hour) {
    return last;
  }
  const minimumHour = minimumRetainedHour(epochMs);
  ledger.hours = ledger.hours.filter((entry) => entry.hour >= minimumHour && entry.hour <= hour);
  let bucket = ledger.hours.find((entry) => entry.hour === hour);
  if (!bucket) {
    const previousLast = ledger.hours[ledger.hours.length - 1];
    bucket = {
      hour,
      downloadedBytes: 0,
      measuredBytes: 0,
      completedFiles: 0,
      failedFiles: 0,
      activeDownloadMs: 0,
      accounts: {}
    };
    ledger.hours.push(bucket);
    if (previousLast && hour < previousLast.hour) {
      ledger.hours.sort((left, right) => left.hour - right.hour);
    }
    if (ledger.hours.length > retainedHourCount) {
      ledger.hours.splice(0, ledger.hours.length - retainedHourCount);
    }
  }
  return bucket;
}

function addAccountUsageToMap(
  accounts: Record<string, StatisticsAccountBucket>,
  id: string,
  provider: DebridProvider,
  label: string,
  byteDelta: number,
  outcome?: "completed" | "failed"
): void {
  const existing = accounts[id];
  if (existing && existing.provider === provider) {
    existing.bytes += byteDelta;
    existing.label = label;
    if (outcome === "completed") existing.completed += 1;
    else if (outcome === "failed") existing.failed += 1;
    return;
  }
  accounts[id] = {
    provider,
    label,
    bytes: byteDelta,
    completed: outcome === "completed" ? 1 : 0,
    failed: outcome === "failed" ? 1 : 0
  };
}

export function addStatisticsAccountBytesInPlace(
  ledger: StatisticsLedger,
  provider: DebridProvider,
  byteDelta: number,
  accountId?: string,
  accountLabel?: string,
  epochMs = Date.now()
): StatisticsAccountUsage | null {
  const bytes = finiteNonNegative(byteDelta);
  if (bytes <= 0 || !providers.has(provider)) {
    return null;
  }
  const minute = minuteStart(epochMs);
  const id = validAccountId(accountId) ?? fallbackAccountId(provider);
  const label = safeAccountLabel(accountLabel, provider);
  let bucket: StatisticsMinuteBucket | undefined = ledger.minutes[ledger.minutes.length - 1];
  if (!bucket || bucket.minute !== minute) {
    const minimumMinute = minimumRetainedMinute(epochMs);
    if (bucket && minute > bucket.minute) {
      let dropCount = 0;
      while (dropCount < ledger.minutes.length && ledger.minutes[dropCount].minute < minimumMinute) {
        dropCount += 1;
      }
      if (dropCount > 0) {
        ledger.minutes.splice(0, dropCount);
      }
      bucket = { minute, downloadedBytes: 0, accounts: {} };
      ledger.minutes.push(bucket);
      if (ledger.minutes.length > retainedMinuteCount) {
        ledger.minutes.splice(0, ledger.minutes.length - retainedMinuteCount);
      }
    } else {
      ledger.minutes = ledger.minutes.filter((entry) => entry.minute >= minimumMinute && entry.minute <= minute);
      bucket = ledger.minutes.find((entry) => entry.minute === minute);
      if (!bucket) {
        const previousLast = ledger.minutes[ledger.minutes.length - 1];
        bucket = { minute, downloadedBytes: 0, accounts: {} };
        ledger.minutes.push(bucket);
        if (previousLast && minute < previousLast.minute) {
          ledger.minutes.sort((left, right) => left.minute - right.minute);
        }
        if (ledger.minutes.length > retainedMinuteCount) {
          ledger.minutes.splice(0, ledger.minutes.length - retainedMinuteCount);
        }
      }
    }
  }
  if (!bucket) {
    return null;
  }
  const existing = bucket.accounts[id];
  if (existing && existing.provider === provider) {
    existing.bytes += bytes;
    existing.label = label;
    bucket.downloadedBytes += bytes;
  } else {
    const previousBytes = existing ? existing.bytes : 0;
    bucket.accounts[id] = { provider, label, bytes };
    bucket.downloadedBytes = Math.max(0, bucket.downloadedBytes - previousBytes) + bytes;
  }
  const hourBucket = mutableHour(ledger, epochMs);
  hourBucket.downloadedBytes += bytes;
  hourBucket.measuredBytes += bytes;
  addAccountUsageToMap(hourBucket.accounts, id, provider, label, bytes);
  return { id, provider, label, bytes };
}

function compareRollingAccounts(left: StatisticsAccountUsage, right: StatisticsAccountUsage): number {
  return right.bytes - left.bytes
    || labelCollator.compare(left.label, right.label)
    || left.id.localeCompare(right.id);
}

function aggregateRollingAccountStatistics(ledger: StatisticsLedger, now: number): StatisticsRolling24Hours {
  const currentMinute = minuteStart(now);
  const from = minuteStart(now - rollingWindowMs);
  const accounts = new Map<string, StatisticsAccountUsage>();
  for (const bucket of ledger.minutes) {
    if (bucket.minute < from || bucket.minute > currentMinute) {
      continue;
    }
    for (const [id, usage] of Object.entries(bucket.accounts)) {
      const existing = accounts.get(id);
      if (existing && existing.provider === usage.provider) {
        existing.bytes += usage.bytes;
        existing.label = usage.label;
      } else {
        accounts.set(id, { id, provider: usage.provider, label: usage.label, bytes: usage.bytes });
      }
    }
  }
  const rows = [...accounts.values()].sort(compareRollingAccounts);
  return {
    from,
    to: now,
    downloadedBytes: rows.reduce((total, account) => total + account.bytes, 0),
    accounts: rows
  };
}

export class RollingAccountStatisticsAccumulator {
  private ledger: StatisticsLedger;
  private minute = -1;
  private aggregate: StatisticsRolling24Hours;
  private accountsByKey = new Map<string, StatisticsAccountUsage>();
  private sortDirty = false;

  public constructor(ledger: StatisticsLedger, now = Date.now()) {
    this.ledger = ledger;
    this.aggregate = aggregateRollingAccountStatistics(ledger, now);
    this.indexAggregateAccounts();
    this.minute = minuteStart(now);
  }

  public record(
    provider: DebridProvider,
    byteDelta: number,
    accountId?: string,
    accountLabel?: string,
    epochMs = Date.now()
  ): void {
    const recordedMinute = minuteStart(epochMs);
    this.refreshForMinute(recordedMinute, epochMs);
    const recorded = addStatisticsAccountBytesInPlace(
      this.ledger,
      provider,
      byteDelta,
      accountId,
      accountLabel,
      epochMs
    );
    if (!recorded || recordedMinute < this.aggregate.from || recordedMinute > this.minute) {
      return;
    }
    const accountKey = `${recorded.provider}\0${recorded.id}`;
    const existing = this.accountsByKey.get(accountKey);
    if (existing) {
      existing.bytes += recorded.bytes;
      existing.label = recorded.label;
    } else {
      const entry = { ...recorded };
      this.aggregate.accounts.push(entry);
      this.accountsByKey.set(accountKey, entry);
    }
    this.aggregate.downloadedBytes += recorded.bytes;
    this.sortDirty = true;
    this.aggregate.to = epochMs;
  }

  public snapshot(now = Date.now()): StatisticsRolling24Hours {
    this.refresh(now);
    if (this.sortDirty) {
      this.aggregate.accounts.sort(compareRollingAccounts);
      this.sortDirty = false;
    }
    return {
      ...this.aggregate,
      to: now,
      accounts: this.aggregate.accounts.map((account) => ({ ...account }))
    };
  }

  public reset(ledger: StatisticsLedger, now = Date.now()): void {
    this.ledger = ledger;
    this.minute = minuteStart(now);
    this.aggregate = aggregateRollingAccountStatistics(ledger, now);
    this.indexAggregateAccounts();
    this.sortDirty = false;
  }

  private indexAggregateAccounts(): void {
    this.accountsByKey.clear();
    for (const account of this.aggregate.accounts) {
      this.accountsByKey.set(`${account.provider}\0${account.id}`, account);
    }
  }

  private refresh(now: number): void {
    this.refreshForMinute(minuteStart(now), now);
  }

  private refreshForMinute(currentMinute: number, now: number): void {
    if (currentMinute === this.minute) {
      return;
    }
    this.minute = currentMinute;
    this.aggregate = aggregateRollingAccountStatistics(this.ledger, now);
    this.indexAggregateAccounts();
    this.sortDirty = false;
  }
}

function updateDay(
  ledger: StatisticsLedger,
  epochMs: number,
  update: (day: StatisticsDayBucket) => void
): StatisticsLedger {
  const normalized = normalizeStatisticsLedger(ledger, epochMs);
  const key = dayKeyForEpoch(epochMs);
  const days = normalized.days.map((day) => ({ ...day, providers: { ...day.providers } }));
  let day = days.find((entry) => entry.day === key);
  if (!day) {
    day = emptyDay(key);
    days.push(day);
    days.sort((left, right) => left.day.localeCompare(right.day));
  }
  update(day);
  return { ...normalized, days };
}

function mutableDay(ledger: StatisticsLedger, epochMs: number): StatisticsDayBucket {
  const key = dayKeyForEpoch(epochMs);
  const last = ledger.days[ledger.days.length - 1];
  if (last && last.day === key) {
    return last;
  }
  let day = ledger.days.find((entry) => entry.day === key);
  if (!day) {
    day = emptyDay(key);
    ledger.days.push(day);
    if (last && key < last.day) {
      ledger.days.sort((left, right) => left.day.localeCompare(right.day));
    }
  }
  return day;
}

function markProviderBytesOnlyDay(ledger: StatisticsLedger, dayKey: string): StatisticsLedger {
  return {
    ...ledger,
    providerBytesOnlyDays: [...new Set([...(ledger.providerBytesOnlyDays ?? []), dayKey])].sort()
  };
}

export function seedStatisticsDayProviderBytes(
  ledger: StatisticsLedger,
  usage: Partial<Record<DebridProvider, number>>,
  epochMs = Date.now()
): StatisticsLedger {
  const normalized = normalizeStatisticsLedger(ledger, epochMs);
  const dayKey = dayKeyForEpoch(epochMs);
  if (normalized.providerSeedSuppressedDay === dayKey) {
    const baseline = normalized.providerSeedBaselineBytes;
    if (!baseline) {
      return normalized;
    }
    const deltas: Partial<Record<DebridProvider, number>> = {};
    for (const [provider, rawBytes] of Object.entries(usage) as Array<[DebridProvider, number | undefined]>) {
      if (!providers.has(provider)) continue;
      const delta = Math.max(0, finiteNonNegative(rawBytes) - finiteInteger(baseline[provider]));
      if (delta > 0) {
        deltas[provider] = delta;
      }
    }
    if (Object.keys(deltas).length === 0) {
      return normalized;
    }
    let recovered = false;
    const seeded = updateDay(normalized, epochMs, (day) => {
      for (const [provider, bytes] of Object.entries(deltas) as Array<[DebridProvider, number]>) {
        const existing = day.providers[provider] ?? emptyProviderBucket();
        recovered ||= bytes > existing.bytes;
        existing.bytes = Math.max(existing.bytes, bytes);
        day.providers[provider] = existing;
      }
      day.downloadedBytes = Math.max(
        day.downloadedBytes,
        Object.values(day.providers).reduce((total, bucket) => total + finiteNonNegative(bucket?.bytes), 0)
      );
    });
    const seededDay = seeded.days.find((entry) => entry.day === dayKey);
    return recovered && seededDay && isPureBytesOnlyDay(seededDay) ? markProviderBytesOnlyDay(seeded, dayKey) : seeded;
  }
  let recovered = false;
  const seeded = updateDay(normalized, epochMs, (day) => {
    for (const [provider, rawBytes] of Object.entries(usage) as Array<[DebridProvider, number | undefined]>) {
      if (!providers.has(provider)) continue;
      const bytes = finiteNonNegative(rawBytes);
      const existing = day.providers[provider] ?? emptyProviderBucket();
      recovered ||= bytes > existing.bytes;
      existing.bytes = Math.max(existing.bytes, bytes);
      day.providers[provider] = existing;
    }
    day.downloadedBytes = Math.max(
      day.downloadedBytes,
      Object.values(day.providers).reduce((total, bucket) => total + finiteNonNegative(bucket?.bytes), 0)
    );
  });
  const current = normalized.providerSeedSuppressedDay && normalized.providerSeedSuppressedDay !== dayKey
    ? { ...seeded, providerSeedSuppressedDay: undefined, providerSeedBaselineBytes: undefined }
    : seeded;
  const currentDay = current.days.find((entry) => entry.day === dayKey);
  return recovered && currentDay && isPureBytesOnlyDay(currentDay) ? markProviderBytesOnlyDay(current, dayKey) : current;
}

export function rebaseStatisticsProviderSeedBaseline(
  ledger: StatisticsLedger,
  provider: DebridProvider,
  providerUsageBytes: number,
  epochMs = Date.now()
): StatisticsLedger {
  const normalized = normalizeStatisticsLedger(ledger, epochMs);
  const dayKey = dayKeyForEpoch(epochMs);
  if (!providers.has(provider)) {
    return normalized;
  }
  const activeBaseline = normalized.providerSeedSuppressedDay === dayKey
    ? normalized.providerSeedBaselineBytes
    : {};
  if (normalized.providerSeedSuppressedDay === dayKey && activeBaseline === undefined) {
    return normalized;
  }
  const providerBytes = finiteNonNegative(
    normalized.days.find((day) => day.day === dayKey)?.providers[provider]?.bytes
  );
  return {
    ...normalized,
    providerSeedSuppressedDay: dayKey,
    providerSeedBaselineBytes: {
      ...activeBaseline,
      [provider]: finiteNonNegative(providerUsageBytes) - providerBytes
    }
  };
}

export function suppressStatisticsProviderSeedForDay(
  ledger: StatisticsLedger,
  epochMs = Date.now(),
  baselineUsage?: Partial<Record<DebridProvider, number>>
): StatisticsLedger {
  return {
    ...normalizeStatisticsLedger(ledger, epochMs),
    providerSeedSuppressedDay: dayKeyForEpoch(epochMs),
    providerSeedBaselineBytes: baselineUsage === undefined
      ? undefined
      : normalizeProviderSeedBaseline(baselineUsage) ?? {}
  };
}

export function recordStatisticsBytes(
  ledger: StatisticsLedger,
  provider: DebridProvider,
  byteDelta: number,
  epochMs = Date.now(),
  accountId?: string,
  accountLabel?: string
): StatisticsLedger {
  const bytes = finiteNonNegative(byteDelta);
  if (bytes <= 0 || !providers.has(provider)) {
    return normalizeStatisticsLedger(ledger, epochMs);
  }
  const updated = updateDay(ledger, epochMs, (day) => {
    day.downloadedBytes += bytes;
    day.measuredBytes += bytes;
    const bucket = day.providers[provider] ?? emptyProviderBucket();
    bucket.bytes += bytes;
    day.providers[provider] = bucket;
    if (accountId !== undefined || accountLabel !== undefined) {
      const id = validAccountId(accountId) ?? fallbackAccountId(provider);
      const label = safeAccountLabel(accountLabel, provider);
      if (!day.accounts) {
        day.accounts = {};
      }
      addAccountUsageToMap(day.accounts, id, provider, label, bytes);
    }
  });
  const hourBucket = mutableHour(updated, epochMs);
  hourBucket.downloadedBytes += bytes;
  hourBucket.measuredBytes += bytes;
  const id = validAccountId(accountId) ?? fallbackAccountId(provider);
  const label = safeAccountLabel(accountLabel, provider);
  addAccountUsageToMap(hourBucket.accounts, id, provider, label, bytes);
  return updated;
}

export function addStatisticsBytesInPlace(
  ledger: StatisticsLedger,
  provider: DebridProvider,
  byteDelta: number,
  epochMs = Date.now(),
  accountId?: string,
  accountLabel?: string
): void {
  const bytes = finiteNonNegative(byteDelta);
  if (bytes <= 0 || !providers.has(provider)) return;
  const day = mutableDay(ledger, epochMs);
  day.downloadedBytes += bytes;
  day.measuredBytes += bytes;
  const bucket = day.providers[provider] ?? emptyProviderBucket();
  bucket.bytes += bytes;
  day.providers[provider] = bucket;
  if (accountId !== undefined || accountLabel !== undefined) {
    const id = validAccountId(accountId) ?? fallbackAccountId(provider);
    const label = safeAccountLabel(accountLabel, provider);
    if (!day.accounts) {
      day.accounts = {};
    }
    addAccountUsageToMap(day.accounts, id, provider, label, bytes);
  }
}

export function recordStatisticsOutcome(
  ledger: StatisticsLedger,
  provider: DebridProvider | null | undefined,
  outcome: "completed" | "failed",
  epochMs = Date.now(),
  accountId?: string,
  accountLabel?: string
): StatisticsLedger {
  const updated = updateDay(ledger, epochMs, (day) => {
    if (outcome === "completed") {
      day.completedFiles += 1;
    } else {
      day.failedFiles += 1;
    }
    if (!provider || !providers.has(provider)) {
      return;
    }
    const bucket = day.providers[provider] ?? emptyProviderBucket();
    bucket[outcome] += 1;
    day.providers[provider] = bucket;
    if (accountId !== undefined || accountLabel !== undefined) {
      const id = validAccountId(accountId) ?? fallbackAccountId(provider);
      const label = safeAccountLabel(accountLabel, provider);
      if (!day.accounts) {
        day.accounts = {};
      }
      addAccountUsageToMap(day.accounts, id, provider, label, 0, outcome);
    }
  });
  const hourBucket = mutableHour(updated, epochMs);
  hourBucket[outcome === "completed" ? "completedFiles" : "failedFiles"] += 1;
  if (provider && providers.has(provider)) {
    const id = validAccountId(accountId) ?? fallbackAccountId(provider);
    const label = safeAccountLabel(accountLabel, provider);
    addAccountUsageToMap(hourBucket.accounts, id, provider, label, 0, outcome);
  }
  return updated;
}

export function addStatisticsOutcomeInPlace(
  ledger: StatisticsLedger,
  provider: DebridProvider | null | undefined,
  outcome: "completed" | "failed",
  epochMs = Date.now(),
  accountId?: string,
  accountLabel?: string
): void {
  const day = mutableDay(ledger, epochMs);
  day[outcome === "completed" ? "completedFiles" : "failedFiles"] += 1;
  const hourBucket = mutableHour(ledger, epochMs);
  hourBucket[outcome === "completed" ? "completedFiles" : "failedFiles"] += 1;
  if (!provider || !providers.has(provider)) return;
  const bucket = day.providers[provider] ?? emptyProviderBucket();
  bucket[outcome] += 1;
  day.providers[provider] = bucket;
  const id = validAccountId(accountId) ?? fallbackAccountId(provider);
  const label = safeAccountLabel(accountLabel, provider);
  if (!day.accounts) {
    day.accounts = {};
  }
  addAccountUsageToMap(day.accounts, id, provider, label, 0, outcome);
  addAccountUsageToMap(hourBucket.accounts, id, provider, label, 0, outcome);
}

function startOfNextLocalDay(epochMs: number): number {
  if (Number.isFinite(epochMs)) {
    ensureLocalDayBounds(epochMs);
    return cachedLocalDayEnd;
  }
  const date = new Date(epochMs);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

function startOfNextHour(epochMs: number): number {
  return hourStart(epochMs) + hourMs;
}

export function recordStatisticsActiveInterval(
  ledger: StatisticsLedger,
  startMs: number,
  endMs: number
): StatisticsLedger {
  let next = normalizeStatisticsLedger(ledger, startMs);
  let cursor = finiteNonNegative(startMs);
  const end = finiteNonNegative(endMs);
  while (cursor < end) {
    const boundary = Math.min(end, startOfNextLocalDay(cursor));
    const duration = Math.max(0, boundary - cursor);
    next = updateDay(next, cursor, (day) => {
      day.activeDownloadMs += duration;
    });
    cursor = boundary;
  }
  let hourCursor = finiteNonNegative(startMs);
  while (hourCursor < end) {
    const boundary = Math.min(end, startOfNextHour(hourCursor));
    const duration = Math.max(0, boundary - hourCursor);
    mutableHour(next, hourCursor).activeDownloadMs += duration;
    hourCursor = boundary;
  }
  return next;
}

export function addStatisticsActiveIntervalInPlace(
  ledger: StatisticsLedger,
  startMs: number,
  endMs: number
): void {
  let cursor = finiteNonNegative(startMs);
  const end = finiteNonNegative(endMs);
  while (cursor < end) {
    const boundary = Math.min(end, startOfNextLocalDay(cursor));
    mutableDay(ledger, cursor).activeDownloadMs += Math.max(0, boundary - cursor);
    cursor = boundary;
  }
  let hourCursor = finiteNonNegative(startMs);
  while (hourCursor < end) {
    const boundary = Math.min(end, startOfNextHour(hourCursor));
    mutableHour(ledger, hourCursor).activeDownloadMs += Math.max(0, boundary - hourCursor);
    hourCursor = boundary;
  }
}

export function loadStatisticsLedger(filePath: string, now = Date.now()): StatisticsLedger {
  try {
    if (!fs.existsSync(filePath)) {
      return createStatisticsLedger(now);
    }
    return normalizeStatisticsLedger(JSON.parse(fs.readFileSync(filePath, "utf8")), now);
  } catch {
    return createStatisticsLedger(now);
  }
}

export const STATISTICS_PERSIST_INTERVAL_MS = 30_000;

function statisticsPayload(ledger: StatisticsLedger): string {
  const latestHour = ledger.hours && ledger.hours.length > 0
    ? ledger.hours[ledger.hours.length - 1].hour
    : 0;
  const latestMinute = ledger.minutes.length > 0
    ? ledger.minutes[ledger.minutes.length - 1].minute
    : 0;
  const now = Date.now();
  const referenceNow = latestHour > 0 && latestHour < now - (retainedHourCount * hourMs)
    ? Math.max(latestHour, latestMinute, ledger.startedAt || 0)
    : now;
  return runtimePerformance.measureSync("statistics.encode", () => JSON.stringify(normalizeStatisticsLedger(ledger, referenceNow)));
}

function renameErrorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as NodeJS.ErrnoException).code || "")
    : "";
}

function isTransientRenameError(error: unknown): boolean {
  return ["EPERM", "EACCES", "EBUSY"].includes(renameErrorCode(error));
}

function renameStatisticsFileSync(tempPath: string, filePath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (error) {
      if (!isTransientRenameError(error) || attempt >= renameRetryDelaysMs.length) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, renameRetryDelaysMs[attempt]);
    }
  }
}

export function saveStatisticsLedger(filePath: string, ledger: StatisticsLedger): void {
  const state = statisticsSaveState(filePath);
  state.generation += 1;
  if (state.committing) {
    try { fs.unlinkSync(`${filePath}.async.tmp`); }
    catch (error) { if (renameErrorCode(error) !== "ENOENT") throw error; }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, statisticsPayload(ledger), "utf8");
    renameStatisticsFileSync(tempPath, filePath);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

interface StatisticsSave {
  encode: () => string;
  generation: number;
  waiters: Array<{ resolve(): void; reject(error: unknown): void }>;
}

interface StatisticsSaveState {
  generation: number;
  committing: boolean;
  queued: StatisticsSave | null;
  active: Promise<void> | null;
}

const statisticsSaves = new Map<string, StatisticsSaveState>();

function statisticsSaveState(filePath: string): StatisticsSaveState {
  let state = statisticsSaves.get(filePath);
  if (!state) {
    state = { generation: 0, committing: false, queued: null, active: null };
    statisticsSaves.set(filePath, state);
  }
  return state;
}

async function writeStatisticsPayload(filePath: string, save: StatisticsSave, state: StatisticsSaveState): Promise<void> {
  if (save.generation !== state.generation) return;
  const payload = save.encode();
  if (save.generation !== state.generation) return;
  const tempPath = `${filePath}.async.tmp`;
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await runtimePerformance.measure("statistics.write", () => fsp.writeFile(tempPath, payload, "utf8"));
    for (let attempt = 0; ; attempt += 1) {
      if (save.generation !== state.generation) return;
      try {
        state.committing = true;
        await runtimePerformance.measure("statistics.commit", () => fsp.rename(tempPath, filePath));
        return;
      } catch (error) {
        if (save.generation !== state.generation) return;
        if (!isTransientRenameError(error) || attempt >= renameRetryDelaysMs.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, renameRetryDelaysMs[attempt]));
      } finally {
        state.committing = false;
      }
    }
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
  }
}

function drainStatisticsSaves(filePath: string, state: StatisticsSaveState): void {
  if (state.active) return;
  state.active = (async () => {
    await Promise.resolve();
    while (state.queued) {
      const save = state.queued;
      state.queued = null;
      try {
        await writeStatisticsPayload(filePath, save, state);
        save.waiters.forEach((waiter) => waiter.resolve());
      } catch (error) {
        save.waiters.forEach((waiter) => waiter.reject(error));
      }
    }
  })().finally(() => {
    state.active = null;
    if (state.queued) drainStatisticsSaves(filePath, state);
    else statisticsSaves.delete(filePath);
  });
}

export async function saveStatisticsLedgerAsync(filePath: string, ledger: StatisticsLedger): Promise<void> {
  const encode = () => statisticsPayload(ledger);
  const state = statisticsSaveState(filePath);
  return new Promise<void>((resolve, reject) => {
    const waiter = { resolve, reject };
    if (state.queued) {
      state.queued.encode = encode;
      state.queued.generation = state.generation;
      state.queued.waiters.push(waiter);
    } else {
      state.queued = { encode, generation: state.generation, waiters: [waiter] };
    }
    drainStatisticsSaves(filePath, state);
  });
}

export async function waitForStatisticsLedgerSaves(): Promise<void> {
  while ([...statisticsSaves.values()].some((state) => state.active)) {
    await Promise.all([...statisticsSaves.values()].map((state) => state.active));
  }
}
