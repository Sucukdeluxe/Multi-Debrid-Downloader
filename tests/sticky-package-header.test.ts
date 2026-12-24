import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DownloadItem, PackageEntry } from "../src/shared/types";
import {
  calculateDownloadVirtualWindow,
  DOWNLOAD_FILE_ROW_HEIGHT,
  DOWNLOAD_PACKAGE_ROW_HEIGHT
} from "../src/renderer/views/downloads/download-virtualizer";
import {
  buildDownloadsViewModel,
  type DownloadLogicalRow,
  type DownloadPackageRow
} from "../src/renderer/views/downloads/downloads-model";
import {
  buildStickyPackageSpans,
  buildStickyPackageSpansFromPackageRows,
  calculateStickyPackageHeader,
  resolveStickyPackageHeader
} from "../src/renderer/views/downloads/sticky-package-header";
import { shouldAdvanceSmoothRenderWindow } from "../src/renderer/views/downloads/VirtualizedDownloadsBody";
import {
  arePackageCardPropsEqual,
  downloadGridTemplateForOrder
} from "../src/renderer/views/downloads/DownloadsTable";
import { computePackageProgressPercent } from "../src/renderer/package-progress";
import { formatItemStatus } from "../src/shared/status-format";
import { computeExtractorThreadCount } from "../src/main/extractor";
import { resolveNestedParentItemsBySubdir } from "../src/main/download-manager";

function makePackageRow(id: string, name: string, collapsed: boolean, itemCount: number): { pkgRow: DownloadPackageRow; rows: DownloadLogicalRow[] } {
  const pkg: PackageEntry = {
    id,
    name,
    outputDir: `C:\\dl\\${name}`,
    extractDir: `C:\\out\\${name}`,
    createdAt: 1,
    updatedAt: 1,
    enabled: true,
    cancelled: false,
    status: "extracting",
    itemIds: Array.from({ length: itemCount }, (_, i) => `${id}-item-${i}`),
    priority: "normal"
  };
  const items: DownloadItem[] = pkg.itemIds.map((itemId, i) => ({
    id: itemId,
    packageId: id,
    url: `https://ddownload.com/${itemId}`,
    fileName: `${name}.part${i + 1}.rar`,
    targetPath: `C:\\dl\\${name}\\${name}.part${i + 1}.rar`,
    resumable: true,
    attempts: 1,
    provider: "ddownload",
    status: "completed",
    fullStatus: "Entpacken - Ausstehend",
    lastError: "",
    downloadedBytes: 1000,
    totalBytes: 1000,
    progressPercent: 100,
    speedBps: 0,
    retries: 0,
    createdAt: 1,
    updatedAt: 1
  }));
  const pkgRow: DownloadPackageRow = { package: pkg, items, allItems: items, collapsed };
  const rows: DownloadLogicalRow[] = [
    { id, type: "package", packageId: id, packageRow: pkgRow, height: DOWNLOAD_PACKAGE_ROW_HEIGHT }
  ];
  if (!collapsed) {
    for (const item of items) {
      rows.push({ id: item.id, type: "item", packageId: id, item, height: DOWNLOAD_FILE_ROW_HEIGHT });
    }
  }
  return { pkgRow, rows };
}

describe("sticky package header & nested extraction status", () => {
  it("pins expanded package header on scroll, pushes out cleanly at boundary, and switches between multiple expanded packages", () => {
    const pkgA = makePackageRow("pkg-a", "Chicago Fire", false, 5);
    const pkgB = makePackageRow("pkg-b", "Collapsed Pkg", true, 4);
    const pkgC = makePackageRow("pkg-c", "Second Expanded", false, 5);
    const rows = [...pkgA.rows, ...pkgB.rows, ...pkgC.rows];
    const pkgABottom = DOWNLOAD_PACKAGE_ROW_HEIGHT + 5 * DOWNLOAD_FILE_ROW_HEIGHT;
    const pkgCTop = pkgABottom + DOWNLOAD_PACKAGE_ROW_HEIGHT;

    expect(calculateStickyPackageHeader(rows, 0)).toBeNull();

    const insideA = calculateStickyPackageHeader(rows, 80);
    expect(insideA?.packageId).toBe("pkg-a");
    expect(insideA?.pushOffsetY).toBe(0);

    const pushingA = calculateStickyPackageHeader(rows, pkgABottom - 15);
    expect(pushingA?.packageId).toBe("pkg-a");
    expect(pushingA?.pushOffsetY).toBe(15 - DOWNLOAD_PACKAGE_ROW_HEIGHT);

    expect(calculateStickyPackageHeader(rows, pkgABottom + 10)).toBeNull();

    const insideC = calculateStickyPackageHeader(rows, pkgCTop + 25);
    expect(insideC?.packageId).toBe("pkg-c");
    expect(insideC?.pushOffsetY).toBe(0);
  });

  it("binary-searches sticky package spans accurately across boundaries, subpixel DPI scroll offsets, and large queues", () => {
    const allRows: DownloadLogicalRow[] = [];
    for (let p = 0; p < 120; p += 1) {
      const collapsed = p % 3 === 1;
      const itemCount = collapsed ? 4 : 18;
      allRows.push(...makePackageRow(`pkg-${p}`, `Series ${p}`, collapsed, itemCount).rows);
    }

    const spans = buildStickyPackageSpans(allRows);
    expect(spans.length).toBe(80);
    expect(resolveStickyPackageHeader(spans, Number.NaN)).toBeNull();
    expect(resolveStickyPackageHeader(spans, -12)).toBeNull();
    expect(resolveStickyPackageHeader(spans, 0)).toBeNull();

    const first = spans[0];
    expect(resolveStickyPackageHeader(spans, first.packageTop)).toBeNull();
    expect(resolveStickyPackageHeader(spans, first.packageTop + 0.5)?.packageId).toBe(first.packageId);
    expect(resolveStickyPackageHeader(spans, first.packageTop + 0.5)?.pushOffsetY).toBe(0);

    const fractionalPush = resolveStickyPackageHeader(spans, first.groupBottom - 19.5);
    expect(fractionalPush?.packageId).toBe(first.packageId);
    expect(fractionalPush?.pushOffsetY).toBe(19.5 - first.packageHeight);

    expect(resolveStickyPackageHeader(spans, first.groupBottom)).toBeNull();

    const last = spans[spans.length - 1];
    expect(resolveStickyPackageHeader(spans, last.packageTop + 1)?.packageId).toBe(last.packageId);
    expect(resolveStickyPackageHeader(spans, last.groupBottom - 1)?.pushOffsetY).toBe(1 - last.packageHeight);
    expect(resolveStickyPackageHeader(spans, last.groupBottom + 1)).toBeNull();

    const startedAt = performance.now();
    for (let probe = 0; probe < 2000; probe += 1) {
      const st = (probe * 37) % (last.groupBottom + 200);
      const hit = resolveStickyPackageHeader(spans, st);
      if (hit) {
        expect(hit.pushOffsetY).toBeLessThanOrEqual(0);
        expect(hit.pushOffsetY).toBeGreaterThanOrEqual(-hit.packageHeight);
      }
    }
    expect(performance.now() - startedAt).toBeLessThan(100);
  });

  it("advances smooth render window before reaching the overscan buffer edge while staying idle on small in-buffer scrolls", () => {
    const bounds = {
      startIndex: 10,
      endIndex: 70,
      rowCount: 200,
      startTop: 380,
      endBottom: 2660
    };
    const current = { scrollTop: 1200, viewportHeight: 720 };

    expect(shouldAdvanceSmoothRenderWindow(current, { scrollTop: 1260, viewportHeight: 720 }, bounds)).toBe(false);
    expect(shouldAdvanceSmoothRenderWindow(current, { scrollTop: 1380, viewportHeight: 720 }, bounds)).toBe(true);
    expect(shouldAdvanceSmoothRenderWindow(current, { scrollTop: 1200, viewportHeight: 800 }, bounds)).toBe(true);

    const tightBounds = {
      startIndex: 5,
      endIndex: 40,
      rowCount: 200,
      startTop: 1120,
      endBottom: 2020
    };
    expect(shouldAdvanceSmoothRenderWindow(current, { scrollTop: 1220, viewportHeight: 720 }, tightBounds)).toBe(true);
    expect(shouldAdvanceSmoothRenderWindow(current, { scrollTop: 1250, viewportHeight: 720 }, {
      startIndex: 5,
      endIndex: 40,
      rowCount: 200,
      startTop: 500,
      endBottom: 2060
    })).toBe(true);
  });

  it("avoids content-visibility blanking and unscoped virtual-row transitions in downloads.css", () => {
    const cssPath = path.resolve(__dirname, "../src/renderer/views/downloads/downloads.css");
    const css = fs.readFileSync(cssPath, "utf8");
    expect(css).not.toMatch(/content-visibility\s*:\s*auto/);
    expect(css).toMatch(/\.downloads-table\s*\{[^}]*overflow-anchor\s*:\s*none;/s);
    expect(css).toMatch(/\.downloads-table-body\.is-disclosure-transitioning\s+\.downloads-virtual-row\s*\{[^}]*transition:/s);
    expect(css).not.toMatch(/^\.downloads-virtual-row\s*\{[^}]*transition:/m);
  });

  it("preserves the nested episode counter, the extraction half of the progress bar, the grid template cache and memo detection of the package activity", () => {
    const labelOf = (fullStatus: string, language: "de" | "en" = "de"): string => (
      formatItemStatus({ status: "completed", fullStatus, lastError: "", retries: 0 } as never, language).label
    );
    expect(labelOf("Entpacken 50% (11/22) · 108BD-ChicagoFireS07E11-TvR.part1.rar")).toBe("Entpacken - 50% (11/22)");
    expect(labelOf("Entpacken 66% (8/12 · 45%) · 108BD-ChicagoFireS10E15-WDC.part1.rar")).toBe("Entpacken - 66% (8/12)");
    expect(labelOf("Entpacken 42% (5/12 · 78%) · episode.rar", "en")).toBe("Extracting - 42% (5/12)");

    const { pkgRow } = makePackageRow("pkg-1", "Series", false, 1);
    const completedItems = pkgRow.allItems.map((entry) => ({ ...entry, status: "completed" as const, downloadedBytes: 100, totalBytes: 100, fullStatus: "Entpacken - 60% (3/5)" }));
    expect(computePackageProgressPercent(pkgRow.package, completedItems)).toBe(100);
    expect(computePackageProgressPercent({ ...pkgRow.package, extractProgress: { percent: 60, completed: 3, active: 1, total: 5 } }, completedItems)).toBe(80);

    const cols = ["name", "size", "progress"];
    expect(downloadGridTemplateForOrder(cols)).toBe(downloadGridTemplateForOrder(cols));

    const baseProps = {
      row: pkgRow,
      selectedIds: new Set<string>(),
      selectedVersion: 0,
      editing: false,
      editingName: "",
      packageSpeedBps: 0,
      sessionRunning: true,
      columnOrder: ["name", "status"],
      gridTemplate: "1fr 1fr",
      actions: {} as never
    };
    const nextRow: DownloadPackageRow = {
      ...pkgRow,
      package: { ...pkgRow.package, postProcessLabel: "Entpacken 50% (11/22) · S07E11" }
    };
    expect(arePackageCardPropsEqual(baseProps, { ...baseProps, row: nextRow })).toBe(false);
  });

  it("caps hybrid Rar thread count per worker so parallel nested extraction stays CPU-friendly", () => {
    expect(computeExtractorThreadCount(8, true, "below_normal", 2)).toBe(2);
    expect(computeExtractorThreadCount(8, true, "high", 2)).toBe(2);
    expect(computeExtractorThreadCount(8, false, "below_normal", 1)).toBe(4);
    expect(computeExtractorThreadCount(8, false, "low", 1)).toBe(2);
  });

  it("maps resumed nested archives back to their outer season items by output subdir name", () => {
    const s11 = makePackageRow("pkg-cf", "108BD-CFS11", false, 3).pkgRow.items;
    const s12 = makePackageRow("pkg-cf", "108BD-CFS12", false, 2).pkgRow.items;
    const match = resolveNestedParentItemsBySubdir(
      "C:\\out\\Chicago Fire\\108BD-CFS11\\108BD-ChicagoFireS11E13-AIDA.part1.rar",
      "C:\\out\\Chicago Fire",
      [...s11, ...s12]
    );
    expect(match?.key).toBe("nested-dir:108bd.cfs11");
    expect(match?.items.map((item) => item.fileName)).toEqual([
      "108BD-CFS11.part1.rar",
      "108BD-CFS11.part2.rar",
      "108BD-CFS11.part3.rar"
    ]);
  });

  it("preserves untouched DownloadPackageRow and stable reference identity on incremental 1-item updates", () => {
    const packageOrder: string[] = [];
    const packages: Record<string, PackageEntry> = {};
    const items: Record<string, DownloadItem> = {};
    for (let p = 0; p < 12; p += 1) {
      const { pkgRow } = makePackageRow(`inc-pkg-${p}`, `Show ${p}`, p >= 3, 20);
      packageOrder.push(pkgRow.package.id);
      packages[pkgRow.package.id] = pkgRow.package;
      for (const item of pkgRow.allItems) items[item.id] = item;
    }
    const selectedIds = new Set<string>(["inc-pkg-1-item-0"]);
    const collapsed = packageOrder.slice(3);

    const first = buildDownloadsViewModel({
      packageOrder,
      packages,
      items,
      displayMode: "packages",
      filter: "all",
      providerFilter: "all",
      query: "",
      collapsedPackageIds: collapsed,
      selectedIds,
      hideExtractedItems: false,
      showAllPackages: true,
      renderLimit: 260
    });

    const target = items["inc-pkg-2-item-3"];
    const nextItems: Record<string, DownloadItem> = {
      ...items,
      "inc-pkg-2-item-3": {
        ...target,
        status: "downloading",
        fullStatus: "Download läuft",
        downloadedBytes: 500,
        progressPercent: 50,
        speedBps: 12_000_000,
        updatedAt: target.updatedAt + 120
      }
    };

    const second = buildDownloadsViewModel({
      packageOrder,
      packages,
      items: nextItems,
      displayMode: "packages",
      filter: "all",
      providerFilter: "all",
      query: "",
      collapsedPackageIds: collapsed,
      selectedIds,
      hideExtractedItems: false,
      showAllPackages: true,
      renderLimit: 260
    });

    let preserved = 0;
    for (let i = 0; i < first.packageRows.length; i += 1) {
      if (first.packageRows[i] === second.packageRows[i]) preserved += 1;
    }
    expect(preserved).toBe(11);
    expect(second.packageRows[2]).not.toBe(first.packageRows[2]);
    expect(second.selectedIds).toBe(first.selectedIds);
    expect(second.visibleRowIds).toBe(first.visibleRowIds);
    expect(second.providerOptions).toBe(first.providerOptions);

    expect(buildStickyPackageSpansFromPackageRows(second.packageRows)).toEqual(
      buildStickyPackageSpans(second.logicalRows)
    );

    const baseCardProps = {
      row: first.packageRows[0],
      selectedIds: first.selectedIds,
      selectedVersion: first.actionableSelectedIds.length,
      editing: false,
      editingName: "",
      packageSpeedBps: 0,
      sessionRunning: true,
      columnOrder: ["name", "status"],
      gridTemplate: "1fr 1fr",
      actions: {} as never
    };
    expect(arePackageCardPropsEqual(baseCardProps, { ...baseCardProps, editingName: "typing-other-pkg" })).toBe(true);
    expect(arePackageCardPropsEqual(
      { ...baseCardProps, editing: true, editingName: "a" },
      { ...baseCardProps, editing: true, editingName: "ab" }
    )).toBe(false);

    const win = calculateDownloadVirtualWindow(second.logicalRows, {
      scrollTop: 800,
      viewportHeight: 400,
      overscan: 4,
      pinnedIds: [second.logicalRows[0].id, second.logicalRows[second.logicalRows.length - 1].id]
    });
    expect(win.rows[0].index).toBe(0);
    expect(win.rows[0].pinned).toBe(true);
    expect(win.rows[win.rows.length - 1].index).toBe(second.logicalRows.length - 1);
    expect(win.rows[win.rows.length - 1].pinned).toBe(true);
  });
});
