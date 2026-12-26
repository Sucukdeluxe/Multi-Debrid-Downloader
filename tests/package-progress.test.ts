import { describe, expect, it } from "vitest";
import { combinePackageProgress, computePackageProgressPercent, measurePackageDownload, packageDownloadPercent } from "../src/renderer/package-progress";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const item = (downloadedBytes: number, totalBytes: number | null, status: DownloadItem["status"] = "downloading"): DownloadItem => ({
  downloadedBytes, totalBytes, status, progressPercent: totalBytes ? (downloadedBytes / totalBytes) * 100 : 0
}) as DownloadItem;
const entry = (extra: Partial<PackageEntry> = {}): PackageEntry => ({ itemIds: [], ...extra }) as PackageEntry;

describe("package progress", () => {
  it("shows the pure download share until the package has archives to extract", () => {
    expect(computePackageProgressPercent(entry(), [item(50, 100), item(100, 100, "completed")])).toBe(75);
    expect(computePackageProgressPercent(entry({ extractProgress: { percent: 0, completed: 0, active: 0, total: 0 } }), [item(100, 100, "completed")])).toBe(100);
  });

  it("splits the bar between download and extraction independent of any status text", () => {
    const extractProgress = { percent: 59, completed: 5, active: 1, total: 10 };
    const items = [item(100, 100, "completed")];
    for (const fullStatus of ["Entpacken 98% · a.rar", "Finalisieren · a.rar", "Verschieben · a.rar", "Entpacken wartet"]) {
      expect(computePackageProgressPercent(entry({ extractProgress, postProcessLabel: fullStatus }), items.map((value) => ({ ...value, fullStatus })))).toBe(79);
    }
    expect(combinePackageProgress(100, { percent: 100, completed: 10, active: 0, total: 10 })).toBe(100);
    expect(combinePackageProgress(100, { percent: 99, completed: 9, active: 1, total: 10 })).toBe(99);
  });

  it("includes items that were already cleaned from the list and unknown sizes", () => {
    expect(packageDownloadPercent(entry({ cleanedDownloadedBytes: 300, cleanedTotalBytes: 300, cleanedCompletedItemCount: 3 }), [item(0, 100, "queued")])).toBe(75);
    expect(packageDownloadPercent(entry(), [item(0, null, "queued"), item(0, null, "completed")])).toBe(50);
    expect(packageDownloadPercent(entry(), [])).toBe(0);
  });

  it("counts a finished download as complete when the provider announced a slightly larger size", () => {
    const items = [item(995, 1_000, "completed"), item(1_000, 1_000, "completed")];
    expect(measurePackageDownload(entry(), items)).toEqual({ downloadedBytes: 1_995, totalBytes: 2_000, percent: 100 });
    const cleaned = entry({ cleanedDownloadedBytes: 995, cleanedTotalBytes: 1_000, cleanedCompletedItemCount: 1 });
    expect(measurePackageDownload(cleaned, items.slice(1))).toEqual({ downloadedBytes: 1_995, totalBytes: 2_000, percent: 100 });
  });

  it("never falls when the size of a waiting file becomes known", () => {
    const steps: DownloadItem[][] = [
      [item(1_000, 1_000, "completed"), item(0, null, "queued"), item(0, null, "queued"), item(0, null, "queued")],
      [item(1_000, 1_000, "completed"), item(0, 1_000), item(0, null, "queued"), item(0, null, "queued")],
      [item(1_000, 1_000, "completed"), item(500, 1_000), item(0, null, "queued"), item(0, null, "queued")],
      [item(1_000, 1_000, "completed"), item(1_000, 1_000, "completed"), item(0, 1_000), item(0, 1_000)],
      [item(1_000, 1_000, "completed"), item(1_000, 1_000, "completed"), item(1_000, 1_000, "completed"), item(1_000, 1_000, "completed")]
    ];
    expect(steps.map((items) => computePackageProgressPercent(entry(), items))).toEqual([25, 25, 37, 50, 100]);
    expect(measurePackageDownload(entry(), steps[0])).toMatchObject({ downloadedBytes: 1_000, totalBytes: 1_000 });
  });

  it("does not call a package loaded because the only running file has no known size", () => {
    expect(packageDownloadPercent(entry(), [item(700, null), item(0, null, "queued")])).toBe(0);
    expect(packageDownloadPercent(entry({ cleanedDownloadedBytes: 300, cleanedTotalBytes: 300, cleanedCompletedItemCount: 3 }), [item(0, null, "queued")])).toBe(75);
    expect(packageDownloadPercent(entry(), [item(1_000, 1_000, "completed"), item(0, null, "failed")])).toBe(100);
    const stoppedUnsized = { ...item(0, null, "cancelled"), statusInfo: { phase: "stopped" as const }, fullStatus: "Gestoppt" };
    expect(packageDownloadPercent(entry(), [stoppedUnsized, item(0, null, "queued")])).toBe(0);
    expect(packageDownloadPercent(entry(), [item(1_000, 1_000, "completed"), stoppedUnsized])).toBe(50);
  });

  it("measures the sizes of the whole package together with the same share", () => {
    const pkg = entry({ cleanedDownloadedBytes: 300, cleanedTotalBytes: 300, cleanedCompletedItemCount: 3 });
    const items = [item(50, 100), item(25, null)];
    expect(measurePackageDownload(pkg, items)).toEqual({ downloadedBytes: 375, totalBytes: 425, percent: packageDownloadPercent(pkg, items) });
    expect(measurePackageDownload(entry(), [])).toEqual({ downloadedBytes: 0, totalBytes: 0, percent: 0 });
    expect(measurePackageDownload(entry(), [item(150, 100)]).percent).toBe(100);
  });
});
