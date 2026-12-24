import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import type { DownloadItem } from "../src/shared/types";
import { archiveNames, completeItem, createArchivePackage, extractEverythingExcept, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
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

const SIZE = 20_480;
const pause = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));
const partialContent = (): Buffer => Buffer.concat([Buffer.alloc(5_000, 1), Buffer.alloc(SIZE - 5_000)]);

function createPartialPackage(rows: ArchiveRow[], partialName: string, extra: Partial<DownloadItem> = {}): ArchivePackage {
  const fixture = createArchivePackage(rows);
  Object.assign(fixture.item(partialName), {
    targetPath: fixture.file(`downloads/show/${partialName}`, partialContent()),
    downloadedBytes: 5_000,
    totalBytes: SIZE,
    updatedAt: Date.now() + 1_000,
    ...extra
  });
  return fixture;
}

const ROWS: ArchiveRow[] = [["A.part1.rar"], ["A.part2.rar", "queued"], ["B.rar", "queued"]];
const onDisk = (fixture: ArchivePackage, name: string): boolean => fs.existsSync(path.join(fixture.outputDir, "show", name));

async function cleanedUp(fixture: ArchivePackage): Promise<void> {
  await pause();
  await fixture.internal.cleanupQueue;
  await fixture.settled();
}

describe("removing a link whose download has not finished", () => {
  it.each<[string, (fixture: ArchivePackage) => void]>([
    ["alone", (fixture) => fixture.manager.removeItem("A.part2.rar")],
    ["with others", (fixture) => fixture.manager.removeItems(["A.part2.rar"])]
  ])("deletes its rest and extracts nothing incomplete when it is removed %s", async (_name, remove) => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");

    remove(fixture);
    await cleanedUp(fixture);

    expect(extractorMock).not.toHaveBeenCalled();
    expect(onDisk(fixture, "A.part2.rar")).toBe(false);
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Archivteil fehlt");
    expect(await fixture.manager.cleanupFailedExtractionArchives(Date.now() + 11 * 60_000)).toBe(0);
    expect(onDisk(fixture, "A.part1.rar")).toBe(true);
  });

  it("keeps the rest when files are to be preserved and still extracts nothing incomplete", async () => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");

    fixture.manager.removeItems(["A.part2.rar"], true);
    await cleanedUp(fixture);
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractorMock).not.toHaveBeenCalled();
    expect(onDisk(fixture, "A.part2.rar")).toBe(true);
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Archivteil fehlt");
  });

  it("finishes the package when it was the last open link", async () => {
    const fixture = createPartialPackage([["A.part1.rar"], ["A.part2.rar", "queued"], ["B.rar"]], "A.part2.rar");

    fixture.manager.removeItem("A.part2.rar");
    await waitUntil(() => fixture.phases()["B.rar"] === "extracted");
    await cleanedUp(fixture);

    expect(extractedArchives()).toEqual(["b.rar"]);
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Archivteil fehlt");
    expect(["completed", "failed"]).toContain(fixture.pkg("show").status);
    expect(await fixture.manager.cleanupFailedExtractionArchives(Date.now() + 11 * 60_000)).toBe(0);
  });

  it("finishes the package when nothing can be extracted any more", async () => {
    const fixture = createPartialPackage([["A.part1.rar"], ["A.part2.rar", "queued"]], "A.part2.rar");

    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);

    expect(extractedArchives()).toEqual([]);
    expect(fixture.phases()).toEqual({ "A.part1.rar": "extract_part_missing" });
    expect(["completed", "failed"]).toContain(fixture.pkg("show").status);
  });

  it("deletes the rest of the only link of a package", async () => {
    const fixture = createPartialPackage([["A.part2.rar", "queued"]], "A.part2.rar");
    fixture.manager.removeItem("A.part2.rar");
    await fixture.internal.cleanupQueue;
    expect(onDisk(fixture, "A.part2.rar")).toBe(false);
  });

  it("frees the name for a finished copy of the same part", async () => {
    const fixture = createPartialPackage([["A.part1.rar"], ["A.part2.rar", "queued"], ["A.part2 (1).rar", "completed", { fileName: "A.part2.rar" }], ["B.rar", "queued"]], "A.part2.rar");

    fixture.manager.removeItem("A.part2.rar");

    await waitUntil(() => fixture.phases()["A.part1.rar"] === "extracted");
    await cleanedUp(fixture);
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
    expect(onDisk(fixture, "A.part2.rar")).toBe(false);
  });

  it("plans the package a fixed number of times for many links", async () => {
    const names = Array.from({ length: 60 }, (_, index) => `A.part${index + 2}.rar`);
    const fixture = createPartialPackage([["A.part1.rar"], ...names.map((name): ArchiveRow => [name, "queued"]), ["B.rar", "queued"]], names[0]);
    for (const name of names.slice(1)) {
      Object.assign(fixture.item(name), { targetPath: fixture.file(`downloads/show/${name}`, partialContent()), downloadedBytes: 5_000, totalBytes: SIZE, updatedAt: Date.now() + 1_000 });
    }
    const wakeups = vi.spyOn(fixture.internal, "notePackageReadinessChanged");

    fixture.manager.removeItems(names);
    await cleanedUp(fixture);

    expect(names.some((name) => onDisk(fixture, name))).toBe(false);
    expect(wakeups).toHaveBeenCalledTimes(2);
  });

  it("waits again when the same file is added once more", async () => {
    const fixture = createPartialPackage([...ROWS, ["again", "queued"]], "A.part2.rar");
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);

    fixture.internal.applyKnownFileName(fixture.item("again"), "A.part2.rar");
    await pause();
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Warte auf Parts (1/2)");

    completeItem(fixture, "again", "A.part2.rar");
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });

  it("accepts a file that the user copies into the folder afterwards", async () => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);
    fixture.file("downloads/show/A.part2.rar", Buffer.alloc(SIZE, 1));

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });

  it("lets the user extract the loaded parts anyway", async () => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);

    expect(await fixture.manager.extractNow("show")).toEqual({ started: true });
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });
});

describe("a part that was once found complete on disk", () => {
  it("counts as unfinished again after its download was started anew", async () => {
    const fixture = createPartialPackage([["A.part1.rar"], ["A.part2.rar", "failed"], ["B.rar", "queued"], ["C.part1.rar"], ["C.part2.rar", "queued"]], "A.part2.rar", { updatedAt: 1 });
    const part = fixture.item("A.part2.rar");
    fs.writeFileSync(part.targetPath, Buffer.alloc(SIZE, 1));
    fixture.pkg("show").enabled = false;
    await fixture.internal.findReadyArchiveSets(fixture.pkg("show"));
    expect(fixture.internal.planPackageArchives(fixture.pkg("show")).setByItemId.get("A.part1.rar").state).toBe("ready");

    fs.writeFileSync(part.targetPath, partialContent());
    Object.assign(part, { status: "queued", updatedAt: Date.now() + 1_000 });
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);

    expect(onDisk(fixture, "A.part2.rar")).toBe(false);
    expect(fixture.internal.planPackageArchives(fixture.pkg("show")).setByItemId.get("A.part1.rar").state).toBe("missing");
  });
});

describe("files that removing a link never deletes", () => {
  it("are finished downloads", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"], ["B.rar", "queued"]]);
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);
    expect(onDisk(fixture, "A.part2.rar")).toBe(true);
  });

  it("are complete files that the user put in the place of a failed download", async () => {
    const fixture = createPartialPackage([["A.part1.rar"], ["A.part2.rar", "failed"], ["B.rar", "queued"]], "A.part2.rar", { updatedAt: 1 });
    fs.writeFileSync(fixture.item("A.part2.rar").targetPath, Buffer.alloc(SIZE, 1));

    fixture.manager.removeItem("A.part2.rar");
    await waitUntil(() => fixture.phases()["A.part1.rar"] === "extracted");
    await cleanedUp(fixture);

    expect(extractedArchives()).toEqual(["a.part1.rar"]);
    expect(onDisk(fixture, "A.part2.rar")).toBe(true);
  });

  it("are files with data at both ends and the full size", async () => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");
    fs.writeFileSync(fixture.item("A.part2.rar").targetPath, Buffer.alloc(SIZE, 1));
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);
    expect(onDisk(fixture, "A.part2.rar")).toBe(true);
  });

  it("are files that another link loads", async () => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");
    const target = fixture.item("A.part2.rar").targetPath;
    fixture.item("B.rar").targetPath = target;
    fixture.internal.claimTargetPath("B.rar", target, true);
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);
    expect(fs.existsSync(target)).toBe(true);
  });

  it("are files outside the download folder of the package", async () => {
    const fixture = createPartialPackage(ROWS, "A.part2.rar");
    const outside = fixture.file("elsewhere/A.part2.rar", partialContent());
    fixture.item("A.part2.rar").targetPath = outside;
    fixture.manager.removeItem("A.part2.rar");
    await cleanedUp(fixture);
    expect(fs.existsSync(outside)).toBe(true);
  });
});

describe("an unfinished file in the folder that belongs to no link", () => {
  it("does not complete an archive and does not cost the loaded parts", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part3.rar"]]);
    fixture.file("downloads/show/A.part2.rar", partialContent());

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual([]);
    expect(fixture.phases()).toEqual({ "A.part1.rar": "extract_part_missing", "A.part3.rar": "extract_part_missing" });
    expect(await fixture.manager.cleanupFailedExtractionArchives(Date.now() + 11 * 60_000)).toBe(0);
  });

  it("does not hold up an archive that is complete without it", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"]]);
    fixture.file("downloads/show/A.part3.rar", partialContent());

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual(["a.part1.rar"]);
    expect(fixture.phases()["A.part2.rar"]).toBe("extracted");
  });
});
