import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { archiveNames, createArchivePackage, extractEverythingExcept, OPAQUE, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";

const { planCounter, extractorMock, linkCheckMock } = vi.hoisted(() => ({ planCounter: vi.fn(), extractorMock: vi.fn(), linkCheckMock: vi.fn() }));

vi.mock("../src/main/archive-set-planner", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/main/archive-set-planner")>();
  return { ...original, planArchiveSets: (...args: Parameters<typeof original.planArchiveSets>) => { planCounter(); return original.planArchiveSets(...args); } };
});

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

vi.mock("../src/main/debrid", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/debrid")>(),
  checkOneFichierLinks: linkCheckMock
}));

beforeEach(() => {
  extractorMock.mockReset().mockImplementation(extractEverythingExcept());
  linkCheckMock.mockReset();
});

afterEach(async () => {
  await disposeFixtures();
});

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const OFFLINE = { online: false, fileName: "", fileSizeBytes: null };

function createLargePackage(sets: number): { fixture: ArchivePackage; open: string[] } {
  const rows = Array.from({ length: sets }, (_, set): ArchiveRow[] => [[`S${set}.part1.rar`], [`S${set}.part2.rar`, "queued"], [`S${set}.part3.rar`, "queued"]]).flat();
  const fixture = createArchivePackage(rows);
  const open = rows.filter(([, status]) => status === "queued").map(([name]) => name);
  for (const name of open) fixture.item(name).url = `https://1fichier.com/?${name.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  fixture.internal.updatePackageReadiness(fixture.pkg("show"));
  return { fixture, open };
}

describe("many results of a link check in one moment", () => {
  it.each<[string, (fixture: ArchivePackage, name: string) => void]>([
    ["1Fichier", (fixture, name) => fixture.internal.applyOneFichierCheckResult(fixture.item(name), OFFLINE)],
    ["DDownload", (fixture, name) => fixture.internal.applyDdownloadCheckResult(fixture.item(name), OFFLINE)],
    ["Rapidgator", (fixture, name) => fixture.internal.applyRapidgatorCheckResult(fixture.item(name), OFFLINE)],
    ["a repeated check", (fixture, name) => fixture.internal.markItemOfflineAndSkipRelated(fixture.pkg("show"), fixture.item(name), "Datei nicht gefunden", "hoster", "background")]
  ])("plan the package once (%s)", async (_name, apply) => {
    const { fixture, open } = createLargePackage(100);
    const offline = open.filter((name) => name.includes("part2"));
    planCounter.mockClear();

    for (const name of offline) apply(fixture, name);
    await tick();

    expect(planCounter).toHaveBeenCalledTimes(1);
    expect(fixture.item("S0.part1.rar").fullStatus).toBe("Archivteil fehlt");
    expect(fixture.pkg("show").status).toBe(fixture.item("S0.part3.rar").status === "queued" ? "queued" : "failed");
  });

  it("plan the package a fixed number of times when finished files lie between the dead links", async () => {
    const { fixture, open } = createLargePackage(40);
    const finished = Array.from({ length: 40 }, (_, set) => `S${set}.part1.rar`);
    for (const name of finished) fixture.item(name).url = `https://1fichier.com/?${name.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
    linkCheckMock.mockImplementation(async (urls: string[]) => new Map(urls.map((url) => [url, url.includes("part2")
      ? OFFLINE
      : { online: true, fileName: "", fileSizeBytes: null }])));
    const order = finished.flatMap((name, set) => [name, open[set * 2]]);
    planCounter.mockClear();

    await fixture.internal.checkOneFichierItems(order);
    await tick();

    expect(open.filter((name) => fixture.item(name).status === "failed")).toHaveLength(40);
    expect(planCounter).toHaveBeenCalledTimes(1);
  });

  it("still start the archives that became complete by them", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"], [OPAQUE, "queued"], ["B.part1.rar", "queued"]]);

    fixture.internal.applyOneFichierCheckResult(fixture.item(OPAQUE), OFFLINE);
    fixture.internal.applyOneFichierCheckResult(fixture.item("B.part1.rar"), OFFLINE);

    await waitUntil(() => fixture.pkg("show").status === "failed" && fixture.phases()["A.part1.rar"] === "extracted");
    await fixture.settled();
    expect(extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions))).toEqual(["a.part1.rar"]);
  });
});
