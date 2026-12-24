import { itemStatusText, resolveItemStatus } from "../shared/status-format";
import {
  isActiveExtractPhase,
  type ItemParkKind,
  type ItemStatusInfo,
  type ItemStatusPhase,
  type ItemStatusReason,
  type PackageExtractProgress
} from "../shared/status-model";
import type { SessionState } from "../shared/types";
import { ITEM_STATUS, setItemStatus, setPackageActivity } from "./item-status";

const PHASES: Record<ItemStatusPhase, true> = {
  queued: true,
  resolving: true,
  starting: true,
  starting_proxy: true,
  downloading: true,
  waiting_data: true,
  waiting_disk_io: true,
  waiting_disk_space: true,
  finishing: true,
  verifying: true,
  verify_retry: true,
  finished: true,
  paused: true,
  stopped: true,
  package_stopped: true,
  removed: true,
  skipped: true,
  offline: true,
  reconnect: true,
  redownload: true,
  retry: true,
  pause: true,
  cooldown: true,
  fair_use: true,
  slots_full: true,
  quota_full: true,
  host_down: true,
  start_delay: true,
  account_switch: true,
  error: true,
  extract_parts: true,
  extract_queued: true,
  extract_preparing: true,
  extract_password: true,
  extract_password_ok: true,
  extracting: true,
  extract_switch: true,
  extract_check: true,
  extract_repair_wait: true,
  extract_repair: true,
  extract_retry: true,
  extract_publish: true,
  extract_finalize: true,
  extract_disk: true,
  extract_paused: true,
  extract_part_missing: true,
  extracted: true,
  extract_error: true,
  extract_error_deleted: true,
  text: true
};

const REASONS: Record<ItemStatusReason, true> = {
  connection: true,
  range_conflict: true,
  server: true,
  direct_link: true,
  resolve_stalled: true,
  resolve_failed: true,
  low_throughput: true,
  no_data: true,
  file_changed: true,
  resume_failed: true,
  resume_link: true,
  network: true,
  many_failures: true,
  host_unavailable: true,
  slow_link: true,
  generic: true,
  crc32: true,
  md5: true,
  sha256: true,
  empty_file: true,
  partial_file: true,
  damaged_archive: true,
  invalid_target: true,
  offline_part: true,
  offline_package: true,
  offline_related: true,
  daily_reset: true,
  daily_limit: true,
  file_too_small: true,
  file_in_use: true,
  metadata: true,
  source_missing: true,
  no_archives: true,
  crc_error: true,
  wrong_password: true,
  missing_parts: true,
  unsupported_format: true,
  timeout: true,
  no_extractor: true,
  assumed: true,
  open_archive: true,
  audio_tracks: true,
  verify_output: true,
  publish_wait: true,
  delete_sources: true,
  scan_nested: true,
  nested_archive: true,
  unknown: true
};

const PARKS: Record<ItemParkKind, true> = {
  rd_file: true,
  rd_package: true,
  rd_pool: true,
  mega_reset: true,
  daily_limit: true,
  cooldown: true,
  slots: true,
  quota: true
};

const NUMBER_FIELDS = [
  "percent",
  "current",
  "total",
  "nestedPercent",
  "attempt",
  "maxAttempts",
  "seconds",
  "until",
  "durationMs",
  "http",
  "bytes",
  "neededBytes",
  "freeBytes",
  "connections"
] as const satisfies readonly (keyof ItemStatusInfo)[];

const TEXT_FIELDS = ["provider", "host", "name", "detail"] as const satisfies readonly (keyof ItemStatusInfo)[];

const RUNNING_DOWNLOAD_PHASES = new Set<ItemStatusPhase>([
  "resolving",
  "starting",
  "starting_proxy",
  "downloading",
  "waiting_data",
  "waiting_disk_io",
  "finishing",
  "verifying",
  "paused"
]);

const MAX_TEXT_LENGTH = 2_000;
const MAX_ARCHIVE_SETS = 10_000;

function known<T extends string>(values: Record<T, true>, value: unknown): value is T {
  return typeof value === "string" && Object.hasOwn(values, value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function readPersistedItemStatus(raw: unknown, storedText: string): ItemStatusInfo | undefined {
  const stored = record(raw);
  if (!stored || !known(PHASES, stored.phase)) return undefined;
  const info: ItemStatusInfo = { phase: stored.phase };
  if (known(REASONS, stored.reason)) info.reason = stored.reason;
  if (known(PARKS, stored.park)) info.park = stored.park;
  if (stored.retryable === true) info.retryable = true;
  if (stored.resumeCheck === true) info.resumeCheck = true;
  for (const field of NUMBER_FIELDS) {
    const value = amount(stored[field]);
    if (value !== undefined) info[field] = value;
  }
  for (const field of TEXT_FIELDS) {
    const value = stored[field];
    if (typeof value === "string" && value && value.length <= MAX_TEXT_LENGTH) info[field] = value;
  }
  return itemStatusText(info) === storedText ? info : undefined;
}

export function readPersistedExtractProgress(raw: unknown): PackageExtractProgress | undefined {
  const stored = record(raw);
  if (!stored) return undefined;
  const total = Math.floor(amount(stored.total) ?? 0);
  if (total <= 0) return undefined;
  return {
    percent: Math.min(100, Math.floor(amount(stored.percent) ?? 0)),
    completed: Math.min(total, Math.floor(amount(stored.completed) ?? 0)),
    active: 0,
    total
  };
}

export function readPersistedExtractedArchives(raw: unknown): Record<string, number> | undefined {
  const stored = record(raw);
  if (!stored) return undefined;
  const entries = Object.entries(stored).flatMap(([key, value]): [string, number][] => {
    const bytes = amount(value);
    return key && key.length <= MAX_TEXT_LENGTH && bytes !== undefined ? [[key, Math.floor(bytes)]] : [];
  }).slice(0, MAX_ARCHIVE_SETS);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function resetRunningStatuses(session: SessionState): void {
  for (const item of Object.values(session.items)) {
    const info = resolveItemStatus(item);
    if (item.status === "completed" && isActiveExtractPhase(info.phase)) {
      setItemStatus(item, ITEM_STATUS.extractPaused, { touch: false });
    } else if (item.status === "queued" && info.resumeCheck !== true && (RUNNING_DOWNLOAD_PHASES.has(info.phase) || isActiveExtractPhase(info.phase))) {
      setItemStatus(item, ITEM_STATUS.queued, { touch: false });
    }
  }
  for (const pkg of Object.values(session.packages)) {
    setPackageActivity(pkg, undefined, { touch: false });
  }
}
