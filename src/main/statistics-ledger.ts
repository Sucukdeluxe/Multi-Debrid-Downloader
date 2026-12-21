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
const labelCollator = new Intl.Collator("de-DE", { sensitivity: "base" });
const validAccountIdCache = new Map<string, string | null>();
const safeAccountLabelCache = new Map<string, string>();
let cachedDayKeyMinute = Number.NaN;
let cachedDayKeyValue = "";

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

function dayKeyForEpoch(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    return getProviderUsageDayKey(epochMs);
  }
  const minute = Math.floor(epochMs / minuteMs);
  if (minute === cachedDayKeyMinute) {
    return cachedDayKeyValue;
  }
  const key = getProviderUsageDayKey(epochMs);
  cachedDayKeyMinute = minute;
  cachedDayKeyValue = key;
  return key;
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
        && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)
        ? id
        : null;
      setBoundedMemoEntry(validAccountIdCache, value, validated);
      return validated;
    }
    const id = value.trim();
    return id.length > 0
      && id.length <= maximumAccountIdLength
      && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)
      ? id
      : null;
  }
  const id = String(value || "").trim();
  return id.length > 0
    && id.length <= maximumAccountIdLength
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)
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

function normalizeMinuteAccounts(value: unknown): Record<string, StatisticsAccountMinuteUsage> {
  const accounts: Record<string, StatisticsAccountMinuteUsage> = {};
  for (const [rawId, rawUsage] of Object.entries(asRecord(value) ?? {})) {
    const id = validAccountId(rawId);
    const usage = asRecord(rawUsage);
    const provider = String(usage?.provider || "") as DebridProvider;
    const bytes = finiteNonNegative(usage?.bytes);
    if (!id || !providers.has(provider) || bytes <= 0) {
      continue;
    }
    accounts[id] = {
      provider,
      label: safeAccountLabel(usage?.label, provider),
      bytes
    };
  }
  return accounts;
}

function minimumRetainedMinute(now: number): number {
  return minuteStart(now) - ((retainedMinuteCount - 1) * minuteMs);
}

function normalizeMinutes(value: unknown, now: number): StatisticsMinuteBucket[] {
  const currentMinute = minuteStart(now);
  const minimumMinute = minimumRetainedMinute(now);
  const buckets = new Map<number, StatisticsMinuteBucket>();
  for (const rawValue of Array.isArray(value) ? value : []) {
    const record = asRecord(rawValue);
    const minute = minuteStart(Number(record?.minute));
    if (!record || minute < minimumMinute || minute > currentMinute) {
      continue;
    }
    const accounts = normalizeMinuteAccounts(record.accounts);
    if (Object.keys(accounts).length === 0) {
      continue;
    }
    const target = buckets.get(minute) ?? { minute, downloadedBytes: 0, accounts: {} };
    for (const [id, usage] of Object.entries(accounts)) {
      const existing = target.accounts[id];
      if (existing && existing.provider === usage.provider) {
        existing.bytes += usage.bytes;
        existing.label = usage.label;
      } else {
        target.accounts[id] = { ...usage };
      }
    }
    target.downloadedBytes = Object.values(target.accounts).reduce((total, usage) => total + usage.bytes, 0);
    buckets.set(minute, target);
  }
  return [...buckets.values()]
    .sort((left, right) => left.minute - right.minute)
    .slice(-retainedMinuteCount);
}

function normalizeAccountBuckets(value: unknown): Record<string, StatisticsAccountBucket> {
  const accounts: Record<string, StatisticsAccountBucket> = {};
  for (const [rawId, rawUsage] of Object.entries(asRecord(value) ?? {})) {
    const id = validAccountId(rawId);
    const usage = asRecord(rawUsage);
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
  }
  return accounts;
}

function normalizeHours(
  value: unknown,
  minutes: readonly StatisticsMinuteBucket[],
  now: number
): StatisticsHourBucket[] {
  const currentHour = hourStart(now);
  const minimumHour = minimumRetainedHour(now);
  const buckets = new Map<number, StatisticsHourBucket>();
  for (const rawValue of Array.isArray(value) ? value : []) {
    const record = asRecord(rawValue);
    const hour = hourStart(Number(record?.hour));
    if (!record || hour < minimumHour || hour > currentHour) {
      continue;
    }
    const accounts = normalizeAccountBuckets(record.accounts);
    const downloadedBytes = finiteNonNegative(record.downloadedBytes);
    const measuredBytes = finiteNonNegative(record.measuredBytes);
    const completedFiles = finiteNonNegative(record.completedFiles);
    const failedFiles = finiteNonNegative(record.failedFiles);
    const activeDownloadMs = finiteNonNegative(record.activeDownloadMs);
    if (
      Object.keys(accounts).length === 0
      && downloadedBytes <= 0
      && completedFiles <= 0
      && failedFiles <= 0
      && activeDownloadMs <= 0
    ) {
      continue;
    }
    const target = buckets.get(hour) ?? {
      hour,
      downloadedBytes: 0,
      measuredBytes: 0,
      completedFiles: 0,
      failedFiles: 0,
      activeDownloadMs: 0,
      accounts: {}
    };
    target.downloadedBytes += downloadedBytes;
    target.measuredBytes += measuredBytes;
    target.completedFiles += completedFiles;
    target.failedFiles += failedFiles;
    target.activeDownloadMs += activeDownloadMs;
    for (const [id, usage] of Object.entries(accounts)) {
      const existing = target.accounts[id];
      if (existing && existing.provider === usage.provider) {
        existing.bytes += usage.bytes;
        existing.completed += usage.completed;
        existing.failed += usage.failed;
        existing.label = usage.label;
      } else {
        target.accounts[id] = { ...usage };
      }
    }
    const accountsBytes = Object.values(target.accounts).reduce((sum, entry) => sum + entry.bytes, 0);
    target.downloadedBytes = Math.max(target.downloadedBytes, accountsBytes);
    buckets.set(hour, target);
  }

  const minuteSumsByHour = new Map<number, Record<string, StatisticsAccountMinuteUsage>>();
  for (const minuteBucket of minutes) {
    const hour = hourStart(minuteBucket.minute);
    if (hour < minimumHour || hour > currentHour) {
      continue;
    }
    let hourMap = minuteSumsByHour.get(hour);
    if (!hourMap) {
      hourMap = {};
      minuteSumsByHour.set(hour, hourMap);
    }
    for (const [id, usage] of Object.entries(minuteBucket.accounts)) {
      const existing = hourMap[id];
      if (existing && existing.provider === usage.provider) {
        existing.bytes += usage.bytes;
        existing.label = usage.label;
      } else {
        hourMap[id] = { ...usage };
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
    for (const [id, usage] of Object.entries(minuteAccounts)) {
      const existing = target.accounts[id];
      if (existing && existing.provider === usage.provider) {
        existing.bytes = Math.max(existing.bytes, usage.bytes);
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
    const accountsBytes = Object.values(target.accounts).reduce((sum, entry) => sum + entry.bytes, 0);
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return null;
  }
  const rawProviders = asRecord(record?.providers);
  const normalizedProviders: Partial<Record<DebridProvider, StatisticsProviderBucket>> = {};
  for (const [provider, bucket] of Object.entries(rawProviders ?? {})) {
    if (providers.has(provider as DebridProvider)) {
      normalizedProviders[provider as DebridProvider] = normalizeProviderBucket(bucket);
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
    ...(Object.keys(normalizedAccounts).length > 0 ? { accounts: normalizedAccounts } : {})
  };
}

function isPureBytesOnlyDay(day: StatisticsDayBucket): boolean {
  return day.completedFiles === 0 && day.failedFiles === 0 && day.activeDownloadMs === 0;
}

export function createStatisticsLedger(now = Date.now()): StatisticsLedger {
  return { version: 2, startedAt: now, minuteTrackingStartedAt: now, days: [], minutes: [] };
}

export function normalizeStatisticsLedger(value: unknown, now = Date.now()): StatisticsLedger {
  const record = asRecord(value);
  if (!record) {
    return createStatisticsLedger(now);
  }
  const byDay = new Map<string, StatisticsDayBucket>();
  for (const value of Array.isArray(record.days) ? record.days : []) {
    const day = normalizeDay(value);
    if (day) {
      byDay.set(day.day, day);
    }
  }
  const normalizedMinutes = normalizeMinutes(record.minutes, now);
  const normalizedHours = normalizeHours(record.hours, normalizedMinutes, now);
  for (const minuteBucket of normalizedMinutes) {
    const dayKey = getProviderUsageDayKey(minuteBucket.minute);
    const day = byDay.get(dayKey);
    if (!day || (day.accounts && Object.keys(day.accounts).length > 0)) {
      continue;
    }
    let backfilled = byDay.get(dayKey);
    if (!backfilled) continue;
    const accounts: Record<string, StatisticsAccountBucket> = {};
    for (const candidate of normalizedMinutes) {
      if (getProviderUsageDayKey(candidate.minute) !== dayKey) continue;
      for (const [id, usage] of Object.entries(candidate.accounts)) {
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
    if (Object.keys(accounts).length > 0) {
      backfilled.accounts = accounts;
    }
  }
  const providerSeedSuppressedDay = /^\d{4}-\d{2}-\d{2}$/.test(String(record.providerSeedSuppressedDay || ""))
    ? String(record.providerSeedSuppressedDay)
    : undefined;
  const providerBytesOnlyDays = [...new Set(
    (Array.isArray(record.providerBytesOnlyDays) ? record.providerBytesOnlyDays : [])
      .map((day) => String(day || ""))
      .filter((day) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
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

export function projectStatisticsLedger(ledger: StatisticsLedger, now = Date.now()): StatisticsLedger {
  const normalized = normalizeStatisticsLedger(ledger, now);
  return { ...normalized, minutes: [] };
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
  payload: string;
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
  const tempPath = `${filePath}.async.tmp`;
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await runtimePerformance.measure("statistics.write", () => fsp.writeFile(tempPath, save.payload, "utf8"));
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
  const payload = statisticsPayload(ledger);
  const state = statisticsSaveState(filePath);
  return new Promise<void>((resolve, reject) => {
    const waiter = { resolve, reject };
    if (state.queued) {
      state.queued.payload = payload;
      state.queued.generation = state.generation;
      state.queued.waiters.push(waiter);
    } else {
      state.queued = { payload, generation: state.generation, waiters: [waiter] };
    }
    drainStatisticsSaves(filePath, state);
  });
}

export async function waitForStatisticsLedgerSaves(): Promise<void> {
  while ([...statisticsSaves.values()].some((state) => state.active)) {
    await Promise.all([...statisticsSaves.values()].map((state) => state.active));
  }
}
