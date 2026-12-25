import { memo, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement } from "react";
import type { PackageStatusSummary } from "../../../shared/status-format";
import type { AppLanguage, AudioStripSummary, DownloadItem } from "../../../shared/types";
import {
  compactProviderLabels,
  compactDownloadServiceLabel,
  extractHoster,
  formatDateTime,
  formatHosterLabel,
  formatSpeedMbps,
  humanSize,
  normalizeDownloadServiceLabel,
  providerLabels,
  sortHostersByCount,
  summarizeHosterLabels,
  type HosterLabel
} from "../../download-format";
import { useStatusLanguage } from "../../status-language";
import { combinePackageProgress, measurePackageDownload } from "../../package-progress";
import type { DownloadPackageRow } from "./downloads-model";
import { buildPackageStatusSummary } from "./package-status";
import { getPackageStatusView, ItemStatusCell, PackageProgressCell, StatusCell, type StatusView } from "./StatusCell";

export type DownloadSortColumn = "name" | "size" | "hoster" | "progress" | "service" | "availability";

const DOWNLOAD_SELECTION_COLUMN_WIDTH = "36px";
const DOWNLOAD_ACTION_COLUMN_WIDTH = "60px";
const DOWNLOAD_COLUMN_DRAG_THRESHOLD_PX = 5;
const TEXT_INPUT_SELECTOR = "input:not([type='checkbox']), textarea, [contenteditable='true']";
const PACKAGE_ROW_DISCLOSURE_EXCLUSION_SELECTOR = "button, input, select, textarea, a, [contenteditable='true'], .downloads-copyable, .downloads-meter";

interface DownloadColumnPointerGesture {
  dragged: boolean;
  pointerId: number;
  sortColumn?: DownloadSortColumn;
  startX: number;
}

const downloadColumnPointerGestures = new WeakMap<HTMLDivElement, DownloadColumnPointerGesture>();

const CACHE_ENTRY_LIMIT = 4_000;
const hosterLabelCache = new Map<string, HosterLabel>();
const singleHosterLabelsCache = new Map<string, HosterLabel[]>();
const serviceLabelCache = new Map<string, { full: string; compact: string }>();
const dateTimeMinuteCache = new Map<number, string>();
const gridTemplateOrderCache = new WeakMap<readonly string[], string>();
const gridStyleOrderCache = new WeakMap<readonly string[], CSSProperties>();

const METER_PROGRESS_STYLES: readonly CSSProperties[] = Array.from(
  { length: 101 },
  (_, value) => ({ "--downloads-progress": `${value}%` } as CSSProperties)
);

function cachedFormatHosterLabel(hoster: string): HosterLabel {
  const cached = hosterLabelCache.get(hoster);
  if (cached !== undefined) return cached;
  const formatted = formatHosterLabel(hoster);
  if (hosterLabelCache.size >= CACHE_ENTRY_LIMIT) hosterLabelCache.clear();
  hosterLabelCache.set(hoster, formatted);
  return formatted;
}

function cachedSingleHosterLabels(hoster: string): HosterLabel[] {
  const cached = singleHosterLabelsCache.get(hoster);
  if (cached !== undefined) return cached;
  const labels = [cachedFormatHosterLabel(hoster)];
  if (singleHosterLabelsCache.size >= CACHE_ENTRY_LIMIT) singleHosterLabelsCache.clear();
  singleHosterLabelsCache.set(hoster, labels);
  return labels;
}

function cachedServiceLabels(label: string): { full: string; compact: string } {
  const cached = serviceLabelCache.get(label);
  if (cached !== undefined) return cached;
  const full = normalizeDownloadServiceLabel(label);
  const compact = compactDownloadServiceLabel(label);
  const entry = { full, compact };
  if (serviceLabelCache.size >= CACHE_ENTRY_LIMIT) serviceLabelCache.clear();
  serviceLabelCache.set(label, entry);
  return entry;
}

function cachedFormatDateTime(timestamp: number): string {
  if (!timestamp) return "";
  const minuteBucket = Math.floor(timestamp / 60_000);
  const cached = dateTimeMinuteCache.get(minuteBucket);
  if (cached !== undefined) return cached;
  const formatted = formatDateTime(timestamp);
  if (dateTimeMinuteCache.size >= CACHE_ENTRY_LIMIT) dateTimeMinuteCache.clear();
  dateTimeMinuteCache.set(minuteBucket, formatted);
  return formatted;
}

const HosterLabelContent = memo(function HosterLabelContent({ label }: { label: HosterLabel }): ReactElement {
  const [iconFailed, setIconFailed] = useState(false);
  if (label.iconSrc && !iconFailed) return <img alt="" className="downloads-hoster-icon" data-hoster={label.title.toLowerCase()} decoding="sync" loading="eager" onError={() => setIconFailed(true)} src={label.iconSrc} />;
  return <span className="downloads-hoster-name">{label.compact}</span>;
});

function HosterLabels({ labels }: { labels: HosterLabel[] }): ReactElement {
  const { shown, hiddenCount, title } = summarizeHosterLabels(labels);
  return (
    <span className="downloads-cell downloads-hoster-cell" title={title}>
      {shown.map((label) => <HosterLabelContent key={label.title} label={label} />)}
      {hiddenCount > 0 ? <span className="downloads-hoster-more">+{hiddenCount.toLocaleString("de-DE")}</span> : null}
    </span>
  );
}

export function downloadGridTemplate(gridTemplate: string): string {
  return `${DOWNLOAD_SELECTION_COLUMN_WIDTH} ${gridTemplate} ${DOWNLOAD_ACTION_COLUMN_WIDTH}`;
}

export function downloadGridTemplateForOrder(columnOrder: readonly string[]): string {
  const cached = gridTemplateOrderCache.get(columnOrder);
  if (cached !== undefined) return cached;
  const computed = downloadGridTemplate(columnOrder.map((column) => downloadColumnDefinitions[column]?.width ?? "100px").join(" "));
  gridTemplateOrderCache.set(columnOrder, computed);
  return computed;
}

function downloadGridStyleForOrder(columnOrder: readonly string[]): CSSProperties {
  const cached = gridStyleOrderCache.get(columnOrder);
  if (cached !== undefined) return cached;
  const style: CSSProperties = { gridTemplateColumns: downloadGridTemplateForOrder(columnOrder) };
  gridStyleOrderCache.set(columnOrder, style);
  return style;
}

function isPackageRowDisclosureExcluded(target: EventTarget | null): boolean {
  const closest = (target as { closest?: (selector: string) => Element | null } | null)?.closest;
  return typeof closest === "function" && closest.call(target, PACKAGE_ROW_DISCLOSURE_EXCLUSION_SELECTOR) !== null;
}

function preventRangeTextMarking(event: ReactMouseEvent): void {
  if (!event.shiftKey || event.button !== 0) return;
  if ((event.target as Element).closest(TEXT_INPUT_SELECTOR)) return;
  event.preventDefault();
}

export const downloadColumnDefinitions: Record<string, { label: string; width: string; sortable?: DownloadSortColumn }> = {
  name: { label: "Name", width: "minmax(var(--downloads-name-min, 290px), 2.3fr)", sortable: "name" },
  size: { label: "Geladen / Größe", width: "minmax(var(--downloads-size-min, 140px), 1.1fr)", sortable: "size" },
  progress: { label: "Fortschritt", width: "minmax(var(--downloads-progress-min, 105px), 0.85fr)", sortable: "progress" },
  hoster: { label: "Hoster", width: "minmax(var(--downloads-hoster-min, 90px), 0.85fr)", sortable: "hoster" },
  account: { label: "Provider", width: "minmax(var(--downloads-service-min, 90px), 0.85fr)", sortable: "service" },
  prio: { label: "Priorität", width: "minmax(var(--downloads-priority-min, 85px), 0.8fr)" },
  status: { label: "Status", width: "minmax(var(--downloads-status-min, 210px), 1.2fr)" },
  speed: { label: "Geschwindigkeit", width: "minmax(var(--downloads-speed-min, 120px), 1fr)" },
  availability: { label: "Verfügbarkeit", width: "minmax(var(--downloads-availability-min, 110px), 1fr)", sortable: "availability" },
  added: { label: "Hinzugefügt am", width: "minmax(var(--downloads-added-min, 135px), 1fr)" }
};

export type AvailabilityState = "online" | "partial" | "offline" | "checking";

function effectiveItemOnlineStatus(item: DownloadItem): DownloadItem["onlineStatus"] {
  return item.onlineStatus
    ?? (item.status === "downloading" || item.status === "integrity_check" || item.status === "completed" ? "online" : undefined);
}

export interface AvailabilitySummary {
  online: number;
  offline: number;
  total: number;
  state: AvailabilityState;
}

export function getAvailabilitySummary(items: readonly DownloadItem[]): AvailabilitySummary {
  const total = items.length;
  let online = 0;
  let offline = 0;
  for (let i = 0; i < total; i += 1) {
    const status = effectiveItemOnlineStatus(items[i]);
    if (status === "online") online += 1;
    else if (status === "offline") offline += 1;
  }
  if (total > 0 && online === total) return { online, offline, total, state: "online" };
  if (total > 0 && offline === total) return { online, offline, total, state: "offline" };
  if (online > 0 && offline > 0) return { online, offline, total, state: "partial" };
  return { online, offline, total, state: "checking" };
}

export function compareAvailabilitySummaries(a: AvailabilitySummary, b: AvailabilitySummary): number {
  const onlineShareA = a.total > 0 ? a.online / a.total : 0;
  const onlineShareB = b.total > 0 ? b.online / b.total : 0;
  if (onlineShareA !== onlineShareB) return onlineShareB - onlineShareA;
  const offlineShareA = a.total > 0 ? a.offline / a.total : 0;
  const offlineShareB = b.total > 0 ? b.offline / b.total : 0;
  return offlineShareA - offlineShareB;
}

function Availability({ online, total, state, text }: { online: number; total: number; state: AvailabilityState; text?: string }): ReactElement {
  const symbol = state === "online" ? "✓" : state === "offline" ? "×" : "●";
  const label = text ?? `${online}/${total} online`;
  if (text) {
    return <span aria-label={label} className={`downloads-cell downloads-availability is-${state}`} title={label}><span aria-hidden="true" className="downloads-availability-symbol">{symbol}</span><span className="downloads-availability-label">{text}</span></span>;
  }
  return (
    <span aria-label={label} className={`downloads-cell downloads-availability has-counts is-${state}`} title={label}>
      <span className="downloads-availability-count is-online-count">{online}</span>
      <span aria-hidden="true" className="downloads-availability-separator">/</span>
      <span className="downloads-availability-count is-total-count">{total}</span>
      <span className="downloads-availability-label">online</span>
    </span>
  );
}

export interface DownloadsTableActions {
  onSetVisibleSelection: (ids: string[], selected: boolean) => void;
  onToggleSelection: (id: string, ctrlKey: boolean, shiftKey: boolean) => void;
  onSelectionMouseDown: (id: string, event: ReactMouseEvent) => void;
  onSelectionMouseEnter: (id: string) => void;
  onTogglePackageCollapse: (packageId: string) => void;
  onStartPackageRename: (packageId: string, packageName: string) => void;
  onPackageRenameChange: (name: string) => void;
  onCommitPackageRename: (packageId: string, value: string) => void;
  onCancelPackageRename: (packageId: string) => void;
  onCancelPackage: (packageId: string) => void;
  onMovePackageUp: (packageId: string) => void;
  onMovePackageDown: (packageId: string) => void;
  onRemoveItem: (itemId: string) => void;
  onOpenContextMenu: (id: string, x: number, y: number, packageId?: string) => void;
  onColumnPointerDown: (column: string, event: DownloadColumnPointerInput) => void;
  onColumnPointerMove: (column: string, event: DownloadColumnPointerInput) => void;
  onColumnPointerUp: (column: string, event: DownloadColumnPointerInput) => void;
  onColumnPointerCancel: (column: string, event: DownloadColumnPointerInput) => void;
  onColumnContextMenu: (column: string, x: number, y: number) => void;
  onSortColumn: (column: DownloadSortColumn) => void;
}

export interface DownloadColumnPointerInput {
  clientX: number;
  currentTarget: HTMLDivElement;
  pointerId: number;
  preventDefault: () => void;
}

function progress(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value || 0)));
}

function DownloadMeter({ value, text }: { value: number; text: string }): ReactElement {
  const normalized = progress(value);
  if (normalized === 0) {
    return (
      <span aria-label={text} aria-valuemax={100} aria-valuemin={0} aria-valuenow={0} className="downloads-meter is-empty" role="progressbar">
        <b aria-hidden="true" className="downloads-meter-label is-track is-unclipped">{text}</b>
      </span>
    );
  }
  if (normalized === 100) {
    return (
      <span aria-label={text} aria-valuemax={100} aria-valuemin={0} aria-valuenow={100} className="downloads-meter is-complete" role="progressbar">
        <span className="downloads-meter-fill" />
        <b aria-hidden="true" className="downloads-meter-label is-filled">{text}</b>
      </span>
    );
  }
  return (
    <span aria-label={text} aria-valuemax={100} aria-valuemin={0} aria-valuenow={normalized} className="downloads-meter" role="progressbar" style={METER_PROGRESS_STYLES[normalized]}>
      <span className="downloads-meter-fill" />
      <b aria-hidden="true" className="downloads-meter-label is-track">{text}</b>
      <span aria-hidden="true" className="downloads-meter-filled-clip"><b className="downloads-meter-label is-filled">{text}</b></span>
    </span>
  );
}

function DownloadServiceCell({ label }: { label: string }): ReactElement {
  const { full, compact } = cachedServiceLabels(label);
  if (full === compact) {
    return (
      <span aria-label={full} className="downloads-cell downloads-service-cell" title={label}>
        <span aria-hidden="true" className="downloads-service-full">{full}</span>
      </span>
    );
  }
  return (
    <span aria-label={full} className="downloads-cell downloads-service-cell has-compact-variant" title={label}>
      <span aria-hidden="true" className="downloads-service-full">{full}</span>
      <span aria-hidden="true" className="downloads-service-compact">{compact}</span>
    </span>
  );
}

function itemCell(item: DownloadItem, column: string, sessionRunning: boolean): ReactElement | null {
  if (column === "name") {
    return <span className="downloads-cell downloads-name-cell downloads-copyable" title={item.fileName}><span className={`downloads-link-state ${effectiveItemOnlineStatus(item) ?? "unknown"}`} />{item.fileName}</span>;
  }
  if (column === "size") {
    const total = item.totalBytes || item.downloadedBytes || 0;
    if (total <= 0) return <span className="downloads-cell downloads-size-cell" />;
    const value = progress((item.downloadedBytes / total) * 100);
    const text = `${humanSize(item.downloadedBytes)} / ${humanSize(total)}`;
    return <span className="downloads-cell downloads-size-cell"><DownloadMeter text={text} value={value} /></span>;
  }
  if (column === "progress") {
    const value = progress(item.progressPercent);
    return <span className="downloads-cell downloads-progress-cell"><DownloadMeter text={`${value}%`} value={value} /></span>;
  }
  if (column === "hoster") {
    const hoster = extractHoster(item.url);
    return <HosterLabels labels={cachedSingleHosterLabels(hoster)} />;
  }
  if (column === "account") {
    const full = item.providerLabel || (item.provider ? providerLabels[item.provider] : "");
    return <DownloadServiceCell label={full} />;
  }
  if (column === "prio") return <span className="downloads-cell" />;
  if (column === "status") return <ItemStatusCell item={item} sessionRunning={sessionRunning} />;
  if (column === "speed") return <span className="downloads-cell">{item.speedBps > 0 ? formatSpeedMbps(item.speedBps) : ""}</span>;
  if (column === "availability") {
    const effectiveStatus = effectiveItemOnlineStatus(item);
    const state = effectiveStatus === "online" ? "online" : effectiveStatus === "offline" ? "offline" : "checking";
    const text = state === "online" ? "Online" : state === "offline" ? "Offline" : item.onlineStatus === "checking" ? "Prüfung" : "Ungeprüft";
    return <Availability online={state === "online" ? 1 : 0} total={1} state={state} text={text} />;
  }
  if (column === "added") return <span className="downloads-cell">{cachedFormatDateTime(item.createdAt)}</span>;
  return null;
}

export interface ItemRowProps {
  item: DownloadItem;
  selected: boolean;
  sessionRunning?: boolean;
  columnOrder: readonly string[];
  gridTemplate: string;
  actions: DownloadsTableActions;
}

export function ItemRowContent({ item, selected, sessionRunning = true, columnOrder, actions }: ItemRowProps): ReactElement {
  return (
    <div
      className={`downloads-item-row${selected ? " is-selected" : ""}`}
      data-download-row-id={item.id}
      role="row"
      style={downloadGridStyleForOrder(columnOrder)}
      onClick={(event) => {
        event.stopPropagation();
        actions.onToggleSelection(item.id, event.ctrlKey || event.metaKey, event.shiftKey);
      }}
      onMouseDown={(event) => {
        event.stopPropagation();
        preventRangeTextMarking(event);
        actions.onSelectionMouseDown(item.id, event);
      }}
      onMouseEnter={() => actions.onSelectionMouseEnter(item.id)}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        actions.onOpenContextMenu(item.id, event.clientX, event.clientY, item.packageId);
      }}
    >
      <span className="downloads-selection-cell" role="cell"><input aria-label={`${item.fileName} auswählen`} checked={selected} onChange={() => {}} onClick={(event) => { event.stopPropagation(); actions.onToggleSelection(item.id, true, event.shiftKey); }} type="checkbox" /></span>
      {columnOrder.map((column) => <span className="downloads-cell-slot" data-download-column={column} key={column} role="cell">{itemCell(item, column, sessionRunning)}</span>)}
      <span className="downloads-action-cell" role="cell"><button aria-label={`${item.fileName} Aktionen`} onClick={(event) => { event.stopPropagation(); actions.onOpenContextMenu(item.id, event.clientX, event.clientY, item.packageId); }} type="button">⋮</button></span>
    </div>
  );
}

function sameFields(a: object | undefined, b: object | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => {
    const value = left[key];
    const other = right[key];
    if (Array.isArray(value) && Array.isArray(other)) return value.length === other.length && value.every((entry, index) => entry === other[index]);
    return value === other;
  });
}

function sameAudioStripSummary(a: AudioStripSummary | undefined, b: AudioStripSummary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.at === b.at
    && a.remuxed === b.remuxed
    && a.keptSingle === b.keptSingle
    && a.skippedNoGerman === b.skippedNoGerman
    && a.skippedNoTool === b.skippedNoTool
    && a.failed === b.failed
    && a.files.length === b.files.length;
}

function areItemsVisuallyEqual(a: DownloadItem, b: DownloadItem): boolean {
  if (a === b) return true;
  return a.id === b.id
    && a.packageId === b.packageId
    && a.status === b.status
    && a.fileName === b.fileName
    && a.url === b.url
    && a.provider === b.provider
    && a.providerLabel === b.providerLabel
    && a.providerAccountId === b.providerAccountId
    && a.providerAccountLabel === b.providerAccountLabel
    && a.fullStatus === b.fullStatus
    && sameFields(a.statusInfo, b.statusInfo)
    && a.lastError === b.lastError
    && a.onlineStatus === b.onlineStatus
    && a.progressPercent === b.progressPercent
    && a.speedBps === b.speedBps
    && a.downloadedBytes === b.downloadedBytes
    && a.totalBytes === b.totalBytes
    && a.retries === b.retries
    && a.createdAt === b.createdAt;
}

export function areItemRowPropsEqual(previous: ItemRowProps, next: ItemRowProps): boolean {
  return previous.selected === next.selected
    && previous.sessionRunning === next.sessionRunning
    && previous.columnOrder === next.columnOrder
    && previous.gridTemplate === next.gridTemplate
    && previous.actions === next.actions
    && areItemsVisuallyEqual(previous.item, next.item);
}

export const ItemRow = memo(ItemRowContent, areItemRowPropsEqual);

interface PackageDerivedData {
  downloadedBytes: number;
  totalBytes: number;
  downloadPercent: number;
  progressPercent: number;
  availability: AvailabilitySummary;
  hasCheckingOnline: boolean;
  hosterLabels: HosterLabel[];
  serviceLabel: string;
  statusSummary: PackageStatusSummary;
}

const packageDerivedDataCache = new WeakMap<DownloadPackageRow, PackageDerivedData>();
const packageStatusViewCache = new WeakMap<DownloadPackageRow, Partial<Record<AppLanguage, StatusView>>>();

function computePackageDerivedData(row: DownloadPackageRow): PackageDerivedData {
  const entry = row.package;
  const allItems = row.allItems;
  const hosters = new Map<string, number>();
  const providers = new Set<string>();
  for (const item of allItems) {
    const hoster = extractHoster(item.url);
    if (hoster) hosters.set(hoster, (hosters.get(hoster) ?? 0) + 1);
    const providerLabel = item.providerLabel || (item.provider ? providerLabels[item.provider] : "");
    if (providerLabel) providers.add(providerLabel);
  }
  const download = measurePackageDownload(entry, allItems);
  return {
    downloadedBytes: download.downloadedBytes,
    totalBytes: download.totalBytes,
    downloadPercent: Math.floor(download.percent),
    progressPercent: combinePackageProgress(download.percent, entry.extractProgress),
    availability: getAvailabilitySummary(allItems),
    hasCheckingOnline: allItems.some((item) => item.onlineStatus === "checking"),
    hosterLabels: hosters.size === 1
      ? cachedSingleHosterLabels(hosters.keys().next().value as string)
      : sortHostersByCount(hosters).map(cachedFormatHosterLabel),
    serviceLabel: providers.size > 0 ? compactProviderLabels([...providers]) : "",
    statusSummary: buildPackageStatusSummary(entry, allItems, download.percent)
  };
}

function getPackageDerivedData(row: DownloadPackageRow): PackageDerivedData {
  const cached = packageDerivedDataCache.get(row);
  if (cached !== undefined) return cached;
  const computed = computePackageDerivedData(row);
  packageDerivedDataCache.set(row, computed);
  return computed;
}

function getCachedPackageStatusView(row: DownloadPackageRow, language: AppLanguage): StatusView {
  const cached = packageStatusViewCache.get(row) ?? {};
  const known = cached[language];
  if (known) return known;
  const view = getPackageStatusView(getPackageDerivedData(row).statusSummary, row.package.audioStripSummary, language);
  packageStatusViewCache.set(row, { ...cached, [language]: view });
  return view;
}

function PackageStatusCell({ row }: { row: DownloadPackageRow }): ReactElement {
  return <StatusCell view={getCachedPackageStatusView(row, useStatusLanguage())} />;
}

function packageCell(
  row: DownloadPackageRow,
  column: string,
  packageSpeedBps: number,
  editing: boolean,
  editingName: string,
  actions: DownloadsTableActions,
  finishRename: (value: string) => void,
  derived: PackageDerivedData
): ReactElement | null {
  const entry = row.package;
  if (column === "name") {
    return (
      <span className="downloads-cell downloads-name-cell">
        <button aria-expanded={!row.collapsed} aria-label={row.collapsed ? `${entry.name} ausklappen` : `${entry.name} einklappen`} className="downloads-collapse-button" onClick={(event) => { event.stopPropagation(); actions.onTogglePackageCollapse(entry.id); }} type="button">{row.collapsed ? "+" : "−"}</button>
        {editing
          ? <input autoFocus className="downloads-rename-input" value={editingName} onBlur={() => finishRename(editingName)} onChange={(event) => actions.onPackageRenameChange(event.target.value)} onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
            if (event.key === "Enter") {
              event.preventDefault();
              finishRename(editingName);
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.preventDefault();
              actions.onCancelPackageRename(entry.id);
            }
          }} />
          : <strong className="downloads-copyable" onDoubleClick={(event) => { event.stopPropagation(); actions.onStartPackageRename(entry.id, entry.name); }} title={entry.name}>{entry.name}</strong>}
      </span>
    );
  }
  if (column === "size") {
    const { downloadedBytes, totalBytes, downloadPercent } = derived;
    if (totalBytes <= 0) return <span className="downloads-cell downloads-size-cell" />;
    const text = `${humanSize(downloadedBytes)} / ${humanSize(totalBytes)}`;
    return <span className="downloads-cell downloads-size-cell"><DownloadMeter text={text} value={downloadPercent} /></span>;
  }
  if (column === "progress") return <PackageProgressCell key={entry.id} summary={derived.statusSummary}><DownloadMeter text={`${derived.progressPercent}%`} value={derived.progressPercent} /></PackageProgressCell>;
  if (column === "hoster") return <HosterLabels labels={derived.hosterLabels} />;
  if (column === "account") return <DownloadServiceCell label={derived.serviceLabel} />;
  if (column === "prio") return <span className="downloads-cell">{entry.priority === "high" ? "Hoch" : entry.priority === "low" ? "Niedrig" : ""}</span>;
  if (column === "status") return <PackageStatusCell key={entry.id} row={row} />;
  if (column === "speed") return <span className="downloads-cell">{packageSpeedBps > 0 ? formatSpeedMbps(packageSpeedBps) : ""}</span>;
  if (column === "availability") {
    const availability = derived.availability;
    const text = availability.state === "checking"
      ? derived.hasCheckingOnline ? "Prüfung" : "Ungeprüft"
      : undefined;
    return <Availability online={availability.online} state={availability.state} text={text} total={availability.total} />;
  }
  if (column === "added") return <span className="downloads-cell">{cachedFormatDateTime(entry.createdAt)}</span>;
  return null;
}

export interface PackageCardProps {
  row: DownloadPackageRow;
  selectedIds: Set<string>;
  selectedVersion: number;
  editing: boolean;
  editingName: string;
  packageSpeedBps: number;
  sessionRunning?: boolean;
  columnOrder: readonly string[];
  gridTemplate: string;
  actions: DownloadsTableActions;
}

export function PackageCardContent({ row, selectedIds, editing, editingName, packageSpeedBps, columnOrder, actions }: PackageCardProps): ReactElement {
  const entry = row.package;
  const derived = getPackageDerivedData(row);
  const selected = selectedIds.has(entry.id);
  let renameFinished = false;
  const finishRename = (value: string): void => {
    if (renameFinished) return;
    renameFinished = true;
    actions.onCommitPackageRename(entry.id, value);
  };
  return (
    <article
      className={`downloads-package-card${entry.enabled ? "" : " is-disabled"}${selected ? " is-selected" : ""}`}
      data-download-package-id={entry.id}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        actions.onOpenContextMenu(entry.id, event.clientX, event.clientY, entry.id);
      }}
      onDragStart={(event) => event.preventDefault()}
    >
      <div
        className="downloads-package-row"
        data-download-row-id={entry.id}
        role="row"
        style={downloadGridStyleForOrder(columnOrder)}
        onClick={(event) => {
          if (event.detail > 1) return;
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && selectedIds.size === 1 && selected) return;
          actions.onToggleSelection(entry.id, event.ctrlKey || event.metaKey, event.shiftKey);
        }}
        onDoubleClick={(event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || isPackageRowDisclosureExcluded(event.target)) return;
          event.preventDefault();
          actions.onTogglePackageCollapse(entry.id);
        }}
        onMouseDown={(event) => {
          preventRangeTextMarking(event);
          actions.onSelectionMouseDown(entry.id, event);
        }}
        onMouseEnter={() => actions.onSelectionMouseEnter(entry.id)}
      >
        <span className="downloads-selection-cell" role="cell"><input aria-label={`${entry.name} auswählen`} checked={selected} onChange={() => {}} onClick={(event) => { event.stopPropagation(); actions.onToggleSelection(entry.id, true, event.shiftKey); }} type="checkbox" /></span>
        {columnOrder.map((column) => <span className="downloads-cell-slot" data-download-column={column} key={column} role="cell">{packageCell(row, column, packageSpeedBps, editing, editingName, actions, finishRename, derived)}</span>)}
        <span className="downloads-action-cell" role="cell"><button aria-label={`${entry.name} Aktionen`} onClick={(event) => { event.stopPropagation(); actions.onOpenContextMenu(entry.id, event.clientX, event.clientY, entry.id); }} type="button">⋮</button></span>
      </div>
    </article>
  );
}

export function arePackageCardPropsEqual(previous: PackageCardProps, next: PackageCardProps): boolean {
  if (
    previous.packageSpeedBps !== next.packageSpeedBps
    || previous.editing !== next.editing
    || (next.editing && previous.editingName !== next.editingName)
    || previous.sessionRunning !== next.sessionRunning
    || previous.columnOrder !== next.columnOrder
    || previous.gridTemplate !== next.gridTemplate
    || previous.actions !== next.actions
  ) return false;

  const a = previous.row.package;
  const b = next.row.package;
  const sameSelectedSet = previous.selectedVersion === next.selectedVersion && previous.selectedIds === next.selectedIds;
  if (!sameSelectedSet) {
    const prevSelected = previous.selectedIds.has(a.id);
    const nextSelected = next.selectedIds.has(b.id);
    if (prevSelected !== nextSelected) return false;
    if (nextSelected && (previous.selectedIds.size === 1) !== (next.selectedIds.size === 1)) return false;
  }

  if (previous.row === next.row) return true;

  if (
    previous.row.collapsed !== next.row.collapsed
    || a.id !== b.id
    || a.status !== b.status
    || a.enabled !== b.enabled
    || a.name !== b.name
    || a.priority !== b.priority
    || a.createdAt !== b.createdAt
    || a.postProcessLabel !== b.postProcessLabel
    || !sameFields(a.postProcess, b.postProcess)
    || !sameFields(a.extractProgress, b.extractProgress)
    || !sameAudioStripSummary(a.audioStripSummary, b.audioStripSummary)
    || a.cleanedCompletedItemCount !== b.cleanedCompletedItemCount
    || a.cleanedDownloadedBytes !== b.cleanedDownloadedBytes
    || a.cleanedTotalBytes !== b.cleanedTotalBytes
  ) return false;

  if (previous.row.items !== next.row.items) {
    if (previous.row.items.length !== next.row.items.length) return false;
    for (let index = 0; index < previous.row.items.length; index += 1) {
      const oldItem = previous.row.items[index];
      const newItem = next.row.items[index];
      if (!oldItem || !newItem || !areItemsVisuallyEqual(oldItem, newItem)) return false;
    }
  }

  if (previous.row.allItems !== next.row.allItems && (previous.row.allItems !== previous.row.items || next.row.allItems !== next.row.items)) {
    if (previous.row.allItems.length !== next.row.allItems.length) return false;
    for (let index = 0; index < previous.row.allItems.length; index += 1) {
      const oldItem = previous.row.allItems[index];
      const newItem = next.row.allItems[index];
      if (!oldItem || !newItem || !areItemsVisuallyEqual(oldItem, newItem)) return false;
    }
  }

  return true;
}

export const PackageCard = memo(PackageCardContent, arePackageCardPropsEqual);

export interface DownloadsTableHeaderProps {
  actions: DownloadsTableActions;
  columnOrder: readonly string[];
  gridTemplate: string;
  sortColumn?: DownloadSortColumn;
  sortDirection: "asc" | "desc";
  selectedCount: number;
  visibleIds: string[];
}

function moveColumnWithPointerActions(column: string, direction: -1 | 1, element: HTMLDivElement, actions: DownloadsTableActions): void {
  if (element.closest<HTMLElement>(".downloads-table")?.classList.contains("is-column-drag-settling")) return;
  const sibling = direction < 0 ? element.previousElementSibling : element.nextElementSibling;
  if (!sibling?.matches(".downloads-column-header")) return;
  const currentRect = element.getBoundingClientRect();
  const siblingRect = sibling.getBoundingClientRect();
  const startX = currentRect.left + currentRect.width / 2;
  const clientX = siblingRect.left + siblingRect.width / 2 + direction;
  const pointerId = -1;
  const pointerEvent = (x: number): DownloadColumnPointerInput => ({ clientX: x, currentTarget: element, pointerId, preventDefault: () => {} });
  actions.onColumnPointerDown(column, pointerEvent(startX));
  actions.onColumnPointerMove(column, pointerEvent(clientX));
  actions.onColumnPointerUp(column, pointerEvent(clientX));
}

function isColumnSortPointerTarget(target: EventTarget | null): boolean {
  const closest = (target as { closest?: (selector: string) => Element | null } | null)?.closest;
  return typeof closest === "function" && closest.call(target, ".downloads-column-sort") !== null;
}

function DownloadsTableHeaderContent({ actions, columnOrder, sortColumn, sortDirection, selectedCount, visibleIds }: DownloadsTableHeaderProps): ReactElement {
  const allSelected = visibleIds.length > 0 && selectedCount === visibleIds.length;
  const mixedSelection = selectedCount > 0 && selectedCount < visibleIds.length;
  return (
    <div className="downloads-table-header" role="row" style={downloadGridStyleForOrder(columnOrder)}>
      <span className="downloads-selection-cell" role="columnheader"><input aria-checked={mixedSelection ? "mixed" : allSelected} aria-label="Alle sichtbaren Downloads auswählen" checked={allSelected} onChange={(event) => actions.onSetVisibleSelection(visibleIds, event.target.checked)} ref={(input) => { if (input) input.indeterminate = mixedSelection; }} type="checkbox" /></span>
      {columnOrder.map((column, index) => {
        const definition = downloadColumnDefinitions[column];
        if (!definition) return null;
        const ariaSort = definition.sortable ? sortColumn === definition.sortable ? sortDirection === "asc" ? "ascending" : "descending" : "none" : undefined;
        return (
          <div
            aria-sort={ariaSort}
            className="downloads-column-header"
            data-download-column={column}
            key={column}
            onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); actions.onColumnContextMenu(column, event.clientX, event.clientY); }}
            onPointerCancel={(event) => {
              downloadColumnPointerGestures.delete(event.currentTarget);
              actions.onColumnPointerCancel(column, event);
            }}
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              if (event.currentTarget.closest<HTMLElement>(".downloads-table")?.classList.contains("is-column-drag-settling")) return;
              downloadColumnPointerGestures.set(event.currentTarget, {
                dragged: false,
                pointerId: event.pointerId,
                sortColumn: definition.sortable && isColumnSortPointerTarget(event.target) ? definition.sortable : undefined,
                startX: event.clientX
              });
              event.currentTarget.setPointerCapture(event.pointerId);
              actions.onColumnPointerDown(column, event);
            }}
            onPointerMove={(event) => {
              const gesture = downloadColumnPointerGestures.get(event.currentTarget);
              if (gesture?.pointerId === event.pointerId && Math.abs(event.clientX - gesture.startX) >= DOWNLOAD_COLUMN_DRAG_THRESHOLD_PX) gesture.dragged = true;
              actions.onColumnPointerMove(column, event);
            }}
            onPointerUp={(event) => {
              const gesture = downloadColumnPointerGestures.get(event.currentTarget);
              if (gesture?.pointerId === event.pointerId) {
                if (Math.abs(event.clientX - gesture.startX) >= DOWNLOAD_COLUMN_DRAG_THRESHOLD_PX) gesture.dragged = true;
                downloadColumnPointerGestures.delete(event.currentTarget);
              }
              if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
              actions.onColumnPointerUp(column, event);
              if (gesture?.pointerId === event.pointerId && gesture.sortColumn && !gesture.dragged) actions.onSortColumn(gesture.sortColumn);
            }}
            role="columnheader"
          >
            {definition.sortable
              ? <button className="downloads-column-sort" onClick={(event) => { if (event.detail === 0) actions.onSortColumn(definition.sortable!); }} type="button">{definition.label}{sortColumn === definition.sortable ? sortDirection === "asc" ? " ↑" : " ↓" : ""}</button>
              : <span className="downloads-column-label">{definition.label}</span>}
            <span aria-label={`${definition.label} verschieben`} className="downloads-column-move-controls" onPointerDown={(event) => event.stopPropagation()} role="group">
              {index > 0 ? <button aria-label={`${definition.label} nach links verschieben`} onClick={(event) => { event.stopPropagation(); const element = event.currentTarget.closest<HTMLDivElement>(".downloads-column-header"); if (element) moveColumnWithPointerActions(column, -1, element, actions); }} type="button">←</button> : null}
              {index < columnOrder.length - 1 ? <button aria-label={`${definition.label} nach rechts verschieben`} onClick={(event) => { event.stopPropagation(); const element = event.currentTarget.closest<HTMLDivElement>(".downloads-column-header"); if (element) moveColumnWithPointerActions(column, 1, element, actions); }} type="button">→</button> : null}
            </span>
          </div>
        );
      })}
      <span className="downloads-action-cell" role="columnheader">Aktion</span>
    </div>
  );
}

export const DownloadsTableHeader = memo(DownloadsTableHeaderContent);
