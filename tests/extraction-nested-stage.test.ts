import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { runningExtractorCount } from "../src/main/extraction-slots";
import { extractPackageArchives, type ArchiveSource, type ExtractOptions, type ExtractProgressUpdate } from "../src/main/extractor";
import { fakeRar, rarBytes, resetFakeRar } from "./support/fake-rar-tool";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

const DAMAGED = (name: string) => ({ exitCode: 3, output: `${name}: checksum error in film.mkv\nTotal errors: 1` });
const roots: string[] = [];
const runs: Array<{ controller: AbortController; done: Promise<unknown> }> = [];
const originalBackend = process.env.RD_EXTRACT_BACKEND;

beforeEach(() => {
  resetFakeRar();
  process.env.RD_EXTRACT_BACKEND = "legacy";
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { controller, done } of runs.splice(0)) {
    controller.abort();
    await done;
  }
  if (originalBackend === undefined) delete process.env.RD_EXTRACT_BACKEND;
  else process.env.RD_EXTRACT_BACKEND = originalBackend;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  expect({ ...extractionLimiter.snapshot(), tools: runningExtractorCount() }).toMatchObject({ active: 0, waiting: 0, tools: 0 });
});

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => {};
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

function writeArchive(packageDir: string, name: string, options: { encrypted?: boolean; content?: string } = {}): string {
  const archivePath = path.join(packageDir, name);
  fs.writeFileSync(archivePath, rarBytes({ content: name, ...options }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(archivePath, old, old);
  if (!fakeRar.archives.has(name)) fakeRar.archives.set(name, {});
  return archivePath;
}

function createPackage(archives: string[], options: { encrypted?: boolean } = {}): { packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-nested-"));
  roots.push(root);
  const packageDir = path.join(root, "pkg");
  fs.mkdirSync(packageDir);
  for (const name of archives) writeArchive(packageDir, name, options);
  return { packageDir, targetDir: path.join(root, "out") };
}

function containing(inner: string, content = inner): { files: Record<string, Buffer> } {
  if (!fakeRar.archives.has(inner)) fakeRar.archives.set(inner, {});
  return { files: { [inner]: rarBytes({ content }) } };
}

function extract(dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}) {
  const controller = new AbortController();
  const updates: ExtractProgressUpdate[] = [];
  const result = extractPackageArchives({
    ...dirs, cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 2,
    signal: controller.signal, onProgress: update => updates.push(update), ...options
  });
  runs.push({ controller, done: result.catch(() => undefined) });
  const finished = (name: string): ExtractProgressUpdate | undefined => updates.find(update => update.archiveName === name && update.archiveDone);
  return { result, updates, controller, finished };
}

function freeSpace(bytes: () => number): void {
  vi.spyOn(fs.promises, "statfs").mockImplementation((async () => ({
    type: 0, bsize: 1, blocks: 9e9, bfree: bytes(), bavail: bytes(), files: 1, ffree: 1
  })) as unknown as typeof fs.promises.statfs);
}

class Offers implements ArchiveSource {
  private readonly ready: string[] = [];
  private listener = (): void => {};
  take(): string | null { return this.ready.shift() ?? null; }
  subscribe(listener: () => void): () => void {
    this.listener = listener;
    return () => { this.listener = () => {}; };
  }
  add(...archives: string[]): void {
    this.ready.push(...archives);
    this.listener();
  }
}

describe("failed nested archives", () => {
  it("belong to the archive that contained them although another one looked for them", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    fakeRar.archives.set("b.rar", containing("b-inner.rar"));
    fakeRar.archives.set("b-inner.rar", DAMAGED("b-inner.rar"));
    const { result, finished } = extract(dirs, {
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("a.rar")) await vi.waitFor(() => expect(fs.existsSync(path.join(dirs.targetDir, "b-inner.rar"))).toBe(true));
        else await vi.waitFor(() => expect(fakeRar.started).toContain("b-inner.rar"), { timeout: 8_000 });
      }
    });
    expect(await result).toMatchObject({ extracted: 3, failed: 1, nestedFailedNames: ["b-inner.rar"] });
    expect(finished("a.rar")).not.toHaveProperty("nestedFailed");
    expect(finished("b.rar")).toMatchObject({ nestedFailed: 1, nestedFailedNames: ["b-inner.rar"] });
  }, 30_000);

  it("belong to the outer archive when they were two levels deep", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    fakeRar.archives.set("b.rar", containing("b-middle.rar"));
    fakeRar.archives.set("b-middle.rar", containing("b-inner.rar"));
    fakeRar.archives.set("b-inner.rar", DAMAGED("b-inner.rar"));
    const { result, finished } = extract(dirs, {
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("a.rar")) await vi.waitFor(() => expect(fs.existsSync(path.join(dirs.targetDir, "b-middle.rar"))).toBe(true));
        else await vi.waitFor(() => expect(fakeRar.started).toContain("b-inner.rar"), { timeout: 8_000 });
      }
    });
    expect(await result).toMatchObject({ extracted: 4, failed: 1 });
    expect(finished("a.rar")).not.toHaveProperty("nestedFailed");
    expect(finished("b.rar")).toMatchObject({ nestedFailedNames: ["b-inner.rar"] });
  }, 30_000);

  it.each(["none", "trash", "delete"] as const)("are named when space for them is missing (cleanup %s)", async cleanupMode => {
    const dirs = createPackage(["a.rar"]);
    fakeRar.archives.set("a.rar", containing("inner.rar", "x".repeat(2_000_000)));
    freeSpace(() => 1_000_000);
    const { result, finished } = extract(dirs, { cleanupMode });
    expect(await result).toMatchObject({ extracted: 1, nestedFailedNames: ["inner.rar"] });
    expect(finished("a.rar")).toMatchObject({ archiveSuccess: true, nestedFailed: 1, nestedFailedNames: ["inner.rar"] });
    expect(fakeRar.started).toEqual(["a.rar"]);
    expect(fs.existsSync(path.join(dirs.targetDir, "inner.rar"))).toBe(true);
  }, 15_000);

  it("do not include one that was unpacked while moving its files failed afterwards", async () => {
    const dirs = createPackage(["a.rar"]);
    fakeRar.archives.set("a.rar", containing("inner.rar"));
    const { result, finished } = extract(dirs, { onNestedArchiveExtracted: async () => { throw new Error("EBUSY: Bibliothek gesperrt"); } });
    expect(await result).toEqual({ extracted: 2, failed: 0, lastError: "" });
    expect(finished("a.rar")).not.toHaveProperty("nestedFailed");
  }, 15_000);
});

describe("nested archives of several outer archives", () => {
  it("show their progress below the archive that contained them", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    for (const name of ["a", "b"]) fakeRar.archives.set(`${name}.rar`, containing(`${name}-inner.rar`));
    const { result, updates } = extract(dirs, {
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("a.rar")) await vi.waitFor(() => expect(fs.existsSync(path.join(dirs.targetDir, "b-inner.rar"))).toBe(true));
        else await vi.waitFor(() => expect(fakeRar.started).toContain("b-inner.rar"), { timeout: 8_000 });
      }
    });
    expect(await result).toMatchObject({ extracted: 4, failed: 0 });
    for (const name of ["a", "b"]) {
      const reports = updates.filter(update => update.archiveName === `nested: ${name}-inner.rar`);
      expect(reports.length).toBeGreaterThan(0);
      for (const report of reports) expect(report).toMatchObject({ parentArchiveName: `${name}.rar`, nestedCurrent: 1, nestedTotal: 1 });
    }
  }, 15_000);

  it("do not hold back an outer archive whose own nested archives are done", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    const [short, long, second] = [gate(), gate(), gate()];
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    fakeRar.archives.set("b.rar", { ...containing("b-inner.rar"), gate: second.promise });
    fakeRar.archives.set("a-inner.rar", { gate: short.promise });
    fakeRar.archives.set("b-inner.rar", { gate: long.promise });
    fakeRar.onStart = archive => {
      if (archive === "a-inner.rar") second.open();
    };
    const { result, finished } = extract(dirs, {
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("b.rar")) short.open();
      }
    });
    await vi.waitFor(() => expect(fakeRar.started).toContain("b-inner.rar"), { timeout: 8_000 });
    await vi.waitFor(() => expect(finished("a.rar")).toMatchObject({ archiveSuccess: true }));
    expect(finished("b.rar")).toBeUndefined();
    long.open();
    expect(await result).toMatchObject({ extracted: 4, failed: 0 });
  }, 15_000);

  it("leave no old nested progress behind while those of another archive still run", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    const long = gate();
    for (const name of ["a", "b"]) fakeRar.archives.set(`${name}.rar`, containing(`${name}-inner.rar`));
    fakeRar.archives.set("b-inner.rar", { gate: long.promise });
    const { result, updates } = extract(dirs, {
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("a.rar")) await vi.waitFor(() => expect(fs.existsSync(path.join(dirs.targetDir, "b-inner.rar"))).toBe(true));
        else await vi.waitFor(() => expect(fakeRar.started).toContain("b-inner.rar"), { timeout: 8_000 });
      }
    });
    await vi.waitFor(() => expect(fs.existsSync(path.join(dirs.targetDir, "a-inner.mkv"))).toBe(true), { timeout: 8_000 });
    await vi.waitFor(() => expect([...fakeRar.running]).toEqual(["b-inner.rar"]));
    await vi.waitFor(() => expect(updates.filter(update => update.archiveName === "a.rar" || update.parentArchiveName === "a.rar").at(-1))
      .toMatchObject({ archiveName: "a.rar", activity: "scanning" }));
    expect([...fakeRar.running]).toEqual(["b-inner.rar"]);
    long.open();
    expect(await result).toMatchObject({ extracted: 4, failed: 0 });
  }, 15_000);

  it("do not blame an archive for a damaged leftover of an earlier run", async () => {
    const dirs = createPackage(["a.rar"]);
    fs.mkdirSync(dirs.targetDir);
    fs.writeFileSync(path.join(dirs.targetDir, "left.rar"), rarBytes());
    fakeRar.archives.set("left.rar", { exitCode: 2, output: "Fatal error" });
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    const { result, finished } = extract(dirs);
    expect(await result).toMatchObject({ extracted: 2, failed: 1, nestedFailedNames: ["left.rar"] });
    expect(finished("a.rar")).not.toHaveProperty("nestedFailed");
  }, 30_000);
});

describe("free slot during the nested stage", () => {
  it("goes to the next archive of the same package", async () => {
    const dirs = createPackage(["a.rar", "b.rar", "c.rar"]);
    const long = gate();
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    fakeRar.archives.set("b.rar", containing("b-inner.rar"));
    fakeRar.archives.set("a-inner.rar", { gate: long.promise });
    fakeRar.archives.set("b-inner.rar", { gate: long.promise });
    const { result, finished } = extract(dirs, {
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("b.rar")) await vi.waitFor(() => expect(fakeRar.started).toContain("a-inner.rar"));
      }
    });
    await vi.waitFor(() => {
      expect(fakeRar.finished).toEqual(expect.arrayContaining(["a.rar", "b.rar", "c.rar"]));
      expect([...fakeRar.running]).toContain("a-inner.rar");
    }, { timeout: 8_000 });
    expect(finished("a.rar")).toBeUndefined();
    long.open();
    expect(await result).toMatchObject({ extracted: 5, failed: 0 });
    expect(fakeRar.mostAtOnce).toBe(2);
  }, 15_000);

  it("ends the search for the password as soon as the first archive is unpacked", async () => {
    const dirs = createPackage(["a.rar", "b.rar"], { encrypted: true });
    const long = gate();
    fakeRar.archives.set("a.rar", { ...containing("a-inner.rar"), password: "zwei" });
    fakeRar.archives.set("a-inner.rar", { gate: long.promise });
    fakeRar.archives.set("b.rar", { password: "zwei" });
    const { result } = extract(dirs, { passwordList: "eins\nzwei\ndrei" });
    await vi.waitFor(() => expect(fakeRar.finished).toContain("b.rar"), { timeout: 8_000 });
    expect(fakeRar.calls.filter(call => call.archive === "b.rar")).toHaveLength(1);
    long.open();
    expect(await result).toMatchObject({ extracted: 3, failed: 0 });
  }, 15_000);

  it("stays with the nested archives while the limit is one", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    expect(await extract(dirs, { maxParallel: 1 }).result).toMatchObject({ extracted: 3, failed: 0 });
    expect(fakeRar.started).toEqual(["a.rar", "a-inner.rar", "b.rar"]);
  }, 15_000);

  it("stays with the nested archives while space is scarce", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    for (const name of ["a.rar", "b.rar"]) fs.truncateSync(path.join(dirs.packageDir, name), 1_000_000);
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    freeSpace(() => 1_500_000);
    expect(await extract(dirs, { cleanupMode: "delete" }).result).toMatchObject({ extracted: 3, failed: 0 });
    expect(fakeRar.started).toEqual(["a.rar", "a-inner.rar", "b.rar"]);
  }, 15_000);

  it("does not let nested archives pile up without a limit", async () => {
    const names = Array.from({ length: 8 }, (_, index) => `a${index}.rar`);
    const dirs = createPackage(names);
    const long = gate();
    for (const name of names) {
      fakeRar.archives.set(name, containing(`inner-${name}`));
      fakeRar.archives.set(`inner-${name}`, { gate: long.promise });
    }
    const { result } = extract(dirs);
    const outer = (): string[] => fakeRar.finished.filter(name => !name.startsWith("inner-"));
    await vi.waitFor(() => expect(outer().length).toBeGreaterThanOrEqual(3), { timeout: 8_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(outer().length).toBeLessThanOrEqual(4);
    long.open();
    expect(await result).toMatchObject({ extracted: 16, failed: 0 });
  }, 30_000);

  it("is given back when the package is stopped", async () => {
    const dirs = createPackage(["a.rar", "b.rar", "c.rar"]);
    fakeRar.archives.set("a.rar", containing("a-inner.rar"));
    for (const name of ["a-inner.rar", "c.rar"]) fakeRar.archives.set(name, { gate: new Promise(() => undefined) });
    const { result, controller } = extract(dirs);
    const stopped = expect(result).rejects.toThrow("aborted:extract");
    await vi.waitFor(() => expect([...fakeRar.running].sort()).toEqual(["a-inner.rar", "c.rar"]), { timeout: 8_000 });
    controller.abort();
    await stopped;
    expect(extractionLimiter.snapshot()).toMatchObject({ active: 0, waiting: 0 });
  }, 15_000);
});

describe("stop between an archive and its nested archives", () => {
  it.each(["none", "delete"] as const)("is never reported as finished work (cleanup %s)", async cleanupMode => {
    const dirs = createPackage(["a.rar"]);
    fakeRar.archives.set("a.rar", containing("inner.rar"));
    const { result, controller, finished } = extract(dirs, { cleanupMode, skipPostCleanup: true, onOuterArchiveExtracted: async () => { controller.abort(); } });
    await expect(result).rejects.toThrow("aborted:extract");
    expect(finished("a.rar")).toBeUndefined();
    expect(fakeRar.started).toEqual(["a.rar"]);
    expect(fs.existsSync(path.join(dirs.targetDir, "inner.rar"))).toBe(true);
    expect(await extract(dirs, { cleanupMode, skipPostCleanup: true }).result).toMatchObject({ failed: 0 });
    expect(fs.existsSync(path.join(dirs.targetDir, "inner.mkv"))).toBe(true);
  }, 15_000);
});

describe("archives of an earlier run", () => {
  it("are not unpacked again when they are offered unchanged", async () => {
    const dirs = createPackage(["a.rar"]);
    await extract(dirs, { skipPostCleanup: true }).result;
    fakeRar.started = [];
    const long = gate();
    const added = writeArchive(dirs.packageDir, "b.rar");
    fakeRar.archives.set("b.rar", { gate: long.promise });
    const offers = new Offers();
    const { result } = extract(dirs, { skipPostCleanup: true, archiveSource: offers });
    await vi.waitFor(() => expect(fakeRar.started).toEqual(["b.rar"]), { timeout: 8_000 });
    offers.add(path.join(dirs.packageDir, "a.rar"), added);
    await new Promise(resolve => setTimeout(resolve, 200));
    long.open();
    expect(await result).toMatchObject({ extracted: 2, failed: 0 });
    expect(fakeRar.started).toEqual(["b.rar"]);
  }, 15_000);

  it("are unpacked again when their file was downloaded again", async () => {
    const dirs = createPackage(["a.rar"]);
    await extract(dirs, { skipPostCleanup: true }).result;
    fakeRar.started = [];
    const long = gate();
    writeArchive(dirs.packageDir, "b.rar");
    fakeRar.archives.set("b.rar", { gate: long.promise });
    const offers = new Offers();
    const { result } = extract(dirs, { skipPostCleanup: true, archiveSource: offers });
    await vi.waitFor(() => expect(fakeRar.started).toEqual(["b.rar"]), { timeout: 8_000 });
    offers.add(writeArchive(dirs.packageDir, "a.rar", { content: "neu geladen" }));
    await vi.waitFor(() => expect(fakeRar.finished).toContain("a.rar"), { timeout: 8_000 });
    long.open();
    expect(await result).toMatchObject({ extracted: 2, failed: 0 });
  }, 15_000);
});

it("unpacks an archive again that was replaced and offered while its nested archives were still running", async () => {
  const dirs = createPackage(["a.rar"]);
  const long = gate();
  fakeRar.archives.set("a.rar", containing("inner.rar", "alt"));
  fakeRar.archives.set("inner.rar", { gate: long.promise, files: { "film.mkv": "alt" } });
  const offers = new Offers();
  const { result } = extract(dirs, { archiveSource: offers });
  await vi.waitFor(() => expect(fakeRar.started).toEqual(["a.rar", "inner.rar"]), { timeout: 8_000 });
  offers.add(writeArchive(dirs.packageDir, "a.rar", { content: "neu geladen" }));
  await new Promise(resolve => setTimeout(resolve, 100));
  fakeRar.archives.set("inner.rar", { files: { "film.mkv": "neu" } });
  long.open();
  expect(await result).toMatchObject({ extracted: 2, failed: 0 });
  expect(fs.readFileSync(path.join(dirs.targetDir, "film.mkv"), "utf8")).toBe("neu");
  expect(fakeRar.started).toEqual(["a.rar", "inner.rar", "a.rar", "inner.rar"]);
}, 15_000);

it("repeats failed archives one by one although space became scarce during the run", async () => {
  const dirs = createPackage(["a.rar", "b.rar"]);
  for (const name of ["a.rar", "b.rar"]) fs.truncateSync(path.join(dirs.packageDir, name), 1_000_000);
  let free = 100_000_000;
  freeSpace(() => free);
  const offers = new Offers();
  const long = gate();
  fakeRar.archives.set("a.rar", DAMAGED("a.rar"));
  fakeRar.archives.set("b.rar", { gate: long.promise });
  const { result } = extract(dirs, {
    cleanupMode: "delete",
    archiveSource: offers,
    onArchiveFailure: () => {
      if (free === 1_500_000) return;
      free = 1_500_000;
      fakeRar.archives.set("a.rar", {});
      const added = writeArchive(dirs.packageDir, "c.rar");
      fs.truncateSync(added, 1_000_000);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(added, old, old);
      offers.add(added);
      setTimeout(long.open, 200);
    }
  });
  expect(await result).toMatchObject({ extracted: 3, failed: 0 });
}, 30_000);
