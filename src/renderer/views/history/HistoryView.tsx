import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type UIEvent
} from "react";
import { flushSync } from "react-dom";
import { EMPTY_VALUE } from "../../empty-value";
import {
  DataTable,
  DataTableBody,
  DataTableEmpty,
  DataTableHeader
} from "../../ui/DataTable";
import { Toolbar, ToolbarGroup, ToolbarSearch } from "../../ui/Toolbar";
import { SlidingSelection } from "../../ui/SlidingSelection";
import {
  createHistoryTableColumnWidths,
  formatHistoryInteger,
  formatHistoryDuration,
  getHistoryPage,
  getHistoryTableGridTemplate,
  getHistoryTableMinWidth,
  HISTORY_TABLE_COLUMN_IDS,
  resizeHistoryTableColumn,
  type HistoryFilter,
  type HistoryPage,
  type HistoryRow,
  type HistoryTableColumnId,
  type HistoryTableColumnWidths,
  type HistoryViewModel
} from "./history-model";
import "./history.css";

export interface HistoryViewActions {
  onFilterChange: (filter: HistoryFilter) => void;
  onQueryChange: (value: string) => void;
  onToggleSelection: (entryId: string) => void;
  onToggleSelectAll: (visibleIds: string[]) => void;
  onToggleExpansion: (entryId: string) => void;
  onRestore: (entryIds: string[]) => void;
  onReveal: (entryId: string) => void;
  onRemove: (entryIds: string[]) => void;
  onClearSelection: () => void;
  onClearHistory: () => void;
  onContextMenu: (entryId: string, x: number, y: number) => void;
  onVisiblePageCountChange?: (count: number) => void;
  onVisiblePageChange?: (ids: string[]) => void;
}

export interface HistoryViewProps {
  model: HistoryViewModel;
  actions: HistoryViewActions;
}

const filterItems: Array<{ id: HistoryFilter; label: string }> = [
  { id: "all", label: "Alle Einträge" },
  { id: "today", label: "Heute" },
  { id: "week", label: "Letzte 7 Tage" },
  { id: "older", label: "Älter" },
  { id: "completed", label: "Fertig" },
  { id: "partial", label: "Teilweise" },
  { id: "cancelled", label: "Abgebrochen" },
  { id: "deleted", label: "Gelöscht" },
  { id: "failed", label: "Fehlgeschlagen" }
];

const HISTORY_TABLE_COLUMNS = ["Paket / Datei", "Status", "Größe", "Hoster", "Gestartet", "Beendet"] as const;
const HISTORY_TABLE_COLUMN_STORAGE_KEY = "mdd.history-table-columns.v1";
const HISTORY_DISCLOSURE_DURATION_MS = 520;
const HISTORY_ROW_HEIGHT = 48;
const HISTORY_VIRTUAL_OVERSCAN = 4;
const HISTORY_DEFAULT_VIEWPORT_HEIGHT = 720;
const useRendererLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
let historyTableResizeSession: { column: HistoryTableColumnId; startX: number; initial: HistoryTableColumnWidths; latest: HistoryTableColumnWidths } | null = null;
let cachedHistoryColumnWidths: HistoryTableColumnWidths | null = null;

function operationStatusLabel(status: "completed" | "failed" | "cancelled"): string {
  if (status === "completed") return "Abgeschlossen";
  if (status === "failed") return "Fehlgeschlagen";
  return "Abgebrochen";
}

function loadHistoryTableColumnWidths(): HistoryTableColumnWidths {
  if (cachedHistoryColumnWidths) return cachedHistoryColumnWidths;
  try {
    const stored = typeof window === "undefined" ? null : window.localStorage.getItem(HISTORY_TABLE_COLUMN_STORAGE_KEY);
    cachedHistoryColumnWidths = createHistoryTableColumnWidths(stored ? JSON.parse(stored) : undefined);
    return cachedHistoryColumnWidths;
  } catch {
    cachedHistoryColumnWidths = createHistoryTableColumnWidths();
    return cachedHistoryColumnWidths;
  }
}

function applyHistoryTableColumnWidths(source: HTMLElement, widths: HistoryTableColumnWidths): void {
  const table = source.closest<HTMLElement>(".history-table");
  if (!table) return;
  table.style.setProperty("--history-grid-template", getHistoryTableGridTemplate(widths));
  table.style.setProperty("--history-min-width", `${getHistoryTableMinWidth(widths)}px`);
}

function persistHistoryTableColumnWidths(widths: HistoryTableColumnWidths): void {
  cachedHistoryColumnWidths = widths;
  try {
    window.localStorage.setItem(HISTORY_TABLE_COLUMN_STORAGE_KEY, JSON.stringify(widths));
  } catch {
  }
}

function syncHistoryTableScroll(event: UIEvent<HTMLDivElement>): void {
  const header = event.currentTarget.parentElement?.querySelector<HTMLElement>(".history-table-header");
  if (header) {
    header.scrollLeft = event.currentTarget.scrollLeft;
  }
}

function HistoryRowDetails({
  row,
  minWidth,
  expanded,
  animationsEnabled
}: {
  row: HistoryRow;
  minWidth: number;
  expanded: boolean;
  animationsEnabled: boolean;
}): ReactElement | null {
  const [rendered, setRendered] = useState(expanded);
  const [height, setHeight] = useState<number | null>(null);
  const disclosureRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const previousExpanded = useRef(expanded);

  useRendererLayoutEffect(() => {
    const wasExpanded = previousExpanded.current;
    previousExpanded.current = expanded;
    let moveTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    if (!animationsEnabled) {
      setRendered(expanded);
      setHeight(null);
      return;
    }

    if (expanded) {
      setRendered(true);
      if (wasExpanded) {
        setHeight(null);
      } else {
        const targetHeight = detailRef.current?.scrollHeight ?? contentRef.current?.scrollHeight ?? 0;
        const currentHeight = disclosureRef.current?.getBoundingClientRect().height ?? 0;
        setHeight(currentHeight);
        moveTimer = setTimeout(() => setHeight(targetHeight), 20);
        settleTimer = setTimeout(() => setHeight(null), HISTORY_DISCLOSURE_DURATION_MS + 40);
      }
    } else if (wasExpanded) {
      const currentHeight = disclosureRef.current?.getBoundingClientRect().height
        ?? detailRef.current?.scrollHeight
        ?? contentRef.current?.scrollHeight
        ?? 0;
      setHeight(currentHeight);
      moveTimer = setTimeout(() => setHeight(0), 20);
      settleTimer = setTimeout(() => {
        setRendered(false);
        setHeight(null);
      }, HISTORY_DISCLOSURE_DURATION_MS + 40);
    }

    return () => {
      if (moveTimer) clearTimeout(moveTimer);
      if (settleTimer) clearTimeout(settleTimer);
    };
  }, [animationsEnabled, expanded]);

  if (!expanded && (!animationsEnabled || !rendered)) {
    return null;
  }

  const animatedHeight = animationsEnabled && expanded && !rendered ? 0 : height;
  return (
    <div
      aria-hidden={!expanded}
      className={`history-detail-disclosure ${expanded ? "is-expanded" : "is-collapsed"}${animationsEnabled ? "" : " is-history-motion-disabled"}`}
      ref={disclosureRef}
      style={{ height: animatedHeight === null ? undefined : `${animatedHeight}px`, minWidth }}
    >
      <div className="history-detail-clip" ref={contentRef}>
        <div className="history-detail-row" ref={detailRef} role="row">
          <div className="history-detail-cell" role="cell">
            <dl className="history-details-grid">
              <div><dt>Provider</dt><dd>{row.providerLabel}</dd></div>
              <div><dt>Dateien</dt><dd>{formatHistoryInteger(row.fileCount, row.language)}</dd></div>
              {row.hasStructuredLifecycle ? (
                <>
                  <div><dt>Download gestartet</dt><dd>{row.startedLabel}</dd></div>
                  <div><dt>Download beendet</dt><dd>{row.downloadEndedLabel}</dd></div>
                  <div><dt>Nachbearbeitung gestartet</dt><dd>{row.postProcessStartedLabel}</dd></div>
                  <div><dt>Abgeschlossen</dt><dd>{row.completedLabel}</dd></div>
                  <div><dt>Downloaddauer</dt><dd>{row.downloadDurationLabel}</dd></div>
                  <div><dt>Entpackdauer</dt><dd>{row.extractionDurationLabel}</dd></div>
                  <div><dt>Remuxdauer</dt><dd>{row.remuxDurationLabel}</dd></div>
                  <div><dt>Nachbearbeitungsdauer</dt><dd>{row.postProcessDurationLabel}</dd></div>
                  <div><dt>Gesamtdauer</dt><dd>{row.totalDurationLabel}</dd></div>
                  <div><dt>Status</dt><dd>{row.statusLabel}</dd></div>
                  <div><dt>Erfolgreich / Fehlgeschlagen / Abgebrochen</dt><dd>{formatHistoryInteger(row.successfulFiles ?? 0, row.language)} / {formatHistoryInteger(row.failedFiles ?? 0, row.language)} / {formatHistoryInteger(row.cancelledFiles ?? 0, row.language)}</dd></div>
                  <div><dt>Archive / Parts / Ausgaben</dt><dd>{formatHistoryInteger(row.archiveCount ?? 0, row.language)} / {formatHistoryInteger(row.partCount ?? 0, row.language)} / {formatHistoryInteger(row.outputCount ?? 0, row.language)}</dd></div>
                  <div><dt>Fehlerphase</dt><dd>{row.failurePhaseLabel}</dd></div>
                  <div><dt>Fehlerkategorie</dt><dd>{row.errorCategory || EMPTY_VALUE}</dd></div>
                  <div><dt>Download / Offline / Entpacken / Remux / Cleanup / Nachbearbeitung</dt><dd>{row.failureCountsLabel}</dd></div>
                </>
              ) : (
                <div><dt>Downloaddauer (Altbestand)</dt><dd>{row.durationLabel}</dd></div>
              )}
              <div><dt>Durchschnitt</dt><dd>{row.averageSpeedLabel}</dd></div>
              <div className="history-detail-wide"><dt>Zielordner</dt><dd className="history-copyable">{row.outputDir || EMPTY_VALUE}</dd></div>
              <div className="history-detail-wide"><dt>URLs</dt><dd className="history-copyable">{row.urls?.length ? row.urls.join("\n") : EMPTY_VALUE}</dd></div>
            </dl>
            {row.hasStructuredLifecycle ? (
              <div className="history-operation-groups">
                <section className="history-operation-group">
                  <h3>Archivvorgänge</h3>
                  {row.archiveOperations?.length ? (
                    <ul>
                      {row.archiveOperations.map((operation) => (
                        <li key={operation.id}>
                          <strong>{operation.name}</strong>
                          <span>{formatHistoryInteger(operation.partCount, row.language)} Parts · {formatHistoryDuration(operation.durationMs / 1000)} · {operationStatusLabel(operation.status)}{operation.errorCategory ? ` · ${operation.errorCategory}` : ""}</span>
                        </li>
                      ))}
                    </ul>
                  ) : <p>Keine Archivvorgänge</p>}
                </section>
                <section className="history-operation-group">
                  <h3>Remuxvorgänge</h3>
                  {row.remuxOperations?.length ? (
                    <ul>
                      {row.remuxOperations.map((operation) => (
                        <li key={operation.id}>
                          <strong>{operation.fileName}</strong>
                          <span>{formatHistoryDuration(operation.durationMs / 1000)} · {operationStatusLabel(operation.status)}{operation.errorCategory ? ` · ${operation.errorCategory}` : ""}</span>
                        </li>
                      ))}
                    </ul>
                  ) : <p>Keine Remuxvorgänge</p>}
                </section>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function HistorySidebar({ model, actions }: HistoryViewProps): ReactElement {
  return (
    <div aria-label="Verlaufsfilter" className="history-sidebar" data-visual-region="history-sidebar">
      <strong className="history-sidebar-heading">Verlauf</strong>
      <SlidingSelection activeKey={model.filter} axis="vertical" className="history-filter-list">
        {filterItems.map((item) => (
          <button
            aria-current={model.filter === item.id ? "page" : undefined}
            className={`history-filter${model.filter === item.id ? " is-active" : ""}`}
            data-sliding-selection-active={model.filter === item.id}
            data-sliding-selection-item="true"
            key={item.id}
            onClick={() => actions.onFilterChange(item.id)}
            type="button"
          >
            <span>{item.label}</span>
            <span>{model.loading ? EMPTY_VALUE : formatHistoryInteger(model.counts[item.id], model.language)}</span>
          </button>
        ))}
      </SlidingSelection>
      <button
        className="history-sidebar-clear"
        disabled={model.totalCount === 0 || model.loading}
        onClick={actions.onClearHistory}
        type="button"
      >Verlauf leeren</button>
    </div>
  );
}

export function HistoryToolbar({ model, actions }: HistoryViewProps): ReactElement {
  const selectedIds = model.selectedIds;
  return (
    <Toolbar className="history-workspace-toolbar" data-visual-region="history-toolbar" label="Verlaufsaktionen">
      <ToolbarGroup label="Einträge">
        <button className="history-action" disabled={selectedIds.length === 0 || !model.restorableSelected} onClick={() => actions.onRestore(selectedIds)} type="button">Erneut hinzufügen</button>
        <button className="history-action" disabled={selectedIds.length !== 1} onClick={() => actions.onReveal(selectedIds[0])} type="button">Im Ordner zeigen</button>
        <button className="history-action history-action-danger" disabled={selectedIds.length === 0} onClick={() => actions.onRemove(selectedIds)} type="button">Entfernen</button>
        <button className="history-action" disabled={selectedIds.length === 0} onClick={actions.onClearSelection} type="button">Auswahl löschen</button>
        <button className="history-action history-action-danger" disabled={model.totalCount === 0 || model.loading} onClick={actions.onClearHistory} type="button">Gesamtverlauf löschen</button>
      </ToolbarGroup>
      <ToolbarSearch
        label="Verlauf durchsuchen"
        onChange={(event: ChangeEvent<HTMLInputElement>) => actions.onQueryChange(event.target.value)}
        placeholder="Name, Pfad, Hoster oder Provider"
        value={model.query}
      />
    </Toolbar>
  );
}

export function historyPageStatusLabel(page: HistoryPage): string {
  const language = page.language ?? "de";
  return language === "en"
    ? `Page ${formatHistoryInteger(page.page, language)} of ${formatHistoryInteger(page.totalPages, language)}`
    : `Seite ${formatHistoryInteger(page.page, language)} von ${formatHistoryInteger(page.totalPages, language)}`;
}

export function HistoryPagination({
  page,
  onPageChange
}: {
  page: HistoryPage;
  onPageChange: (page: number) => void;
}): ReactElement {
  const language = page.language ?? "de";
  return (
    <nav aria-label="Verlaufsseiten" className="history-pagination" data-visual-region="history-pagination">
      <span className="history-pagination-size">{formatHistoryInteger(page.pageSize, language)} {language === "en" ? "per page" : "pro Seite"}</span>
      <div className="history-pagination-controls">
        <button
          aria-label="Vorherige Verlaufsseite"
          disabled={page.page <= 1}
          onClick={() => onPageChange(page.page - 1)}
          type="button"
        >Zurück</button>
        <span aria-atomic="true" aria-current="page" aria-live="polite" className="history-pagination-status">
          <span>{page.rangeLabel}</span>
          <span>{historyPageStatusLabel(page)}</span>
        </span>
        <button
          aria-label="Nächste Verlaufsseite"
          disabled={page.page >= page.totalPages}
          onClick={() => onPageChange(page.page + 1)}
          type="button"
        >Vor</button>
      </div>
    </nav>
  );
}

export function reportHistoryVisiblePageCount(
  actions: Pick<HistoryViewActions, "onVisiblePageCountChange">,
  page: HistoryPage
): void {
  actions.onVisiblePageCountChange?.(page.rows.length);
}

export function reportHistoryVisiblePage(
  actions: Pick<HistoryViewActions, "onVisiblePageChange" | "onVisiblePageCountChange">,
  page: HistoryPage
): void {
  const ids = page.rows.map((row) => row.id);
  actions.onVisiblePageCountChange?.(ids.length);
  actions.onVisiblePageChange?.(ids);
}

interface HistoryContentPageProps extends HistoryViewProps {
  page: HistoryPage;
  onPageChange: (page: number) => void;
}

const HistoryRowItem = memo(function HistoryRowItem({
  row,
  isSelected,
  isExpanded,
  animationsEnabled,
  minWidth,
  onToggleSelection,
  onToggleExpansion,
  onContextMenu
}: {
  row: HistoryRow;
  isSelected: boolean;
  isExpanded: boolean;
  animationsEnabled: boolean;
  minWidth: number;
  onToggleSelection: (entryId: string) => void;
  onToggleExpansion: (entryId: string) => void;
  onContextMenu: (entryId: string, x: number, y: number) => void;
}): ReactElement {
  const handleContextMenu = (event: MouseEvent<HTMLElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.querySelector<HTMLButtonElement>(".history-row-action button")?.focus({ preventScroll: true });
    onContextMenu(row.id, event.clientX, event.clientY);
  };
  return (
    <div className="history-row-group">
      <div
        className={`history-row${isSelected ? " is-selected" : ""}`}
        data-history-row-id={row.id}
        onContextMenu={handleContextMenu}
        role="row"
      >
        <span className="history-column-select" role="cell">
          <input
            aria-label={`${row.name} auswählen`}
            checked={isSelected}
            onChange={() => onToggleSelection(row.id)}
            type="checkbox"
          />
        </span>
        <span className="history-row-name" role="cell">
          <button
            aria-expanded={isExpanded}
            aria-label={isExpanded ? "Details ausblenden" : "Details anzeigen"}
            className="history-expand"
            onClick={(event) => {
              event.stopPropagation();
              onToggleExpansion(row.id);
            }}
            type="button"
          >{isExpanded ? "\u2212" : "+"}</button>
          <span title={row.name}>{row.name}</span>
        </span>
        <span role="cell"><span className={`history-status history-status-${row.status}`}>{row.statusLabel}</span></span>
        <span className="history-row-size" role="cell" title={row.sizeLabel}>{row.sizeLabel}</span>
        <span className="history-row-hoster" role="cell" title={row.hoster}>{row.hoster}</span>
        <span className="history-row-time" role="cell">{row.startedLabel}</span>
        <span className="history-row-time" role="cell">{row.completedLabel}</span>
        <span className="history-row-action" role="cell">
          <button
            aria-label={`Aktionen für ${row.name}`}
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              onContextMenu(row.id, rect.right, rect.bottom);
            }}
            type="button"
          >⋮</button>
        </span>
      </div>
      <HistoryRowDetails
        animationsEnabled={animationsEnabled}
        expanded={isExpanded}
        minWidth={minWidth}
        row={row}
      />
    </div>
  );
});

export function HistoryContentPage({ model, actions, page, onPageChange }: HistoryContentPageProps): ReactElement {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const onToggleSelection = useCallback((entryId: string) => actionsRef.current.onToggleSelection(entryId), []);
  const onToggleExpansion = useCallback((entryId: string) => actionsRef.current.onToggleExpansion(entryId), []);
  const onContextMenu = useCallback((entryId: string, x: number, y: number) => actionsRef.current.onContextMenu(entryId, x, y), []);
  const selected = useMemo(() => new Set(model.selectedIds), [model.selectedIds]);
  const expanded = useMemo(() => new Set(model.expandedIds), [model.expandedIds]);
  const visibleIds = useMemo(() => page.rows.map((row) => row.id), [page.rows]);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
  const showEmpty = !model.loading && !model.error && model.rows.length === 0;
  const emptyTitle = model.totalCount === 0 && !model.query && model.filter === "all"
    ? "Noch kein Verlauf"
    : "Keine passenden Einträge";
  const announcement = model.loading
    ? { role: "status" as const, live: "polite" as const, message: "Verlauf wird geladen. Die gespeicherten Einträge werden geladen." }
    : model.error
      ? { role: "alert" as const, live: "assertive" as const, message: `${model.error}. Öffne die Ansicht erneut, um es noch einmal zu versuchen.` }
      : null;
  const [columnWidths, setColumnWidths] = useState<HistoryTableColumnWidths>(() => loadHistoryTableColumnWidths());
  const gridTemplateColumns = useMemo(() => getHistoryTableGridTemplate(columnWidths), [columnWidths]);
  const minWidth = useMemo(() => getHistoryTableMinWidth(columnWidths), [columnWidths]);
  const tableStyle = useMemo(() => ({
    "--history-grid-template": gridTemplateColumns,
    "--history-min-width": `${minWidth}px`
  } as CSSProperties), [gridTemplateColumns, minWidth]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: HISTORY_DEFAULT_VIEWPORT_HEIGHT
  });

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let frame = 0;
    const measure = (): void => {
      if (body.closest("[hidden]")) return;
      const nextTop = body.scrollTop;
      const nextHeight = body.clientHeight || HISTORY_DEFAULT_VIEWPORT_HEIGHT;
      setViewport((current) => (
        current.scrollTop === nextTop && current.viewportHeight === nextHeight
          ? current
          : { scrollTop: nextTop, viewportHeight: nextHeight }
      ));
    };
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        flushSync(measure);
      });
    };
    measure();
    body.addEventListener("scroll", schedule, { passive: true });
    const resizeObserver = new ResizeObserver(() => flushSync(measure));
    resizeObserver.observe(body);
    return () => {
      body.removeEventListener("scroll", schedule);
      resizeObserver.disconnect();
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, []);

  useRendererLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    setViewport((current) => current.scrollTop === 0 ? current : { ...current, scrollTop: 0 });
  }, [model.filter, model.query]);

  const canWindowRows = expanded.size === 0 && page.rows.length > 30;
  const windowScrollTop = Math.min(viewport.scrollTop, Math.max(0, page.rows.length * HISTORY_ROW_HEIGHT - viewport.viewportHeight));
  const startIndex = canWindowRows
    ? Math.max(0, Math.floor(windowScrollTop / HISTORY_ROW_HEIGHT) - HISTORY_VIRTUAL_OVERSCAN)
    : 0;
  const endIndex = canWindowRows
    ? Math.min(page.rows.length, Math.ceil((windowScrollTop + viewport.viewportHeight) / HISTORY_ROW_HEIGHT) + HISTORY_VIRTUAL_OVERSCAN)
    : page.rows.length;
  const topSpacerHeight = startIndex * HISTORY_ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(0, page.rows.length - endIndex) * HISTORY_ROW_HEIGHT;
  const renderedRows = startIndex === 0 && endIndex === page.rows.length
    ? page.rows
    : page.rows.slice(startIndex, endIndex);

  const beginResize = (event: PointerEvent<HTMLButtonElement>, column: HistoryTableColumnId): void => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const initial = loadHistoryTableColumnWidths();
    historyTableResizeSession = { column, startX: event.clientX, initial, latest: initial };
  };
  const continueResize = (event: PointerEvent<HTMLButtonElement>): void => {
    const active = historyTableResizeSession;
    if (!active) return;
    const next = resizeHistoryTableColumn(active.initial, active.column, event.clientX - active.startX);
    active.latest = next;
    applyHistoryTableColumnWidths(event.currentTarget, next);
  };
  const finishResize = (event: PointerEvent<HTMLButtonElement>): void => {
    const active = historyTableResizeSession;
    if (!active) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    historyTableResizeSession = null;
    persistHistoryTableColumnWidths(active.latest);
    setColumnWidths(active.latest);
  };
  const resizeWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>, column: HistoryTableColumnId): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const next = resizeHistoryTableColumn(loadHistoryTableColumnWidths(), column, event.key === "ArrowRight" ? 16 : -16);
    applyHistoryTableColumnWidths(event.currentTarget, next);
    persistHistoryTableColumnWidths(next);
    setColumnWidths(next);
  };

  return (
    <section aria-label="Verlaufstabelle" className="history-content">
      <h1 className="history-main-title">Verlauf</h1>
      <DataTable className="history-table" label="Verlauf" style={tableStyle}>
        <DataTableHeader className="history-table-header">
          <div className="history-table-header-row" role="row">
            <span className="history-column-select" role="columnheader">
              <input
                aria-label="Alle sichtbaren Einträge auswählen"
                checked={allVisibleSelected}
                disabled={visibleIds.length === 0}
                onChange={() => actions.onToggleSelectAll(visibleIds)}
                type="checkbox"
              />
            </span>
            {HISTORY_TABLE_COLUMNS.map((column, index) => (
              <span className="history-resizable-header" key={column} role="columnheader">
                {column}
                <button
                  aria-label={`${column} Spaltenbreite ändern`}
                  aria-orientation="vertical"
                  className="history-column-resizer"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => resizeWithKeyboard(event, HISTORY_TABLE_COLUMN_IDS[index])}
                  onPointerCancel={finishResize}
                  onPointerDown={(event) => beginResize(event, HISTORY_TABLE_COLUMN_IDS[index])}
                  onPointerMove={continueResize}
                  onPointerUp={finishResize}
                  role="separator"
                  type="button"
                />
              </span>
            ))}
            <span role="columnheader">Aktion</span>
          </div>
        </DataTableHeader>
        <DataTableBody className="history-table-body" data-visual-region="history-table-body" onScroll={syncHistoryTableScroll} ref={bodyRef}>
          {model.loading ? (
            <DataTableEmpty description="Die gespeicherten Einträge werden geladen." title="Verlauf wird geladen" />
          ) : model.error && model.totalCount === 0 ? (
            <DataTableEmpty className="history-table-error" description="Öffne die Ansicht erneut, um es noch einmal zu versuchen." title={model.error} />
          ) : showEmpty ? (
            <DataTableEmpty description={emptyTitle === "Noch kein Verlauf" ? "Abgeschlossene und gelöschte Pakete erscheinen hier." : "Passe Filter oder Suche an."} title={emptyTitle} />
          ) : (
            <>
              {topSpacerHeight > 0 ? <div aria-hidden="true" style={{ flex: "0 0 auto", height: topSpacerHeight }} /> : null}
              {renderedRows.map((row) => (
                <HistoryRowItem
                  animationsEnabled={model.animationsEnabled}
                  isExpanded={expanded.has(row.id)}
                  isSelected={selected.has(row.id)}
                  key={row.id}
                  minWidth={minWidth}
                  onContextMenu={onContextMenu}
                  onToggleExpansion={onToggleExpansion}
                  onToggleSelection={onToggleSelection}
                  row={row}
                />
              ))}
              {bottomSpacerHeight > 0 ? <div aria-hidden="true" style={{ flex: "0 0 auto", height: bottomSpacerHeight }} /> : null}
            </>
          )}
        </DataTableBody>
      </DataTable>
      {announcement ? (
        <div role={announcement.role} aria-live={announcement.live} aria-atomic="true" className="history-announcement">
          {announcement.message}
        </div>
      ) : null}
      {!model.loading && <HistoryPagination onPageChange={onPageChange} page={page} />}
    </section>
  );
}

function PaginatedHistoryContent({ model, actions }: HistoryViewProps): ReactElement {
  const filterQueryKey = `${model.filter}\u0000${model.query}`;
  const [pageState, setPageState] = useState<{ key: string; page: number }>({ key: filterQueryKey, page: 1 });
  const requestedPage = pageState.key === filterQueryKey ? pageState.page : 1;
  const page = getHistoryPage(model, requestedPage);
  const handlePageChange = useCallback((nextPage: number) => {
    setPageState({ key: filterQueryKey, page: nextPage });
  }, [filterQueryKey]);

  useEffect(() => {
    reportHistoryVisiblePage(actions, page);
  }, [actions.onVisiblePageChange, actions.onVisiblePageCountChange, page]);

  useEffect(() => {
    setPageState((current) => (
      current.key === filterQueryKey && current.page === page.page
        ? current
        : { key: filterQueryKey, page: page.page }
    ));
  }, [filterQueryKey, page.page]);

  return (
    <HistoryContentPage
      actions={actions}
      model={model}
      onPageChange={handlePageChange}
      page={page}
    />
  );
}

export const HistoryContent = memo(function HistoryContent({ model, actions }: HistoryViewProps): ReactElement {
  return <PaginatedHistoryContent actions={actions} model={model} />;
});

export function HistoryFooter(_props: Pick<HistoryViewProps, "model">): null {
  return null;
}

export function HistoryView({ model, actions }: HistoryViewProps): ReactElement {
  return (
    <div className="history-workspace-view">
      <HistorySidebar actions={actions} model={model} />
      <div className="history-view-main">
        <HistoryToolbar actions={actions} model={model} />
        <HistoryContent actions={actions} model={model} />
      </div>
    </div>
  );
}
