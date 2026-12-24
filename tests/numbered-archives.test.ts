import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveArchiveItemsFromList } from "../src/main/download-manager";
import { findArchiveCandidates } from "../src/main/extractor";
import { resolveOfflineArchiveItemsFromList } from "../src/shared/offline-archive-items";
import type { DownloadItem } from "../src/shared/types";
import { createManagerFixture, createTempRoot, disposeFixtures, waitUntil, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
});

afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  await disposeFixtures();
});

function zipWith(fileName: string): Buffer {
  const zip = new AdmZip();
  zip.addFile(fileName, Buffer.alloc(4_000, fileName));
  return zip.toBuffer();
}

function namedItems(names: string[]): DownloadItem[] {
  return names.map((fileName) => ({ id: fileName, fileName, targetPath: "" }) as DownloadItem);
}

async function candidateNames(names: string[]): Promise<string[]> {
  const root = createTempRoot();
  for (const name of names) fs.writeFileSync(path.join(root, name), "data");
  return (await findArchiveCandidates(root)).map((candidate) => path.basename(candidate)).sort();
}

describe("archives whose names differ only in their number", () => {
  it.each([
    [["Pack (1).zip", "Pack (2).zip", "Pack (3).zip"]],
    [["Pack (1).rar", "Pack (2).rar"]],
    [["Pack (1).7z", "Pack (2).7z"]],
    [["Pack.zip", "Pack (1).zip"]]
  ])("are all extracted: %j", async (names) => {
    expect(await candidateNames(names)).toEqual([...names].sort());
  });

  it("start with their own first volume", async () => {
    expect(await candidateNames(["Pack (1).rar", "Pack (1).r00", "Pack (2).rar", "Pack (2).r00"])).toEqual(["Pack (1).rar", "Pack (2).rar"]);
    expect(await candidateNames(["Pack (1).001", "Pack (1).002", "Pack (2).001", "Pack (2).002"])).toEqual(["Pack (1).001", "Pack (2).001"]);
  });

  it.each([
    ["Pack (1).zip", ["Pack (1).zip"]],
    ["Pack (2).rar", ["Pack (2).rar", "Pack (2).r00"]],
    ["Pack (2).001", ["Pack (2).001", "Pack (2).002"]]
  ])("belong only to their own links: %s", (archiveName, expected) => {
    const items = namedItems(["Pack (1).zip", "Pack (2).zip", "Pack (1).rar", "Pack (1).r00", "Pack (2).rar", "Pack (2).r00", "Pack (1).001", "Pack (1).002", "Pack (2).001", "Pack (2).002"]);

    expect(resolveArchiveItemsFromList(archiveName, items).map((item) => item.id)).toEqual(expected);
    expect(resolveOfflineArchiveItemsFromList(archiveName, items).map((item) => item.id)).toEqual(expected);
  });

  it("keep volumes together that the app had to number", async () => {
    const names = ["Show.part1.rar", "Show.part2 (1).rar", "Show.part3.rar"];
    expect(resolveArchiveItemsFromList("Show.part1.rar", namedItems(names)).map((item) => item.id)).toEqual(names);
    expect(resolveOfflineArchiveItemsFromList("Show.part2 (1).rar", namedItems(names)).map((item) => item.id)).toEqual(names);
    expect(await candidateNames(["Show.7z (1).001", "Show.7z.001", "Show.7z.002"])).toEqual(["Show.7z.001"]);
  });
});

describe("a package of numbered archives", () => {
  function createFixture(files: Record<string, Buffer>, settings: Record<string, unknown> = {}, extraItems: ItemSpec[] = []): ManagerFixture {
    const loadedAt = Date.now() - 60_000;
    const fixture = createManagerFixture({
      settings: { autoExtract: false, hybridExtract: false, cleanupMode: "delete", ...settings },
      files: Object.fromEntries(Object.entries(files).map(([name, content]) => [`downloads/show/${name}`, content])),
      packages: [{
        id: "show",
        status: "downloading",
        items: [...Object.keys(files).map((fileName): ItemSpec => ({ id: fileName, fileName, status: "completed", completedAt: loadedAt, fullStatus: "Fertig (1 B)" })), ...extraItems]
      }]
    });
    for (const name of Object.keys(files)) fs.utimesSync(fixture.item(name).targetPath, loadedAt / 1000, loadedAt / 1000);
    fixture.internal.settings.autoExtract = true;
    return fixture;
  }

  async function extract(fixture: ManagerFixture): Promise<void> {
    await fixture.internal.handlePackagePostProcessing("show");
    await waitUntil(() => !fixture.internal.packageDeferredPostProcessTasks.has("show") && !fixture.internal.packageHybridPostProcessTasks.has("show"), 15_000);
    await fixture.internal.cleanupQueue;
  }

  function folder(dir: string): string[] {
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith(".")).sort() : [];
  }

  it("extracts every archive before it deletes them", async () => {
    const fixture = createFixture({ "Pack (1).zip": zipWith("one.txt"), "Pack (2).zip": zipWith("two.txt"), "Pack (3).zip": zipWith("three.txt") });

    await extract(fixture);

    expect(folder(path.join(fixture.extractDir, "show"))).toEqual(["one.txt", "three.txt", "two.txt"]);
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual([]);
  }, 30_000);

  it("extracts both files of links that share one name", async () => {
    const fixture = createFixture({ "Pack.zip": zipWith("one.txt"), "Pack (1).zip": zipWith("two.txt") });
    fixture.item("Pack (1).zip").fileName = "Pack.zip";

    await extract(fixture);

    expect(folder(path.join(fixture.extractDir, "show"))).toEqual(["one.txt", "two.txt"]);
  }, 30_000);

  it("keeps a damaged archive when the others were extracted", async () => {
    const damaged = zipWith("two.txt").subarray(0, 60);
    const fixture = createFixture({ "Pack (1).zip": zipWith("one.txt"), "Pack (2).zip": Buffer.from(damaged) });
    fixture.internal.autoRecoverArchiveCrcFailure = vi.fn(async () => 0);

    await extract(fixture);

    expect(fixture.item("Pack (1).zip").statusInfo?.phase).toBe("extracted");
    expect(fixture.item("Pack (2).zip").statusInfo?.phase).toBe("extract_error");
    expect(folder(path.join(fixture.outputDir, "show"))).toEqual(["Pack (2).zip"]);
  }, 30_000);

  it("extracts a loaded archive while the next number still loads", async () => {
    const fixture = createFixture({ "Pack (1).zip": zipWith("one.txt") }, { hybridExtract: true }, [{ id: "next", fileName: "Pack (2).zip", status: "queued" }]);

    await extract(fixture);

    expect(folder(path.join(fixture.extractDir, "show"))).toEqual(["one.txt"]);
    expect(fixture.item("Pack (1).zip").statusInfo?.phase).toBe("extracted");
    expect(fixture.item("next").status).toBe("queued");
  }, 30_000);
});

describe("an offline link with a number in its name", () => {
  function createFixture(extension: string): ManagerFixture {
    return createManagerFixture({
      packages: [{ id: "show", items: [1, 2, 3].map((number) => ({ id: `n${number}`, fileName: `Movie (${number}).${extension}`, ...(number === 1 ? { status: "failed" as const, onlineStatus: "offline" as const } : {}) })) }]
    });
  }

  it.each(["zip", "mkv"])("does not remove the other numbers from the list (%s)", (extension) => {
    const fixture = createFixture(extension);

    fixture.manager.removeOfflinePackages(["show"]);

    expect(fixture.pkg("show").itemIds).toEqual(["n2", "n3"]);
  });
});
