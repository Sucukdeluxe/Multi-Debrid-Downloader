import type { DownloadDisclosureRow } from "./download-disclosure-transition";
import { DOWNLOAD_FILE_ROW_HEIGHT, DOWNLOAD_PACKAGE_ROW_HEIGHT } from "./download-virtualizer";
import type { DownloadLogicalRow, DownloadPackageRow } from "./downloads-model";

export interface StickyPackageHeaderState {
  packageId: string;
  packageRow: DownloadPackageRow;
  packageTop: number;
  packageHeight: number;
  groupBottom: number;
  pushOffsetY: number;
}

export interface StickyPackageSpan {
  packageId: string;
  packageRow: DownloadPackageRow;
  packageTop: number;
  packageHeight: number;
  groupBottom: number;
}

export function buildStickyPackageSpansFromPackageRows(
  packageRows: readonly DownloadPackageRow[]
): StickyPackageSpan[] {
  if (packageRows.length === 0) return [];
  const spans: StickyPackageSpan[] = [];
  let top = 0;
  for (let i = 0; i < packageRows.length; i += 1) {
    const row = packageRows[i];
    const packageTop = top;
    const packageBottom = packageTop + DOWNLOAD_PACKAGE_ROW_HEIGHT;
    if (row.collapsed || row.items.length === 0) {
      top = packageBottom;
      continue;
    }
    const groupBottom = packageBottom + row.items.length * DOWNLOAD_FILE_ROW_HEIGHT;
    spans.push({
      packageId: row.package.id,
      packageRow: row,
      packageTop,
      packageHeight: DOWNLOAD_PACKAGE_ROW_HEIGHT,
      groupBottom
    });
    top = groupBottom;
  }
  return spans;
}

export function buildStickyPackageSpans(
  rows: readonly (DownloadLogicalRow | DownloadDisclosureRow)[]
): StickyPackageSpan[] {
  if (rows.length === 0) return [];
  const spans: StickyPackageSpan[] = [];
  let top = 0;
  let active: (StickyPackageSpan & { hasChildren: boolean }) | null = null;

  const commit = (): void => {
    if (!active || !active.hasChildren || active.packageRow.collapsed || active.packageHeight <= 0) {
      return;
    }
    spans.push({
      packageId: active.packageId,
      packageRow: active.packageRow,
      packageTop: active.packageTop,
      packageHeight: active.packageHeight,
      groupBottom: active.groupBottom
    });
  };

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const height = Number.isFinite(row.height) && row.height > 0 ? row.height : 0;
    const rowTop = top;
    const rowBottom = rowTop + height;
    top = rowBottom;

    if (row.type === "package") {
      commit();
      active = {
        packageId: row.packageId,
        packageRow: row.packageRow,
        packageTop: rowTop,
        packageHeight: height,
        groupBottom: rowBottom,
        hasChildren: false
      };
      continue;
    }

    if (active && row.packageId === active.packageId) {
      active.groupBottom = rowBottom;
      if (height > 0) {
        active.hasChildren = true;
      }
    }
  }

  commit();
  return spans;
}

export function getStickyPackageSpansInRange(
  spans: readonly StickyPackageSpan[],
  startTop: number,
  endBottom: number,
  alwaysIncludedId: string | null = null
): StickyPackageSpan[] {
  return spans.filter((span) => (span.groupBottom > startTop && span.packageTop < endBottom) || span.packageId === alwaysIncludedId);
}

export function resolveStickyPackageHeader(
  spans: readonly StickyPackageSpan[],
  scrollTop: number
): StickyPackageHeaderState | null {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0 || spans.length === 0) {
    return null;
  }

  let low = 0;
  let high = spans.length - 1;
  let candidate: StickyPackageSpan | null = null;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const span = spans[mid];
    if (span.packageTop < scrollTop) {
      candidate = span;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (!candidate || candidate.groupBottom <= scrollTop) {
    return null;
  }

  const remaining = candidate.groupBottom - scrollTop;
  const rawOffset = remaining < candidate.packageHeight
    ? Math.max(-candidate.packageHeight, remaining - candidate.packageHeight)
    : 0;
  const pushOffsetY = rawOffset === 0 ? 0 : rawOffset;

  return {
    packageId: candidate.packageId,
    packageRow: candidate.packageRow,
    packageTop: candidate.packageTop,
    packageHeight: candidate.packageHeight,
    groupBottom: candidate.groupBottom,
    pushOffsetY
  };
}

export function calculateStickyPackageHeader(
  rows: readonly (DownloadLogicalRow | DownloadDisclosureRow)[],
  scrollTop: number
): StickyPackageHeaderState | null {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0 || rows.length === 0) {
    return null;
  }
  return resolveStickyPackageHeader(buildStickyPackageSpans(rows), scrollTop);
}
