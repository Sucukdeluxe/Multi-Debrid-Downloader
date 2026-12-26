import { isActiveExtractPhase, isExtractErrorPhase, type ItemStatusInfo, type PackageActivity } from "../../../shared/status-model";
import { resolveItemStatus, resolvePackageActivity, type PackageStatusSummary } from "../../../shared/status-format";
import type { DownloadItem, PackageEntry } from "../../../shared/types";
import { packageDownloadPercent } from "../../package-progress";

const BETWEEN_STEPS: PackageActivity = { phase: "postprocess" };

export function isPackageProcessing(pkg: PackageEntry): boolean {
  return pkg.status === "extracting" || pkg.status === "integrity_check";
}

function isTransferring(item: DownloadItem): boolean {
  return item.status === "downloading" || item.status === "validating";
}

function preferredFailure(current: ItemStatusInfo | undefined, candidate: ItemStatusInfo): ItemStatusInfo {
  if (!current) return candidate;
  return current.phase === "extract_error_deleted" && candidate.phase === "extract_error" ? candidate : current;
}

function activityOfItems(pkg: PackageEntry): PackageActivity {
  const progress = pkg.extractProgress;
  if (!progress || progress.total <= 0) return { phase: "extracting" };
  return { phase: "extracting", percent: progress.percent, completed: progress.completed, active: progress.active, total: progress.total };
}

export function buildPackageStatusSummary(
  pkg: PackageEntry,
  items: readonly DownloadItem[],
  downloadPercent = packageDownloadPercent(pkg, items)
): PackageStatusSummary {
  const cleaned = Math.max(0, Number(pkg.cleanedCompletedItemCount || 0));
  let done = cleaned;
  let failed = 0;
  let offline = 0;
  let cancelled = 0;
  let stopped = 0;
  let transferring = false;
  let receiving = false;
  let waitsForBusyDisk = false;
  let extractingItem = false;
  let extractQueued = false;
  let extractPaused = false;
  let waitingParts = false;
  let extractFailure: ItemStatusInfo | undefined;
  let missingPart: ItemStatusInfo | undefined;
  let diskSpaceWait: ItemStatusInfo | undefined;

  for (const item of items) {
    const info = resolveItemStatus(item);
    if (item.status === "completed") done += 1;
    else if (item.status === "cancelled") {
      if (info.phase === "stopped") stopped += 1;
      else cancelled += 1;
    }
    else if (item.status === "failed") {
      if (item.onlineStatus === "offline" || info.phase === "offline") offline += 1;
      else failed += 1;
    }
    if (isTransferring(item)) {
      transferring = true;
      if (info.phase !== "waiting_disk_io") receiving = true;
    }
    if (info.phase === "waiting_disk_io") waitsForBusyDisk = true;
    else if (info.phase === "waiting_disk_space" || info.phase === "extract_disk") diskSpaceWait ??= info;
    else if (info.phase === "extract_parts") waitingParts = true;
    else if (info.phase === "extract_queued") extractQueued = true;
    else if (info.phase === "extract_paused") extractPaused = true;
    else if (info.phase === "extract_part_missing") missingPart ??= info;
    else if (isActiveExtractPhase(info.phase)) extractingItem = true;
    else if (isExtractErrorPhase(info.phase)) extractFailure = preferredFailure(extractFailure, info);
  }

  const total = Math.max(1, cleaned + items.length);
  const finished = items.length > 0 && done + failed + offline + cancelled >= total;
  const diskBusy = waitsForBusyDisk && !receiving;
  if (finished && done >= total) extractFailure ??= missingPart;
  const waiting = Boolean(extractFailure || diskSpaceWait || extractQueued || extractPaused || waitingParts);
  const itemActivity = extractingItem ? activityOfItems(pkg) : finished && !waiting && isPackageProcessing(pkg) ? BETWEEN_STEPS : undefined;
  return {
    done,
    total,
    failed,
    cancelled,
    stopped,
    offline,
    downloadPercent,
    downloading: !finished && (diskBusy || transferring || pkg.status === "downloading" || pkg.status === "validating"),
    finished,
    diskBusy,
    activity: resolvePackageActivity(pkg) ?? itemActivity,
    extractProgress: pkg.extractProgress,
    extractFailure,
    diskSpaceWait,
    waitingParts,
    extractQueued,
    extractPaused
  };
}
