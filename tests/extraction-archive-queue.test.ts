import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { extractPackageArchives, type ArchiveSource, type ExtractOptions, type ExtractProgressUpdate } from "../src/main/extractor";
import { fakeRar, rarBytes, resetFakeRar } from "./support/fake-rar-tool";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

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
  expect(extractionLimiter.snapshot()).toMatchObject({ active: 0, waiting: 0 });
});

class ReadyArchives implements ArchiveSource {
  private readonly ready: string[] = [];
  private readonly listeners = new Set<() => void>();

  take(): string | null {
    return this.ready.shift() ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  add(archivePath: string): void {
    this.ready.push(archivePath);
    for (const listener of this.listeners) listener();
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => {};
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

function createPackage(archives: string[], options: { encrypted?: boolean } = {}): { packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-queue-"));
  roots.push(root);
  const packageDir = path.join(root, "pkg");
  fs.mkdirSync(packageDir);
  for (const name of archives) writeArchive(packageDir, name, options);
  return { packageDir, targetDir: path.join(root, "out") };
}

function writeArchive(packageDir: string, name: string, options: { encrypted?: boolean } = {}): string {
  const archivePath = path.join(packageDir, name);
  fs.writeFileSync(archivePath, rarBytes({ content: name, ...options }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(archivePath, old, old);
  if (!fakeRar.archives.has(name)) fakeRar.archives.set(name, {});
  return archivePath;
}

function extract(dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}, controller = new AbortController()) {
  const run = extractPackageArchives({
    ...dirs, cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 2, signal: controller.signal, ...options
  });
  runs.push({ controller, done: run.catch(() => undefined) });
  return run;
}

describe("archives that become ready during a run", () => {
  it("starts C while A still runs and B is done", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    const source = new ReadyArchives();
    const long = gate();
    fakeRar.archives.set("a.rar", { gate: long.promise });
    const updates: ExtractProgressUpdate[] = [];
    const run = extract(dirs, { archiveSource: source, onProgress: update => updates.push(update) });
    await vi.waitFor(() => expect(fakeRar.finished).toEqual(["b.rar"]), { timeout: 8_000 });
    source.add(writeArchive(dirs.packageDir, "c.rar"));
    await vi.waitFor(() => expect(fakeRar.finished).toEqual(["b.rar", "c.rar"]), { timeout: 8_000 });
    expect([...fakeRar.running]).toEqual(["a.rar"]);
    long.open();
    expect(await run).toEqual({ extracted: 3, failed: 0, lastError: "" });
    expect(updates.at(-1)).toMatchObject({ phase: "done", current: 3, total: 3, percent: 100 });
    expect(fs.readdirSync(dirs.targetDir).filter(name => name.endsWith(".mkv"))).toEqual(["a.mkv", "b.mkv", "c.mkv"]);
    expect(source.listenerCount).toBe(0);
  }, 15_000);

  it("never runs more archives than allowed and fills three workers one after another", async () => {
    const dirs = createPackage(["a.rar"]);
    const source = new ReadyArchives();
    const gates = Object.fromEntries(["a.rar", "b.rar", "c.rar", "d.rar"].map(name => [name, gate()]));
    for (const [name, entry] of Object.entries(gates)) fakeRar.archives.set(name, { gate: entry.promise });
    const run = extract(dirs, { archiveSource: source, maxParallel: 3, cleanupMode: "delete" });
    await vi.waitFor(() => expect(fakeRar.started).toEqual(["a.rar"]), { timeout: 8_000 });
    for (const name of ["b.rar", "c.rar", "d.rar"]) source.add(writeArchive(dirs.packageDir, name));
    await vi.waitFor(() => expect([...fakeRar.started].sort()).toEqual(["a.rar", "b.rar", "c.rar"]), { timeout: 8_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fakeRar.started).toHaveLength(3);
    gates["b.rar"].open();
    await vi.waitFor(() => expect(fakeRar.started).toHaveLength(4), { timeout: 8_000 });
    for (const entry of Object.values(gates)) entry.open();
    expect(await run).toMatchObject({ extracted: 4, failed: 0 });
    expect(fakeRar.mostAtOnce).toBe(3);
  }, 15_000);

  it("works one by one with a limit of one", async () => {
    const dirs = createPackage(["a.rar"]);
    const source = new ReadyArchives();
    fakeRar.onStart = archive => {
      if (archive === "a.rar") source.add(writeArchive(dirs.packageDir, "b.rar"));
      if (archive === "b.rar") source.add(writeArchive(dirs.packageDir, "c.rar"));
    };
    expect(await extract(dirs, { archiveSource: source, maxParallel: 1 })).toMatchObject({ extracted: 3, failed: 0 });
    expect(fakeRar.started).toEqual(["a.rar", "b.rar", "c.rar"]);
    expect(fakeRar.mostAtOnce).toBe(1);
  }, 15_000);

  it("starts with an empty package and takes what is ready", async () => {
    const dirs = createPackage([]);
    const source = new ReadyArchives();
    source.add(writeArchive(dirs.packageDir, "a.rar"));
    expect(await extract(dirs, { archiveSource: source, onlyArchives: new Set() })).toMatchObject({ extracted: 1, failed: 0 });
  }, 15_000);

  it("unpacks an archive again after its download was repeated", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    const source = new ReadyArchives();
    const long = gate();
    fakeRar.archives.set("a.rar", { gate: long.promise });
    fakeRar.archives.set("b.rar", { exitCode: 3, output: "b.rar: checksum error in film.mkv\nTotal errors: 1" });
    const run = extract(dirs, {
      archiveSource: source,
      onArchiveFailure: async () => {
        setTimeout(() => {
          fakeRar.archives.set("b.rar", {});
          source.add(path.join(dirs.packageDir, "b.rar"));
        }, 30);
        return true;
      }
    });
    await vi.waitFor(() => expect(fs.existsSync(path.join(dirs.targetDir, "b.mkv"))).toBe(true), { timeout: 10_000 });
    long.open();
    expect(await run).toMatchObject({ extracted: 2, failed: 0 });
  }, 30_000);

  it("unpacks a repeated archive with its nested archives again", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    const source = new ReadyArchives();
    const long = gate();
    fakeRar.archives.set("a.rar", { files: { "inner.rar": rarBytes({ content: "alt" }) } });
    fakeRar.archives.set("inner.rar", { files: { "film.mkv": "alt" } });
    fakeRar.archives.set("b.rar", { gate: long.promise });
    const film = path.join(dirs.targetDir, "film.mkv");
    const run = extract(dirs, { archiveSource: source });
    await vi.waitFor(() => expect(fs.existsSync(film)).toBe(true), { timeout: 8_000 });
    fakeRar.archives.set("inner.rar", { files: { "film.mkv": "neu" } });
    fs.writeFileSync(path.join(dirs.packageDir, "a.rar"), rarBytes({ content: "a.rar repariert" }));
    source.add(path.join(dirs.packageDir, "a.rar"));
    await vi.waitFor(() => expect(fs.readFileSync(film, "utf8")).toBe("neu"), { timeout: 10_000 });
    long.open();
    expect(await run).toMatchObject({ extracted: 3, failed: 0 });
  }, 30_000);

  it("ignores an archive that is offered again without a new download", async () => {
    const dirs = createPackage(["a.rar", "b.rar", "c.rar"]);
    const source = new ReadyArchives();
    const long = gate();
    fakeRar.archives.set("c.rar", { gate: long.promise });
    const run = extract(dirs, {
      archiveSource: source,
      onOuterArchiveExtracted: async archivePath => {
        if (archivePath.endsWith("a.rar")) fs.rmSync(archivePath);
      }
    });
    await vi.waitFor(() => expect([...fakeRar.finished].sort()).toEqual(["a.rar", "b.rar"]), { timeout: 8_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    source.add(path.join(dirs.packageDir, "a.rar"));
    source.add(path.join(dirs.packageDir, "b.rar"));
    long.open();
    expect(await run).toMatchObject({ extracted: 3, failed: 0 });
    expect([...fakeRar.started].sort()).toEqual(["a.rar", "b.rar", "c.rar"]);
  }, 15_000);

  it("waits until a fresh file has come to rest", async () => {
    const dirs = createPackage(["a.rar"]);
    const source = new ReadyArchives();
    const long = gate();
    fakeRar.archives.set("a.rar", { gate: long.promise });
    const run = extract(dirs, { archiveSource: source });
    await vi.waitFor(() => expect(fakeRar.started).toEqual(["a.rar"]), { timeout: 8_000 });
    const fresh = writeArchive(dirs.packageDir, "b.rar");
    fs.utimesSync(fresh, new Date(), new Date());
    const readyAt = Date.now();
    source.add(fresh);
    await vi.waitFor(() => expect(fakeRar.started).toContain("b.rar"), { timeout: 8_000 });
    expect(Date.now() - readyAt).toBeGreaterThan(1_000);
    long.open();
    expect(await run).toMatchObject({ extracted: 2, failed: 0 });
  }, 15_000);

  it("reports missing space for an added archive as its failure and keeps the run going", async () => {
    const dirs = createPackage(["a.rar"]);
    const source = new ReadyArchives();
    const failures: string[] = [];
    fakeRar.onStart = () => {
      const big = writeArchive(dirs.packageDir, "big.rar");
      fs.truncateSync(big, 5_000_000);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(big, old, old);
      source.add(big);
      source.add(writeArchive(dirs.packageDir, "c.rar"));
      fakeRar.onStart = undefined;
    };
    vi.spyOn(fs.promises, "statfs").mockResolvedValue({ type: 0, bsize: 1, blocks: 9e9, bfree: 1_000_000, bavail: 1_000_000, files: 1, ffree: 1 } as fs.StatsFs);
    const result = await extract(dirs, {
      archiveSource: source,
      onArchiveFailure: async info => { failures.push(`${info.archiveName} ${info.category}`); }
    });
    expect(result).toMatchObject({ extracted: 2, failed: 1 });
    expect(new Set(failures)).toEqual(new Set(["big.rar disk_full"]));
  }, 15_000);

  it("finds an archive inside an added archive", async () => {
    const dirs = createPackage(["a.rar"]);
    const source = new ReadyArchives();
    fakeRar.archives.set("c.rar", { files: { "inner.rar": rarBytes() } });
    fakeRar.archives.set("inner.rar", {});
    fakeRar.onStart = archive => {
      if (archive === "a.rar") source.add(writeArchive(dirs.packageDir, "c.rar"));
    };
    expect(await extract(dirs, { archiveSource: source })).toMatchObject({ extracted: 3, failed: 0 });
  }, 15_000);

  it("ends normally when asking for the next archive fails", async () => {
    const dirs = createPackage(["a.rar"]);
    const source: ArchiveSource = { take: async () => { throw new Error("kaputt"); }, subscribe: () => () => undefined };
    expect(await extract(dirs, { archiveSource: source })).toMatchObject({ extracted: 1, failed: 0 });
  }, 15_000);

  it("stops on abort without taking further archives", async () => {
    const dirs = createPackage(["a.rar"]);
    const source = new ReadyArchives();
    const controller = new AbortController();
    fakeRar.archives.set("a.rar", { gate: new Promise(() => undefined) });
    fakeRar.onStart = () => {
      source.add(writeArchive(dirs.packageDir, "b.rar"));
      controller.abort();
    };
    await expect(extract(dirs, { archiveSource: source, maxParallel: 1 }, controller)).rejects.toThrow("aborted:extract");
    expect(fakeRar.started).toEqual(["a.rar"]);
    expect(source.listenerCount).toBe(0);
  }, 15_000);
});

describe("search for the password", () => {
  const passwordList = "eins\nzwei\ndrei";

  it("starts unencrypted archives together at once", async () => {
    const dirs = createPackage(["a.rar", "b.rar"]);
    const long = gate();
    fakeRar.archives.set("a.rar", { gate: long.promise });
    const run = extract(dirs, { passwordList });
    await vi.waitFor(() => expect(fakeRar.finished).toEqual(["b.rar"]), { timeout: 8_000 });
    long.open();
    expect(await run).toMatchObject({ extracted: 2, failed: 0 });
  }, 15_000);

  it("finds the password with the first encrypted archive before the others start", async () => {
    const names = ["a.rar", "b.rar", "c.rar"];
    const dirs = createPackage(names, { encrypted: true });
    for (const name of names) fakeRar.archives.set(name, { password: "zwei" });
    let aRuns = true;
    const startedBeforeA: string[] = [];
    fakeRar.onStart = archive => {
      if (archive !== "a.rar") {
        if (fakeRar.running.has("a.rar")) startedBeforeA.push(archive);
        aRuns = false;
      } else {
        expect(aRuns).toBe(true);
      }
    };
    expect(await extract(dirs, { passwordList, maxParallel: 3 })).toMatchObject({ extracted: 3, failed: 0 });
    expect(startedBeforeA).toEqual([]);
    expect(fakeRar.calls.filter(call => call.archive !== "a.rar")).toHaveLength(2);
  }, 15_000);

  it("starts unencrypted nested archives together at once", async () => {
    const dirs = createPackage(["outer.rar"]);
    const long = gate();
    fakeRar.archives.set("outer.rar", { files: { "a.rar": rarBytes({ content: "a" }), "b.rar": rarBytes({ content: "b" }) } });
    fakeRar.archives.set("a.rar", { gate: long.promise });
    fakeRar.archives.set("b.rar", {});
    const run = extract(dirs, { passwordList });
    await vi.waitFor(() => expect(fakeRar.finished).toEqual(["outer.rar", "b.rar"]), { timeout: 8_000 });
    long.open();
    expect(await run).toMatchObject({ extracted: 3, failed: 0 });
  }, 15_000);
});
