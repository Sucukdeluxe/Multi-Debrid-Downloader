import { memo, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement } from "react";
import type { DownloadItem } from "../../../shared/types";
import {
  compactProviderLabels,
  compactDownloadServiceLabel,
  extractHoster,
  formatAudioStripSummary,
  formatDateTime,
  formatHosterLabel,
  formatSpeedMbps,
  humanSize,
  normalizeDownloadServiceLabel,
  providerLabels
} from "../../download-format";
import type { DownloadPackageRow } from "./downloads-model";

export type DownloadSortColumn = "name" | "size" | "hoster" | "progress" | "service" | "availability";

const DOWNLOAD_SELECTION_COLUMN_WIDTH = "36px";
const DOWNLOAD_ACTION_COLUMN_WIDTH = "60px";
const DOWNLOAD_COLUMN_DRAG_THRESHOLD_PX = 5;
const PACKAGE_ROW_DISCLOSURE_EXCLUSION_SELECTOR = "button, input, select, textarea, a, [contenteditable='true'], .downloads-copyable, .downloads-meter";

interface DownloadColumnPointerGesture {
  dragged: boolean;
  pointerId: number;
  sortColumn?: DownloadSortColumn;
  startX: number;
}

const downloadColumnPointerGestures = new WeakMap<HTMLDivElement, DownloadColumnPointerGesture>();

type HosterLabel = ReturnType<typeof formatHosterLabel>;

const CACHE_ENTRY_LIMIT = 4_000;
const hosterLabelCache = new Map<string, HosterLabel>();
const singleHosterLabelsCache = new Map<string, HosterLabel[]>();
const compactStatusCache = new Map<string, string>();
const statusTitleCache = new Map<string, string>();
const serviceLabelCache = new Map<string, { full: string; compact: string }>();
const dateTimeMinuteCache = new Map<number, string>();
const gridTemplateOrderCache = new WeakMap<readonly string[], string>();
const gridStyleOrderCache = new WeakMap<readonly string[], CSSProperties>();

const METER_PROGRESS_STYLES: readonly CSSProperties[] = Array.from(
  { length: 101 },
  (_, value) => ({ "--downloads-progress": `${value}%` } as CSSProperties)
);

const DISPLAYED_STATUS_KEEP_RE = /^(?:Entpacken|Entpackt|Entpack-Fehler|Fertig)\b/i;
const RUNTIME_WAIT_RE = /^(Starte\.\.\.|Starting\.\.\.|Warte auf Daten|Waiting for data|Warte auf Festplatte|Waiting for disk)(?:\s+\([^)]*\))?$/i;
const LINK_CONVERT_RE = /Link wird umgewandelt/i;
const DOWNLOAD_RUNNING_DE_RE = /Download läuft\b/i;
const DOWNLOAD_RUNNING_EN_RE = /Download running\b/i;
const PASSWORD_FOUND_DE_RE = /^Passwort gefunden\b/i;
const PASSWORD_FOUND_EN_RE = /^Password found\b/i;
const PASSWORD_CRACKING_RE = /^(Passwort knacken|Cracking password):?\s*(\d+)%\s*(?:\((\d+\/\d+)\))?/i;
const EXTRACT_ERR_DELETED_RE = /^Entpack-Fehler - gelöscht\b/i;
const EXTRACT_ERR_DE_RE = /^Entpack-Fehler\b/i;
const EXTRACT_ERR_EN_RE = /^Extraction error\b/i;
const EXTRACT_PENDING_RE = /^(Entpacken|Extracting)\s*-\s*(Ausstehend|Pending|Warten auf Parts|Waiting for parts)/i;
const EXTRACTING_DE_RE = /Entpacken\s+(\d+)%(?:\s*(\(\d+\/\d+(?:\s*·\s*\d+%)?\)))?/i;
const EXTRACTING_EN_RE = /Extracting\s+(\d+)%(?:\s*(\(\d+\/\d+(?:\s*·\s*\d+%)?\)))?/i;
const FINALIZING_RE = /^(Finalisieren|Finalizing)\b/i;
const FINALIZING_FRACTION_RE = /\(([^)]*)\)/;
const FINALIZING_PERCENT_RE = /-\s*(-?\d+(?:\.\d+)?)%/;
const TITLE_DURATION_RE = /\s*·\s*\d+\s*s(?=\s*(?:·|$))/g;
const TITLE_FRACTION_RE = /\s*\(\d+\/\d+\)/g;
const TITLE_PERCENT_RE = /\s*[-:]?\s*-?\d+(?:[.,]\d+)?\s*%/g;
const TITLE_MULTI_SPACE_RE = /[ \t]{2,}/g;
const EXTRACT_PROGRESS_PREFIX_RE = /^Entpacken(?:\s*-\s*|\s+)(\d+)%/;
const EXTRACT_ARCHIVE_PATH_RE = /(?:^|[\\/])[^\\/]+\.(?:rar|zip|7z|tar|gz|bz2|xz)(?:\.\d+)?$/i;
const EXTRACT_PENDING_DE_RE = /^Entpacken\s*-\s*Ausstehend\b/i;
const EXTRACT_PERCENT_RE = /Entpacken(?:\s*-\s*|\s+)\d+%/i;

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
  return <span>{label.compact}</span>;
});

function HosterLabels({ labels }: { labels: HosterLabel[] }): ReactElement {
  const title = labels.length === 1
    ? labels[0].title
    : labels.length === 0
      ? ""
      : labels.map((label) => label.title).join(", ");
  return (
    <span className="downloads-cell downloads-hoster-cell" title={title}>
      {labels.map((label) => <HosterLabelContent key={label.title} label={label} />)}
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

function displayedStatus(item: DownloadItem, sessionRunning: boolean): string {
  const value = item.fullStatus.trim();
  if (value === "" || value === "Wartet") return "";
  if (sessionRunning) return value;
  if (item.status !== "queued" && item.status !== "reconnect_wait") return value;
  if (value === "Paket gestoppt") return value;
  if (DISPLAYED_STATUS_KEEP_RE.test(value)) return value;
  return "";
}

function progress(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value || 0)));
}

function computeCompactDownloadStatus(status: string): string {
  const runtimeWait = status.match(RUNTIME_WAIT_RE);
  if (runtimeWait) return runtimeWait[1];
  if (LINK_CONVERT_RE.test(status)) return "Umwandeln";
  if (DOWNLOAD_RUNNING_DE_RE.test(status)) return "Download läuft";
  if (DOWNLOAD_RUNNING_EN_RE.test(status)) return "Download running";
  if (PASSWORD_FOUND_DE_RE.test(status)) return "Passwort gefunden";
  if (PASSWORD_FOUND_EN_RE.test(status)) return "Password found";
  const passwordCracking = status.match(PASSWORD_CRACKING_RE);
  if (passwordCracking) {
    return `${passwordCracking[1]}: ${passwordCracking[2]}%${passwordCracking[3] ? ` (${passwordCracking[3]})` : ""}`;
  }
  if (EXTRACT_ERR_DELETED_RE.test(status)) return "Entpack-Fehler - gelöscht";
  if (EXTRACT_ERR_DE_RE.test(status)) return "Entpack-Fehler";
  if (EXTRACT_ERR_EN_RE.test(status)) return "Extraction error";
  const extractionPending = status.match(EXTRACT_PENDING_RE);
  if (extractionPending) return `${extractionPending[1]} - ${extractionPending[2]}`;
  const extracting = status.match(EXTRACTING_DE_RE);
  if (extracting) return `Entpacken - ${extracting[1]}%${extracting[2] ? ` ${extracting[2]}` : ""}`;
  const extractingEnglish = status.match(EXTRACTING_EN_RE);
  if (extractingEnglish) return `Extracting - ${extractingEnglish[1]}%${extractingEnglish[2] ? ` ${extractingEnglish[2]}` : ""}`;
  const finalizing = status.match(FINALIZING_RE);
  if (finalizing) {
    const fraction = status.match(FINALIZING_FRACTION_RE);
    if (fraction) {
      const values = fraction[1].split("/");
      if (values.length !== 2 || values.some((part) => !part.trim())) return finalizing[1];
      const current = Number(values[0]);
      const total = Number(values[1]);
      if (Number.isFinite(current) && Number.isFinite(total) && total > 0) return `${finalizing[1]} - ${progress((current / total) * 100)}%`;
      return finalizing[1];
    }
    const percentage = status.match(FINALIZING_PERCENT_RE);
    if (percentage) return `${finalizing[1]} - ${progress(Number(percentage[1]))}%`;
    return finalizing[1];
  }
  return status;
}

export function compactDownloadStatus(value: string): string {
  if (!value) return "";
  const status = value.trim();
  if (!status) return "";
  const cached = compactStatusCache.get(status);
  if (cached !== undefined) return cached;
  const computed = computeCompactDownloadStatus(status);
  if (compactStatusCache.size >= CACHE_ENTRY_LIMIT) compactStatusCache.clear();
  compactStatusCache.set(status, computed);
  return computed;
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

export function downloadStatusTitle(status: string, title?: string): string {
  const source = FINALIZING_RE.test(status) ? compactDownloadStatus(status) : title || status;
  if (!source) return "";
  const cached = statusTitleCache.get(source);
  if (cached !== undefined) return cached;
  const computed = source.includes("\n")
    ? source.split("\n").map((line) => line
      .replace(TITLE_DURATION_RE, "")
      .replace(TITLE_FRACTION_RE, "")
      .replace(TITLE_PERCENT_RE, "")
      .replace(TITLE_MULTI_SPACE_RE, " ")
      .trim()).join("\n")
    : source
      .replace(TITLE_DURATION_RE, "")
      .replace(TITLE_FRACTION_RE, "")
      .replace(TITLE_PERCENT_RE, "")
      .replace(TITLE_MULTI_SPACE_RE, " ")
      .trim();
  if (statusTitleCache.size >= CACHE_ENTRY_LIMIT) statusTitleCache.clear();
  statusTitleCache.set(source, computed);
  return computed;
}

function DownloadStatusCell({ status, title }: { status: string; title?: string }): ReactElement {
  const visibleStatus = compactDownloadStatus(status);
  const statusTitle = downloadStatusTitle(status, title);
  return (
    <span aria-label={visibleStatus} className="downloads-cell downloads-status-cell" title={statusTitle}>
      <span aria-hidden="true" className="downloads-status-full">{visibleStatus}</span>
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
  if (column === "status") {
    const displayStatus = displayedStatus(item, sessionRunning);
    const retrySuffix = item.retries > 0 ? ` (R${item.retries})` : "";
    const error = item.lastError.trim();
    const statusTitle = displayStatus
      ? error && error !== displayStatus && !displayStatus.includes(error) ? `${displayStatus}${retrySuffix}\n${error}` : `${displayStatus}${retrySuffix}`
      : error;
    return <DownloadStatusCell status={displayStatus} title={statusTitle} />;
  }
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

function areItemsVisuallyEqual(a: DownloadItem, b: DownloadItem): boolean {
  if (a === b) return true;
  return a.id === b.id
    && a.packageId === b.packageId
    && a.updatedAt === b.updatedAt
    && a.status === b.status
    && a.fileName === b.fileName
    && a.url === b.url
    && a.provider === b.provider
    && a.providerLabel === b.providerLabel
    && a.providerAccountId === b.providerAccountId
    && a.providerAccountLabel === b.providerAccountLabel
    && a.fullStatus === b.fullStatus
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

export function getPackageProgress(
  row: DownloadPackageRow,
  precomputedSizeProgress?: { downloaded: number; total: number; value: number }
): { done: number; failed: number; offline: number; cancelled: number; total: number; value: number } {
  let done = Math.max(0, Number(row.package.cleanedCompletedItemCount || 0));
  let failed = 0;
  let offline = 0;
  let cancelled = 0;
  let extracted = Math.max(0, Number(row.package.cleanedExtractedItemCount || 0));
  let extracting = false;
  let activeProgress = 0;
  let extractingProgress = 0;
  for (const item of row.allItems) {
    if (item.status === "completed") done += 1;
    else if (item.status === "failed") {
      failed += 1;
      if (item.onlineStatus === "offline") offline += 1;
    } else if (item.status === "cancelled") cancelled += 1;
    const fullStatus = item.fullStatus || "";
    if (fullStatus.startsWith("Entpackt")) {
      extracted += 1;
    } else if (fullStatus.startsWith("Entpacken")) {
      extracting = true;
      const match = fullStatus.match(/^Entpacken(?:\s*-\s*|\s+)(\d+)%/);
      if (match) extractingProgress += Number(match[1]) / 100;
    }
    if (item.status === "downloading" || (item.status === "queued" && (item.progressPercent || 0) > 0)) {
      activeProgress += (item.progressPercent || 0) / 100;
    }
  }
  const total = Math.max(1, Math.max(0, Number(row.package.cleanedCompletedItemCount || 0)) + row.allItems.length);
  const allDownloaded = done + failed + cancelled >= total;
  const allExtracted = extracted >= total;
  const useExtractSplit = extracting || row.package.status === "extracting" || (allDownloaded && !allExtracted && done > 0 && extracted > 0 && failed === 0 && cancelled === 0);
  const sizeProgress = precomputedSizeProgress ?? getPackageSizeProgress(row);
  const downloadRatio = sizeProgress.total > 0
    ? Math.max(0, Math.min(1, sizeProgress.downloaded / sizeProgress.total))
    : Math.max(0, Math.min(1, (done + activeProgress) / total));
  const downloadProgress = Math.min(useExtractSplit ? 50 : 100, Math.floor(downloadRatio * (useExtractSplit ? 50 : 100)));
  const extractionProgress = Math.min(50, Math.floor(((extracted + extractingProgress) / total) * 50));
  const value = Math.min(100, useExtractSplit ? downloadProgress + extractionProgress : downloadProgress);
  return { done, failed: failed - offline, offline, cancelled, total, value };
}

export function getPackageSizeProgress(row: DownloadPackageRow): { downloaded: number; total: number; value: number } {
  let downloaded = Math.max(0, Number(row.package.cleanedDownloadedBytes || 0));
  let total = Math.max(0, Number(row.package.cleanedTotalBytes || 0));
  for (const item of row.allItems) {
    downloaded += item.downloadedBytes;
    total += item.totalBytes || item.downloadedBytes || 0;
  }
  return { downloaded, total, value: total > 0 ? progress((downloaded / total) * 100) : 0 };
}

interface PackageDerivedData {
  sizeProgress: { downloaded: number; total: number; value: number };
  stats: { done: number; failed: number; offline: number; cancelled: number; total: number; value: number };
  availability: AvailabilitySummary;
  hasCheckingOnline: boolean;
  hosterLabels: HosterLabel[];
  serviceLabel: string;
  status: string;
  statusTitle: string;
}

const packageDerivedDataCache = new WeakMap<DownloadPackageRow, PackageDerivedData>();

function computePackageDerivedData(row: DownloadPackageRow): PackageDerivedData {
  const entry = row.package;
  const allItems = row.allItems;
  const visibleItems = row.items;
  const sameItems = visibleItems === allItems;

  let downloaded = Math.max(0, Number(entry.cleanedDownloadedBytes || 0));
  let totalBytes = Math.max(0, Number(entry.cleanedTotalBytes || 0));
  let done = Math.max(0, Number(entry.cleanedCompletedItemCount || 0));
  let failed = 0;
  let offline = 0;
  let cancelled = 0;
  let extracted = Math.max(0, Number(entry.cleanedExtractedItemCount || 0));
  let extracting = false;
  let activeProgress = 0;
  let extractingProgress = 0;
  let onlineCount = 0;
  let offlineOnlineCount = 0;
  let hasCheckingOnline = false;
  let extractFailure: DownloadItem | undefined;
  let allExtractFailuresDeleted = true;
  let waitsForDisk = false;
  let allItemsFinished = allItems.length > 0;
  let hasWaitingExtractionItem = false;
  let hasActiveDownloadItems = false;

  const hosterSet = new Set<string>();
  const providerList: string[] = [];

  for (let i = 0; i < allItems.length; i += 1) {
    const item = allItems[i];
    downloaded += item.downloadedBytes;
    totalBytes += item.totalBytes || item.downloadedBytes || 0;

    const itemStatus = item.status;
    if (itemStatus === "completed") {
      done += 1;
    } else if (itemStatus === "failed") {
      failed += 1;
      if (item.onlineStatus === "offline") offline += 1;
    } else if (itemStatus === "cancelled") {
      cancelled += 1;
    } else {
      allItemsFinished = false;
    }

    const fullStatus = item.fullStatus || "";
    if (fullStatus.startsWith("Entpackt")) {
      extracted += 1;
    } else if (fullStatus.startsWith("Entpacken")) {
      extracting = true;
      const match = fullStatus.match(EXTRACT_PROGRESS_PREFIX_RE);
      if (match) extractingProgress += Number(match[1]) / 100;
    }

    if (itemStatus === "downloading" || (itemStatus === "queued" && (item.progressPercent || 0) > 0)) {
      activeProgress += (item.progressPercent || 0) / 100;
    }

    const effOnline = effectiveItemOnlineStatus(item);
    if (effOnline === "online") onlineCount += 1;
    else if (effOnline === "offline") offlineOnlineCount += 1;
    if (!hasCheckingOnline && item.onlineStatus === "checking") hasCheckingOnline = true;

    if (EXTRACT_ERR_DE_RE.test(fullStatus)) {
      if (!extractFailure) extractFailure = item;
      if (allExtractFailuresDeleted && !EXTRACT_ERR_DELETED_RE.test(fullStatus)) {
        allExtractFailuresDeleted = false;
      }
    }
    if (!waitsForDisk && fullStatus && compactDownloadStatus(fullStatus) === "Warte auf Festplatte") {
      waitsForDisk = true;
    }
    if (!hasWaitingExtractionItem && itemStatus === "completed" && EXTRACT_PENDING_DE_RE.test(fullStatus)) {
      hasWaitingExtractionItem = true;
    }

    if (sameItems) {
      if (!hasActiveDownloadItems && (itemStatus === "downloading" || itemStatus === "validating")) {
        hasActiveDownloadItems = true;
      }
      const hoster = extractHoster(item.url);
      if (hoster) hosterSet.add(hoster);
      const providerLabel = item.providerLabel || (item.provider ? providerLabels[item.provider] : "");
      if (providerLabel) providerList.push(providerLabel);
    }
  }

  if (!sameItems) {
    for (let i = 0; i < visibleItems.length; i += 1) {
      const item = visibleItems[i];
      if (!hasActiveDownloadItems && (item.status === "downloading" || item.status === "validating")) {
        hasActiveDownloadItems = true;
      }
      const hoster = extractHoster(item.url);
      if (hoster) hosterSet.add(hoster);
      const providerLabel = item.providerLabel || (item.provider ? providerLabels[item.provider] : "");
      if (providerLabel) providerList.push(providerLabel);
    }
  }

  const sizeProgress = { downloaded, total: totalBytes, value: totalBytes > 0 ? progress((downloaded / totalBytes) * 100) : 0 };
  const totalCount = Math.max(1, Math.max(0, Number(entry.cleanedCompletedItemCount || 0)) + allItems.length);
  const allDownloaded = done + failed + cancelled >= totalCount;
  const allExtracted = extracted >= totalCount;
  const useExtractSplit = extracting || entry.status === "extracting" || (allDownloaded && !allExtracted && done > 0 && extracted > 0 && failed === 0 && cancelled === 0);
  const downloadRatio = sizeProgress.total > 0
    ? Math.max(0, Math.min(1, sizeProgress.downloaded / sizeProgress.total))
    : Math.max(0, Math.min(1, (done + activeProgress) / totalCount));
  const downloadProgress = Math.min(useExtractSplit ? 50 : 100, Math.floor(downloadRatio * (useExtractSplit ? 50 : 100)));
  const extractionProgress = Math.min(50, Math.floor(((extracted + extractingProgress) / totalCount) * 50));
  const value = Math.min(100, useExtractSplit ? downloadProgress + extractionProgress : downloadProgress);
  const stats = { done, failed: failed - offline, offline, cancelled, total: totalCount, value };

  const availTotal = allItems.length;
  const availState: AvailabilityState = availTotal > 0 && onlineCount === availTotal
    ? "online"
    : availTotal > 0 && offlineOnlineCount === availTotal
      ? "offline"
      : onlineCount > 0 && offlineOnlineCount > 0
        ? "partial"
        : "checking";
  const availability: AvailabilitySummary = {
    online: onlineCount,
    offline: offlineOnlineCount,
    total: availTotal,
    state: availState
  };

  let hosterLabels: HosterLabel[];
  if (hosterSet.size === 1) {
    hosterLabels = cachedSingleHosterLabels(hosterSet.values().next().value as string);
  } else {
    hosterLabels = [];
    for (const hoster of hosterSet) hosterLabels.push(cachedFormatHosterLabel(hoster));
  }
  const serviceLabel = providerList.length > 0 ? compactProviderLabels(providerList) : "";

  const audio = entry.audioStripSummary ? formatAudioStripSummary(entry.audioStripSummary) : null;
  const rawPostProcessLabel = entry.postProcessLabel?.trim() || "";
  const compactPostProcessLabel = compactDownloadStatus(rawPostProcessLabel);
  const postProcessLabel = entry.status === "extracting" && compactPostProcessLabel === rawPostProcessLabel && EXTRACT_ARCHIVE_PATH_RE.test(rawPostProcessLabel)
    ? "Entpacken - Ausstehend"
    : compactPostProcessLabel;
  const details = `${stats.done}/${stats.total}${stats.failed > 0 ? ` · ${stats.failed} Fehler` : ""}${stats.cancelled > 0 ? ` · ${stats.cancelled} abgebrochen` : ""}${postProcessLabel ? ` · ${postProcessLabel}` : ""}${extractFailure ? " · Entpack-Fehler" : ""}${audio ? ` · ${audio.text}` : ""}`;
  const waitsForExtractionQueue = allItemsFinished && !extractFailure && !waitsForDisk && hasWaitingExtractionItem;
  const downloading = !allItemsFinished && (entry.status === "downloading" || entry.status === "validating" || hasActiveDownloadItems);
  const status = postProcessLabel && (EXTRACT_PERCENT_RE.test(postProcessLabel) || entry.status === "extracting" || entry.status === "completed" || allItemsFinished)
    ? postProcessLabel
    : extractFailure ? (allExtractFailuresDeleted ? "Entpack-Fehler - gelöscht" : "Entpack-Fehler")
      : waitsForDisk ? "Warte auf Festplatte"
        : waitsForExtractionQueue ? "Entpacken (Warteschlange)"
          : downloading ? "Download läuft" : details;
  const statusDetails = extractFailure ? `${details}\n${extractFailure.fullStatus}` : details;
  const statusTitle = audio?.tooltip ? `${statusDetails}\n${audio.tooltip}` : statusDetails;

  return {
    sizeProgress,
    stats,
    availability,
    hasCheckingOnline,
    hosterLabels,
    serviceLabel,
    status,
    statusTitle
  };
}

function getPackageDerivedData(row: DownloadPackageRow): PackageDerivedData {
  const cached = packageDerivedDataCache.get(row);
  if (cached !== undefined) return cached;
  const computed = computePackageDerivedData(row);
  packageDerivedDataCache.set(row, computed);
  return computed;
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
    const { downloaded, total, value } = derived.sizeProgress;
    if (total <= 0) return <span className="downloads-cell downloads-size-cell" />;
    const text = `${humanSize(downloaded)} / ${humanSize(total)}`;
    return <span className="downloads-cell downloads-size-cell"><DownloadMeter text={text} value={value} /></span>;
  }
  if (column === "progress") return <span className="downloads-cell downloads-progress-cell"><DownloadMeter text={`${derived.stats.value}%`} value={derived.stats.value} /></span>;
  if (column === "hoster") return <HosterLabels labels={derived.hosterLabels} />;
  if (column === "account") return <DownloadServiceCell label={derived.serviceLabel} />;
  if (column === "prio") return <span className="downloads-cell">{entry.priority === "high" ? "Hoch" : entry.priority === "low" ? "Niedrig" : ""}</span>;
  if (column === "status") return <DownloadStatusCell status={derived.status} title={derived.statusTitle} />;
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
        onMouseDown={(event) => actions.onSelectionMouseDown(entry.id, event)}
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
    || a.updatedAt !== b.updatedAt
    || a.status !== b.status
    || a.enabled !== b.enabled
    || a.name !== b.name
    || a.priority !== b.priority
    || a.createdAt !== b.createdAt
    || a.postProcessLabel !== b.postProcessLabel
    || a.audioStripSummary !== b.audioStripSummary
    || a.cleanedCompletedItemCount !== b.cleanedCompletedItemCount
    || a.cleanedExtractedItemCount !== b.cleanedExtractedItemCount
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
