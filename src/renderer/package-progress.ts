import type { PackageExtractProgress } from "../shared/status-model";
import { resolveItemStatus } from "../shared/status-format";
import type { DownloadItem, PackageEntry } from "../shared/types";

export interface PackageDownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

function isSettled(item: DownloadItem): boolean {
  if (item.status === "completed" || item.status === "failed") return true;
  return item.status === "cancelled" && resolveItemStatus(item).phase !== "stopped";
}

export function measurePackageDownload(pkg: PackageEntry, items: readonly DownloadItem[]): PackageDownloadProgress {
  let downloadedBytes = Math.max(0, Number(pkg.cleanedDownloadedBytes || 0));
  let totalBytes = Math.max(0, Number(pkg.cleanedTotalBytes || 0));
  let finishedItems = Math.max(0, Number(pkg.cleanedCompletedItemCount || 0));
  let loadedBytes = Math.max(downloadedBytes, totalBytes);
  const totalItems = finishedItems + items.length;
  let sizedBytes = loadedBytes;
  let sizedItems = sizedBytes > 0 ? Math.max(1, finishedItems) : 0;
  let unsizedItems: DownloadItem[] | undefined;
  for (const item of items) {
    const itemTotalBytes = item.totalBytes || item.downloadedBytes || 0;
    downloadedBytes += item.downloadedBytes;
    totalBytes += itemTotalBytes;
    loadedBytes += item.status === "completed" ? Math.max(itemTotalBytes, item.downloadedBytes) : item.downloadedBytes;
    if (item.totalBytes || isSettled(item)) {
      sizedBytes += itemTotalBytes;
      if (itemTotalBytes > 0) sizedItems += 1;
    } else (unsizedItems ??= []).push(item);
    if (isSettled(item)) finishedItems += 1;
    else finishedItems += Math.max(0, Math.min(100, item.progressPercent || 0)) / 100;
  }
  const averageBytes = sizedItems > 0 ? sizedBytes / sizedItems : 0;
  let expectedBytes = sizedBytes;
  for (const item of unsizedItems ?? []) expectedBytes += Math.max(averageBytes, item.downloadedBytes);
  const ratio = sizedItems > 0 ? loadedBytes / expectedBytes : totalItems > 0 ? finishedItems / totalItems : 0;
  return { downloadedBytes, totalBytes, percent: Math.max(0, Math.min(100, ratio * 100)) };
}

export function packageDownloadPercent(pkg: PackageEntry, items: readonly DownloadItem[]): number {
  return measurePackageDownload(pkg, items).percent;
}

export function combinePackageProgress(downloadPercent: number, extractProgress: PackageExtractProgress | undefined): number {
  if (!extractProgress || extractProgress.total <= 0) return Math.floor(downloadPercent);
  return Math.min(100, Math.floor((downloadPercent + extractProgress.percent) / 2));
}

export function computePackageProgressPercent(pkg: PackageEntry, items: readonly DownloadItem[]): number {
  return combinePackageProgress(packageDownloadPercent(pkg, items), pkg.extractProgress);
}
