import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { createArchivePackage, finishArchive, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures } from "./support/manager-fixture";

const { counts, extractorMock } = vi.hoisted(() => ({
  counts: { plans: 0, groupings: 0, lookupsInTurn: 0, mostLookupsInTurn: 0 },
  extractorMock: vi.fn()
}));

vi.mock("../src/main/archive-set-planner", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/main/archive-set-planner")>();
  return {
    ...original,
    planArchiveSets: (...args: Parameters<typeof original.planArchiveSets>) => { counts.plans += 1; return original.planArchiveSets(...args); },
    createArchiveVolumeFinder: (...args: Parameters<typeof original.createArchiveVolumeFinder>) => { counts.groupings += 1; return original.createArchiveVolumeFinder(...args); }
  };
});

vi.mock("../src/main/archive-item-index", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/main/archive-item-index")>();
  const countLookup = (): void => {
    counts.lookupsInTurn += 1;
    counts.mostLookupsInTurn = Math.max(counts.mostLookupsInTurn, counts.lookupsInTurn);
  };
  return {
    ...original,
    findArchiveItems: (...args: Parameters<typeof original.findArchiveItems>) => { countLookup(); return original.findArchiveItems(...args); }
  };
});

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

const SETS = 600;
let watching = false;

function watchTurns(): void {
  watching = true;
  const nextTurn = (): void => {
    counts.lookupsInTurn = 0;
    if (watching) setImmediate(nextTurn);
  };
  setImmediate(nextTurn);
}

beforeEach(() => {
  extractorMock.mockReset().mockImplementation(async (options: ExtractOptions) => {
    const archives = [...options.onlyArchives ?? []];
    for (const [position, archive] of archives.entries()) {
      options.onLog?.("INFO", `Entpacken gestartet: ${archive}`);
      finishArchive(options, archive, true, position + 1, archives.length);
      if (position % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return { extracted: archives.length, failed: 0, lastError: "" };
  });
});

afterEach(async () => {
  watching = false;
  await disposeFixtures();
});

function createLargePackage(extra: ArchiveRow[] = []): ArchivePackage {
  const rows = Array.from({ length: SETS }, (_, set): ArchiveRow[] => [[`S${set}.part1.rar`], [`S${set}.part2.rar`]]).flat();
  const fixture = createArchivePackage([...rows, ...extra], { cleanupMode: "none" });
  Object.assign(counts, { plans: 0, groupings: 0, lookupsInTurn: 0, mostLookupsInTurn: 0 });
  return fixture;
}

describe(`a package with ${SETS} archives`, () => {
  it.each<[string, ArchiveRow[]]>([
    ["at the end of the package", []],
    ["while a link is still open", [["Z.part1.rar", "queued"]]]
  ])("is planned a few times per round and not once per archive %s", async (_name, extra) => {
    const fixture = createLargePackage(extra);

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(fixture.phases()["S599.part2.rar"]).toBe("extracted");
    expect(counts.plans).toBeLessThanOrEqual(6);
    expect(counts.groupings).toBeLessThanOrEqual(8);
  }, 60_000);

  it.each<[string, (fixture: ArchivePackage) => Promise<unknown>]>([
    ["the search for archives", (fixture) => fixture.internal.findFullExtractArchiveSet(fixture.pkg("show"), Object.values(fixture.session.items))],
    ["the search for files to delete", (fixture) => fixture.internal.collectExtractedArchiveSetTargets(fixture.pkg("show"))]
  ])("leaves room for other work during %s", async (name, run) => {
    const fixture = createLargePackage();
    if (name.endsWith("delete")) {
      for (const item of Object.values(fixture.session.items)) Object.assign(item, { statusInfo: { phase: "extracted" }, fullStatus: "Entpackt" });
    }
    watchTurns();

    const found = await run(fixture) as Set<string>;

    expect(found.size).toBeGreaterThanOrEqual(SETS);
    expect(counts.mostLookupsInTurn).toBeLessThanOrEqual(60);
  }, 60_000);

  it("is planned again after every change that matters", () => {
    const fixture = createLargePackage();
    const plan = () => fixture.internal.planPackageArchives(fixture.pkg("show"));
    const first = plan();
    expect(plan()).toBe(first);

    fixture.item("S0.part2.rar").status = "queued";
    expect(plan().setByItemId.get("S0.part1.rar")).toMatchObject({ state: "waiting" });
    fixture.item("S0.part2.rar").status = "failed";
    expect(plan().setByItemId.get("S0.part1.rar")).toMatchObject({ state: "missing" });
    fixture.item("S0.part2.rar").status = "completed";
    fixture.item("S0.part2.rar").targetPath = "";
    fixture.item("S0.part2.rar").fileName = "S0.part3.rar";
    expect(plan().setByItemId.get("S0.part1.rar")).toMatchObject({ reason: "gap" });
  });
});
