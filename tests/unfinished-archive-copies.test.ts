import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { archiveNames, completeItem, createArchivePackage, endItemWithoutFile, extractEverythingExcept, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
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

const pause = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));

async function readyNames(fixture: ArchivePackage): Promise<string[]> {
  const ready: Set<string> = await fixture.internal.findReadyArchiveSets(fixture.pkg("show"));
  return [...ready].map((entry) => path.basename(entry)).sort();
}

function createPartialPackage(rows: ArchiveRow[], loading: string): ArchivePackage {
  const fixture = createArchivePackage(rows);
  Object.assign(fixture.item(loading), {
    targetPath: fixture.file(`downloads/show/${loading}`, Buffer.concat([Buffer.alloc(5_000, 1), Buffer.alloc(15_480)])),
    downloadedBytes: 5_000,
    totalBytes: 20_480
  });
  return fixture;
}

const copyOf = (fileName: string): ArchiveRow => [fileName.replace(/(\.part\d+)?(\.rar)$/, "$1 (1)$2"), "completed", { fileName }];

describe("a finished copy next to the same file that is still loading", () => {
  it("is extracted alone when the archive has one volume", async () => {
    const fixture = createPartialPackage([["Data.rar", "downloading"], copyOf("Data.rar")], "Data.rar");

    expect(await readyNames(fixture)).toEqual(["data (1).rar"]);
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual(["data (1).rar"]);
    expect(fixture.item("Data.rar")).toMatchObject({ status: "downloading", downloadedBytes: 5_000 });
  });

  it.each<[string, ArchiveRow[], string]>([
    ["a later volume", [["A.part1.rar"], ["A.part2.rar", "downloading"], copyOf("A.part2.rar")], "A.part2.rar"],
    ["the first volume", [["A.part1.rar", "downloading"], copyOf("A.part1.rar"), ["A.part2.rar"]], "A.part1.rar"]
  ])("does not start the archive while %s would be read from the unfinished file", async (_name, rows, loading) => {
    const fixture = createPartialPackage(rows, loading);

    expect(await readyNames(fixture)).toEqual([]);
    fixture.internal.notePackageReadinessChanged("show");
    await pause();
    expect(extractorMock).not.toHaveBeenCalled();
    expect(fixture.item(loading === "A.part1.rar" ? "A.part2.rar" : "A.part1.rar").fullStatus).toBe("Warte auf Parts (1/2)");

    completeItem(fixture, loading);
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });

  it("replaces the file when its download ends without data", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar", "queued"], copyOf("A.part2.rar"), ["B.part1.rar", "queued"]]);
    expect(await readyNames(fixture)).toEqual([]);

    endItemWithoutFile(fixture, "A.part2.rar");

    await waitUntil(() => fixture.phases()["A.part1.rar"] === "extracted");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });

  it("does not replace the file while the rest of a failed download still occupies its name", async () => {
    const fixture = createPartialPackage([["A.part1.rar"], ["A.part2.rar", "failed", { fullStatus: "Fehler" }], copyOf("A.part2.rar"), ["B.part1.rar", "queued"]], "A.part2.rar");

    expect(await readyNames(fixture)).toEqual([]);
    fixture.internal.updatePackageReadiness(fixture.pkg("show"));
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Archivteil fehlt");

    fs.rmSync(fixture.item("A.part2.rar").targetPath);
    expect(await readyNames(fixture)).toEqual(["a.part1.rar"]);
  });
});
