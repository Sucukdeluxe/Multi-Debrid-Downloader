export type DownloadPhase =
  | "queued"
  | "resolving"
  | "starting"
  | "starting_proxy"
  | "downloading"
  | "waiting_data"
  | "waiting_disk_io"
  | "waiting_disk_space"
  | "finishing"
  | "verifying"
  | "verify_retry"
  | "finished"
  | "paused"
  | "stopped"
  | "package_stopped"
  | "removed"
  | "skipped"
  | "offline"
  | "reconnect"
  | "redownload"
  | "retry"
  | "pause"
  | "cooldown"
  | "fair_use"
  | "slots_full"
  | "quota_full"
  | "host_down"
  | "start_delay"
  | "account_switch"
  | "error";

export type ExtractPhase =
  | "extract_parts"
  | "extract_queued"
  | "extract_preparing"
  | "extract_password"
  | "extract_password_ok"
  | "extracting"
  | "extract_switch"
  | "extract_check"
  | "extract_repair_wait"
  | "extract_repair"
  | "extract_retry"
  | "extract_publish"
  | "extract_finalize"
  | "extract_disk"
  | "extract_paused"
  | "extract_part_missing"
  | "extracted"
  | "extract_error"
  | "extract_error_deleted";

export type ItemStatusPhase = DownloadPhase | ExtractPhase | "text";

export type ItemStatusReason =
  | "connection"
  | "range_conflict"
  | "server"
  | "direct_link"
  | "resolve_stalled"
  | "resolve_failed"
  | "low_throughput"
  | "no_data"
  | "file_changed"
  | "resume_failed"
  | "resume_link"
  | "network"
  | "many_failures"
  | "host_unavailable"
  | "slow_link"
  | "generic"
  | "crc32"
  | "md5"
  | "sha256"
  | "empty_file"
  | "partial_file"
  | "damaged_archive"
  | "invalid_target"
  | "offline_part"
  | "offline_package"
  | "offline_related"
  | "daily_reset"
  | "daily_limit"
  | "file_too_small"
  | "file_in_use"
  | "metadata"
  | "source_missing"
  | "no_archives"
  | "crc_error"
  | "wrong_password"
  | "missing_parts"
  | "unsupported_format"
  | "timeout"
  | "no_extractor"
  | "assumed"
  | "open_archive"
  | "audio_tracks"
  | "verify_output"
  | "publish_wait"
  | "delete_sources"
  | "scan_nested"
  | "nested_archive"
  | "unknown";

export type ItemParkKind =
  | "rd_file"
  | "rd_package"
  | "rd_pool"
  | "mega_reset"
  | "daily_limit"
  | "cooldown"
  | "slots"
  | "quota";

export interface ItemStatusInfo {
  phase: ItemStatusPhase;
  reason?: ItemStatusReason;
  park?: ItemParkKind;
  retryable?: boolean;
  resumeCheck?: boolean;
  percent?: number;
  current?: number;
  total?: number;
  nestedPercent?: number;
  attempt?: number;
  maxAttempts?: number;
  seconds?: number;
  until?: number;
  since?: number;
  durationMs?: number;
  http?: number;
  bytes?: number;
  neededBytes?: number;
  freeBytes?: number;
  connections?: number;
  provider?: string;
  host?: string;
  name?: string;
  detail?: string;
}

export type PackageActivityPhase =
  | "queued"
  | "preparing"
  | "extracting"
  | "password"
  | "password_ok"
  | "switch"
  | "check"
  | "repair_wait"
  | "repair"
  | "retry"
  | "publish"
  | "finalize"
  | "nested"
  | "disk_space"
  | "cleanup"
  | "rename"
  | "audio_queued"
  | "audio"
  | "move"
  | "postprocess"
  | "text";

export interface PackageActivity {
  phase: PackageActivityPhase;
  percent?: number;
  completed?: number;
  active?: number;
  total?: number;
  current?: number;
  currentTotal?: number;
  nestedPercent?: number;
  names?: string[];
  neededBytes?: number;
  freeBytes?: number;
  detail?: string;
}

export interface PackageExtractProgress {
  percent: number;
  completed: number;
  active: number;
  total: number;
}

const EXTRACT_PHASES = new Set<ItemStatusPhase>([
  "extract_parts",
  "extract_queued",
  "extract_preparing",
  "extract_password",
  "extract_password_ok",
  "extracting",
  "extract_switch",
  "extract_check",
  "extract_repair_wait",
  "extract_repair",
  "extract_retry",
  "extract_publish",
  "extract_finalize",
  "extract_disk",
  "extract_paused",
  "extract_part_missing",
  "extracted",
  "extract_error",
  "extract_error_deleted"
]);

const ACTIVE_EXTRACT_PHASES = new Set<ItemStatusPhase>([
  "extract_preparing",
  "extract_password",
  "extract_password_ok",
  "extracting",
  "extract_switch",
  "extract_check",
  "extract_repair_wait",
  "extract_repair",
  "extract_retry",
  "extract_publish",
  "extract_finalize"
]);

const PENDING_EXTRACT_PHASES = new Set<ItemStatusPhase>([
  "extract_parts",
  "extract_queued",
  "extract_disk",
  "extract_paused",
  "extract_part_missing"
]);

export function isExtractPhase(phase: ItemStatusPhase): boolean {
  return EXTRACT_PHASES.has(phase);
}

export function isActiveExtractPhase(phase: ItemStatusPhase): boolean {
  return ACTIVE_EXTRACT_PHASES.has(phase);
}

export function isPendingExtractPhase(phase: ItemStatusPhase): boolean {
  return PENDING_EXTRACT_PHASES.has(phase);
}

export function isExtractedPhase(phase: ItemStatusPhase): boolean {
  return phase === "extracted";
}

export function isArchiveDeletableStatus(info: ItemStatusInfo): boolean {
  return info.phase === "extracted" && info.reason === undefined;
}

export function isExtractErrorPhase(phase: ItemStatusPhase): boolean {
  return phase === "extract_error" || phase === "extract_error_deleted";
}

export function needsExtractionStatus(info: ItemStatusInfo): boolean {
  return !isExtractedPhase(info.phase) && !isExtractErrorPhase(info.phase);
}

export function isListCleanupDoneStatus(info: ItemStatusInfo): boolean {
  return isExtractedPhase(info.phase) || info.phase === "extract_error_deleted";
}

export function isFinalExtractErrorStatus(info: ItemStatusInfo): boolean {
  return info.phase === "extract_error" && info.retryable !== true;
}

export function isInterruptedExtractPhase(phase: ItemStatusPhase): boolean {
  return ACTIVE_EXTRACT_PHASES.has(phase) || PENDING_EXTRACT_PHASES.has(phase);
}

export const REAL_DEBRID_PROVIDER_NAME = "Real-Debrid";

const REAL_DEBRID_PARKS = new Set<ItemParkKind>(["rd_file", "rd_package", "rd_pool", "daily_limit"]);

export function isRealDebridParkStatus(info: ItemStatusInfo): boolean {
  return info.park !== undefined && REAL_DEBRID_PARKS.has(info.park) && info.provider === REAL_DEBRID_PROVIDER_NAME;
}

export function isRealDebridOwnLimitStatus(info: ItemStatusInfo): boolean {
  return isRealDebridParkStatus(info) && info.reason === "daily_limit";
}
