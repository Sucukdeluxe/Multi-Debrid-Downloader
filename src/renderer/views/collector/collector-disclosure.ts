export interface CollectorDisclosureRow {
  id: string;
  collapsed: boolean;
}

export function getCollectorDisclosurePinnedIds(
  previousVisibleIds: readonly string[],
  previousCollapsed: ReadonlyMap<string, boolean>,
  nextRows: readonly CollectorDisclosureRow[],
  enabled: boolean,
  nextCollapsedMap?: ReadonlyMap<string, boolean>
): string[] {
  if (!enabled || previousVisibleIds.length === 0) return [];
  const nextCollapsed = nextCollapsedMap ?? new Map(nextRows.map((row) => [row.id, row.collapsed]));
  const result: string[] = [];
  for (let i = 0; i < previousVisibleIds.length; i += 1) {
    const id = previousVisibleIds[i];
    const prev = previousCollapsed.get(id);
    if (prev === undefined) continue;
    const next = nextCollapsed.get(id);
    if (next !== undefined && prev !== next) result.push(id);
  }
  return result;
}

export function getCollectorDisclosureViewportIds(
  rows: readonly { id: string; index: number; pinned?: boolean }[],
  startIndex: number,
  endIndex: number
): string[] {
  return rows.filter((row) => row.index >= startIndex && row.index <= endIndex).map((row) => row.id);
}

export function mergeCollectorPinnedIds(transitionPinnedIds: readonly string[], focusedPackageId: string | null): string[] {
  return [...new Set([...transitionPinnedIds, focusedPackageId].filter((id): id is string => Boolean(id)))];
}

export function getCollectorFocusPackageId(
  ranges: readonly { id: string; focusIndexStart: number; focusCount: number }[],
  focusIndex: number
): string | null {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const range = ranges[mid];
    if (focusIndex < range.focusIndexStart) {
      high = mid - 1;
    } else if (focusIndex >= range.focusIndexStart + range.focusCount) {
      low = mid + 1;
    } else {
      return range.id;
    }
  }
  return null;
}

export function resolveCollectorTransitionPins(current: readonly string[], fresh: readonly string[], maximum = 8): string[] {
  const freshSet = new Set(fresh);
  const merged = [...current.filter((id) => !freshSet.has(id)), ...fresh];
  return merged.slice(-Math.max(1, Math.floor(maximum)));
}
