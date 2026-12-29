import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { archiveNames, createArchivePackage, extractEverythingExcept, type ArchivePackage } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";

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

const rounds = (): string[][] => extractorMock.mock.calls.map(([options]) => archiveNames(options as ExtractOptions));

async function runRound(fixture: ArchivePackage): Promise<void> {
  await fixture.internal.runPackagePostProcessing("show");
  await fixture.settled();
}

describe("a failed archive of a package that is still loading", () => {
  it("runs again exactly once after its file changed and not without a change", async () => {
    extractorMock.mockImplementation(extractEverythingExcept(["a.rar"]));
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar"], ["B.part2.rar", "queued"]]);
    await runRound(fixture);
    await runRound(fixture);
    expect(rounds()).toEqual([["a.rar"]]);
    expect(fixture.phases()["A.rar"]).toBe("extract_error");

    fixture.file("downloads/show/A.rar", Buffer.alloc(20_481, 2));
    Object.assign(fixture.item("A.rar"), { downloadedBytes: 20_481, totalBytes: 20_481, completedAt: Date.now() - 5_000 });
    await runRound(fixture);
    await runRound(fixture);

    expect(rounds()).toEqual([["a.rar"], ["a.rar"]]);
    expect(fixture.phases()["A.rar"]).toBe("extract_error");
  });
});

describe("files that belong to an archive", () => {
  it.each([true, false])("share its success but never its error (package still loading: %s)", async (loading) => {
    extractorMock.mockImplementation(extractEverythingExcept(["bad.part1.rar"]));
    const fixture = createArchivePackage([
      ["Good.part1.rar"], ["Good.part2.rar"], ["Good.sfv"], ["Good.nfo"], ["Bad.part1.rar"], ["Bad.part2.rar"], ["Bad.sfv"],
      ...(loading ? [["Next.part1.rar", "queued"] as ["Next.part1.rar", "queued"]] : [])
    ]);

    await runRound(fixture);

    const phases = fixture.phases();
    expect([phases["Good.part1.rar"], phases["Good.part2.rar"]]).toEqual(["extracted", "extracted"]);
    expect([phases["Bad.part1.rar"], phases["Bad.part2.rar"]]).toEqual(["extract_error", "extract_error"]);
    for (const companion of ["Good.sfv", "Good.nfo", "Bad.sfv"]) expect(["extracted", "finished"]).toContain(phases[companion]);
  });
});

describe("the last round of a package", () => {
  it.each<[string, "cancelled" | "failed", string]>([["was skipped", "cancelled", "skipped"], ["is offline", "failed", "offline"]])("does not extract an archive whose part %s", async (_name, status, _phase) => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar", status], ["B.rar"], ["Film.mkv"]]);

    await runRound(fixture);

    expect(rounds()).toEqual([["b.rar"]]);
    expect(fixture.phases()).toMatchObject({ "A.part1.rar": "extract_part_missing", "B.rar": "extracted" });
    expect(fixture.phases()["Film.mkv"]).not.toMatch(/^extract_/);
    expect(fixture.pkg("show").status).toBe("failed");
    expect(fs.existsSync(path.join(fixture.outputDir, "show", "A.part1.rar"))).toBe(true);
  });

  it("does not call a leftover part extracted", async () => {
    const fixture = createArchivePackage([["A.part2.rar"], ["B.rar"]]);
    await runRound(fixture);
    expect(fixture.item("A.part2.rar").fullStatus).toMatch(/^Entpack-Fehler/);
    expect(fixture.phases()["B.rar"]).toBe("extracted");
    expect(fixture.pkg("show").status).toBe("failed");
  });
});

describe("the wait for finished writing", () => {
  function useRealSettleWait(fixture: ArchivePackage): void {
    delete fixture.internal.waitForCompletedArchiveFilesToSettle;
  }

  it("counts from the end of the download and not from the last change", async () => {
    const fixture = createArchivePackage([["A.rar", "completed", { completedAt: Date.now() - 60_000, updatedAt: Date.now() }]]);
    useRealSettleWait(fixture);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(fixture.item("A.rar").targetPath, old, old);
    const startedAt = Date.now();
    expect(await fixture.internal.waitForCompletedArchiveFilesToSettle(fixture.pkg("show"), [fixture.item("A.rar")], undefined, "hybrid")).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(400);
  });

  it("is asked for every archive on its own and leaves an unfinished one to the next round", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"], ["B.rar"], ["C.part1.rar", "queued"]]);
    const asked: string[][] = [];
    let unsettled = true;
    fixture.internal.waitForCompletedArchiveFilesToSettle = async (_pkg: unknown, items: Array<{ id: string }>) => {
      asked.push(items.map((item) => item.id).sort());
      const settled = !(unsettled && items.some((item) => item.id === "B.rar"));
      if (!settled) unsettled = false;
      return settled;
    };

    await runRound(fixture);

    expect(asked).toEqual(expect.arrayContaining([["A.part1.rar", "A.part2.rar"], ["B.rar"]]));
    expect(rounds()).toEqual([["a.part1.rar"], ["b.rar"]]);
    expect(fixture.phases()).toMatchObject({ "A.part1.rar": "extracted", "B.rar": "extracted" });
  });
});

describe("the real name of a finished file", () => {
  function prepareRename(fixture: ArchivePackage): string {
    const item = fixture.item("a1.rar");
    item.fileName = "Show.rar";
    return path.join(fixture.pkg("show").outputDir, "Show.rar");
  }

  it("is applied after the running extraction and not in the middle of it", async () => {
    const fixture = createArchivePackage([["a1.rar"], ["Next.part1.rar", "queued"]]);
    const originalPath = fixture.item("a1.rar").targetPath;
    let finish: () => void = () => undefined;
    let duringExtraction: boolean[] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      duringExtraction = [fs.existsSync(originalPath), fs.existsSync(renamedPath)];
      return extractEverythingExcept()(options);
    });
    const task = fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => extractorMock.mock.calls.length === 1);

    const renamedPath = prepareRename(fixture);
    await fixture.internal.finalizeResolvedMetadataTargetPathAsync(fixture.item("a1.rar"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    finish();
    await task;
    await fixture.settled();

    expect(duringExtraction).toEqual([true, false]);
    await waitUntil(() => fs.existsSync(renamedPath) && fixture.item("a1.rar").targetPath === renamedPath);
    expect(fixture.item("a1.rar").targetPath).toBe(renamedPath);
    expect(fixture.phases()["a1.rar"]).toBe("extracted");
    expect(extractorMock).toHaveBeenCalledTimes(1);
  });

  it("is applied at once while nothing is extracted", async () => {
    const fixture = createArchivePackage([["a1.rar"]], { autoExtract: false });
    const renamedPath = prepareRename(fixture);
    await fixture.internal.finalizeResolvedMetadataTargetPathAsync(fixture.item("a1.rar"));
    expect(fixture.item("a1.rar").targetPath).toBe(renamedPath);
    expect(fs.existsSync(renamedPath)).toBe(true);
  });
});
