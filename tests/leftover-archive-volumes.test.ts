import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planArchiveSets } from "../src/main/archive-set-planner";
import type { ExtractOptions } from "../src/main/extractor";
import { archiveNames, createArchivePackage, extractEverythingExcept, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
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

const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));

function createPackageWithLeftovers(rows: ArchiveRow[], leftovers: string[], settings = {}): ArchivePackage {
  const fixture = createArchivePackage(rows, settings);
  for (const name of leftovers) fixture.file(`downloads/show/${name}`, Buffer.alloc(20_480, 2));
  return fixture;
}

function folder(fixture: ArchivePackage): string[] {
  return fs.readdirSync(path.join(fixture.outputDir, "show")).filter((name) => !name.startsWith(".")).sort();
}

const SETS: Array<[string, string[], string[], string]> = [
  ["numbered parts", ["A.part1.rar", "A.part2.rar"], ["A.part5.rar"], "a.part1.rar"],
  ["old volumes", ["A.rar"], ["A.r05"], "a.rar"],
  ["several old volumes", ["A.part1.rar", "A.part2.rar"], ["A.part4.rar", "A.part5.rar", "A.part6.rar"], "a.part1.rar"],
  ["ZIP volumes", ["A.zip"], ["A.z03"], "a.zip"],
  ["split ZIP parts", ["A.zip"], ["A.zip.002"], "a.zip"],
  ["split 7-Zip", ["A.7z.001", "A.7z.002"], ["A.7z.004"], "a.7z.001"]
];

describe("a complete archive next to volumes of an earlier upload", () => {
  it.each(SETS)("is extracted at the end and never deleted (%s)", async (_name, names, leftovers, entry) => {
    const fixture = createPackageWithLeftovers(names.map((name): ArchiveRow => [name]), leftovers);

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual([entry]);
    for (const name of names) expect(fixture.phases()[name]).toBe("extracted");
    expect(await fixture.manager.cleanupFailedExtractionArchives(Date.now() + 11 * 60_000)).toBe(0);
    expect(folder(fixture)).toEqual([...names, ...leftovers].sort());
  });

  it.each(SETS)("is extracted while other links are still open (%s)", async (_name, names, leftovers, entry) => {
    const fixture = createPackageWithLeftovers([...names.map((name): ArchiveRow => [name]), ["B.part1.rar", "queued"]], leftovers);

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual([entry]);
    for (const name of names) expect(fixture.phases()[name]).toBe("extracted");
  });

  it("is extracted on request", async () => {
    const fixture = createPackageWithLeftovers([["A.part1.rar"], ["A.part2.rar"]], ["A.part5.rar"], { autoExtract: false, hybridExtract: false });

    expect(await fixture.manager.extractNow("show")).toEqual({ started: true });

    await waitUntil(() => fixture.phases()["A.part1.rar"] === "extracted");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });
});

describe("volumes that the user put next to the loaded ones", () => {
  it("still complete an archive at its end", async () => {
    const fixture = createPackageWithLeftovers([["A.part1.rar"], ["B.part1.rar", "queued"]], ["A.part2.rar", "A.part3.rar"]);

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });

  it("do not turn a real gap into an error that deletes the loaded parts", async () => {
    const fixture = createPackageWithLeftovers([["A.part1.rar"], ["A.part4.rar"]], ["A.part2.rar"]);

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual([]);
    expect(fixture.phases()).toEqual({ "A.part1.rar": "extract_part_missing", "A.part4.rar": "extract_part_missing" });
    expect(await fixture.manager.cleanupFailedExtractionArchives(Date.now() + 11 * 60_000)).toBe(0);
    expect(folder(fixture)).toEqual(["A.part1.rar", "A.part2.rar", "A.part4.rar"]);
  });
});

describe("the plan of an archive with files that belong to no link", () => {
  const plan = (own: string[], leftovers: string[]) => planArchiveSets([
    ...own.map((name) => ({ id: name, name, status: "ready" as const })),
    ...leftovers.map((name) => ({ id: `disk:${name}`, name, status: "ready" as const, unclaimed: true }))
  ]);

  it("lets them fill a gap but never open one", () => {
    expect(plan(["A.part1.rar", "A.part3.rar"], ["A.part2.rar"]).sets[0]).toMatchObject({ state: "ready", totalParts: 3 });
    expect(plan(["A.part1.rar"], ["A.part2.rar", "A.part3.rar", "A.part5.rar"]).sets[0]).toMatchObject({ state: "ready", totalParts: 3 });
    expect(plan(["A.part2.rar"], ["A.part1.rar"]).sets[0]).toMatchObject({ state: "ready", totalParts: 2, entryName: "A.part1.rar" });
    expect(plan(["A.B.part1.rar", "A.B.part2.rar"], ["A_B.part5.rar"]).sets.map((set) => [set.state, set.itemIds])).toEqual([["ready", ["A.B.part1.rar", "A.B.part2.rar"]]]);
    expect(plan(["A.part1.rar", "A.part3.rar"], ["A.part5.rar"]).sets[0]).toMatchObject({ state: "missing", reason: "gap", totalParts: 3 });
  });

  it("keeps sets that consist only of such files", () => {
    expect(plan([], ["A.part1.rar", "A.part3.rar"]).sets[0]).toMatchObject({ state: "missing", totalParts: 3 });
  });
});
