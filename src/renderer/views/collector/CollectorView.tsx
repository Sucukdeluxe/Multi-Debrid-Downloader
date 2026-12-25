import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type ReactElement } from "react";
import { formatDateTime, formatHosterLabel, humanSize, summarizeHosterLabels, type HosterLabel } from "../../download-format";
import { DataTable, DataTableBody, DataTableEmpty, DataTableHeader } from "../../ui/DataTable";
import { Dialog } from "../../ui/Dialog";
import { SlidingSelection } from "../../ui/SlidingSelection";
import { Toolbar, ToolbarGroup, ToolbarSearch } from "../../ui/Toolbar";
import { calculateDownloadVirtualWindow, DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT } from "../downloads/download-virtualizer";
import { getCollectorDisclosurePinnedIds, getCollectorDisclosureViewportIds, getCollectorFocusPackageId, mergeCollectorPinnedIds, resolveCollectorTransitionPins } from "./collector-disclosure";
import type {
  CollectorLink,
  CollectorWorkspaceFilter,
  CollectorWorkspacePackageRow,
  CollectorWorkspaceViewModel
} from "./collector-model";
import "./collector.css";

const useRendererLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const integerFormatter = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 });
const COLLECTOR_PACKAGE_HEADER_HEIGHT = 46;
const COLLECTOR_FILE_ROW_HEIGHT = 40;
const COLLECTOR_LINK_OVERSCAN_ROWS = 4;

export interface CollectorViewActions {
  onFilterChange: (filter: CollectorWorkspaceFilter) => void;
  onOpenInput: () => void;
  onImportDlc: () => void;
  onImportFile: () => void;
  onSubmitSelected: () => void;
  onSubmitAll: () => void;
  onQueryChange: (value: string) => void;
  onLinkSelectionChange: (linkId: string, selected: boolean) => void;
  onPackageSelectionChange: (packageId: string, selected: boolean) => void;
  onSetVisibleSelection: (ids: string[], selected: boolean) => void;
  onPackageCollapseChange: (packageId: string) => void;
  onToggleAllPackages: () => void;
  onRemoveSelected: () => void;
}

export type CollectorViewRegion = "all" | "sidebar" | "toolbar" | "content";

export interface CollectorViewProps {
  model: CollectorWorkspaceViewModel;
  actions: CollectorViewActions;
  region?: CollectorViewRegion;
}

export interface CollectorInputDialogProps {
  open: boolean;
  tabName?: string;
  value: string;
  onChange: (value: string) => void;
  onClose: () => void;
  onCommit: () => void;
}

function packageStatus(row: CollectorWorkspacePackageRow): string {
  if (row.offlineCount === row.totalCount) return "Offline";
  if (row.onlineCount === row.totalCount) return "Online";
  if (row.onlineCount > 0) return "Teilweise online";
  return "Ungeprüft";
}

function packageAvailability(row: CollectorWorkspacePackageRow): string {
  if (row.onlineCount === row.totalCount) return `${integerFormatter.format(row.onlineCount)}/${integerFormatter.format(row.totalCount)} online`;
  if (row.offlineCount === row.totalCount) return "Offline";
  if (row.onlineCount > 0) return `${integerFormatter.format(row.onlineCount)}/${integerFormatter.format(row.totalCount)} online`;
  return "Ungeprüft";
}

function packageSize(row: CollectorWorkspacePackageRow): string {
  if (row.totalBytes <= 0) return "Unbekannt";
  return `${row.unknownSizeCount > 0 ? "≥ " : ""}${humanSize(row.totalBytes)}`;
}

function availabilityClass(row: CollectorWorkspacePackageRow): string {
  if (row.offlineCount === row.totalCount) return "offline";
  if (row.onlineCount === row.totalCount) return "online";
  return "unknown";
}

function availabilityTone(online: number, offline: number, total: number): "online" | "offline" | "partial" | "unknown" {
  if (online === total) return "online";
  if (offline === total) return "offline";
  if (online > 0) return "partial";
  return "unknown";
}

function linkAvailability(availability: "online" | "offline" | "unknown"): string {
  if (availability === "online") return "Online";
  if (availability === "offline") return "Offline";
  return "Ungeprüft";
}

export function collectorPackageIntrinsicBlockSize(row: CollectorWorkspacePackageRow): number {
  return 46 + (row.collapsed ? 0 : row.links.length * 40);
}

export function collectorFileInteractionAttributes(
  rowIndexStart: number,
  focusIndexStart: number,
  linkIndex: number,
  collapsed: boolean
): { rowIndex: number | undefined; focusIndex: number | undefined; tabIndex: number | undefined } {
  return collapsed
    ? { rowIndex: undefined, focusIndex: undefined, tabIndex: -1 }
    : { rowIndex: rowIndexStart + linkIndex + 1, focusIndex: focusIndexStart + linkIndex + 2, tabIndex: undefined };
}

interface CollectorViewportState {
  scrollLeft: number;
  scrollTop: number;
  viewportHeight: number;
}

interface CollectorVirtualPackage {
  focusCount: number;
  focusIndexStart: number;
  id: string;
  height: number;
  rowIndex: number;
  row: CollectorWorkspacePackageRow;
}

function useCollectorViewport(bodyRef: React.RefObject<HTMLDivElement>): CollectorViewportState {
  const [viewport, setViewport] = useState<CollectorViewportState>({
    scrollLeft: 0,
    scrollTop: 0,
    viewportHeight: DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
  });
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const next = {
        scrollLeft: body.scrollLeft,
        scrollTop: body.scrollTop,
        viewportHeight: body.clientHeight || DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
      };
      setViewport((current) => current.scrollLeft === next.scrollLeft && current.scrollTop === next.scrollTop && current.viewportHeight === next.viewportHeight ? current : next);
    };
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(measure);
    };
    measure();
    body.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      body.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [bodyRef]);
  return viewport;
}

export function collectorHeaderScrollStyle(scrollLeft: number): CSSProperties {
  return { transform: `translateX(${-Math.max(0, scrollLeft)}px)` };
}

function collectorVirtualPackageStyle(top: number, height: number): CSSProperties {
  return {
    "--collector-virtual-package-top": `${top}px`,
    "--collector-virtual-package-height": `${height}px`
  } as CSSProperties;
}

export function toggleAllCollectorPackageIds(
  packageIds: readonly string[],
  collapsedPackageIds: ReadonlySet<string>
): Set<string> {
  return packageIds.some((packageId) => !collapsedPackageIds.has(packageId))
    ? new Set(packageIds)
    : new Set();
}

const CollectorHosterLabel = memo(function CollectorHosterLabel({ hoster, title = hoster.title }: { hoster: HosterLabel; title?: string }): ReactElement {
  return (
    <span className={`collector-hoster-label${hoster.iconSrc ? "" : " is-text"}`} title={title}>
      {hoster.iconSrc ? (
        <>
          <img
            alt=""
            className="collector-hoster-icon"
            data-hoster={hoster.title.toLowerCase()}
            onError={(event) => {
              event.currentTarget.hidden = true;
              event.currentTarget.nextElementSibling?.removeAttribute("hidden");
            }}
            src={hoster.iconSrc}
          />
          <span hidden>{hoster.compact}</span>
        </>
      ) : <span className="collector-hoster-name">{hoster.compact}</span>}
    </span>
  );
});

function CollectorPackageHosters({ hosters }: { hosters: readonly string[] }): ReactElement {
  const summary = summarizeHosterLabels(hosters.map(formatHosterLabel));
  return (
    <span className="collector-hoster-cell" role="cell" title={summary.title}>
      {summary.shown.map((hoster) => <CollectorHosterLabel hoster={hoster} key={hoster.title} title={summary.hiddenCount > 0 ? summary.title : hoster.title} />)}
      {summary.hiddenCount > 0 ? <span className="collector-hoster-more">+{integerFormatter.format(summary.hiddenCount)}</span> : null}
    </span>
  );
}

export function CollectorSidebar({ model, actions }: CollectorViewProps): ReactElement {
  return (
    <div aria-label="Linksammler-Filter" className="collector-sidebar" data-visual-region="collector-sidebar">
      <div className="collector-sidebar-heading"><strong>Status</strong><span>{integerFormatter.format(model.totalCount)}</span></div>
      <SlidingSelection activeKey={model.filter} axis="vertical" className="collector-sidebar-list">
        {model.filters.map((filter) => (
          <button
            aria-current={filter.id === model.filter ? "page" : undefined}
            className={`collector-sidebar-filter${filter.id === model.filter ? " is-active" : ""}`}
            data-sliding-selection-active={filter.id === model.filter}
            data-sliding-selection-item="true"
            key={filter.id}
            onClick={() => actions.onFilterChange(filter.id)}
            type="button"
          >
            <span>{filter.label}</span><span>{integerFormatter.format(filter.count)}</span>
          </button>
        ))}
      </SlidingSelection>
    </div>
  );
}

export function CollectorSidebarStatus({ model }: { model: CollectorWorkspaceViewModel }): ReactElement {
  return (
    <>
      <span>Pakete: {integerFormatter.format(model.packageCount)}</span>
      <span>Links: {integerFormatter.format(model.totalCount)}</span>
      <span>Ausgewählt: {integerFormatter.format(model.selectedCount)}</span>
      {model.analyzing ? (
        <span aria-live="polite" className="collector-sidebar-analysis" role="status"><span aria-hidden="true" />Analyse läuft im Hintergrund</span>
      ) : null}
    </>
  );
}

export function CollectorToolbar({ model, actions }: CollectorViewProps): ReactElement {
  return (
    <Toolbar className="collector-toolbar" data-visual-region="collector-toolbar" label="Linksammler-Aktionen">
      <ToolbarGroup label="Links erfassen">
        <button className="collector-action collector-action-primary" onClick={actions.onOpenInput} type="button">Links hinzufügen</button>
        <button className="collector-action" onClick={actions.onImportDlc} type="button">DLC importieren</button>
        <button className="collector-action" onClick={actions.onImportFile} type="button">Datei importieren</button>
      </ToolbarGroup>
      <ToolbarGroup label="Downloads übergeben">
        <button className="collector-action" disabled={model.selectedTransferableIds.length === 0} onClick={actions.onSubmitSelected} type="button">{`Auswahl übergeben (${integerFormatter.format(model.selectedTransferableIds.length)})`}</button>
        <button className="collector-action" disabled={model.visibleTransferableIds.length === 0} onClick={actions.onSubmitAll} type="button">{`Alle übergeben (${integerFormatter.format(model.visibleTransferableIds.length)})`}</button>
        <button className="collector-action collector-action-danger" disabled={model.selectedCount === 0} onClick={actions.onRemoveSelected} type="button">Auswahl entfernen</button>
      </ToolbarGroup>
      <ToolbarGroup className="collector-toolbar-tail" label="Suche und Paketdarstellung">
        <ToolbarSearch label="Links durchsuchen" onChange={(event) => actions.onQueryChange(event.target.value)} placeholder="Name, URL oder Hoster" value={model.query} />
        <button className="collector-action" disabled={model.totalCount === 0} onClick={actions.onToggleAllPackages} type="button">Alle ein-/ausklappen</button>
      </ToolbarGroup>
    </Toolbar>
  );
}

export function CollectorTableHeader({ model, actions, scrollLeft }: Pick<CollectorViewProps, "model" | "actions"> & { scrollLeft: number }): ReactElement {
  const allVisibleSelected = model.visibleIds.length > 0 && model.selectedCount === model.visibleIds.length;
  const partiallyVisibleSelected = model.selectedCount > 0 && !allVisibleSelected;
  return (
    <div aria-rowindex={1} className="collector-table-header-row" role="row" style={collectorHeaderScrollStyle(scrollLeft)}>
      <span className="collector-column-select" role="columnheader">
        <input
          aria-checked={partiallyVisibleSelected ? "mixed" : allVisibleSelected}
          aria-label="Alle sichtbaren Links auswählen"
          checked={allVisibleSelected}
          disabled={model.visibleIds.length === 0}
          onChange={(event) => actions.onSetVisibleSelection(model.visibleIds, event.target.checked)}
          ref={(node) => { if (node) node.indeterminate = partiallyVisibleSelected; }}
          type="checkbox"
        />
      </span>
      <span role="columnheader">Name</span>
      <span role="columnheader">Größe</span>
      <span role="columnheader">Hoster</span>
      <span role="columnheader">Status</span>
      <span role="columnheader">Verfügbarkeit</span>
      <span role="columnheader">Hinzugefügt</span>
    </div>
  );
}

const MemoCollectorTableHeader = memo(CollectorTableHeader, (prev, next) => (
  prev.scrollLeft === next.scrollLeft
  && prev.model.visibleIds === next.model.visibleIds
  && prev.model.selectedCount === next.model.selectedCount
));

const CollectorFileRow = memo(function CollectorFileRow({
  link,
  isSelected,
  rowIndex,
  focusIndex,
  tabIndex,
  onLinkSelectionChange
}: {
  link: CollectorLink;
  isSelected: boolean;
  rowIndex: number | undefined;
  focusIndex: number | undefined;
  tabIndex: number | undefined;
  onLinkSelectionChange: (linkId: string, selected: boolean) => void;
}): ReactElement {
  const hoster = formatHosterLabel(link.hoster);
  return (
    <div aria-rowindex={rowIndex} className={`collector-file-row${isSelected ? " is-selected" : ""}`} role="row">
      <span className="collector-column-select" role="cell">
        <input
          aria-label={`${link.fileName} auswählen`}
          checked={isSelected}
          data-collector-focus-index={focusIndex}
          onChange={(event) => onLinkSelectionChange(link.id, event.target.checked)}
          tabIndex={tabIndex}
          type="checkbox"
        />
      </span>
      <span className="collector-name-cell is-file" role="cell" title={link.url}><span className={`collector-link-state is-${link.availability}`} />{link.fileName}</span>
      <span className="collector-size-cell" role="cell">{link.fileSizeBytes === null ? "Unbekannt" : humanSize(link.fileSizeBytes)}</span>
      <span className="collector-hoster-cell" role="cell"><CollectorHosterLabel hoster={hoster} /></span>
      <span className={`collector-status-cell is-${link.availability}`} role="cell">{linkAvailability(link.availability)}</span>
      <span className={`collector-availability-cell is-${link.availability}`} role="cell">{linkAvailability(link.availability)}</span>
      <span className="collector-added-cell" role="cell">{formatDateTime(link.addedAt)}</span>
    </div>
  );
});

const CollectorPackageGroup = memo(function CollectorPackageGroup({
  row,
  animationsEnabled,
  onPackageSelectionChange,
  onPackageCollapseChange,
  onLinkSelectionChange,
  selected,
  focusIndexStart,
  rowIndexStart,
  visibleLinkStart,
  visibleLinkEnd
}: {
  focusIndexStart: number;
  row: CollectorWorkspacePackageRow;
  animationsEnabled: boolean;
  onPackageSelectionChange: (packageId: string, selected: boolean) => void;
  onPackageCollapseChange: (packageId: string) => void;
  onLinkSelectionChange: (linkId: string, selected: boolean) => void;
  selected: ReadonlySet<string>;
  rowIndexStart: number;
  visibleLinkStart: number;
  visibleLinkEnd: number;
}): ReactElement {
  const allSelected = row.links.length > 0 && row.selectedCount === row.links.length;
  const partiallySelected = row.selectedCount > 0 && !allSelected;
  const animateItems = animationsEnabled && row.allLinks.length <= 64;
  const [renderItems, setRenderItems] = useState(!row.collapsed);
  const [expanding, setExpanding] = useState(false);
  const previousCollapsedRef = useRef(row.collapsed);
  const packageStyle: CSSProperties = {
    containIntrinsicBlockSize: `auto ${collectorPackageIntrinsicBlockSize(row)}px`,
    flex: "0 0 auto"
  };
  useEffect(() => {
    const changed = previousCollapsedRef.current !== row.collapsed;
    previousCollapsedRef.current = row.collapsed;
    if (!changed) return;
    if (!row.collapsed) {
      setRenderItems(true);
      if (!animateItems) {
        setExpanding(false);
        return;
      }
      setExpanding(true);
      const timer = window.setTimeout(() => setExpanding(false), 300);
      return () => window.clearTimeout(timer);
    }
    setExpanding(false);
    if (!animateItems) {
      setRenderItems(false);
      return;
    }
    const timer = window.setTimeout(() => setRenderItems(false), 300);
    return () => window.clearTimeout(timer);
  }, [animateItems, row.collapsed]);
  const animateDisclosure = animateItems && (row.collapsed || expanding);
  const effectiveStart = animateDisclosure ? 0 : Math.max(0, Math.min(visibleLinkStart, row.links.length));
  const effectiveEnd = animateDisclosure ? row.links.length : Math.max(effectiveStart, Math.min(visibleLinkEnd, row.links.length));
  const topSpacerHeight = effectiveStart * COLLECTOR_FILE_ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(0, row.links.length - effectiveEnd) * COLLECTOR_FILE_ROW_HEIGHT;
  const visibleSlice = effectiveStart === 0 && effectiveEnd === row.links.length
    ? row.links
    : row.links.slice(effectiveStart, effectiveEnd);
  return (
    <div className={`collector-package-group${row.collapsed ? " is-collapsed" : ""}${animationsEnabled ? " is-motion-enabled" : ""}`} role="rowgroup" style={packageStyle}>
      <div aria-rowindex={rowIndexStart} className={`collector-package-row${row.selectedCount > 0 ? " is-selected" : ""}`} role="row">
        <span className="collector-column-select" role="cell">
          <input
            aria-checked={partiallySelected ? "mixed" : allSelected}
            aria-label={`Paket ${row.name} auswählen`}
            checked={allSelected}
            data-collector-focus-index={focusIndexStart}
            onChange={(event) => onPackageSelectionChange(row.id, event.target.checked)}
            ref={(node) => { if (node) node.indeterminate = partiallySelected; }}
            type="checkbox"
          />
        </span>
        <span className="collector-name-cell" role="cell">
          <button
            aria-expanded={!row.collapsed}
            aria-label={row.collapsed ? `${row.name} ausklappen` : `${row.name} einklappen`}
            className="collector-collapse-button"
            data-collector-focus-index={focusIndexStart + 1}
            onClick={() => onPackageCollapseChange(row.id)}
            type="button"
          >{row.collapsed ? "+" : "−"}</button>
          <strong title={row.name}>{row.name}</strong>
          <small>{integerFormatter.format(row.totalCount)} Dateien</small>
        </span>
        <span className="collector-size-cell" role="cell">{packageSize(row)}</span>
        <CollectorPackageHosters hosters={row.hosters} />
        <span className={`collector-status-cell is-${availabilityTone(row.onlineCount, row.offlineCount, row.totalCount)}`} role="cell">{packageStatus(row)}</span>
        <span className={`collector-availability-cell is-${availabilityClass(row)}`} role="cell">{packageAvailability(row)}</span>
        <span className="collector-added-cell" role="cell">{formatDateTime(row.addedAt)}</span>
      </div>
      {renderItems ? (
        <div aria-hidden={row.collapsed ? true : undefined} className={`collector-package-items-frame${row.collapsed ? " is-collapsed" : ""}${animateDisclosure ? " is-animated" : ""}${expanding ? " is-expanding" : ""}`}>
          <div className="collector-package-items">
            {topSpacerHeight > 0 ? <div aria-hidden="true" style={{ height: topSpacerHeight }} /> : null}
            {visibleSlice.map((link, sliceIndex) => {
              const linkIndex = effectiveStart + sliceIndex;
              const interaction = collectorFileInteractionAttributes(rowIndexStart, focusIndexStart, linkIndex, row.collapsed);
              return (
                <CollectorFileRow
                  focusIndex={interaction.focusIndex}
                  isSelected={selected.has(link.id)}
                  key={link.id}
                  link={link}
                  onLinkSelectionChange={onLinkSelectionChange}
                  rowIndex={interaction.rowIndex}
                  tabIndex={interaction.tabIndex}
                />
              );
            })}
            {bottomSpacerHeight > 0 ? <div aria-hidden="true" style={{ height: bottomSpacerHeight }} /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});

export function CollectorContent({ model, actions }: CollectorViewProps): ReactElement {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const onPackageSelectionChange = useCallback((packageId: string, isSelected: boolean) => {
    actionsRef.current.onPackageSelectionChange(packageId, isSelected);
  }, []);
  const onPackageCollapseChange = useCallback((packageId: string) => {
    actionsRef.current.onPackageCollapseChange(packageId);
  }, []);
  const onLinkSelectionChange = useCallback((linkId: string, isSelected: boolean) => {
    actionsRef.current.onLinkSelectionChange(linkId, isSelected);
  }, []);
  const selected = useMemo(() => new Set(model.selectedIds), [model.selectedIds]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const viewport = useCollectorViewport(bodyRef);
  const { virtualPackages, logicalRowCount, logicalFocusCount, collapsedById } = useMemo(() => {
    let focusIndex = 0;
    let rowIndex = 2;
    const collapsedMap = new Map<string, boolean>();
    const list: CollectorVirtualPackage[] = [];
    for (let i = 0; i < model.packages.length; i += 1) {
      const row = model.packages[i];
      collapsedMap.set(row.id, row.collapsed);
      const visibleLinksCount = row.collapsed ? 0 : row.links.length;
      const focusCount = 2 + visibleLinksCount;
      list.push({
        focusCount,
        focusIndexStart: focusIndex,
        id: row.id,
        height: collectorPackageIntrinsicBlockSize(row),
        rowIndex,
        row
      });
      focusIndex += focusCount;
      rowIndex += 1 + visibleLinksCount;
    }
    return {
      virtualPackages: list,
      logicalRowCount: rowIndex - 1,
      logicalFocusCount: focusIndex,
      collapsedById: collapsedMap
    };
  }, [model.packages]);
  const previousCollapsedRef = useRef(collapsedById);
  const previousVisibleIdsRef = useRef<string[]>([]);
  const transitionTimerRef = useRef(0);
  const [transitionPinnedIds, setTransitionPinnedIds] = useState<string[]>([]);
  const [focusedPackageId, setFocusedPackageId] = useState<string | null>(null);
  const [pendingFocusIndex, setPendingFocusIndex] = useState<number | null>(null);
  const freshPinnedIds = useMemo(() => getCollectorDisclosurePinnedIds(
    previousVisibleIdsRef.current,
    previousCollapsedRef.current,
    model.packages,
    model.animationsEnabled,
    collapsedById
  ), [collapsedById, model.animationsEnabled, model.packages]);
  const effectivePinnedIds = useMemo(
    () => mergeCollectorPinnedIds(resolveCollectorTransitionPins(transitionPinnedIds, freshPinnedIds), focusedPackageId),
    [focusedPackageId, freshPinnedIds, transitionPinnedIds]
  );
  const stateOffset = model.error ? 38 : 0;
  const effectiveScrollTop = Math.max(0, viewport.scrollTop - stateOffset);
  const virtualWindow = useMemo(() => calculateDownloadVirtualWindow(virtualPackages, {
    scrollTop: effectiveScrollTop,
    viewportHeight: viewport.viewportHeight,
    overscan: 2,
    pinnedIds: effectivePinnedIds
  }), [effectivePinnedIds, effectiveScrollTop, viewport.viewportHeight, virtualPackages]);
  const freshPinnedKey = useMemo(
    () => freshPinnedIds.map((id) => `${id}:${collapsedById.get(id) ? 1 : 0}`).join("\u0000"),
    [collapsedById, freshPinnedIds]
  );
  useRendererLayoutEffect(() => {
    if (freshPinnedIds.length === 0) return;
    setTransitionPinnedIds((current) => resolveCollectorTransitionPins(current, freshPinnedIds));
    if (transitionTimerRef.current) window.clearTimeout(transitionTimerRef.current);
    transitionTimerRef.current = window.setTimeout(() => {
      transitionTimerRef.current = 0;
      setTransitionPinnedIds([]);
    }, 320);
  }, [freshPinnedKey]);
  useRendererLayoutEffect(() => {
    previousCollapsedRef.current = collapsedById;
    previousVisibleIdsRef.current = getCollectorDisclosureViewportIds(virtualWindow.rows, virtualWindow.startIndex, virtualWindow.endIndex);
  }, [collapsedById, virtualWindow.rows]);
  useRendererLayoutEffect(() => {
    if (pendingFocusIndex === null) return;
    const target = bodyRef.current?.querySelector<HTMLElement>(`[data-collector-focus-index="${pendingFocusIndex}"]`);
    if (!target) return;
    target.focus();
    target.scrollIntoView({ block: "nearest" });
    setPendingFocusIndex(null);
  }, [pendingFocusIndex, virtualWindow.rows]);
  useEffect(() => () => {
    if (transitionTimerRef.current) window.clearTimeout(transitionTimerRef.current);
  }, []);
  const spacerStyle = { "--collector-virtual-total-height": `${virtualWindow.totalHeight}px` } as CSSProperties;
  return (
    <section className="collector-content" aria-label="Gesammelte Downloadpakete">
      <DataTable aria-rowcount={logicalRowCount} className="collector-table" label="Gesammelte Downloadpakete">
        <DataTableHeader className="collector-table-header">
          <MemoCollectorTableHeader actions={actions} model={model} scrollLeft={viewport.scrollLeft} />
        </DataTableHeader>
        <DataTableBody
          className="collector-table-body"
          data-visual-region="collector-table-body"
          onKeyDownCapture={(event) => {
            if (event.key !== "Tab") return;
            const currentIndex = Number((event.target as HTMLElement).dataset.collectorFocusIndex);
            if (!Number.isInteger(currentIndex)) return;
            const nextIndex = currentIndex + (event.shiftKey ? -1 : 1);
            if (nextIndex < 0 || nextIndex >= logicalFocusCount) return;
            const packageId = getCollectorFocusPackageId(virtualPackages, nextIndex);
            if (!packageId) return;
            event.preventDefault();
            setFocusedPackageId(packageId);
            setPendingFocusIndex(nextIndex);
          }}
          ref={bodyRef}
        >
          {model.error ? <div aria-live="polite" className="collector-background-error" role="status">{model.error}</div> : null}
          {model.empty ? (
            <DataTableEmpty
              data-visual-region="collector-empty-state"
              description={model.query || model.filter !== "all" ? "Passe Suche oder Statusfilter an." : model.analyzing ? "Die ersten Links erscheinen sofort nach dem Import." : "Füge Links hinzu, um Pakete vor dem Download zu prüfen."}
              title={model.query || model.filter !== "all" ? "Keine passenden Links" : model.analyzing ? "Links werden vorbereitet" : "Noch keine Links"}
            />
          ) : (
            <div className={`collector-virtual-spacer${model.animationsEnabled ? " is-motion-enabled" : ""}`} style={spacerStyle}>
              {virtualWindow.rows.map((entry) => {
                const row = entry.source.row;
                let visibleLinkStart = 0;
                let visibleLinkEnd = row.links.length;
                if (!row.collapsed && row.links.length > 0) {
                  const itemsTop = entry.top + COLLECTOR_PACKAGE_HEADER_HEIGHT;
                  const relTop = effectiveScrollTop - itemsTop;
                  const relBottom = relTop + viewport.viewportHeight;
                  visibleLinkStart = Math.max(0, Math.floor(relTop / COLLECTOR_FILE_ROW_HEIGHT) - COLLECTOR_LINK_OVERSCAN_ROWS);
                  visibleLinkEnd = Math.min(row.links.length, Math.ceil(relBottom / COLLECTOR_FILE_ROW_HEIGHT) + COLLECTOR_LINK_OVERSCAN_ROWS);
                  if (pendingFocusIndex !== null) {
                    const pendingLinkIndex = pendingFocusIndex - (entry.source.focusIndexStart + 2);
                    if (pendingLinkIndex >= 0 && pendingLinkIndex < row.links.length) {
                      if (pendingLinkIndex < visibleLinkStart) visibleLinkStart = pendingLinkIndex;
                      if (pendingLinkIndex >= visibleLinkEnd) visibleLinkEnd = pendingLinkIndex + 1;
                    }
                  }
                }
                return (
                  <div
                    className="collector-virtual-package"
                    data-collector-package-id={entry.id}
                    key={entry.id}
                    onBlurCapture={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setFocusedPackageId((current) => current === entry.id ? null : current);
                      }
                    }}
                    onFocusCapture={() => setFocusedPackageId(entry.id)}
                    style={collectorVirtualPackageStyle(entry.top, entry.height)}
                  >
                    <CollectorPackageGroup
                      animationsEnabled={model.animationsEnabled}
                      focusIndexStart={entry.source.focusIndexStart}
                      onLinkSelectionChange={onLinkSelectionChange}
                      onPackageCollapseChange={onPackageCollapseChange}
                      onPackageSelectionChange={onPackageSelectionChange}
                      row={row}
                      rowIndexStart={entry.source.rowIndex}
                      selected={selected}
                      visibleLinkEnd={visibleLinkEnd}
                      visibleLinkStart={visibleLinkStart}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </DataTableBody>
      </DataTable>
    </section>
  );
}

export const MemoizedCollectorContent = memo(
  CollectorContent,
  (previous, next) => previous.model === next.model
);

export function CollectorView({ model, actions, region = "all" }: CollectorViewProps): ReactElement {
  if (region === "sidebar") return <CollectorSidebar actions={actions} model={model} />;
  if (region === "toolbar") return <CollectorToolbar actions={actions} model={model} />;
  if (region === "content") return <MemoizedCollectorContent actions={actions} model={model} />;
  return (
    <div className="collector-view">
      <CollectorSidebar actions={actions} model={model} />
      <div className="collector-view-main">
        <CollectorToolbar actions={actions} model={model} />
        <MemoizedCollectorContent actions={actions} model={model} />
      </div>
    </div>
  );
}

export function CollectorInputDialog({ open, value, onChange, onClose, onCommit }: CollectorInputDialogProps): ReactElement | null {
  return (
    <Dialog
      actions={(
        <>
          <button className="collector-dialog-secondary" onClick={onClose} type="button">Abbrechen</button>
          <button className="collector-dialog-primary" onClick={onCommit} type="button">Hinzufügen</button>
        </>
      )}
      description="Links erscheinen sofort und werden anschließend im Hintergrund geprüft."
      onClose={onClose}
      open={open}
      size="wide"
      title="Links hinzufügen"
    >
      <label className="collector-input-label">
        <span>Links</span>
        <textarea
          aria-label="Links"
          autoFocus
          className="collector-input"
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) => onChange(event.target.value)}
          placeholder="Eine URL pro Zeile"
          rows={12}
          value={value}
        />
      </label>
    </Dialog>
  );
}
