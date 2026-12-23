export const DOWNLOAD_PACKAGE_ROW_HEIGHT = 40;
export const DOWNLOAD_FILE_ROW_HEIGHT = 38;
export const DOWNLOAD_VIRTUAL_OVERSCAN_ROWS = 8;
export const DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT = 720;

export function getDownloadViewportOverscanRows(viewportHeight: number): number {
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT;
  return Math.min(14, Math.max(DOWNLOAD_VIRTUAL_OVERSCAN_ROWS, Math.ceil(height / (DOWNLOAD_FILE_ROW_HEIGHT * 2))));
}

export function shouldAdvanceDownloadRenderWindow(
  current: { scrollTop: number; viewportHeight: number },
  next: { scrollTop: number; viewportHeight: number }
): boolean {
  return current.viewportHeight !== next.viewportHeight
    || Math.abs(current.scrollTop - next.scrollTop) >= Math.max(DOWNLOAD_FILE_ROW_HEIGHT, next.viewportHeight / 2);
}

export interface DownloadVirtualRowInput {
  id: string;
  height: number;
}

export interface DownloadVirtualPositionedRow<T extends DownloadVirtualRowInput> {
  id: string;
  index: number;
  top: number;
  height: number;
  pinned: boolean;
  source: T;
}

export interface DownloadVirtualWindow<T extends DownloadVirtualRowInput> {
  rows: DownloadVirtualPositionedRow<T>[];
  totalHeight: number;
  startIndex: number;
  endIndex: number;
}

export interface DownloadVirtualWindowOptions {
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  pinnedIds?: Iterable<string | null | undefined>;
}

function finiteDimension(value: number, fallback = 0): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const prefixTopsCache = new WeakMap<readonly DownloadVirtualRowInput[], Float64Array>();

function getRowPrefixTops(rows: readonly DownloadVirtualRowInput[]): Float64Array {
  const cached = prefixTopsCache.get(rows);
  if (cached && cached.length === rows.length + 1) return cached;
  const prefix = new Float64Array(rows.length + 1);
  let total = 0;
  for (let i = 0; i < rows.length; i += 1) {
    prefix[i] = total;
    total += finiteDimension(rows[i].height);
  }
  prefix[rows.length] = total;
  prefixTopsCache.set(rows, prefix);
  return prefix;
}

function findFirstVisibleIndex(prefix: Float64Array, count: number, scrollTop: number): number {
  let low = 0;
  let high = count - 1;
  let result = count - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (prefix[mid + 1] > scrollTop) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

function findLastVisibleIndex(prefix: Float64Array, count: number, viewportBottom: number, minIndex: number): number {
  let low = minIndex;
  let high = count - 1;
  let result = minIndex;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (prefix[mid] < viewportBottom) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

export function calculateDownloadVirtualWindow<T extends DownloadVirtualRowInput>(rows: readonly T[], options: DownloadVirtualWindowOptions): DownloadVirtualWindow<T> {
  const count = rows.length;
  if (count === 0) return { rows: [], totalHeight: 0, startIndex: 0, endIndex: -1 };

  const overscan = Math.max(0, Math.floor(finiteDimension(options.overscan ?? DOWNLOAD_VIRTUAL_OVERSCAN_ROWS)));
  const scrollTop = finiteDimension(options.scrollTop);
  const viewportHeight = finiteDimension(options.viewportHeight, DOWNLOAD_VIRTUAL_DEFAULT_VIEWPORT_HEIGHT);
  const viewportBottom = scrollTop + viewportHeight;
  const prefix = getRowPrefixTops(rows);
  const totalHeight = prefix[count];

  const firstVisible = findFirstVisibleIndex(prefix, count, scrollTop);
  const lastVisible = findLastVisibleIndex(prefix, count, viewportBottom, firstVisible);
  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count - 1, lastVisible + overscan);

  let pinnedIds: Set<string> | null = null;
  if (options.pinnedIds) {
    for (const id of options.pinnedIds) {
      if (id) {
        if (!pinnedIds) pinnedIds = new Set<string>();
        pinnedIds.add(id);
      }
    }
  }

  if (!pinnedIds) {
    const windowLength = endIndex - startIndex + 1;
    const positioned = new Array<DownloadVirtualPositionedRow<T>>(windowLength);
    for (let i = 0; i < windowLength; i += 1) {
      const index = startIndex + i;
      const source = rows[index];
      positioned[i] = {
        id: source.id,
        index,
        top: prefix[index],
        height: prefix[index + 1] - prefix[index],
        pinned: false,
        source
      };
    }
    return { rows: positioned, totalHeight, startIndex, endIndex };
  }

  const positioned: DownloadVirtualPositionedRow<T>[] = [];
  for (let index = 0; index < startIndex; index += 1) {
    const source = rows[index];
    if (pinnedIds.has(source.id)) {
      positioned.push({
        id: source.id,
        index,
        top: prefix[index],
        height: prefix[index + 1] - prefix[index],
        pinned: true,
        source
      });
    }
  }
  for (let index = startIndex; index <= endIndex; index += 1) {
    const source = rows[index];
    positioned.push({
      id: source.id,
      index,
      top: prefix[index],
      height: prefix[index + 1] - prefix[index],
      pinned: pinnedIds.has(source.id),
      source
    });
  }
  for (let index = endIndex + 1; index < count; index += 1) {
    const source = rows[index];
    if (pinnedIds.has(source.id)) {
      positioned.push({
        id: source.id,
        index,
        top: prefix[index],
        height: prefix[index + 1] - prefix[index],
        pinned: true,
        source
      });
    }
  }

  return { rows: positioned, totalHeight, startIndex, endIndex };
}
