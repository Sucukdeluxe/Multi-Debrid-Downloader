import { isActiveExtractPhase, isExtractedPhase, isExtractErrorPhase, isPendingExtractPhase, type ItemStatusPhase } from "../../../shared/status-model";
import { formatItemStatus, resolveItemStatus } from "../../../shared/status-format";
import type { AppLanguage, DownloadItem, DownloadStatus, PackageEntry } from "../../../shared/types";
import { extractHoster, humanSize } from "../../download-format";
import { EMPTY_VALUE } from "../../empty-value";
import { DOWNLOAD_FILE_ROW_HEIGHT, DOWNLOAD_PACKAGE_ROW_HEIGHT, type DownloadVirtualRowInput } from "./download-virtualizer";
import { isPackageProcessing } from "./package-status";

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
const providerLabelCollator = new Intl.Collator("de");
const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_PACKAGE_ROWS: DownloadPackageRow[] = [];
const EMPTY_FILE_ROWS: DownloadItem[] = [];
const logicalItemRowCache = new WeakMap<DownloadItem, Extract<DownloadLogicalRow, { type: "item" }>>();

interface CachedPreparedPackage {
  entry: PackageEntry;
  hideExtractedItems: boolean;
  allItems: DownloadItem[];
  sourceItems: DownloadItem[];
  postProcessing: boolean;
  hidesItemRows: boolean;
  hasEligible: boolean;
  countsAll: number;
  countsActive: number;
  countsQueued: number;
  countsPaused: number;
  countsCompleted: number;
  countsFailed: number;
  providers: Array<[string, string]>;
  hosters: string[];
  pendingItemCount: number;
  totalBytes: number;
  totalUnknownItems: number;
  remainingBytes: number;
  remainingUnknownItems: number;
  lastFilterKey: string | null;
  lastFilterMatched: boolean;
  lastFilteredItems: DownloadItem[];
  lastRowCollapsed: boolean;
  lastPackageRow: DownloadPackageRow | null;
  lastLogicalPackageRow: Extract<DownloadLogicalRow, { type: "package" }> | null;
}

const packagePrepCache = new Map<string, CachedPreparedPackage>();
let lastSelectedInput: Iterable<string> | null = null;
let lastSelectedSet: Set<string> | null = null;
let lastSelectedSize = -1;
let lastCounts: DownloadFilterCounts | null = null;
let lastProviderOptions: Array<{ id: string; label: string }> | null = null;
let lastVisibleRowIds: string[] = EMPTY_STRING_ARRAY;
let lastVisibleItemIds: string[] = EMPTY_STRING_ARRAY;

function getLogicalItemRow(item: DownloadItem): Extract<DownloadLogicalRow, { type: "item" }> {
  const cached = logicalItemRowCache.get(item);
  if (cached && cached.id === item.id && cached.packageId === item.packageId) return cached;
  const created: Extract<DownloadLogicalRow, { type: "item" }> = {
    type: "item",
    id: item.id,
    packageId: item.packageId,
    item,
    height: DOWNLOAD_FILE_ROW_HEIGHT
  };
  logicalItemRowCache.set(item, created);
  return created;
}

function getStableSelectedSet(input: Iterable<string>): Set<string> {
  if (input instanceof Set) {
    if (input === lastSelectedInput && lastSelectedSet && input.size === lastSelectedSize) {
      return lastSelectedSet;
    }
    const copy = new Set(input);
    lastSelectedInput = input;
    lastSelectedSet = copy;
    lastSelectedSize = input.size;
    return copy;
  }
  const copy = new Set(input);
  lastSelectedInput = null;
  lastSelectedSet = null;
  lastSelectedSize = -1;
  return copy;
}

function reuseIfSameStringArray(next: string[], previous: string[]): string[] {
  if (next.length === 0) return EMPTY_STRING_ARRAY;
  if (next.length !== previous.length) return next;
  for (let i = 0; i < next.length; i += 1) {
    if (next[i] !== previous[i]) return next;
  }
  return previous;
}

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
  if (!running || paused || speedBps <= 0 || remaining.unknownItems > 0 || remaining.bytes <= 0) return EMPTY_VALUE;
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

interface CachedItemFacts {
  extracted: boolean;
  extractionOpen: boolean;
  isError: boolean;
  hoster: string;
}

const itemFactsCache = new WeakMap<DownloadItem, CachedItemFacts>();

function getItemFacts(item: DownloadItem): CachedItemFacts {
  const cached = itemFactsCache.get(item);
  if (cached !== undefined) return cached;
  const { phase } = resolveItemStatus(item);
  const facts: CachedItemFacts = {
    extracted: isExtractedPhase(phase),
    extractionOpen: isExtractionOpen(phase),
    isError: item.status === "failed" || isExtractErrorPhase(phase),
    hoster: extractHoster(item.url)
  };
  itemFactsCache.set(item, facts);
  return facts;
}

function isExtractionOpen(phase: ItemStatusPhase): boolean {
  return isActiveExtractPhase(phase) || (isPendingExtractPhase(phase) && phase !== "extract_part_missing");
}

function matchesQuery(value: string | undefined, query: string): boolean {
  return Boolean(value && value.toLowerCase().includes(query));
}

function matchesShownStatus(item: DownloadItem, query: string): boolean {
  return matchesQuery(formatItemStatus(item, "de").label, query) || matchesQuery(formatItemStatus(item, "en").label, query);
}

export function isDownloadItemError(item: DownloadItem): boolean {
  return getItemFacts(item).isError;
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

function classifyDownloadItem(item: DownloadItem, pkg: PackageEntry, postProcessing: boolean): DownloadSidebarFilter {
  const facts = getItemFacts(item);
  if (facts.isError) return "failed";
  if (item.status === "cancelled") return "all";
  if (facts.extracted) return postProcessing ? "active" : "completed";
  if (item.status === "completed") {
    return facts.extractionOpen || isPackageProcessing(pkg) ? "active" : "completed";
  }
  if (pkg.status === "failed") return "failed";
  if (pkg.status === "paused") return "paused";
  return classifyDownloadStatus(item.status);
}

function paginationLabel(visible: number, total: number): string {
  if (visible === 0 || total === 0) return "0 von 0";
  return `1-${visible.toLocaleString("de-DE")} von ${total.toLocaleString("de-DE")}`;
}

export function buildDownloadLogicalRows(model: Pick<DownloadsViewModelCore, "displayMode" | "packageRows" | "fileRows">): DownloadLogicalRow[] {
  if (model.displayMode === "files") {
    const rows = new Array<DownloadLogicalRow>(model.fileRows.length);
    for (let i = 0; i < model.fileRows.length; i += 1) {
      rows[i] = getLogicalItemRow(model.fileRows[i]);
    }
    return rows;
  }
  let totalRows = model.packageRows.length;
  for (let pIdx = 0; pIdx < model.packageRows.length; pIdx += 1) {
    const row = model.packageRows[pIdx];
    if (!row.collapsed) totalRows += row.items.length;
  }
  const rows = new Array<DownloadLogicalRow>(totalRows);
  let cursor = 0;
  for (let pIdx = 0; pIdx < model.packageRows.length; pIdx += 1) {
    const row = model.packageRows[pIdx];
    rows[cursor] = { type: "package", id: row.package.id, packageId: row.package.id, packageRow: row, height: DOWNLOAD_PACKAGE_ROW_HEIGHT };
    cursor += 1;
    if (!row.collapsed) {
      for (let iIdx = 0; iIdx < row.items.length; iIdx += 1) {
        rows[cursor] = getLogicalItemRow(row.items[iIdx]);
        cursor += 1;
      }
    }
  }
  return rows;
}

function preparePackageEntry(
  entry: PackageEntry,
  items: Record<string, DownloadItem>,
  hideExtractedItems: boolean
): CachedPreparedPackage {
  const existing = packagePrepCache.get(entry.id);
  if (
    existing !== undefined
    && existing.entry === entry
    && existing.hideExtractedItems === hideExtractedItems
  ) {
    const expected = existing.allItems;
    const itemIds = entry.itemIds;
    let resolvedIndex = 0;
    let allSame = true;
    for (let i = 0; i < itemIds.length; i += 1) {
      const item = items[itemIds[i]];
      if (!item) continue;
      if (resolvedIndex >= expected.length || expected[resolvedIndex] !== item) {
        allSame = false;
        break;
      }
      resolvedIndex += 1;
    }
    if (allSame && resolvedIndex === expected.length) {
      return existing;
    }
  }

  const allItems: DownloadItem[] = [];
  let allItemsExtracted = true;
  const processing = Boolean(entry.postProcessLabel?.trim()) || isPackageProcessing(entry);
  const itemIds = entry.itemIds;
  for (let i = 0; i < itemIds.length; i += 1) {
    const item = items[itemIds[i]];
    if (!item) continue;
    allItems.push(item);
    if (allItemsExtracted && !getItemFacts(item).extracted) allItemsExtracted = false;
  }

  const itemLen = allItems.length;
  const postProcessing = itemLen > 0 && processing && allItemsExtracted;
  const hideExtracted = hideExtractedItems && !postProcessing;
  const sourceItems = hideExtracted ? allItems.filter((item) => !getItemFacts(item).extracted) : allItems;
  let countsAll = 0;
  let countsActive = 0;
  let countsQueued = 0;
  let countsPaused = 0;
  let countsCompleted = 0;
  let countsFailed = 0;
  let pendingItemCount = 0;
  let totalBytes = 0;
  let totalUnknownItems = 0;
  let remainingBytes = 0;
  let remainingUnknownItems = 0;
  const localProviders = new Map<string, string>();
  const localHosters = new Set<string>();

  for (const item of sourceItems) {
    countsAll += 1;
    const category = classifyDownloadItem(item, entry, postProcessing);
    if (category === "active") countsActive += 1;
    else if (category === "queued") countsQueued += 1;
    else if (category === "paused") countsPaused += 1;
    else if (category === "completed") countsCompleted += 1;
    else if (category === "failed") countsFailed += 1;
    if (item.provider) {
      const label = item.providerLabel?.trim() || item.provider;
      localProviders.set(item.provider, label);
    }
    const { hoster } = getItemFacts(item);
    if (hoster) localHosters.add(hoster);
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

  const prepared: CachedPreparedPackage = {
    entry,
    hideExtractedItems,
    allItems,
    sourceItems,
    postProcessing,
    hidesItemRows: postProcessing && hideExtractedItems,
    hasEligible: countsAll > 0,
    countsAll,
    countsActive,
    countsQueued,
    countsPaused,
    countsCompleted,
    countsFailed,
    providers: localProviders.size > 0 ? Array.from(localProviders) : [],
    hosters: localHosters.size > 0 ? Array.from(localHosters) : EMPTY_STRING_ARRAY,
    pendingItemCount,
    totalBytes,
    totalUnknownItems,
    remainingBytes,
    remainingUnknownItems,
    lastFilterKey: null,
    lastFilterMatched: false,
    lastFilteredItems: EMPTY_FILE_ROWS,
    lastRowCollapsed: false,
    lastPackageRow: null,
    lastLogicalPackageRow: null
  };
  packagePrepCache.set(entry.id, prepared);
  return prepared;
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

  const query = input.query.trim().toLowerCase();
  const hasQuery = query !== "";
  const collapsed = input.collapsedPackageIds instanceof Set
    ? input.collapsedPackageIds
    : new Set(input.collapsedPackageIds);
  const selectedIds = getStableSelectedSet(input.selectedIds);
  const requestedProvider = input.providerFilter;

  const preparedPackages: CachedPreparedPackage[] = [];
  const packageOrderLen = input.packageOrder.length;

  for (let pIdx = 0; pIdx < packageOrderLen; pIdx += 1) {
    const entry = input.packages[input.packageOrder[pIdx]];
    if (!entry) continue;
    const prepared = preparePackageEntry(entry, input.items, input.hideExtractedItems);
    totalAllItems += prepared.allItems.length;
    if (!prepared.hasEligible) continue;

    eligiblePackageCount += 1;
    preparedPackages.push(prepared);
    counts.all += prepared.countsAll;
    counts.active += prepared.countsActive;
    counts.queued += prepared.countsQueued;
    counts.paused += prepared.countsPaused;
    counts.completed += prepared.countsCompleted;
    counts.failed += prepared.countsFailed;
    pendingItemCount += prepared.pendingItemCount;
    totalBytes += prepared.totalBytes;
    totalUnknownItems += prepared.totalUnknownItems;
    remainingBytes += prepared.remainingBytes;
    remainingUnknownItems += prepared.remainingUnknownItems;

    if (!prepared.hidesItemRows) {
      for (const item of prepared.sourceItems) eligibleItems.push(item);
    }
    const pkgProviders = prepared.providers;
    for (let iIdx = 0; iIdx < pkgProviders.length; iIdx += 1) {
      providerMap.set(pkgProviders[iIdx][0], pkgProviders[iIdx][1]);
    }
    const pkgHosters = prepared.hosters;
    for (let iIdx = 0; iIdx < pkgHosters.length; iIdx += 1) {
      eligibleHosters.add(pkgHosters[iIdx]);
    }
  }

  if (packagePrepCache.size > packageOrderLen * 2 + 64) {
    const activeIds = new Set(input.packageOrder);
    for (const id of packagePrepCache.keys()) {
      if (!activeIds.has(id)) packagePrepCache.delete(id);
    }
  }

  const providerFilter = requestedProvider === "all" || providerMap.has(requestedProvider) ? requestedProvider : "all";
  const packageRows: DownloadPackageRow[] = [];
  const allMatchingFileRows: DownloadItem[] = [];
  const filter = input.filter;
  const isAllFilter = filter === "all";
  const isAllProvider = providerFilter === "all";
  const isFilesMode = input.displayMode === "files";
  const filterKey = isAllFilter && isAllProvider && !hasQuery ? "*" : `${filter}\0${providerFilter}\0${query}`;
  const logicalRows: DownloadLogicalRow[] = [];

  for (let pIdx = 0; pIdx < preparedPackages.length; pIdx += 1) {
    const prepared = preparedPackages[pIdx];
    const { entry, allItems, sourceItems, postProcessing, hidesItemRows } = prepared;
    let visibleItems: DownloadItem[];
    if (prepared.lastFilterKey === filterKey) {
      visibleItems = prepared.lastFilteredItems;
    } else if (isAllFilter && isAllProvider && !hasQuery) {
      visibleItems = hidesItemRows ? EMPTY_FILE_ROWS : sourceItems;
      prepared.lastFilterKey = filterKey;
      prepared.lastFilterMatched = sourceItems.length > 0;
      prepared.lastFilteredItems = visibleItems;
      prepared.lastPackageRow = null;
      prepared.lastLogicalPackageRow = null;
    } else {
      const packageMatchesQuery = !hasQuery || matchesQuery(entry.name, query) || matchesQuery(entry.status, query);
      const matchingItems: DownloadItem[] = [];
      for (const item of sourceItems) {
        if (!isAllFilter && classifyDownloadItem(item, entry, postProcessing) !== filter) continue;
        if (!isAllProvider && item.provider !== providerFilter) continue;
        if (hasQuery && !packageMatchesQuery) {
          const itemMatches = matchesQuery(item.fileName, query)
            || matchesQuery(item.targetPath, query)
            || matchesQuery(item.providerLabel, query)
            || matchesQuery(item.providerAccountLabel, query)
            || matchesQuery(item.fullStatus, query)
            || matchesQuery(item.lastError, query)
            || matchesShownStatus(item, query);
          if (!itemMatches) continue;
        }
        matchingItems.push(item);
      }
      visibleItems = hidesItemRows ? EMPTY_FILE_ROWS : matchingItems;
      prepared.lastFilterKey = filterKey;
      prepared.lastFilterMatched = matchingItems.length > 0;
      prepared.lastFilteredItems = visibleItems;
      prepared.lastPackageRow = null;
      prepared.lastLogicalPackageRow = null;
    }
    if (!prepared.lastFilterMatched || (isFilesMode && visibleItems.length === 0)) continue;

    const isCollapsed = collapsed.has(entry.id);
    let packageRow = prepared.lastPackageRow;
    let logicalPackageRow = prepared.lastLogicalPackageRow;
    if (!packageRow || prepared.lastRowCollapsed !== isCollapsed || packageRow.items !== visibleItems) {
      packageRow = { package: entry, items: visibleItems, allItems, collapsed: isCollapsed };
      logicalPackageRow = {
        type: "package",
        id: entry.id,
        packageId: entry.id,
        packageRow,
        height: DOWNLOAD_PACKAGE_ROW_HEIGHT
      };
      prepared.lastRowCollapsed = isCollapsed;
      prepared.lastPackageRow = packageRow;
      prepared.lastLogicalPackageRow = logicalPackageRow;
    }
    packageRows.push(packageRow);

    if (isFilesMode) {
      for (let iIdx = 0; iIdx < visibleItems.length; iIdx += 1) {
        const item = visibleItems[iIdx];
        allMatchingFileRows.push(item);
        logicalRows.push(getLogicalItemRow(item));
      }
    } else {
      logicalRows.push(logicalPackageRow!);
      if (!isCollapsed) {
        for (let iIdx = 0; iIdx < visibleItems.length; iIdx += 1) {
          logicalRows.push(getLogicalItemRow(visibleItems[iIdx]));
        }
      }
    }
  }

  const totalPackageRows = packageRows.length;
  const fileRows = isFilesMode ? allMatchingFileRows : EMPTY_FILE_ROWS;
  const displayedPackages = isFilesMode ? EMPTY_PACKAGE_ROWS : packageRows;

  const hasSelection = selectedIds.size > 0;
  const matchedVisible = hasSelection ? new Set<string>() : null;
  const matchedPackages = hasSelection ? new Set<string>() : null;
  const rawVisibleItemIds: string[] = [];
  const rawVisibleRowIds = new Array<string>(logicalRows.length);
  for (let rIdx = 0; rIdx < logicalRows.length; rIdx += 1) {
    const row = logicalRows[rIdx];
    rawVisibleRowIds[rIdx] = row.id;
    if (row.type === "item") rawVisibleItemIds.push(row.item.id);
    if (hasSelection && selectedIds.has(row.id)) {
      matchedVisible!.add(row.id);
      if (row.type === "package") matchedPackages!.add(row.packageId);
    }
  }

  const visibleRowIds = reuseIfSameStringArray(rawVisibleRowIds, lastVisibleRowIds);
  lastVisibleRowIds = visibleRowIds;
  const visibleItemIds = reuseIfSameStringArray(rawVisibleItemIds, lastVisibleItemIds);
  lastVisibleItemIds = visibleItemIds;

  let actionableSelectedIds = EMPTY_STRING_ARRAY;
  let actionableSelectedPackageIds = EMPTY_STRING_ARRAY;
  if (hasSelection && matchedVisible!.size > 0) {
    actionableSelectedIds = [];
    if (matchedPackages!.size > 0) actionableSelectedPackageIds = [];
    for (const id of selectedIds) {
      if (matchedVisible!.has(id)) {
        actionableSelectedIds.push(id);
        if (matchedPackages!.has(id)) actionableSelectedPackageIds.push(id);
      }
    }
  }

  const mainRowCount = isFilesMode ? fileRows.length : displayedPackages.length;
  const totalMainRowCount = isFilesMode ? fileRows.length : totalPackageRows;

  const sourceEmpty = totalAllItems === 0;
  const presentationEmpty = eligibleItems.length === 0 && (isFilesMode || eligiblePackageCount === 0);

  let stableCounts = counts;
  if (
    lastCounts
    && lastCounts.all === counts.all
    && lastCounts.active === counts.active
    && lastCounts.queued === counts.queued
    && lastCounts.paused === counts.paused
    && lastCounts.completed === counts.completed
    && lastCounts.failed === counts.failed
  ) {
    stableCounts = lastCounts;
  } else {
    lastCounts = counts;
  }

  const nextProviderOptions = [...providerMap]
    .map(([id, label]) => ({ id, label }))
    .sort((left, right) => providerLabelCollator.compare(left.label, right.label));
  let stableProviderOptions = nextProviderOptions;
  if (lastProviderOptions && lastProviderOptions.length === nextProviderOptions.length) {
    let sameProviders = true;
    for (let i = 0; i < nextProviderOptions.length; i += 1) {
      if (
        lastProviderOptions[i].id !== nextProviderOptions[i].id
        || lastProviderOptions[i].label !== nextProviderOptions[i].label
      ) {
        sameProviders = false;
        break;
      }
    }
    if (sameProviders) stableProviderOptions = lastProviderOptions;
    else lastProviderOptions = nextProviderOptions;
  } else {
    lastProviderOptions = nextProviderOptions;
  }

  return {
    displayMode: input.displayMode,
    filter: input.filter,
    providerFilter,
    providerOptions: stableProviderOptions,
    query: input.query,
    counts: stableCounts,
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
