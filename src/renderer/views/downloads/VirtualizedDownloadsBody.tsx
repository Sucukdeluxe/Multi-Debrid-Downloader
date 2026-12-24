import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { flushSync } from "react-dom";
import type { DownloadItem } from "../../../shared/types";
import { buildDownloadLogicalRows, type DownloadDisplayMode, type DownloadLogicalRow } from "./downloads-model";
import {
  activateDownloadDisclosureTransition,
  DOWNLOAD_DISCLOSURE_DURATION_MS,
  getDownloadDisclosurePinnedIds,
  mergeDownloadDisclosureRows,
  prepareDownloadDisclosureTransition,
  scheduleDownloadDisclosureActivation,
  type DownloadDisclosureRow
} from "./download-disclosure-transition";
import {
  DOWNLOAD_ORDER_TRANSITION_DURATION_MS,
  animateDownloadOrderRows,
  captureDownloadOrderRowTops,
  getDownloadOrderTransitionPinnedIds,
  shouldAnimateDownloadOrderChange,
  hasRemovedDownloadItems,
  hasRemovedDownloadPackages,
  getDownloadPackageOrder,
  isDownloadPackageOrderChange
} from "./download-order-transition";
import type { DownloadsViewActions, DownloadsViewModel } from "./DownloadsView";
import { ItemRow, PackageCard } from "./DownloadsTable";
import {
  calculateDownloadVirtualWindow,
  getDownloadViewportOverscanRows,
  DOWNLOAD_FILE_ROW_HEIGHT,
  DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT,
  DOWNLOAD_VIRTUAL_OVERSCAN_ROWS
} from "./download-virtualizer";
import {
  buildStickyPackageSpans,
  buildStickyPackageSpansFromPackageRows,
  resolveStickyPackageHeader,
  type StickyPackageHeaderState,
  type StickyPackageSpan
} from "./sticky-package-header";

const useRendererLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const EXTRA_SCROLL_OVERSCAN_ROWS = 2;
const SCROLL_BUFFER_EDGE_MARGIN_PX = DOWNLOAD_FILE_ROW_HEIGHT * 4;

interface DownloadViewportState {
  scrollTop: number;
  viewportHeight: number;
}

interface StickyPackageMeta {
  packageId: string | null;
  packageTop: number;
  pushOffsetY: number;
}

interface AppliedStickyDomState {
  visible: boolean;
  packageId: string | null;
  pushOffsetY: number;
}

interface VirtualWindowBounds {
  startIndex: number;
  endIndex: number;
  rowCount: number;
  startTop: number;
  endBottom: number;
}

function isNearVirtualBufferEdge(
  next: DownloadViewportState,
  bounds: VirtualWindowBounds
): boolean {
  if (bounds.rowCount <= 0) return false;
  if (bounds.startIndex > 0 && next.scrollTop < bounds.startTop + SCROLL_BUFFER_EDGE_MARGIN_PX) return true;
  if (bounds.endIndex < bounds.rowCount - 1 && next.scrollTop + next.viewportHeight > bounds.endBottom - SCROLL_BUFFER_EDGE_MARGIN_PX) return true;
  return false;
}

export function shouldAdvanceSmoothRenderWindow(
  current: DownloadViewportState,
  next: DownloadViewportState,
  bounds: VirtualWindowBounds
): boolean {
  if (current.viewportHeight !== next.viewportHeight) return true;
  const threshold = Math.max(DOWNLOAD_FILE_ROW_HEIGHT * 4, Math.floor(next.viewportHeight / 4));
  if (Math.abs(current.scrollTop - next.scrollTop) >= threshold) return true;
  return isNearVirtualBufferEdge(next, bounds);
}

function applyStickyDomState(
  anchor: HTMLDivElement | null,
  slot: HTMLDivElement | null,
  sticky: StickyPackageHeaderState | null,
  applied: AppliedStickyDomState
): void {
  const nextVisible = sticky !== null;
  const nextPackageId = sticky?.packageId ?? null;
  const nextOffset = sticky ? sticky.pushOffsetY : 0;

  if (anchor && (applied.visible !== nextVisible || applied.packageId !== nextPackageId)) {
    if (nextVisible) {
      anchor.classList.remove("is-hidden");
      anchor.classList.add("is-visible");
      anchor.dataset.stickyPackageId = nextPackageId!;
    } else {
      anchor.classList.remove("is-visible");
      anchor.classList.add("is-hidden");
      delete anchor.dataset.stickyPackageId;
    }
  }
  if (slot && (applied.pushOffsetY !== nextOffset || applied.visible !== nextVisible)) {
    slot.style.transform = `translate3d(0, ${nextOffset}px, 0)`;
  }

  applied.visible = nextVisible;
  applied.packageId = nextPackageId;
  applied.pushOffsetY = nextOffset;
}

function useDownloadViewport(
  bodyRef: React.RefObject<HTMLDivElement>,
  scrollportRef: React.MutableRefObject<HTMLElement | null>,
  stickyAnchorRef: React.RefObject<HTMLDivElement>,
  stickySlotRef: React.RefObject<HTMLDivElement>,
  stickySpansRef: React.RefObject<readonly StickyPackageSpan[]>,
  stickyEnabledRef: React.RefObject<boolean>,
  virtualBoundsRef: React.RefObject<VirtualWindowBounds>,
  inReactCommitRef: React.RefObject<boolean>,
  renderedStickyRef: React.MutableRefObject<StickyPackageMeta>,
  committedStickyPackageIdRef: React.RefObject<string | null>,
  appliedStickyDomRef: React.MutableRefObject<AppliedStickyDomState>
): { viewport: DownloadViewportState; stickyState: { packageId: string | null; revision: number } } {
  const [viewport, setViewport] = useState<DownloadViewportState>({
    scrollTop: 0,
    viewportHeight: DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
  });
  const [stickyState, setStickyState] = useState<{ packageId: string | null; revision: number }>({
    packageId: null,
    revision: 0
  });
  const renderedViewportRef = useRef(viewport);
  const cachedClientHeightRef = useRef(DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT);

  useEffect(() => {
    const body = bodyRef.current;
    const scrollport = body?.closest<HTMLElement>(".downloads-table") ?? null;
    scrollportRef.current = scrollport;
    if (!body || !scrollport) return;

    const commitState = (synchronous: boolean, fn: () => void): void => {
      if (synchronous && !inReactCommitRef.current) {
        flushSync(fn);
      } else {
        fn();
      }
    };

    const sync = (synchronous: boolean, measureHeight: boolean): void => {
      if (measureHeight) {
        cachedClientHeightRef.current = scrollport.clientHeight || DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT;
      }
      const next: DownloadViewportState = {
        scrollTop: scrollport.scrollTop,
        viewportHeight: cachedClientHeightRef.current
      };

      const nextSticky = stickyEnabledRef.current
        ? resolveStickyPackageHeader(stickySpansRef.current ?? [], next.scrollTop)
        : null;
      const nextPackageId = nextSticky?.packageId ?? null;
      const stickyPackageChanged = committedStickyPackageIdRef.current !== nextPackageId;
      renderedStickyRef.current = {
        packageId: nextPackageId,
        packageTop: nextSticky?.packageTop ?? 0,
        pushOffsetY: nextSticky?.pushOffsetY ?? 0
      };
      applyStickyDomState(stickyAnchorRef.current, stickySlotRef.current, nextSticky, appliedStickyDomRef.current);

      const bounds = virtualBoundsRef.current ?? { startIndex: 0, endIndex: -1, rowCount: 0, startTop: 0, endBottom: 0 };
      const viewportChanged = shouldAdvanceSmoothRenderWindow(
        renderedViewportRef.current,
        next,
        bounds
      );
      if (viewportChanged) {
        renderedViewportRef.current = next;
      }

      if (!stickyPackageChanged && !viewportChanged) return;

      const mustSyncNow = synchronous && (stickyPackageChanged || isNearVirtualBufferEdge(next, bounds));
      commitState(mustSyncNow, () => {
        if (stickyPackageChanged) {
          setStickyState((prev) => ({ packageId: nextPackageId, revision: prev.revision + 1 }));
        }
        if (viewportChanged) setViewport(next);
      });
    };

    const handleScroll = (): void => {
      sync(true, false);
    };

    const handleResize = (): void => {
      sync(false, true);
    };

    sync(false, true);
    scrollport.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleResize);
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(scrollport);
    }
    return () => {
      scrollportRef.current = null;
      scrollport.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleResize);
      resizeObserver?.disconnect();
    };
  }, [
    appliedStickyDomRef,
    bodyRef,
    committedStickyPackageIdRef,
    inReactCommitRef,
    renderedStickyRef,
    scrollportRef,
    stickyAnchorRef,
    stickyEnabledRef,
    stickySlotRef,
    stickySpansRef,
    virtualBoundsRef
  ]);

  return { viewport, stickyState };
}

function rowStyle(top: number, height: number, opacity: number): CSSProperties {
  if (opacity === 1) {
    return {
      "--downloads-virtual-row-top": `${top}px`,
      "--downloads-virtual-row-height": `${height}px`
    } as CSSProperties;
  }
  return {
    "--downloads-virtual-row-top": `${top}px`,
    "--downloads-virtual-row-height": `${height}px`,
    opacity
  } as CSSProperties;
}

function disclosureClassName(row: DownloadLogicalRow | DownloadDisclosureRow): string {
  return "disclosurePhase" in row ? ` is-${row.disclosurePhase}` : "";
}

function disclosureOpacity(row: DownloadLogicalRow | DownloadDisclosureRow): number {
  return "disclosureOpacity" in row && typeof row.disclosureOpacity === "number" ? row.disclosureOpacity : 1;
}

export function isDownloadItemVisuallySelected(
  item: Pick<DownloadItem, "id" | "packageId">,
  selectedIds: ReadonlySet<string>,
  displayMode: DownloadDisplayMode
): boolean {
  return selectedIds.has(item.id) || (displayMode === "packages" && selectedIds.has(item.packageId));
}

interface VirtualRowShellProps {
  source: DownloadLogicalRow | DownloadDisclosureRow;
  id: string;
  index: number;
  top: number;
  height: number;
  actions: DownloadsViewActions;
  columnOrder: readonly string[];
  gridTemplate: string;
  displayMode: DownloadDisplayMode;
  selectedIds: Set<string>;
  selectedVersion: number;
  running: boolean;
  editing: boolean;
  editingName: string;
  packageSpeedBps: number;
}

const VirtualRowShell = memo(function VirtualRowShell({
  source,
  id,
  index,
  top,
  height,
  actions,
  columnOrder,
  gridTemplate,
  displayMode,
  selectedIds,
  selectedVersion,
  running,
  editing,
  editingName,
  packageSpeedBps
}: VirtualRowShellProps): ReactElement {
  const opacity = disclosureOpacity(source);
  const style = useMemo(() => rowStyle(top, height, opacity), [top, height, opacity]);
  let content: ReactElement;
  if (source.type === "item-group") {
    content = (
      <div className="downloads-disclosure-item-group">
        {source.items.map((entry) => (
          <ItemRow
            actions={actions}
            columnOrder={columnOrder}
            gridTemplate={gridTemplate}
            item={entry.item}
            key={entry.id}
            selected={isDownloadItemVisuallySelected(entry.item, selectedIds, displayMode)}
            sessionRunning={running}
          />
        ))}
      </div>
    );
  } else if (source.type === "item") {
    content = (
      <ItemRow
        actions={actions}
        columnOrder={columnOrder}
        gridTemplate={gridTemplate}
        item={source.item}
        selected={isDownloadItemVisuallySelected(source.item, selectedIds, displayMode)}
        sessionRunning={running}
      />
    );
  } else {
    content = (
      <PackageCard
        actions={actions}
        columnOrder={columnOrder}
        editing={editing}
        editingName={editingName}
        gridTemplate={gridTemplate}
        packageSpeedBps={packageSpeedBps}
        row={source.packageRow}
        selectedIds={selectedIds}
        selectedVersion={selectedVersion}
        sessionRunning={running}
      />
    );
  }
  return (
    <div
      className={`downloads-virtual-row${source.type === "item-group" ? " is-disclosure-group" : ""}${disclosureClassName(source)}`}
      data-download-row-id={id}
      data-download-virtual-index={index}
      style={style}
    >
      {content}
    </div>
  );
}, (previous, next) => {
  if (
    previous.top !== next.top
    || previous.height !== next.height
    || previous.index !== next.index
    || previous.id !== next.id
    || previous.source !== next.source
    || previous.actions !== next.actions
    || previous.columnOrder !== next.columnOrder
    || previous.gridTemplate !== next.gridTemplate
    || previous.displayMode !== next.displayMode
    || previous.running !== next.running
    || previous.editing !== next.editing
    || (next.editing && previous.editingName !== next.editingName)
    || previous.packageSpeedBps !== next.packageSpeedBps
  ) return false;
  if (previous.selectedIds === next.selectedIds && previous.selectedVersion === next.selectedVersion) return true;
  if (next.source.type === "item") {
    return isDownloadItemVisuallySelected(next.source.item, previous.selectedIds, previous.displayMode)
      === isDownloadItemVisuallySelected(next.source.item, next.selectedIds, next.displayMode);
  }
  if (next.source.type === "package") {
    const prevSel = previous.selectedIds.has(next.source.packageId);
    const nextSel = next.selectedIds.has(next.source.packageId);
    if (prevSel !== nextSel) return false;
    return !nextSel || (previous.selectedIds.size === 1) === (next.selectedIds.size === 1);
  }
  return false;
});

export function VirtualizedDownloadsBody({ actions, model, state }: { actions: DownloadsViewActions; model: DownloadsViewModel; state: ReactElement | null }): ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollportRef = useRef<HTMLElement | null>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const stickyAnchorRef = useRef<HTMLDivElement>(null);
  const stickySlotRef = useRef<HTMLDivElement>(null);
  const stickySpansRef = useRef<readonly StickyPackageSpan[]>([]);
  const stickyEnabled = !state && model.displayMode === "packages";
  const stickyEnabledRef = useRef(stickyEnabled);
  stickyEnabledRef.current = stickyEnabled;
  const virtualBoundsRef = useRef<VirtualWindowBounds>({
    startIndex: 0,
    endIndex: -1,
    rowCount: 0,
    startTop: 0,
    endBottom: 0
  });
  const inReactCommitRef = useRef(false);
  const renderedStickyRef = useRef<StickyPackageMeta>({ packageId: null, packageTop: 0, pushOffsetY: 0 });
  const committedStickyPackageIdRef = useRef<string | null>(null);
  const appliedStickyDomRef = useRef<AppliedStickyDomState>({ visible: false, packageId: null, pushOffsetY: Number.NaN });

  const { viewport, stickyState } = useDownloadViewport(
    bodyRef,
    scrollportRef,
    stickyAnchorRef,
    stickySlotRef,
    stickySpansRef,
    stickyEnabledRef,
    virtualBoundsRef,
    inReactCommitRef,
    renderedStickyRef,
    committedStickyPackageIdRef,
    appliedStickyDomRef
  );
  const viewportOverscanRows = getDownloadViewportOverscanRows(viewport.viewportHeight) + EXTRA_SCROLL_OVERSCAN_ROWS;
  const desiredRows = useMemo(
    () => model.logicalRows ?? buildDownloadLogicalRows(model),
    [model.displayMode, model.fileRows, model.logicalRows, model.packageRows]
  );
  const desiredRowsRef = useRef(desiredRows);
  desiredRowsRef.current = desiredRows;
  const previousRowsRef = useRef<readonly DownloadLogicalRow[]>(desiredRows);
  const transitionRowsRef = useRef<DownloadDisclosureRow[] | null>(null);
  const transitionPinnedIdsRef = useRef<string[]>([]);
  const [transitionRows, setTransitionRows] = useState<DownloadDisclosureRow[] | null>(null);
  const previousPackageOrderRef = useRef<readonly string[]>([]);
  const packageOrder = useMemo(() => {
    const next = model.displayMode === "packages"
      ? model.packageRows.map((row) => row.package.id)
      : getDownloadPackageOrder(desiredRows);
    const prev = previousPackageOrderRef.current;
    if (prev.length === next.length) {
      let same = true;
      for (let i = 0; i < next.length; i += 1) {
        if (prev[i] !== next[i]) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    return next;
  }, [desiredRows, model.displayMode, model.packageRows]);
  const previousVisibleIdsRef = useRef<readonly string[]>([]);
  const previousVirtualTopsRef = useRef<Map<string, number>>(new Map());
  const orderTransitionPinnedIdsRef = useRef<string[]>([]);
  const orderTransitionTimerRef = useRef(0);
  const orderAnimationsRef = useRef<Animation[]>([]);
  const [, setOrderTransitionRevision] = useState(0);
  const packageOrderChanged = isDownloadPackageOrderChange(previousPackageOrderRef.current, packageOrder);
  const packageOrderSortRevision = model.packageOrderSortRevision ?? 0;
  const appliedSortRevisionRef = useRef(packageOrderSortRevision);
  const previousQueueItemsRef = useRef(model.queueItems);
  const previousRemovedRevisionRef = useRef(model.removedRevision);
  const itemsRemoved = model.removedRevision !== undefined
    ? model.removedRevision !== previousRemovedRevisionRef.current
    : hasRemovedDownloadItems(previousQueueItemsRef.current, model.queueItems)
      || hasRemovedDownloadPackages(previousPackageOrderRef.current, packageOrder);
  const orderAnimationsEnabled = shouldAnimateDownloadOrderChange({
    animationsEnabled: model.animationsEnabled && !itemsRemoved,
    sortRevision: packageOrderSortRevision,
    appliedSortRevision: appliedSortRevisionRef.current
  });
  const orderTransitionPinnedIds = getDownloadOrderTransitionPinnedIds({
    enabled: orderAnimationsEnabled,
    previousOrder: previousPackageOrderRef.current,
    nextOrder: packageOrder,
    previousVisibleIds: previousVisibleIdsRef.current,
    activePinnedIds: orderTransitionPinnedIdsRef.current
  });

  useEffect(() => {
    if (!transitionRowsRef.current) previousRowsRef.current = desiredRows;
  }, [desiredRows]);

  const appliedDisclosureRevisionRef = useRef(model.disclosureRevision);
  const disclosurePending = model.disclosureRevision !== appliedDisclosureRevisionRef.current
    && prepareDownloadDisclosureTransition(
      transitionRowsRef.current ?? previousRowsRef.current,
      desiredRows,
      model.animationsEnabled && !itemsRemoved
    ).animated;

  useRendererLayoutEffect(() => {
    appliedDisclosureRevisionRef.current = model.disclosureRevision;
    const prepared = prepareDownloadDisclosureTransition(
      transitionRowsRef.current ?? previousRowsRef.current,
      desiredRowsRef.current,
      model.animationsEnabled && !itemsRemoved
    );
    if (!prepared.animated) {
      const hadTransition = transitionRowsRef.current !== null;
      transitionRowsRef.current = null;
      transitionPinnedIdsRef.current = [];
      previousRowsRef.current = desiredRowsRef.current;
      if (hadTransition) setTransitionRows(null);
      return;
    }
    transitionPinnedIdsRef.current = getDownloadDisclosurePinnedIds(prepared.rows, {
      scrollTop: viewport.scrollTop,
      viewportHeight: viewport.viewportHeight,
      overscan: DOWNLOAD_VIRTUAL_OVERSCAN_ROWS
    });
    transitionRowsRef.current = prepared.rows;
    setTransitionRows(prepared.rows);
    let settleTimer = 0;
    const cancelActivation = scheduleDownloadDisclosureActivation(window.requestAnimationFrame.bind(window), window.cancelAnimationFrame.bind(window), () => {
      const active = activateDownloadDisclosureTransition(transitionRowsRef.current ?? prepared.rows);
      transitionRowsRef.current = active;
      setTransitionRows(active);
      settleTimer = window.setTimeout(() => {
        previousRowsRef.current = desiredRowsRef.current;
        transitionRowsRef.current = null;
        transitionPinnedIdsRef.current = [];
        setTransitionRows(null);
      }, DOWNLOAD_DISCLOSURE_DURATION_MS);
    });
    return () => {
      cancelActivation();
      if (settleTimer) window.clearTimeout(settleTimer);
    };
  }, [itemsRemoved, model.animationsEnabled, model.disclosureRevision, model.displayMode]);

  const disclosureTransitioning = Boolean((disclosurePending || transitionRows) && !itemsRemoved && model.animationsEnabled);
  const renderedRows = useMemo<readonly (DownloadLogicalRow | DownloadDisclosureRow)[]>(
    () => (transitionRows && !itemsRemoved ? mergeDownloadDisclosureRows(transitionRows, desiredRows) : desiredRows),
    [desiredRows, itemsRemoved, transitionRows]
  );
  const stickySpans = useMemo(() => {
    if (!stickyEnabled) return [];
    if (!transitionRows || itemsRemoved) {
      return buildStickyPackageSpansFromPackageRows(model.packageRows);
    }
    return buildStickyPackageSpans(renderedRows);
  }, [itemsRemoved, model.packageRows, renderedRows, stickyEnabled, transitionRows]);
  stickySpansRef.current = stickySpans;

  const stickyHeader: StickyPackageHeaderState | null = useMemo(() => {
    if (!stickyEnabled) return null;
    const scrollport = scrollportRef.current ?? bodyRef.current?.closest<HTMLElement>(".downloads-table") ?? null;
    const liveScrollTop = scrollport ? scrollport.scrollTop : viewport.scrollTop;
    return resolveStickyPackageHeader(stickySpans, liveScrollTop);
  }, [stickyEnabled, stickySpans, stickyState.packageId, stickyState.revision, viewport.scrollTop]);

  const stickyActions = useMemo<DownloadsViewActions>(() => ({
    ...actions,
    onTogglePackageCollapse: (packageId: string) => {
      const scrollport = scrollportRef.current ?? bodyRef.current?.closest<HTMLElement>(".downloads-table") ?? null;
      const meta = renderedStickyRef.current;
      if (scrollport && meta.packageId === packageId && scrollport.scrollTop > meta.packageTop) {
        scrollport.scrollTop = meta.packageTop;
      }
      actions.onTogglePackageCollapse(packageId);
    }
  }), [actions]);

  const virtualWindow = useMemo(() => {
    const hasPinned = Boolean(model.editingPackageId)
      || transitionPinnedIdsRef.current.length > 0
      || orderTransitionPinnedIds.length > 0;
    return calculateDownloadVirtualWindow(renderedRows, {
      scrollTop: viewport.scrollTop,
      viewportHeight: viewport.viewportHeight,
      overscan: viewportOverscanRows,
      pinnedIds: hasPinned ? [model.editingPackageId, ...transitionPinnedIdsRef.current, ...orderTransitionPinnedIds] : undefined
    });
  }, [model.editingPackageId, orderTransitionPinnedIds, renderedRows, viewport.scrollTop, viewport.viewportHeight, viewportOverscanRows]);

  let startTop = 0;
  let endBottom = 0;
  if (virtualWindow.rows.length > 0) {
    const firstRow = virtualWindow.rows[0];
    const lastRow = virtualWindow.rows[virtualWindow.rows.length - 1];
    const unpinnedStartRow = firstRow.index === virtualWindow.startIndex
      ? firstRow
      : virtualWindow.rows.find((entry) => entry.index === virtualWindow.startIndex);
    const unpinnedEndRow = lastRow.index === virtualWindow.endIndex
      ? lastRow
      : virtualWindow.rows.find((entry) => entry.index === virtualWindow.endIndex);
    startTop = unpinnedStartRow ? unpinnedStartRow.top : 0;
    endBottom = unpinnedEndRow ? unpinnedEndRow.top + unpinnedEndRow.height : 0;
  }
  virtualBoundsRef.current = {
    startIndex: virtualWindow.startIndex,
    endIndex: virtualWindow.endIndex,
    rowCount: renderedRows.length,
    startTop,
    endBottom
  };

  useRendererLayoutEffect(() => {
    inReactCommitRef.current = true;
    try {
      committedStickyPackageIdRef.current = stickyHeader?.packageId ?? null;
      renderedStickyRef.current = {
        packageId: stickyHeader?.packageId ?? null,
        packageTop: stickyHeader?.packageTop ?? 0,
        pushOffsetY: stickyHeader?.pushOffsetY ?? 0
      };
      applyStickyDomState(stickyAnchorRef.current, stickySlotRef.current, stickyHeader, appliedStickyDomRef.current);
    } finally {
      inReactCommitRef.current = false;
    }
  }, [stickyEnabled, stickyHeader]);

  useRendererLayoutEffect(() => {
    previousPackageOrderRef.current = packageOrder;
    appliedSortRevisionRef.current = packageOrderSortRevision;
    previousQueueItemsRef.current = model.queueItems;
    previousRemovedRevisionRef.current = model.removedRevision;
    const body = bodyRef.current;
    if (!orderAnimationsEnabled) {
      if (orderAnimationsRef.current.length > 0) {
        for (const animation of orderAnimationsRef.current) animation.cancel();
        orderAnimationsRef.current = [];
      }
      if (orderTransitionTimerRef.current) window.clearTimeout(orderTransitionTimerRef.current);
      orderTransitionTimerRef.current = 0;
      orderTransitionPinnedIdsRef.current = [];
      return;
    }
    const nextVisibleIds = new Array<string>(virtualWindow.rows.length);
    const nextVirtualTops = new Map<string, number>();
    for (let i = 0; i < virtualWindow.rows.length; i += 1) {
      const entry = virtualWindow.rows[i];
      nextVisibleIds[i] = entry.id;
      nextVirtualTops.set(entry.id, entry.top);
    }
    previousVisibleIdsRef.current = nextVisibleIds;
    if (!body) {
      previousVirtualTopsRef.current = nextVirtualTops;
      return;
    }
    if (!packageOrderChanged) {
      if (orderAnimationsRef.current.length > 0 && orderAnimationsRef.current.every((animation) => animation.playState === "finished" || animation.playState === "idle")) {
        orderAnimationsRef.current = [];
      }
      previousVirtualTopsRef.current = nextVirtualTops;
      return;
    }
    let previousTops: Map<string, number>;
    if (orderAnimationsRef.current.length > 0) {
      previousTops = captureDownloadOrderRowTops(body);
    } else {
      const spacerTop = (spacerRef.current ?? body).getBoundingClientRect().top;
      previousTops = new Map<string, number>();
      for (const [id, virtualTop] of previousVirtualTopsRef.current) {
        previousTops.set(id, spacerTop + virtualTop);
      }
    }
    for (const animation of orderAnimationsRef.current) animation.cancel();
    const animated = animateDownloadOrderRows(body, previousTops);
    orderAnimationsRef.current = animated.animations;
    previousVirtualTopsRef.current = nextVirtualTops;
    orderTransitionPinnedIdsRef.current = orderTransitionPinnedIds;
    if (orderTransitionTimerRef.current) window.clearTimeout(orderTransitionTimerRef.current);
    orderTransitionTimerRef.current = window.setTimeout(() => {
      orderTransitionPinnedIdsRef.current = [];
      orderTransitionTimerRef.current = 0;
      setOrderTransitionRevision((revision) => revision + 1);
    }, DOWNLOAD_ORDER_TRANSITION_DURATION_MS);
  }, [model.queueItems, model.removedRevision, orderAnimationsEnabled, orderTransitionPinnedIds, packageOrder, packageOrderChanged, packageOrderSortRevision, virtualWindow.rows]);

  useEffect(() => () => {
    if (orderTransitionTimerRef.current) window.clearTimeout(orderTransitionTimerRef.current);
    for (const animation of orderAnimationsRef.current) animation.cancel();
  }, []);

  const spacerStyle = useMemo(
    () => ({ "--downloads-virtual-total-height": `${virtualWindow.totalHeight}px` } as CSSProperties),
    [virtualWindow.totalHeight]
  );
  const selectedVersion = model.actionableSelectedIds.length;

  return (
    <div className={`downloads-table-body${orderAnimationsEnabled ? "" : " is-download-motion-disabled"}${disclosureTransitioning ? " is-disclosure-transitioning" : ""}`} data-visual-region="downloads-table-body" ref={bodyRef} role="rowgroup">
      {state}
      {stickyEnabled ? (
        <div
          aria-hidden={!stickyHeader}
          className={`downloads-sticky-package-anchor${stickyHeader ? " is-visible" : " is-hidden"}`}
          data-sticky-package-id={stickyHeader ? stickyHeader.packageId : undefined}
          ref={stickyAnchorRef}
        >
          <div className="downloads-sticky-package-clip">
            <div className="downloads-sticky-package-slot" ref={stickySlotRef}>
              {stickyHeader ? (
                <PackageCard
                  actions={stickyActions}
                  columnOrder={model.columnOrder}
                  editing={model.editingPackageId === stickyHeader.packageId}
                  editingName={model.editingName}
                  gridTemplate={model.gridTemplate}
                  packageSpeedBps={model.packageSpeedBps[stickyHeader.packageId] ?? 0}
                  row={stickyHeader.packageRow}
                  selectedIds={model.selectedIds}
                  selectedVersion={selectedVersion}
                  sessionRunning={model.running}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {!state ? (
        <div className="downloads-virtual-spacer" ref={spacerRef} style={spacerStyle}>
          {virtualWindow.rows.map((entry) => {
            const isPackage = entry.source.type === "package";
            const editing = isPackage && model.editingPackageId === entry.source.packageId;
            return (
              <VirtualRowShell
                actions={actions}
                columnOrder={model.columnOrder}
                displayMode={model.displayMode}
                editing={editing}
                editingName={editing ? model.editingName : ""}
                gridTemplate={model.gridTemplate}
                height={entry.height}
                id={entry.id}
                index={entry.index}
                key={`${entry.source.type}:${entry.id}`}
                packageSpeedBps={isPackage ? (model.packageSpeedBps[entry.source.packageId] ?? 0) : 0}
                running={model.running}
                selectedIds={model.selectedIds}
                selectedVersion={selectedVersion}
                source={entry.source}
                top={entry.top}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
