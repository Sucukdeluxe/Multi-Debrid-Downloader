import type { DownloadLogicalRow } from "./downloads-model";

export const DOWNLOAD_ORDER_TRANSITION_DURATION_MS = 3000;
export const DOWNLOAD_ORDER_TRANSITION_MAX_PINNED_ROWS = 96;
const DOWNLOAD_ORDER_TRANSITION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

export interface DownloadOrderAnimationResult {
  animations: Animation[];
  targetTops: Map<string, number>;
}

const EMPTY_PINNED_IDS: string[] = [];

export function getDownloadPackageOrder(rows: readonly DownloadLogicalRow[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.type === "package") result.push(row.id);
  }
  return result;
}

export function isDownloadPackageOrderChange(previous: readonly string[], next: readonly string[]): boolean {
  if (previous === next || previous.length !== next.length || previous.length < 2) return false;
  let hasDifference = false;
  for (let i = 0; i < previous.length; i += 1) {
    if (previous[i] !== next[i]) {
      hasDifference = true;
      break;
    }
  }
  if (!hasDifference) return false;
  const previousIds = new Set(previous);
  for (let i = 0; i < next.length; i += 1) {
    if (!previousIds.has(next[i])) return false;
  }
  return true;
}

export function shouldAnimateDownloadOrderChange(input: { animationsEnabled: boolean; sortRevision: number; appliedSortRevision: number }): boolean {
  return input.animationsEnabled && input.sortRevision === input.appliedSortRevision;
}

export function hasRemovedDownloadItems(previous: Readonly<Record<string, unknown>> | undefined, current: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!previous || !current || previous === current) return false;
  for (const id in previous) {
    if (Object.hasOwn(previous, id) && !Object.hasOwn(current, id)) return true;
  }
  return false;
}

export function hasRemovedDownloadPackages(previousOrder: readonly string[], currentOrder: readonly string[]): boolean {
  if (previousOrder === currentOrder || previousOrder.length === 0) return false;
  if (previousOrder.length <= currentOrder.length) {
    let allSame = true;
    for (let i = 0; i < previousOrder.length; i += 1) {
      if (previousOrder[i] !== currentOrder[i]) {
        allSame = false;
        break;
      }
    }
    if (allSame) return false;
  }
  const currentSet = new Set(currentOrder);
  for (let i = 0; i < previousOrder.length; i += 1) {
    if (!currentSet.has(previousOrder[i])) return true;
  }
  return false;
}

export function getDownloadOrderTransitionPinnedIds(input: {
  enabled: boolean;
  previousOrder: readonly string[];
  nextOrder: readonly string[];
  previousVisibleIds: readonly string[];
  activePinnedIds: readonly string[];
}): string[] {
  if (!input.enabled) return EMPTY_PINNED_IDS;
  if (!isDownloadPackageOrderChange(input.previousOrder, input.nextOrder)) {
    return input.activePinnedIds.length === 0 ? EMPTY_PINNED_IDS : [...input.activePinnedIds];
  }
  return [...new Set([...input.activePinnedIds, ...input.previousVisibleIds])].slice(0, DOWNLOAD_ORDER_TRANSITION_MAX_PINNED_ROWS);
}

export function captureDownloadOrderRowTops(container: HTMLElement): Map<string, number> {
  const tops = new Map<string, number>();
  for (const element of container.querySelectorAll<HTMLElement>(".downloads-virtual-row[data-download-row-id]")) {
    const id = element.dataset.downloadRowId;
    if (id) tops.set(id, element.getBoundingClientRect().top);
  }
  return tops;
}

export function getDownloadOrderTransformKeyframes(virtualTop: number, previousTop: number, targetTop: number): Keyframe[] {
  const offset = previousTop - targetTop;
  return [
    { transform: `translateY(${virtualTop + offset}px)` },
    { transform: `translateY(${virtualTop}px)` }
  ];
}

export function animateDownloadOrderRows(container: HTMLElement, previousTops: ReadonlyMap<string, number>): DownloadOrderAnimationResult {
  const targetTops = captureDownloadOrderRowTops(container);
  const animations: Animation[] = [];
  for (const element of container.querySelectorAll<HTMLElement>(".downloads-virtual-row[data-download-row-id]")) {
    const id = element.dataset.downloadRowId;
    const previousTop = id ? previousTops.get(id) : undefined;
    const targetTop = id ? targetTops.get(id) : undefined;
    const virtualTop = Number.parseFloat(element.style.getPropertyValue("--downloads-virtual-row-top"));
    if (previousTop === undefined || targetTop === undefined || !Number.isFinite(virtualTop) || Math.abs(previousTop - targetTop) < 0.5) continue;
    animations.push(element.animate(getDownloadOrderTransformKeyframes(virtualTop, previousTop, targetTop), {
      duration: DOWNLOAD_ORDER_TRANSITION_DURATION_MS,
      easing: DOWNLOAD_ORDER_TRANSITION_EASING
    }));
  }
  return { animations, targetTops };
}
