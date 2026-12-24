import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planArchiveSets, toArchivePlanItem } from "../src/main/archive-set-planner";
import { planRarVolumeAliases, withRarVolumeAliases } from "../src/main/archive-volume-names";
import { resolveArchiveItemsFromList } from "../src/main/download-manager";
import { collectArchiveCleanupTargets, findArchiveCandidates, type ExtractOptions } from "../src/main/extractor";
import { resolveOfflineArchiveItemsFromList } from "../src/shared/offline-archive-items";
import { resolveItemStatus } from "../src/shared/status-format";
import type { DownloadItem } from "../src/shared/types";
import { archiveNames, createArchivePackage, extractEverythingExcept, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { createManagerFixture, createTempRoot, disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());
const realExtractor = vi.hoisted((): { run?: typeof import("../src/main/extractor").extractPackageArchives } => ({}));

vi.mock("../src/main/extractor", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/main/extractor")>();
  realExtractor.run = original.extractPackageArchives;
  return { ...original, extractPackageArchives: extractorMock };
});

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
  extractorMock.mockReset().mockImplementation(extractEverythingExcept());
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await disposeFixtures();
});

const TWO_ARCHIVES = ["X.part1 (1).rar", "X.part2 (1).rar", "X.part1 (2).rar", "X.part2 (2).rar"];
const FIRST_ARCHIVE = ["X.part1 (1).rar", "X.part2 (1).rar"];
const SECOND_ARCHIVE = ["X.part1 (2).rar", "X.part2 (2).rar"];

function namedItems(names: string[]): DownloadItem[] {
  return names.map((fileName) => ({ id: fileName, fileName, targetPath: "", status: "completed" }) as DownloadItem);
}

function numberedByApp(targetName: string, fileName: string): DownloadItem {
  return { id: targetName, fileName, targetPath: path.join("downloads", targetName), status: "completed" } as DownloadItem;
}

const planOf = (names: string[]) => planArchiveSets(names.map((name) => ({ id: name, name, status: "ready" as const })));
const phaseReason = (fixture: ArchivePackage, id: string) => {
  const { phase, reason } = resolveItemStatus(fixture.item(id));
  return reason ? `${phase}/${reason}` : phase;
};
const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));

function folder(directory: string): string[] {
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => !name.startsWith(".")).sort() : [];
}

async function candidateNames(names: string[]): Promise<string[]> {
  const root = createTempRoot();
  for (const name of names) fs.writeFileSync(path.join(root, name), "data");
  return (await findArchiveCandidates(root)).map((candidate) => path.basename(candidate)).sort();
}

describe("volumes with different numbers", () => {
  it("form their own archives", () => {
    const { sets } = planOf(TWO_ARCHIVES);
    expect(sets.map((set) => [set.state, set.entryName, set.itemIds])).toEqual([
      ["ready", "X.part1 (1).rar", FIRST_ARCHIVE],
      ["ready", "X.part1 (2).rar", SECOND_ARCHIVE]
    ]);
    expect(new Set(sets.map((set) => set.key)).size).toBe(2);
    expect(planOf(["Data.zip (1).001", "Data.zip (2).001", "Data.7z (1).001", "Data.7z (3).001", "Data.7z (3).002"]).sets.map((set) => set.itemIds))
      .toEqual([["Data.zip (1).001"], ["Data.zip (2).001"], ["Data.7z (1).001"], ["Data.7z (3).001", "Data.7z (3).002"]]);
  });

  it("have unique keys for any amount of archives", () => {
    const { sets } = planOf([1, 2, 3, 4].flatMap((number) => [`X.part1 (${number}).rar`, `X.part2 (${number}).rar`]));
    expect(new Set(sets.map((set) => set.key)).size).toBe(4);
  });

  it("are all offered to the extractor", async () => {
    expect(await candidateNames(TWO_ARCHIVES)).toEqual(["X.part1 (1).rar", "X.part1 (2).rar"]);
    expect(await candidateNames(["Data.zip (1).001", "Data.zip (2).001"])).toEqual(["Data.zip (1).001", "Data.zip (2).001"]);
    expect(await candidateNames(["X.part1.rar", ...TWO_ARCHIVES])).toEqual(["X.part1.rar"]);
  });

  it.each([["X.part1 (1).rar", FIRST_ARCHIVE], ["X.part2 (1).rar", FIRST_ARCHIVE], ["X.part1 (2).rar", SECOND_ARCHIVE]])("belong only to their own links: %s", (archiveName, expected) => {
    expect(resolveArchiveItemsFromList(archiveName, namedItems(TWO_ARCHIVES)).map((item) => item.id)).toEqual(expected);
    expect(resolveOfflineArchiveItemsFromList(archiveName, namedItems(TWO_ARCHIVES)).map((item) => item.id)).toEqual(expected);
  });

  it("are deleted only with their own archive", () => {
    const targets = collectArchiveCleanupTargets(path.join("dir", "X.part1 (1).rar"), [...TWO_ARCHIVES, "X.part1.rar"]).map((target) => path.basename(target)).sort();
    expect(targets).toEqual(FIRST_ARCHIVE);
  });

  it("fill an empty place of the set but never share one", () => {
    expect(planOf(["A.part1 (1).rar", "A.part2.rar"]).sets.map((set) => [set.state, set.itemIds])).toEqual([["ready", ["A.part1 (1).rar", "A.part2.rar"]]]);
    expect(planOf(["A.part1 (1).rar", "A.part2 (2).rar", "A.part3.rar"]).sets.map((set) => [set.state, set.totalParts])).toEqual([["ready", 3]]);
  });

  it("stay one archive when the app itself had to number the copies of a link", () => {
    const items = [numberedByApp("A.part1 (1).rar", "A.part1.rar"), numberedByApp("A.part1 (2).rar", "A.part1.rar"), numberedByApp("A.part2.rar", "A.part2.rar")];
    const { sets } = planArchiveSets(items.map(toArchivePlanItem));
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ state: "ready", entryName: "A.part1 (1).rar", unreadIds: ["A.part1 (2).rar"], readyParts: 2, totalParts: 2 });
  });
});

describe("the volumes that the extraction reads", () => {
  it("are the unnumbered ones, or the ones with the number of the first volume", () => {
    expect(planOf(["A.part1.rar", "A.part2.rar", "A.part1 (1).rar", "A.part2 (1).rar"]).sets[0]).toMatchObject({ entryName: "A.part1.rar", unreadIds: ["A.part1 (1).rar", "A.part2 (1).rar"] });
    expect(planOf(["A.part1 (1).rar", "A.part1.rar", "A.part2 (1).rar"]).sets[0]).toMatchObject({ entryName: "A.part1.rar", unreadIds: ["A.part1 (1).rar"] });
    expect(planOf(["A.part1.rar", "A.part2.rar"]).sets[0].unreadIds).toEqual([]);
  });

  it("are linked under one name when their numbers differ", async () => {
    expect(planRarVolumeAliases("A.part1.rar", ["A.part1.rar", "A.part2 (1).rar", "A.part3.rar"])).toEqual([
      { sourceName: "A.part1.rar", aliasName: "A.part1.rar" },
      { sourceName: "A.part2 (1).rar", aliasName: "A.part2.rar" },
      { sourceName: "A.part3.rar", aliasName: "A.part3.rar" }
    ]);
    expect(planRarVolumeAliases("A.part1 (1).rar", ["A.part1 (1).rar", "A.part2.rar"])).toEqual([
      { sourceName: "A.part1 (1).rar", aliasName: "A.part1 (1).rar" },
      { sourceName: "A.part2.rar", aliasName: "A.part2 (1).rar" }
    ]);
    expect(planRarVolumeAliases("A.part1.rar", ["A.part1.rar", "A.part2.rar", "A.part1 (1).rar", "A.part2 (1).rar"])).toEqual([]);
    expect(planRarVolumeAliases("X.part1 (2).rar", TWO_ARCHIVES)).toEqual([]);

    const root = createTempRoot();
    for (const name of ["A.part1 (1).rar", "A.part2.rar"]) fs.writeFileSync(path.join(root, name), name);
    await withRarVolumeAliases(path.join(root, "A.part1 (1).rar"), async (readablePath) => {
      expect(fs.readFileSync(path.join(path.dirname(readablePath), "A.part2 (1).rar"), "utf8")).toBe("A.part2.rar");
    });
  });
});

describe("a package with the same files from two hosters", () => {
  const MIRRORED: ArchiveRow[] = [["A.part1.rar"], ["A.part2.rar"], ["A.part1 (1).rar", "completed", { fileName: "A.part1.rar" }], ["A.part2 (1).rar", "completed", { fileName: "A.part2.rar" }]];

  it.each<[string, ArchiveRow[]]>([["at the end", []], ["while other links are open", [["B.part1.rar", "queued"]]]])("deletes only the files that were read (%s)", async (_name, openRows) => {
    const fixture = createArchivePackage([...MIRRORED, ...openRows], { cleanupMode: "delete" });
    fixture.file("extract/show/Film.mkv");

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    await fixture.internal.cleanupQueue;

    expect(extractedArchives()).toEqual(["a.part1.rar"]);
    expect(phaseReason(fixture, "A.part1.rar")).toBe("extracted");
    expect(phaseReason(fixture, "A.part2.rar")).toBe("extracted");
    expect(phaseReason(fixture, "A.part1 (1).rar")).toBe("extracted/assumed");
    expect(phaseReason(fixture, "A.part2 (1).rar")).toBe("extracted/assumed");
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual(["A.part1 (1).rar", "A.part2 (1).rar"]);
  });

  it("does not delete the unread files after an error of the archive", async () => {
    extractorMock.mockImplementation(extractEverythingExcept(["a.part1.rar"]));
    const fixture = createArchivePackage(MIRRORED, { failedExtractionCleanupMinutes: 10 });

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(fixture.phases()["A.part1.rar"]).toBe("extract_error");
    await fixture.manager.cleanupFailedExtractionArchives(Date.now() + 11 * 60_000);
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual(expect.arrayContaining(["A.part1 (1).rar", "A.part2 (1).rar"]));
  });

  it("does not call a copy incomplete that arrives after the archive was extracted and deleted", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"], ["A.part2 (1).rar", "completed", { fileName: "A.part2.rar" }]], { cleanupMode: "none", failedExtractionCleanupMinutes: 10 });
    for (const id of ["A.part1.rar", "A.part2.rar"]) {
      Object.assign(fixture.item(id), { statusInfo: { phase: "extracted" }, fullStatus: "Entpackt - Done (1s)" });
      fs.rmSync(fixture.item(id).targetPath);
    }

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(phaseReason(fixture, "A.part2 (1).rar")).toBe("extracted/assumed");
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual(["A.part2 (1).rar"]);
  });
});

describe("a second link with the name of an archive that was already extracted and deleted", () => {
  const EXTRACTED = { statusInfo: { phase: "extracted" as const }, fullStatus: "Entpackt - Done (1s)" };

  function createSecondDownload(volumes: string[], loadedAgain: string[]): ArchivePackage {
    const fixture = createArchivePackage([
      ...volumes.map((name): ArchiveRow => [name]),
      ...loadedAgain.map((name): ArchiveRow => [`second ${name}`, "completed", { fileName: name }])
    ]);
    for (const name of volumes) {
      Object.assign(fixture.item(name), EXTRACTED);
      fs.rmSync(fixture.item(name).targetPath);
    }
    for (const name of loadedAgain) {
      const target = path.join(fixture.outputDir, "show", name);
      fs.renameSync(fixture.item(`second ${name}`).targetPath, target);
      fixture.item(`second ${name}`).targetPath = target;
    }
    return fixture;
  }

  it.each([[["Pack.zip"]], [["A.part1.rar", "A.part2.rar"]]])("is extracted as well: %j", async (names) => {
    const fixture = createSecondDownload(names, names);
    for (const name of names) fixture.internal.noteItemDownloadCompleted(fixture.item(`second ${name}`), fixture.pkg("show"));

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(extractedArchives()).toEqual([names[0].toLowerCase()]);
    for (const name of names) expect(phaseReason(fixture, `second ${name}`)).toBe("extracted");
  });

  it("is not called incomplete when it only repeats one volume", async () => {
    const fixture = createSecondDownload(["A.part1.rar", "A.part2.rar"], ["A.part2.rar"]);

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();

    expect(phaseReason(fixture, "second A.part2.rar")).toBe("extracted/assumed");
  });
});

describe("two archives whose volumes have different numbers", () => {
  it.each<[string, ArchiveRow[]]>([["at the end", []], ["while other links are open", [["B.part1.rar", "queued"]]]])("are both extracted and deleted (%s)", async (_name, openRows) => {
    const fixture = createArchivePackage([...TWO_ARCHIVES.map((name): ArchiveRow => [name]), ...openRows], { cleanupMode: "delete" });
    fixture.file("extract/show/Film.mkv");

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    await fixture.internal.cleanupQueue;

    expect(extractedArchives()).toEqual(["x.part1 (1).rar", "x.part1 (2).rar"]);
    for (const name of TWO_ARCHIVES) expect(phaseReason(fixture, name)).toBe("extracted");
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual([]);
  });

  it("keeps the one that failed", async () => {
    extractorMock.mockImplementation(extractEverythingExcept(["x.part1 (2).rar"]));
    const fixture = createArchivePackage([...TWO_ARCHIVES.map((name): ArchiveRow => [name]), ["B.part1.rar", "queued"]], { cleanupMode: "delete" });
    fixture.file("extract/show/Film.mkv");

    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    await fixture.internal.cleanupQueue;

    expect(folder(path.join(fixture.outputDir, "show"))).toEqual(SECOND_ARCHIVE);
  });
});

describe("archives with a year in brackets", () => {
  function zipWith(fileName: string): Buffer {
    const zip = new AdmZip();
    zip.addFile(fileName, Buffer.alloc(4_000, fileName));
    return zip.toBuffer();
  }

  it("are both extracted from the real files while another archive still loads", async () => {
    extractorMock.mockImplementation((options: ExtractOptions) => realExtractor.run!(options));
    const names = ["Dune (1984).zip", "Dune (2021).zip"];
    const loadedAt = Date.now() - 60_000;
    const fixture = createManagerFixture({
      settings: { autoExtract: false, cleanupMode: "delete" },
      files: { "downloads/show/Dune (1984).zip": zipWith("1984.txt"), "downloads/show/Dune (2021).zip": zipWith("2021.txt") },
      packages: [{
        id: "show",
        status: "downloading",
        items: [
          ...names.map((fileName) => ({ id: fileName, fileName, status: "completed" as const, completedAt: loadedAt, fullStatus: "Fertig (1 B)" })),
          { id: "open", fileName: "Other.part1.rar", status: "queued" }
        ]
      }]
    });
    for (const name of names) fs.utimesSync(fixture.item(name).targetPath, loadedAt / 1000, loadedAt / 1000);
    Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true });

    await fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => fixture.internal.packagePostProcessTasks.size === 0 && fixture.internal.packageHybridPostProcessTasks.size === 0, 15_000);
    await fixture.internal.cleanupQueue;

    expect(folder(path.join(fixture.extractDir, "show"))).toEqual(["1984.txt", "2021.txt"]);
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual([]);
  }, 30_000);

  it.each([
    ["Dune (1984).rar", ["Dune (2021).rar"]],
    ["Doku (1).rar", ["Doku (2).rar"]],
    ["X.part1 (1).rar", ["X.part1 (2).rar", "X.part2 (2).rar"]]
  ])("are not skipped when another one is offline: %s", (offlineName, otherNames) => {
    const fixture = createManagerFixture({ packages: [{ id: "show", items: [offlineName, ...otherNames].map((fileName) => ({ id: fileName, fileName })) }] });
    fixture.internal.settings.offlineSkipScope = "archive";

    fixture.internal.markItemOfflineAndSkipRelated(fixture.pkg("show"), fixture.item(offlineName), "offline", "hoster");

    for (const name of otherNames) expect(fixture.item(name).status).toBe("queued");
  });
});
