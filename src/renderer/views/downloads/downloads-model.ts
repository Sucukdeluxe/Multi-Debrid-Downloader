import type { AppLanguage, DownloadItem, DownloadStatus, PackageEntry } from "../../../shared/types";
import { extractHoster, humanSize } from "../../download-format";
import { DOWNLOAD_FILE_ROW_HEIGHT, DOWNLOAD_PACKAGE_ROW_HEIGHT, type DownloadVirtualRowInput } from "./download-virtualizer";

export type DownloadDisplayMode = "packages" | "files";
export type DownloadSidebarFilter = "all" | "active" | "queued" | "paused" | "completed" | "failed";

export interface DownloadsModelInput {
  packageOrder: string[];
  packages: Record<string, PackageEntry>;
  items: Record<string, DownloadItem>;
  displayMode: DownloadDisplayMode;
  filter: DownloadSidebarFilter;
  providerFilter: string;
  query: string;
  collapsedPackageIds: Iterable<string>;
  selectedIds: Iterable<string>;
  hideExtractedItems: boolean;
  showAllPackages: boolean;
  renderLimit: number;
}

export interface DownloadFilterCounts {
  all: number;
  active: number;
  queued: number;
  paused: number;
  completed: number;
  failed: number;
}

export interface DownloadPackageRow {
  package: PackageEntry;
  items: DownloadItem[];
  allItems: DownloadItem[];
  collapsed: boolean;
}

export interface DownloadByteSummary {
  bytes: number;
  unknownItems: number;
}

export interface DownloadQueueStatusMetrics {
  packageCount: number;
  pendingItemCount: number;
  total: DownloadByteSummary;
  remaining: { bytes: number; unknownItems: number };
  hosterCount: number;
}

export type DownloadLogicalRow =
  | (DownloadVirtualRowInput & { type: "package"; packageId: string; packageRow: DownloadPackageRow })
  | (DownloadVirtualRowInput & { type: "item"; packageId: string; item: DownloadItem });

export interface DownloadsViewModelCore {
  displayMode: DownloadDisplayMode;
  filter: DownloadSidebarFilter;
  providerFilter: string;
  providerOptions: Array<{ id: string; label: string }>;
  query: string;
  counts: DownloadFilterCounts;
  eligibleItems: DownloadItem[];
  eligiblePackageCount: number;
  queueMetrics: DownloadQueueStatusMetrics;
  logicalRows: DownloadLogicalRow[];
  packageRows: DownloadPackageRow[];
  fileRows: DownloadItem[];
  visibleItemIds: string[];
  visibleRowIds: string[];
  actionableSelectedIds: string[];
  actionableSelectedPackageIds: string[];
  selectedIds: Set<string>;
  mainRowCount: number;
  totalMainRowCount: number;
  paginationLabel: string;
  limited: boolean;
  sourceEmpty: boolean;
  presentationEmpty: boolean;
  empty: boolean;
  filteredEmpty: boolean;
}

const activeStatuses = new Set<DownloadStatus>(["downloading", "validating", "extracting", "integrity_check"]);
const queuedStatuses = new Set<DownloadStatus>(["queued", "reconnect_wait"]);
const EXTRACTED_STATUS_RE = /^\s*entpackt/i;
const DOWNLOAD_ITEM_ERROR_RE = /^(?:Entpack(?:-|\s*)Fehler\b|Entpacken\b.*(?:\bFehler\b|\bError\b|fehlgeschlagen)|Extraction\b.*(?:\bError\b|failed))/i;

export function classifyDownloadStatus(status: DownloadStatus): DownloadSidebarFilter {
  if (activeStatuses.has(status)) return "active";
  if (queuedStatuses.has(status)) return "queued";
  if (status === "paused" || status === "completed" || status === "failed") return status;
  return "all";
}

export function buildDownloadSidebarCounts(items: Iterable<DownloadItem>): DownloadFilterCounts {
  const counts: DownloadFilterCounts = { all: 0, active: 0, queued: 0, paused: 0, completed: 0, failed: 0 };
  for (const item of items) {
    counts.all += 1;
    const category = classifyDownloadStatus(item.status);
    if (category !== "all") counts[category] += 1;
  }
  return counts;
}

export function getDownloadQueueTotalBytes(items: Iterable<DownloadItem>): DownloadByteSummary {
  let bytes = 0;
  let unknownItems = 0;
  for (const item of items) {
    if (item.totalBytes && item.totalBytes > 0) {
      bytes += item.totalBytes;
    } else {
      bytes += Math.max(0, item.downloadedBytes || 0);
      unknownItems += 1;
    }
  }
  return { bytes, unknownItems };
}

function isPendingDownloadItem(item: DownloadItem): boolean {
  return item.status !== "completed" && item.status !== "cancelled" && item.status !== "failed";
}

export function getPendingDownloadItemCount(items: Iterable<DownloadItem>): number {
  let count = 0;
  for (const item of items) {
    if (isPendingDownloadItem(item)) count += 1;
  }
  return count;
}

export function getRemainingDownloadBytes(items: Iterable<DownloadItem>): { bytes: number; unknownItems: number } {
  let bytes = 0;
  let unknownItems = 0;
  for (const item of items) {
    if (!isPendingDownloadItem(item)) continue;
    if (!item.totalBytes || item.totalBytes <= 0) {
      unknownItems += 1;
      continue;
    }
    bytes += Math.max(0, item.totalBytes - Math.max(0, item.downloadedBytes));
  }
  return { bytes, unknownItems };
}

export function getDownloadQueueStatusMetrics(items: readonly DownloadItem[]): DownloadQueueStatusMetrics {
  const packageIds = new Set<string>();
  const hosters = new Set<string>();
  let pendingItemCount = 0;
  let totalBytes = 0;
  let totalUnknownItems = 0;
  let remainingBytes = 0;
  let remainingUnknownItems = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    packageIds.add(item.packageId);
    const hoster = extractHoster(item.url);
    if (hoster) hosters.add(hoster);
    const knownTotal = Boolean(item.totalBytes && item.totalBytes > 0);
    if (knownTotal) {
      totalBytes += item.totalBytes as number;
    } else {
      totalBytes += Math.max(0, item.downloadedBytes || 0);
      totalUnknownItems += 1;
    }
    if (isPendingDownloadItem(item)) {
      pendingItemCount += 1;
      if (knownTotal) {
        remainingBytes += Math.max(0, (item.totalBytes as number) - Math.max(0, item.downloadedBytes));
      } else {
        remainingUnknownItems += 1;
      }
    }
  }
  return {
    packageCount: packageIds.size,
    pendingItemCount,
    total: { bytes: totalBytes, unknownItems: totalUnknownItems },
    remaining: { bytes: remainingBytes, unknownItems: remainingUnknownItems },
    hosterCount: hosters.size
  };
}

const largeQueueGigabyteFormatters: Record<AppLanguage, Intl.NumberFormat> = {
  de: new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  en: new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })
};

export function formatRemainingDownloadBytes(summary: { bytes: number; unknownItems: number }, language: AppLanguage = "de"): string {
  const value = summary.bytes >= 1024 ** 4
    ? `${largeQueueGigabyteFormatters[language].format(summary.bytes / 1024 ** 3)} GB`
    : humanSize(summary.bytes);
  if (summary.unknownItems <= 0) return value;
  return summary.bytes > 0 ? `≥ ${value}` : "Unbekannt";
}

export function formatRemainingDownloadTooltip(summary: { bytes: number; unknownItems: number }): string {
  if (summary.unknownItems <= 0) return "";
  return `Noch unbekannte Dateigrößen: ${summary.unknownItems}. Die tatsächliche Restmenge kann höher sein.`;
}

export function formatDownloadEta(
  remaining: DownloadByteSummary,
  speedBps: number,
  running: boolean,
  paused: boolean
): string {
  if (!running || paused || speedBps <= 0 || remaining.unknownItems > 0 || remaining.bytes <= 0) return "--";
  const totalSeconds = Math.ceil(remaining.bytes / speedBps);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function getDownloadSpeedBps(packageSpeeds: Record<string, number>): number {
  let total = 0;
  for (const speed of Object.values(packageSpeeds)) {
    if (Number.isFinite(speed) && speed > 0) total += speed;
  }
  return total;
}

function isExtracted(item: DownloadItem): boolean {
  return EXTRACTED_STATUS_RE.test(item.fullStatus);
}

function matchesQuery(value: string | undefined, query: string): boolean {
  return Boolean(value?.toLocaleLowerCase("de-DE").includes(query));
}

export function isDownloadItemError(item: DownloadItem): boolean {
  if (item.status === "failed") return true;
  const status = item.fullStatus.trim();
  return Boolean(status) && DOWNLOAD_ITEM_ERROR_RE.test(status);
}

export function getPackageErrorItemIds(
  packageIds: readonly string[],
  packages: Record<string, PackageEntry>,
  items: Record<string, DownloadItem>
): string[] {
  const errorItemIds = new Set<string>();
  for (const packageId of packageIds) {
    const pkg = packages[packageId];
    if (!pkg) continue;
    for (const itemId of pkg.itemIds) {
      const item = items[itemId];
      if (item && isDownloadItemError(item)) errorItemIds.add(itemId);
    }
  }
  return [...errorItemIds];
}

function classifyDownloadItem(item: DownloadItem, pkg: PackageEntry, postProcessing = false): DownloadSidebarFilter {
  if (isDownloadItemError(item)) return "failed";
  if (item.status === "cancelled") return "all";
  if (isExtracted(item)) return postProcessing ? "active" : "completed";
  if ((pkg.status === "extracting" || pkg.status === "integrity_check") && item.status === "completed") return "active";
  if (item.status === "completed") return "completed";
  if (pkg.status === "failed") return "failed";
  if (pkg.status === "paused") return "paused";
  return classifyDownloadStatus(item.status);
}

function paginationLabel(visible: number, total: number): string {
  if (visible === 0 || total === 0) return "0 von 0";
  return `1–${visible} von ${total}`;
}

export function buildDownloadLogicalRows(model: Pick<DownloadsViewModelCore, "displayMode" | "packageRows" | "fileRows">): DownloadLogicalRow[] {
  if (model.displayMode === "files") {
    const rows = new Array<DownloadLogicalRow>(model.fileRows.length);
    for (let i = 0; i < model.fileRows.length; i += 1) {
      const item = model.fileRows[i];
      rows[i] = { type: "item", id: item.id, packageId: item.packageId, item, height: DOWNLOAD_FILE_ROW_HEIGHT };
    }
    return rows;
  }
  const rows: DownloadLogicalRow[] = [];
  for (let pIdx = 0; pIdx < model.packageRows.length; pIdx += 1) {
    const row = model.packageRows[pIdx];
    rows.push({ type: "package", id: row.package.id, packageId: row.package.id, packageRow: row, height: DOWNLOAD_PACKAGE_ROW_HEIGHT });
    if (!row.collapsed) {
      for (let iIdx = 0; iIdx < row.items.length; iIdx += 1) {
        const item = row.items[iIdx];
        rows.push({ type: "item", id: item.id, packageId: item.packageId, item, height: DOWNLOAD_FILE_ROW_HEIGHT });
      }
    }
  }
  return rows;
}

export function buildDownloadsViewModel(input: DownloadsModelInput): DownloadsViewModelCore {
  const counts: DownloadFilterCounts = { all: 0, active: 0, queued: 0, paused: 0, completed: 0, failed: 0 };
  const providerMap = new Map<string, string>();
  const eligibleItems: DownloadItem[] = [];
  const eligibleHosters = new Set<string>();
  let eligiblePackageCount = 0;
  let totalAllItems = 0;
  let pendingItemCount = 0;
  let totalBytes = 0;
  let totalUnknownItems = 0;
  let remainingBytes = 0;
  let remainingUnknownItems = 0;

  const query = input.query.trim().toLocaleLowerCase("de-DE");
  const hasQuery = query !== "";
  const collapsed = new Set(input.collapsedPackageIds);
  const selectedIds = new Set(input.selectedIds);
  const requestedProvider = input.providerFilter;

  const preparedPackages: Array<{
    entry: PackageEntry;
    allItems: DownloadItem[];
    visibleSourceItems: DownloadItem[];
    postProcessing: boolean;
  }> = [];

  for (let pIdx = 0; pIdx < input.packageOrder.length; pIdx += 1) {
    const entry = input.packages[input.packageOrder[pIdx]];
    if (!entry) continue;
    const allPackageItems: DownloadItem[] = [];
    let allItemsExtracted = true;
    const hasPostProcessLabel = Boolean(entry.postProcessLabel?.trim());
    for (let iIdx = 0; iIdx < entry.itemIds.length; iIdx += 1) {
      const item = input.items[entry.itemIds[iIdx]];
      if (!item) continue;
      allPackageItems.push(item);
      if (allItemsExtracted && !isExtracted(item)) {
        allItemsExtracted = false;
      }
    }
    const itemLen = allPackageItems.length;
    totalAllItems += itemLen;
    if (itemLen === 0) continue;

    const postProcessing = hasPostProcessLabel && allItemsExtracted;
    const hideExtracted = input.hideExtractedItems && !postProcessing;
    const visibleSourceItems: DownloadItem[] = hideExtracted ? [] : allPackageItems;
    let packageHasEligible = false;

    for (let iIdx = 0; iIdx < itemLen; iIdx += 1) {
      const item = allPackageItems[iIdx];
      if (hideExtracted && isExtracted(item)) continue;
      if (hideExtracted) visibleSourceItems.push(item);
      packageHasEligible = true;
      eligibleItems.push(item);
      counts.all += 1;
      const category = classifyDownloadItem(item, entry, postProcessing);
      if (category !== "all") counts[category] += 1;
      if (item.provider) {
        const label = item.providerLabel?.trim() || item.provider;
        providerMap.set(item.provider, label);
      }
      const hoster = extractHoster(item.url);
      if (hoster) eligibleHosters.add(hoster);
      const knownTotal = Boolean(item.totalBytes && item.totalBytes > 0);
      if (knownTotal) {
        totalBytes += item.totalBytes as number;
      } else {
        totalBytes += Math.max(0, item.downloadedBytes || 0);
        totalUnknownItems += 1;
      }
      if (isPendingDownloadItem(item)) {
        pendingItemCount += 1;
        if (knownTotal) {
          remainingBytes += Math.max(0, (item.totalBytes as number) - Math.max(0, item.downloadedBytes));
        } else {
          remainingUnknownItems += 1;
        }
      }
    }

    if (packageHasEligible) {
      eligiblePackageCount += 1;
      preparedPackages.push({ entry, allItems: allPackageItems, visibleSourceItems, postProcessing });
    }
  }

  const providerFilter = requestedProvider === "all" || providerMap.has(requestedProvider) ? requestedProvider : "all";
  const packageRows: DownloadPackageRow[] = [];
  const allMatchingFileRows: DownloadItem[] = [];
  const filter = input.filter;
  const isAllFilter = filter === "all";
  const isAllProvider = providerFilter === "all";

  for (let pIdx = 0; pIdx < preparedPackages.length; pIdx += 1) {
    const { entry, allItems, visibleSourceItems, postProcessing } = preparedPackages[pIdx];
    const packageMatchesQuery = !hasQuery || matchesQuery(entry.name, query) || matchesQuery(entry.status, query);
    let visibleItems: DownloadItem[];
    if (isAllFilter && isAllProvider && !hasQuery) {
      visibleItems = visibleSourceItems;
    } else {
      visibleItems = [];
      for (let iIdx = 0; iIdx < visibleSourceItems.length; iIdx += 1) {
        const item = visibleSourceItems[iIdx];
        if (!isAllFilter && classifyDownloadItem(item, entry, postProcessing) !== filter) continue;
        if (!isAllProvider && item.provider !== providerFilter) continue;
        if (hasQuery && !packageMatchesQuery) {
          const itemMatches = matchesQuery(item.fileName, query)
            || matchesQuery(item.targetPath, query)
            || matchesQuery(item.providerLabel, query)
            || matchesQuery(item.providerAccountLabel, query)
            || matchesQuery(item.fullStatus, query)
            || matchesQuery(item.lastError, query);
          if (!itemMatches) continue;
        }
        visibleItems.push(item);
      }
    }
    if (visibleItems.length === 0) continue;
    packageRows.push({ package: entry, items: visibleItems, allItems, collapsed: collapsed.has(entry.id) });
    if (input.displayMode === "files") {
      for (let iIdx = 0; iIdx < visibleItems.length; iIdx += 1) {
        allMatchingFileRows.push(visibleItems[iIdx]);
      }
    }
  }

  const totalPackageRows = packageRows.length;
  const fileRows = input.displayMode === "files" ? allMatchingFileRows : [];
  const displayedPackages = input.displayMode === "packages" ? packageRows : [];
  const logicalRows = buildDownloadLogicalRows({
    displayMode: input.displayMode,
    packageRows: displayedPackages,
    fileRows
  });
  const visibleItemIds: string[] = [];
  const visibleRowIds = new Array<string>(logicalRows.length);
  const visibleRowSet = new Set<string>();
  for (let rIdx = 0; rIdx < logicalRows.length; rIdx += 1) {
    const row = logicalRows[rIdx];
    visibleRowIds[rIdx] = row.id;
    visibleRowSet.add(row.id);
    if (row.type === "item") visibleItemIds.push(row.item.id);
  }
  const actionableSelectedIds: string[] = [];
  for (const id of selectedIds) {
    if (visibleRowSet.has(id)) actionableSelectedIds.push(id);
  }
  const visiblePackageSet = new Set<string>();
  for (let pIdx = 0; pIdx < displayedPackages.length; pIdx += 1) {
    visiblePackageSet.add(displayedPackages[pIdx].package.id);
  }
  const actionableSelectedPackageIds = actionableSelectedIds.filter((id) => visiblePackageSet.has(id));
  const mainRowCount = input.displayMode === "files" ? fileRows.length : displayedPackages.length;
  const totalMainRowCount = input.displayMode === "files"
    ? fileRows.length
    : totalPackageRows;

  const sourceEmpty = totalAllItems === 0;
  const presentationEmpty = eligibleItems.length === 0;

  return {
    displayMode: input.displayMode,
    filter: input.filter,
    providerFilter,
    providerOptions: [...providerMap].map(([id, label]) => ({ id, label })).sort((left, right) => left.label.localeCompare(right.label, "de")),
    query: input.query,
    counts,
    eligibleItems,
    eligiblePackageCount,
    queueMetrics: {
      packageCount: eligiblePackageCount,
      pendingItemCount,
      total: { bytes: totalBytes, unknownItems: totalUnknownItems },
      remaining: { bytes: remainingBytes, unknownItems: remainingUnknownItems },
      hosterCount: eligibleHosters.size
    },
    logicalRows,
    packageRows: displayedPackages,
    fileRows,
    visibleItemIds,
    visibleRowIds,
    actionableSelectedIds,
    actionableSelectedPackageIds,
    selectedIds,
    mainRowCount,
    totalMainRowCount,
    paginationLabel: paginationLabel(mainRowCount, totalMainRowCount),
    limited: false,
    sourceEmpty,
    presentationEmpty,
    empty: sourceEmpty,
    filteredEmpty: !sourceEmpty && mainRowCount === 0
  };
}
