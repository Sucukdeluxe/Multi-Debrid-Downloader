import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { ExtractionRunSlots, runningExtractorCount } from "../src/main/extraction-slots";
import { extractPackageArchives, type ExtractOptions } from "../src/main/extractor";
import { getActiveDiskExtractionCount } from "../src/main/processing-budget";
import { fakeRar, rarBytes, resetFakeRar } from "./support/fake-rar-tool";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

const roots: string[] = [];
const originalBackend = process.env.RD_EXTRACT_BACKEND;

beforeEach(() => {
  resetFakeRar();
  process.env.RD_EXTRACT_BACKEND = "legacy";
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalBackend === undefined) delete process.env.RD_EXTRACT_BACKEND;
  else process.env.RD_EXTRACT_BACKEND = originalBackend;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  expect({ slots: extractionLimiter.snapshot().active, waiting: extractionLimiter.snapshot().waiting, tools: runningExtractorCount(), disk: getActiveDiskExtractionCount() })
    .toEqual({ slots: 0, waiting: 0, tools: 0, disk: 0 });
});

function createPackage(archives: string[]): { packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-slots-"));
  roots.push(root);
  const packageDir = path.join(root, "pkg");
  fs.mkdirSync(packageDir);
  for (const name of archives) fs.writeFileSync(path.join(packageDir, name), rarBytes({ content: name }));
  return { packageDir, targetDir: path.join(root, "out") };
}

function nestedPackage(prefix: string): { packageDir: string; targetDir: string } {
  fakeRar.archives.set(`${prefix}-outer.rar`, { files: { [`${prefix}-middle.rar`]: rarBytes({ content: `${prefix}-middle` }) } });
  fakeRar.archives.set(`${prefix}-middle.rar`, { files: { [`${prefix}-inner.rar`]: rarBytes({ content: `${prefix}-inner` }) } });
  fakeRar.archives.set(`${prefix}-inner.rar`, { files: { [`${prefix}.mkv`]: `film ${prefix}` } });
  return createPackage([`${prefix}-outer.rar`]);
}

const extract = (dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}) => extractPackageArchives({
  ...dirs, cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 1, ...options
});

describe("extraction slots with a limit of one", () => {
  it("unpacks archives inside archives inside an archive", async () => {
    const dirs = nestedPackage("a");
    expect(await extract(dirs)).toMatchObject({ extracted: 3, failed: 0 });
    expect(fakeRar.started).toEqual(["a-outer.rar", "a-middle.rar", "a-inner.rar"]);
    expect(fakeRar.mostAtOnce).toBe(1);
    expect(fs.readFileSync(path.join(dirs.targetDir, "a.mkv"), "utf8")).toBe("film a");
  }, 15_000);

  it("finishes two packages with nested archives at the same time", async () => {
    const packages = [nestedPackage("a"), nestedPackage("b")];
    const results = await Promise.all(packages.map(dirs => extract(dirs, { cleanupMode: "delete" })));
    expect(results).toEqual([expect.objectContaining({ extracted: 3, failed: 0 }), expect.objectContaining({ extracted: 3, failed: 0 })]);
    expect(fakeRar.mostAtOnce).toBe(1);
    expect(packages.map(dirs => fs.readdirSync(dirs.targetDir).filter(name => !name.startsWith(".")))).toEqual([["a.mkv"], ["b.mkv"]]);
  }, 15_000);

  it("lets a waiting package start between an archive and the archives inside it", async () => {
    const first = nestedPackage("a");
    fakeRar.archives.set("b.rar", {});
    const second = createPackage(["b.rar"]);
    let secondRun: Promise<unknown> | undefined;
    fakeRar.onStart = archive => {
      if (archive === "a-outer.rar") secondRun = extract(second);
    };
    await extract(first);
    await secondRun;
    expect(fakeRar.started.slice(0, 2)).toEqual(["a-outer.rar", "b.rar"]);
  }, 15_000);

  it("keeps the slot until the source volumes are removed", async () => {
    const dirs = nestedPackage("a");
    const slotsHeld: number[] = [];
    await extract(dirs, {
      cleanupMode: "delete",
      onOuterArchiveExtracted: async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        slotsHeld.push(extractionLimiter.snapshot().active);
      },
      onNestedArchiveExtracted: async () => { slotsHeld.push(extractionLimiter.snapshot().active); }
    });
    expect(slotsHeld).toEqual([1, 0]);
  }, 15_000);

  it("takes slots for leftovers at the start and when only nested archives are drained", async () => {
    const dirs = createPackage([]);
    fs.mkdirSync(dirs.targetDir);
    fs.writeFileSync(path.join(dirs.targetDir, "left.rar"), rarBytes());
    fakeRar.archives.set("left.rar", {});
    const slotsHeld: number[] = [];
    fakeRar.onStart = () => slotsHeld.push(extractionLimiter.snapshot().active);
    expect(await extract(dirs, { drainNestedOnly: true })).toMatchObject({ extracted: 1, failed: 0 });
    expect(slotsHeld).toEqual([1]);
  }, 15_000);
});

describe("balance after errors", () => {
  it("returns everything after a damaged nested archive", async () => {
    const dirs = nestedPackage("a");
    fakeRar.archives.set("a-middle.rar", { exitCode: 3, output: "a-middle.rar: checksum error in film.mkv\nTotal errors: 1" });
    expect(await extract(dirs)).toMatchObject({ extracted: 1, failed: 1, nestedFailedNames: ["a-middle.rar"] });
    expect(extractionLimiter.snapshot().active).toBe(0);
  }, 30_000);

  it("returns everything when a callback after unpacking throws", async () => {
    const dirs = nestedPackage("a");
    await extract(dirs, {
      onOuterArchiveExtracted: async () => { throw new Error("kaputt"); },
      onNestedArchiveExtracted: async () => { throw new Error("kaputt"); }
    });
    expect(runningExtractorCount()).toBe(0);
  }, 15_000);

  it("returns everything after an abort while tools run and others wait", async () => {
    const names = ["a.rar", "b.rar", "c.rar"];
    for (const name of names) fakeRar.archives.set(name, { gate: new Promise(() => undefined) });
    const dirs = createPackage(names);
    const controller = new AbortController();
    fakeRar.onStart = () => controller.abort();
    await expect(extract(dirs, { signal: controller.signal, maxParallel: 3 })).rejects.toThrow("aborted:extract");
    await vi.waitFor(() => expect(extractionLimiter.snapshot().active).toBe(0), { timeout: 8_000 });
  }, 15_000);
});

describe("counting of running tools and disk work", () => {
  it("counts a tool only until its files wait to be published", async () => {
    const run = new ExtractionRunSlots();
    const slot = run.createSlot();
    await slot.acquire();
    await slot.acquire();
    expect([runningExtractorCount(), extractionLimiter.snapshot().active]).toEqual([1, 1]);
    slot.toolFinished();
    expect([runningExtractorCount(), extractionLimiter.snapshot().active]).toEqual([0, 1]);
    slot.release();
    slot.release();
    expect([runningExtractorCount(), extractionLimiter.snapshot().active]).toEqual([0, 0]);
    run.close();
  });

  it("stays busy between two archives of a run and ends with the run", async () => {
    const run = new ExtractionRunSlots();
    const first = run.createSlot();
    await first.acquire();
    first.release();
    expect(getActiveDiskExtractionCount()).toBe(1);
    const second = run.createSlot();
    await second.acquire();
    expect(getActiveDiskExtractionCount()).toBe(1);
    second.release();
    run.close();
    expect(getActiveDiskExtractionCount()).toBe(0);
  });
});

describe("search for archives inside the target", () => {
  const countScans = async (action: () => Promise<unknown>, targetDir: string): Promise<number> => {
    const readdir = vi.spyOn(fs.promises, "readdir");
    await action();
    return readdir.mock.calls.filter(([dir, options]) => path.resolve(String(dir)) === path.resolve(targetDir) && (options as any)?.withFileTypes).length;
  };

  it("does not search after archives that contained none", async () => {
    const few = ["a.rar"];
    const many = Array.from({ length: 6 }, (_, index) => `b${index}.rar`);
    for (const name of [...few, ...many]) fakeRar.archives.set(name, {});
    const [fewDirs, manyDirs] = [createPackage(few), createPackage(many)];
    const fewScans = await countScans(() => extract(fewDirs), fewDirs.targetDir);
    vi.restoreAllMocks();
    const manyScans = await countScans(() => extract(manyDirs), manyDirs.targetDir);
    expect(manyScans).toBe(fewScans);
  }, 15_000);

  it("still finds an old leftover and an archive that arrived during the run", async () => {
    const dirs = createPackage(["a.rar"]);
    fs.mkdirSync(dirs.targetDir);
    fs.writeFileSync(path.join(dirs.targetDir, "old.rar"), rarBytes());
    fakeRar.archives.set("old.rar", {});
    fakeRar.archives.set("late.rar", {});
    fakeRar.archives.set("a.rar", {});
    fakeRar.onStart = archive => {
      if (archive === "a.rar") fs.writeFileSync(path.join(dirs.targetDir, "late.rar"), rarBytes());
    };
    expect(await extract(dirs)).toMatchObject({ extracted: 3, failed: 0 });
    expect(fakeRar.started).toEqual(["old.rar", "a.rar", "late.rar"]);
  }, 15_000);

  it("unpacks a damaged nested archive only once while nothing about it changed", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    fakeRar.archives.set("a.rar", { files: { "damaged.rar": rarBytes() } });
    fakeRar.archives.set("b.rar", { files: { "good.rar": rarBytes() } });
    fakeRar.archives.set("damaged.rar", { exitCode: 3, output: "damaged.rar: checksum error in film.mkv\nTotal errors: 1" });
    fakeRar.archives.set("good.rar", {});
    expect(await extract(dirs)).toMatchObject({ extracted: 3, failed: 1 });
    const attempts = fakeRar.started.filter(name => name === "damaged.rar").length;
    fakeRar.started = [];
    const alone = createPackage(["a.rar"]);
    await extract(alone);
    expect(attempts).toBe(fakeRar.started.filter(name => name === "damaged.rar").length);
  }, 30_000);

  it("takes back the failure of a nested set that became complete later", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    fakeRar.archives.set("a.rar", { files: { "set.part1.rar": rarBytes({ content: "eins" }) } });
    fakeRar.archives.set("b.rar", { files: { "set.part2.rar": rarBytes({ content: "zwei" }) } });
    fakeRar.archives.set("set.part1.rar", { exitCode: 6, output: "Cannot find volume set.part2.rar" });
    fakeRar.onStart = archive => {
      if (archive === "b.rar") fakeRar.archives.set("set.part1.rar", {});
    };
    expect(await extract(dirs)).toMatchObject({ extracted: 3, failed: 0 });
    expect(fs.existsSync(path.join(dirs.targetDir, "set.part1.mkv"))).toBe(true);
  }, 30_000);
});

describe("package limit and global limit", () => {
  it("does not lower the global limit when one package has too little space for parallel work", async () => {
    const names = ["a.rar", "b.rar", "c.rar"];
    const dirs = createPackage(names);
    for (const name of names) {
      fs.truncateSync(path.join(dirs.packageDir, name), 1_000_000);
      fakeRar.archives.set(name, {});
    }
    vi.spyOn(fs.promises, "statfs").mockResolvedValue({ type: 0, bsize: 1, blocks: 9e9, bfree: 1_500_000, bavail: 1_500_000, files: 1, ffree: 1 } as fs.StatsFs);
    const limits: number[] = [];
    fakeRar.onStart = () => limits.push(extractionLimiter.snapshot().limit);
    expect(await extract(dirs, { maxParallel: 3, cleanupMode: "delete" })).toMatchObject({ extracted: 3 });
    expect(fakeRar.mostAtOnce).toBe(1);
    expect(limits).toEqual([3, 3, 3]);
  }, 15_000);
});
