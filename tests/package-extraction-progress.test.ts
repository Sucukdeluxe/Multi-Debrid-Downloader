import { describe, expect, it } from "vitest";
import { planArchiveSets, toArchivePlanItem } from "../src/main/archive-set-planner";
import { ExtractionStatusTracker } from "../src/main/extraction-status-tracker";
import type { ExtractProgressUpdate } from "../src/main/extractor";
import { initialItemStatus } from "../src/main/item-status";
import { PackageExtractionProgress } from "../src/main/package-extraction-progress";
import type { ItemStatusInfo, PackageExtractProgress } from "../src/shared/status-model";
import type { DownloadItem } from "../src/shared/types";

function item(fileName: string, status: DownloadItem["status"], phase: string, bytes: number | null = 100): DownloadItem {
  return {
    id: fileName, packageId: "show", url: `https://hoster.example/${fileName}`, provider: null, status, retries: 0, speedBps: 0,
    downloadedBytes: status === "completed" ? bytes ?? 0 : 0, totalBytes: bytes, progressPercent: 0, fileName, targetPath: status === "completed" ? `C:\\dl\\${fileName}` : "",
    resumable: true, attempts: 0, lastError: "", createdAt: 1, updatedAt: 1, ...initialItemStatus({ phase } as ItemStatusInfo)
  };
}

const loaded = (name: string, bytes?: number | null): DownloadItem => item(name, "completed", "finished", bytes);
const extracted = (name: string, bytes?: number | null): DownloadItem => item(name, "completed", "extracted", bytes);
const queued = (name: string, bytes?: number | null): DownloadItem => item(name, "queued", "queued", bytes);

class Package {
  public extractedArchives: Record<string, number> = {};
  public progress: PackageExtractionProgress;

  constructor(public items: DownloadItem[], persisted?: PackageExtractProgress, extractedArchives: Record<string, number> = {}, public cleanedItemCount = 0) {
    this.extractedArchives = extractedArchives;
    this.progress = new PackageExtractionProgress(persisted);
    this.refresh();
  }

  public refresh(): PackageExtractProgress {
    this.extractedArchives = this.progress.plan({
      sets: planArchiveSets(this.items.map(toArchivePlanItem)).sets,
      items: this.items,
      extractedArchives: this.extractedArchives,
      cleanedItemCount: this.cleanedItemCount
    }, 1000);
    return this.progress.extractProgress();
  }

  public event(archiveName: string, archivePercent: number, extra: Partial<ExtractProgressUpdate> = {}): PackageExtractProgress {
    return this.progress.update(archiveName, {
      current: 0, total: 0, percent: 0, archiveName, archivePercent, phase: "extracting", activity: "extracting", ...extra
    }, 2000).extractProgress;
  }

  public finish(archiveName: string, extra: Partial<ExtractProgressUpdate> = {}): PackageExtractProgress {
    return this.event(archiveName, 100, { archiveDone: true, archiveSuccess: true, ...extra });
  }
}

const episode = (number: number): string[] => [1, 2, 3].map((part) => `Show.E0${number}.part${part}.rar`);

describe("package extraction progress", () => {
  it("knows all archives of the package before their parts are loaded", () => {
    const show = new Package([1, 2, 3, 4, 5, 6].flatMap(episode).map((name) => queued(name)));
    expect(show.refresh()).toEqual({ percent: 0, completed: 0, active: 0, total: 6 });
  });

  it("has no archives as long as the package has none", () => {
    expect(new Package([queued("Film.mkv")]).refresh()).toEqual({ percent: 0, completed: 0, active: 0, total: 0 });
  });

  it("weights archives by all their parts and not only by the loaded ones", () => {
    const show = new Package([loaded("A.part1.rar", 100), queued("A.part2.rar", 100), queued("B.rar", 600)]);
    expect(show.event("a.part1.rar", 50)).toEqual({ percent: 12, completed: 0, active: 1, total: 2 });
  });

  it("assumes the average size for archives whose size is not known yet", () => {
    const show = new Package([extracted("A.rar", 1000), queued("B.rar", null), queued("C.rar", null), queued("D.rar", null)]);
    expect(show.refresh()).toEqual({ percent: 25, completed: 1, active: 0, total: 4 });
  });

  it("counts from the first to the last archive over several rounds without falling", () => {
    const show = new Package([1, 2, 3].flatMap(episode).map((name) => queued(name)));
    const seen: PackageExtractProgress[] = [];
    for (const number of [1, 2, 3]) {
      show.items = show.items.map((entry) => episode(number).includes(entry.fileName) ? loaded(entry.fileName) : entry);
      seen.push(show.refresh(), show.event(`show.e0${number}.part1.rar`, 40), show.finish(`show.e0${number}.part1.rar`));
      show.items = show.items.map((entry) => episode(number).includes(entry.fileName) ? extracted(entry.fileName) : entry);
      seen.push(show.refresh());
      show.progress.releaseActive();
    }
    expect(seen.map(({ percent }) => percent)).toEqual([0, 13, 33, 33, 33, 46, 66, 66, 66, 80, 100, 100]);
    expect(seen.map(({ completed, total }) => `${completed}/${total}`)).toEqual(["0/3", "0/3", "1/3", "1/3", "1/3", "1/3", "2/3", "2/3", "2/3", "2/3", "3/3", "3/3"]);
  });

  it("continues after a restart where it was", () => {
    const show = new Package([extracted("A.rar"), loaded("B.rar")], { percent: 80, completed: 1, active: 1, total: 2 }, { "rar-old:a": 100 });
    expect(show.refresh()).toEqual({ percent: 80, completed: 1, active: 0, total: 2 });
    expect(show.event("b.rar", 10).percent).toBe(80);
    expect(show.event("b.rar", 70).percent).toBe(85);
  });

  it("does not take over an old percent when the package has other archives now", () => {
    const show = new Package([extracted("A.rar"), loaded("B.rar"), loaded("C.rar"), loaded("D.rar")], { percent: 80, completed: 1, active: 1, total: 2 });
    expect(show.refresh().percent).toBe(25);
  });

  it("keeps counting archives whose links were already cleaned from the list", () => {
    const show = new Package([extracted("A.rar"), loaded("B.rar")]);
    expect(show.refresh()).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
    show.items = show.items.slice(1);
    show.cleanedItemCount = 1;
    expect(show.refresh()).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
    const restarted = new Package(show.items, undefined, show.extractedArchives, 1);
    expect(restarted.refresh()).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
  });

  it("forgets archives that were removed from the package", () => {
    const show = new Package([extracted("A.rar"), loaded("B.rar")]);
    show.items = show.items.slice(1);
    expect(show.refresh()).toEqual({ percent: 0, completed: 0, active: 0, total: 1 });
    expect(show.extractedArchives).toEqual({});
  });

  it("leaves out archives the user skipped", () => {
    const skipped = item("B.rar", "cancelled", "skipped");
    expect(new Package([loaded("A.rar"), skipped]).refresh().total).toBe(1);
  });

  it("opens an archive again when its files have to be extracted once more", () => {
    const show = new Package([extracted("A.rar"), extracted("B.rar")]);
    expect(show.refresh()).toEqual({ percent: 100, completed: 2, active: 0, total: 2 });
    show.items = [extracted("A.rar"), loaded("B.rar")];
    expect(show.refresh()).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
    expect(Object.keys(show.extractedArchives)).toHaveLength(1);
  });

  it("counts a failed archive neither as finished nor as running", () => {
    const show = new Package([loaded("A.rar"), loaded("B.rar")]);
    show.event("a.rar", 60);
    expect(show.finish("a.rar", { archivePercent: 60, archiveSuccess: false })).toEqual({ percent: 30, completed: 0, active: 0, total: 2 });
    show.finish("b.rar");
    expect(show.progress.extractProgress()).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
    expect(show.progress.packageActivity()).toEqual({ phase: "finalize", completed: 1, active: 0, total: 2 });
  });

  it("does not count an archive as finished whose nested archive failed", () => {
    const show = new Package([loaded("A.rar"), loaded("B.rar")]);
    expect(show.finish("a.rar", { nestedFailed: 1, nestedFailedNames: ["inner.rar"] })).toMatchObject({ completed: 0, total: 2 });
  });

  it("keeps the counters when a file gets its real name", () => {
    const show = new Package([extracted("old.rar"), loaded("B.rar")]);
    show.items = [{ ...extracted("New.Name.rar"), id: "old.rar" }, show.items[1]];
    expect(show.refresh()).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
    expect(Object.values(show.extractedArchives)).toEqual([100]);
  });

  it("shows leftover nested archives without counting them as archives of the package", () => {
    const show = new Package([loaded("A.rar"), loaded("B.rar")]);
    const tracked = show.progress.updateNested("nested-dir:a", {
      current: 0, total: 1, percent: 0, archiveName: "nested: e02.rar", archivePercent: 40, nestedCurrent: 2, nestedTotal: 5, phase: "extracting", activity: "extracting"
    }, 2000);
    expect(tracked.extractProgress).toEqual({ percent: 0, completed: 0, active: 0, total: 2 });
    expect(tracked.packageActivity).toEqual({ phase: "nested", current: 2, currentTotal: 5, names: ["e02.rar"] });
    expect(tracked.itemStatus).toMatchObject({ phase: "extracting", percent: 40, current: 2, total: 5 });
  });

  it("counts archives without volumes of their own only once", () => {
    const show = new Package([loaded("Pack.tar.gz"), loaded("B.rar")]);
    expect(show.finish("pack.tar.gz")).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
  });

  it("stops counting a running archive when the extraction was interrupted", () => {
    const show = new Package([loaded("A.rar"), loaded("B.rar")]);
    show.event("a.rar", 80);
    show.progress.releaseActive();
    expect(show.progress.extractProgress()).toEqual({ percent: 40, completed: 0, active: 0, total: 2 });
    expect(show.event("a.rar", 10)).toEqual({ percent: 40, completed: 0, active: 1, total: 2 });
  });
});

describe("tracker without a package plan", () => {
  it("does not finish an archive that failed", () => {
    const tracker = new ExtractionStatusTracker(2);
    const failed = tracker.update("a", { current: 0, total: 2, percent: 0, archiveName: "a", archivePercent: 80, phase: "extracting", archiveDone: true, archiveSuccess: false }, 1);
    expect(failed.extractProgress).toEqual({ percent: 0, completed: 0, active: 0, total: 2 });
  });
});
