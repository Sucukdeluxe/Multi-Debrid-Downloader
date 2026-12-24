import { itemStatusText, packageActivityText, resolveItemStatus } from "../shared/status-format";
import {
  isActiveExtractPhase,
  isExtractedPhase,
  isExtractErrorPhase,
  isInterruptedExtractPhase,
  isListCleanupDoneStatus,
  needsExtractionStatus,
  type ItemStatusInfo,
  type PackageActivity,
  type PackageExtractProgress
} from "../shared/status-model";
import type { DownloadItem, PackageEntry } from "../shared/types";

export interface ItemStatusWriteOptions {
  now?: number;
  touch?: boolean;
  markDirty?: (itemId: string, packageId: string) => void;
}

export interface PackageActivityWriteOptions {
  now?: number;
  touch?: boolean;
  markDirty?: (packageId: string) => void;
}

export const ITEM_STATUS = {
  queued: Object.freeze<ItemStatusInfo>({ phase: "queued" }),
  resolving: Object.freeze<ItemStatusInfo>({ phase: "resolving" }),
  starting: Object.freeze<ItemStatusInfo>({ phase: "starting" }),
  downloading: Object.freeze<ItemStatusInfo>({ phase: "downloading" }),
  waitingData: Object.freeze<ItemStatusInfo>({ phase: "waiting_data" }),
  waitingDiskIo: Object.freeze<ItemStatusInfo>({ phase: "waiting_disk_io" }),
  finishing: Object.freeze<ItemStatusInfo>({ phase: "finishing" }),
  verifying: Object.freeze<ItemStatusInfo>({ phase: "verifying" }),
  paused: Object.freeze<ItemStatusInfo>({ phase: "paused" }),
  stopped: Object.freeze<ItemStatusInfo>({ phase: "stopped" }),
  packageStopped: Object.freeze<ItemStatusInfo>({ phase: "package_stopped" }),
  removed: Object.freeze<ItemStatusInfo>({ phase: "removed" }),
  offline: Object.freeze<ItemStatusInfo>({ phase: "offline" }),
  reconnect: Object.freeze<ItemStatusInfo>({ phase: "reconnect" }),
  extractQueued: Object.freeze<ItemStatusInfo>({ phase: "extract_queued" }),
  extractParts: Object.freeze<ItemStatusInfo>({ phase: "extract_parts" }),
  extractPartMissing: Object.freeze<ItemStatusInfo>({ phase: "extract_part_missing" }),
  extractDisk: Object.freeze<ItemStatusInfo>({ phase: "extract_disk" }),
  extractPaused: Object.freeze<ItemStatusInfo>({ phase: "extract_paused" })
} as const;

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function sameData(left: object | undefined, right: object | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftFields = left as Record<string, unknown>;
  const rightFields = right as Record<string, unknown>;
  for (const key in leftFields) {
    if (!sameValue(leftFields[key], rightFields[key])) return false;
  }
  for (const key in rightFields) {
    if (rightFields[key] !== undefined && leftFields[key] === undefined) return false;
  }
  return true;
}

export function initialItemStatus(info: ItemStatusInfo = ITEM_STATUS.queued): Pick<DownloadItem, "statusInfo" | "fullStatus"> {
  return { statusInfo: info, fullStatus: itemStatusText(info) };
}

export function setItemStatus(item: DownloadItem, info: ItemStatusInfo, options: ItemStatusWriteOptions = {}): boolean {
  const text = itemStatusText(info);
  if (item.fullStatus === text && sameData(item.statusInfo, info)) return false;
  item.statusInfo = info;
  item.fullStatus = text;
  if (options.touch !== false) item.updatedAt = options.now ?? Date.now();
  options.markDirty?.(item.id, item.packageId);
  return true;
}

export function copyItemStatus(target: DownloadItem, source: DownloadItem): void {
  target.statusInfo = source.statusInfo;
  target.fullStatus = source.fullStatus;
}

export function setPackageActivity(pkg: PackageEntry, activity: PackageActivity | undefined, options: PackageActivityWriteOptions = {}): boolean {
  const label = activity ? packageActivityText(activity) : undefined;
  if ((pkg.postProcessLabel || undefined) === label && sameData(pkg.postProcess, activity)) return false;
  pkg.postProcess = activity;
  pkg.postProcessLabel = label;
  if (options.touch !== false) pkg.updatedAt = options.now ?? Date.now();
  options.markDirty?.(pkg.id);
  return true;
}

export function setPackageExtractProgress(pkg: PackageEntry, progress: PackageExtractProgress | undefined, options: PackageActivityWriteOptions = {}): boolean {
  if (sameData(pkg.extractProgress, progress)) return false;
  pkg.extractProgress = progress;
  if (options.touch !== false) pkg.updatedAt = options.now ?? Date.now();
  options.markDirty?.(pkg.id);
  return true;
}

export function clearPackageExtractionState(pkg: PackageEntry, options: PackageActivityWriteOptions = {}): void {
  setPackageActivity(pkg, undefined, options);
  setPackageExtractProgress(pkg, undefined, options);
  delete pkg.extractedArchives;
}

export function hasExtractedStatus(item: DownloadItem): boolean {
  return isExtractedPhase(resolveItemStatus(item).phase);
}

export function hasExtractErrorStatus(item: DownloadItem): boolean {
  return isExtractErrorPhase(resolveItemStatus(item).phase);
}

export function isDeletedExtractFailure(item: DownloadItem): boolean {
  return resolveItemStatus(item).phase === "extract_error_deleted";
}

export function isListCleanupDone(item: DownloadItem): boolean {
  return isListCleanupDoneStatus(resolveItemStatus(item));
}

export function needsExtraction(item: DownloadItem): boolean {
  return item.status === "completed" && needsExtractionStatus(resolveItemStatus(item));
}

export function awaitsExtraction(item: DownloadItem): boolean {
  return needsExtraction(item) && resolveItemStatus(item).phase !== "extract_part_missing";
}

export function hasFailedExtraction(item: DownloadItem): boolean {
  if (item.status !== "completed") return false;
  const { phase } = resolveItemStatus(item);
  return isExtractErrorPhase(phase) || phase === "extract_part_missing";
}

export function isExtractionRunning(item: DownloadItem): boolean {
  return item.status === "completed" && isActiveExtractPhase(resolveItemStatus(item).phase);
}

export function isArchiveInRepair(item: DownloadItem): boolean {
  const { phase } = resolveItemStatus(item);
  return item.status === "completed" && (phase === "extract_repair" || phase === "extract_repair_wait");
}

export function isExtractionInterruptible(item: DownloadItem): boolean {
  return item.status === "completed" && isInterruptedExtractPhase(resolveItemStatus(item).phase);
}

export function isDiskSpaceWait(item: DownloadItem): boolean {
  const { phase } = resolveItemStatus(item);
  return phase === "extract_disk" || phase === "waiting_disk_space";
}

export function isStoppedItem(item: DownloadItem): boolean {
  return item.status === "cancelled" && resolveItemStatus(item).phase === "stopped";
}

export function isPackageStoppedItem(item: DownloadItem): boolean {
  return item.status === "queued" && resolveItemStatus(item).phase === "package_stopped";
}

export function isZeroByteItem(item: DownloadItem): boolean {
  const info = resolveItemStatus(item);
  return info.reason === "empty_file" || (info.phase === "finished" && Number(item.downloadedBytes || 0) <= 0);
}
