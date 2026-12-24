import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import type { PackageExtractProgress } from "../src/shared/status-model";
import { archiveNames, completeItem, createArchivePackage, extractEverythingExcept, OPAQUE, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { createManagerFixture, disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

beforeEach(() => {
  extractorMock.mockReset().mockImplementation(extractEverythingExcept());
});

afterEach(async () => {
  await disposeFixtures();
});

const parts = (episode: number): string[] => [1, 2].map((part) => `Show.E0${episode}.part${part}.rar`);
const open = (episodes: number[]): ArchiveRow[] => episodes.flatMap(parts).map((name) => [name, "queued", { totalBytes: 20_480 }]);

function recordProgress(fixture: ArchivePackage): PackageExtractProgress[] {
  const seen: PackageExtractProgress[] = [];
  const emitState = fixture.internal.emitState.bind(fixture.internal);
  fixture.internal.emitState = (...args: unknown[]) => {
    const progress = fixture.pkg("show")?.extractProgress;
    if (progress && progress !== seen[seen.length - 1]) seen.push(progress);
    return emitState(...args);
  };
  return seen;
}

async function loadEpisode(fixture: ArchivePackage, episode: number): Promise<void> {
  for (const name of parts(episode)) completeItem(fixture, name);
  await fixture.internal.runPackagePostProcessing("show");
  await waitUntil(() => fixture.phases()[parts(episode)[0]] === "extracted");
}

function report(options: ExtractOptions, archivePercent: number): void {
  const archivePath = [...options.onlyArchives ?? []][0];
  options.onProgress?.({ current: 0, total: 1, percent: 0, archiveName: archiveNames(options)[0], archivePath, archivePercent, percentKnown: true, phase: "extracting", activity: "extracting" });
}

function neverFalls(values: number[]): boolean {
  return values.every((value, index) => index === 0 || value >= values[index - 1]);
}

describe("extraction progress of a package over all rounds", () => {
  it("knows the number of archives as soon as the first link is loaded", () => {
    const fixture = createArchivePackage(open([1, 2, 3]));
    expect(fixture.pkg("show").extractProgress).toBeUndefined();
    fixture.internal.notePackageDownloadStarted(fixture.pkg("show"));
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 0, completed: 0, active: 0, total: 3 });
  });

  it("has no extraction progress when archives are not extracted automatically", () => {
    const fixture = createArchivePackage(open([1, 2]), { autoExtract: false });
    fixture.internal.notePackageDownloadStarted(fixture.pkg("show"));
    completeItem(fixture, parts(1)[0]);
    expect(fixture.pkg("show").extractProgress).toBeUndefined();
  });

  it("knows all archives before the last link is complete when names turn up late", () => {
    const fixture = createArchivePackage([[OPAQUE, "queued"]]);
    fixture.internal.notePackageDownloadStarted(fixture.pkg("show"));
    expect(fixture.pkg("show").extractProgress).toBeUndefined();
    fixture.item(OPAQUE).status = "downloading";
    fixture.item(OPAQUE).fileName = "Film.rar";
    fixture.internal.notePackageReadinessChanged("show");
    expect(fixture.pkg("show").extractProgress?.total).toBe(1);
  });

  it("counts from 0/3 to 3/3 without falling and ends at 100 percent", async () => {
    const fixture = createArchivePackage(open([1, 2, 3]));
    const seen = recordProgress(fixture);
    fixture.internal.notePackageDownloadStarted(fixture.pkg("show"));

    for (const episode of [2, 1, 3]) await loadEpisode(fixture, episode);
    await fixture.settled();

    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 100, completed: 3, active: 0, total: 3 });
    expect(new Set(seen.map(({ total }) => total))).toEqual(new Set([3]));
    expect(neverFalls(seen.map(({ percent }) => percent))).toBe(true);
    expect([...new Set(seen.map(({ completed }) => completed))]).toEqual([0, 1, 2, 3]);
  });

  it("starts from the beginning after the package was reset", async () => {
    const fixture = createArchivePackage(open([1, 2]));
    await loadEpisode(fixture, 1);
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, total: 2 });

    await fixture.manager.resetPackage("show");

    expect(fixture.pkg("show").extractedArchives).toBeUndefined();
    expect(fixture.pkg("show").extractProgress).toBeUndefined();
    fixture.internal.updatePackageReadiness(fixture.pkg("show"));
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 0, completed: 0, active: 0, total: 2 });
  });

  it("opens only the archive whose links were reset", async () => {
    const fixture = createArchivePackage(open([1, 2, 3]));
    await loadEpisode(fixture, 1);
    await loadEpisode(fixture, 2);
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 2, total: 3 });

    await fixture.manager.resetItems([parts(2)[0]]);

    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, total: 3 });
  });

  it("keeps the counter when finished links leave the list", async () => {
    const fixture = createArchivePackage(open([1, 2]), { completedCleanupPolicy: "immediate" });
    await loadEpisode(fixture, 1).catch(() => undefined);
    await waitUntil(() => fixture.pkg("show").itemIds.length === 2);

    fixture.internal.updatePackageReadiness(fixture.pkg("show"));

    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
  });

  it.each(["never", "immediate"] as const)("counts an archive whose files were deleted right before a restart (%s)", async (completedCleanupPolicy) => {
    const fixture = createArchivePackage([["A.rar", "completed", { statusInfo: { phase: "extracting", percent: 99 }, fullStatus: "Entpacken - 99%" }], ["B.rar", "queued", { totalBytes: 20_480 }]], { completedCleanupPolicy, cleanupMode: "delete" });
    fs.rmSync(fixture.item("A.rar").targetPath);
    fixture.pkg("show").extractProgress = { percent: 49, completed: 0, active: 1, total: 2 };
    fixture.internal.session.running = false;
    await fixture.manager.start();
    await waitUntil(() => fixture.item("A.rar") === undefined || fixture.phases()["A.rar"] === "extracted");
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
    await fixture.settled();
    fixture.internal.applyCompletedCleanupPolicy("show", "A.rar");
    fixture.internal.updatePackageReadiness(fixture.pkg("show"));
    expect(fixture.pkg("show").itemIds).toEqual(completedCleanupPolicy === "immediate" ? ["B.rar"] : ["A.rar", "B.rar"]);
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 50, completed: 1, active: 0, total: 2 });
  });

  it("counts only the remaining archives after the list was cleaned at the start of the app", () => {
    const fixture = createManagerFixture({
      settings: { autoExtract: true, completedCleanupPolicy: "on_start" },
      packages: [{
        id: "show",
        extractProgress: { percent: 50, completed: 1, active: 0, total: 2 },
        extractedArchives: { "rar:a": 10 },
        items: [{ id: "A", status: "completed", statusInfo: { phase: "extracted" }, fullStatus: "Entpackt" }, { id: "B", totalBytes: 10 }]
      }]
    });
    expect(fixture.pkg("show").itemIds).toEqual(["B"]);
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 0, completed: 0, active: 0, total: 1 });
  });

  it("keeps a failed archive out of the counter", async () => {
    extractorMock.mockImplementation(extractEverythingExcept(["show.e01.part1.rar"]));
    const fixture = createArchivePackage(open([1, 2]));
    for (const name of [...parts(1), ...parts(2)]) completeItem(fixture, name);
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("failed");
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, active: 0, total: 2 });
  });

  it.each([
    ["the package", (fixture: ArchivePackage) => fixture.manager.resetPackage("show"), 0],
    ["one archive", (fixture: ArchivePackage) => fixture.manager.resetItems(["B.rar"]), 1]
  ] as const)("ignores a tool that is still ending when %s is reset after a pause", async (_name, reset, completed) => {
    const running: Array<{ options: ExtractOptions; end: () => void }> = [];
    extractorMock.mockImplementation((options: ExtractOptions) => new Promise((_resolve, reject) => {
      report(options, 80);
      running.push({ options, end: () => reject(new Error("aborted:extract")) });
    }));
    const fixture = createArchivePackage([["A.rar", "completed", { statusInfo: { phase: "extracted" }, fullStatus: "Entpackt" }], ["B.rar"], ["C.rar", "queued", { totalBytes: 20_480 }]]);
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => fixture.pkg("show").extractProgress?.active === 1);
    fixture.manager.togglePackage("show");
    fixture.manager.togglePackage("show");

    let finished = false;
    const resetting = reset(fixture).then(() => { finished = true; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(finished).toBe(false);
    report(running[0].options, 90);
    expect(fixture.pkg("show").extractProgress ?? { active: 0, completed: 0 }).toMatchObject({ active: 0, completed });
    running[0].end();
    await resetting;

    expect(fixture.pkg("show").extractProgress).toEqual(completed === 0 ? { percent: 0, completed, active: 0, total: 3 } : { percent: 33, completed, active: 0, total: 3 });
  });

  it("shows no running archive any more after the extraction was interrupted", async () => {
    extractorMock.mockImplementation((options: ExtractOptions) => new Promise((_resolve, reject) => {
      const archivePath = [...options.onlyArchives ?? []][0];
      options.onProgress?.({ current: 0, total: 1, percent: 0, archiveName: archiveNames(options)[0], archivePath, archivePercent: 40, phase: "extracting", activity: "extracting" });
      options.signal?.addEventListener("abort", () => reject(new Error("aborted:extract")));
    }));
    const fixture = createArchivePackage([["A.rar"], ["B.rar", "queued", { totalBytes: 20_480 }]]);
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => fixture.pkg("show").extractProgress?.active === 1);
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 20, completed: 0, active: 1, total: 2 });

    fixture.internal.session.running = false;
    fixture.internal.abortPackagePostProcessing("show", "stop");

    await waitUntil(() => fixture.pkg("show").extractProgress?.active === 0);
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 20, completed: 0, active: 0, total: 2 });
  });
});
