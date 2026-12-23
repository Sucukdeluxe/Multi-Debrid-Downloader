import type { DownloadDisclosureRow } from "./download-disclosure-transition";
import type { DownloadLogicalRow, DownloadPackageRow } from "./downloads-model";

export interface StickyPackageHeaderState {
  packageId: string;
  packageRow: DownloadPackageRow;
  packageTop: number;
  packageHeight: number;
  groupBottom: number;
  pushOffsetY: number;
}

export function calculateStickyPackageHeader(
  rows: readonly (DownloadLogicalRow | DownloadDisclosureRow)[],
  scrollTop: number
): StickyPackageHeaderState | null {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0 || rows.length === 0) {
    return null;
  }

  let top = 0;
  let activePackage: {
    packageId: string;
    packageRow: DownloadPackageRow;
    packageTop: number;
    packageHeight: number;
    groupBottom: number;
    hasChildren: boolean;
  } | null = null;

  const finalize = (candidate: typeof activePackage): StickyPackageHeaderState | null => {
    if (!candidate || !candidate.hasChildren || candidate.packageRow.collapsed) {
      return null;
    }
    if (candidate.packageTop >= scrollTop || candidate.groupBottom <= scrollTop) {
      return null;
    }
    const remaining = candidate.groupBottom - scrollTop;
    const pushOffsetY = remaining < candidate.packageHeight
      ? Math.round(remaining - candidate.packageHeight)
      : 0;
    return {
      packageId: candidate.packageId,
      packageRow: candidate.packageRow,
      packageTop: candidate.packageTop,
      packageHeight: candidate.packageHeight,
      groupBottom: candidate.groupBottom,
      pushOffsetY
    };
  };

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const height = Number.isFinite(row.height) && row.height > 0 ? row.height : 0;
    const rowTop = top;
    const rowBottom = rowTop + height;
    top = rowBottom;

    if (row.type === "package") {
      const matched = finalize(activePackage);
      if (matched) return matched;
      if (rowTop >= scrollTop) return null;
      activePackage = {
        packageId: row.packageId,
        packageRow: row.packageRow,
        packageTop: rowTop,
        packageHeight: height,
        groupBottom: rowBottom,
        hasChildren: false
      };
      continue;
    }

    if (activePackage && row.packageId === activePackage.packageId) {
      activePackage.groupBottom = rowBottom;
      if (height > 0) {
        activePackage.hasChildren = true;
      }
    }
  }

  return finalize(activePackage);
}
