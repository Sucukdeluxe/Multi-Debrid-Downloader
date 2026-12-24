import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { extractPackageArchives, type ExtractArchiveFailureInfo, type ExtractOptions, type ExtractProgressUpdate } from "../src/main/extractor";
import { logger } from "../src/main/logger";
import { getActiveDiskExtractionCount } from "../src/main/processing-budget";
import { rarRepairLane, RarRepairScope } from "../src/main/rar-repair";
import { configureRarRepairMemory, forgetFailedRepairs, resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import { damagedRarBytes, fakeRar, rarBytes } from "./support/fake-rar-tool";
import { createGate, createRepairEnvironment, type RepairEnvironment } from "./support/repair-environment";

const limits = vi.hoisted(() => ({ attemptMs: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

vi.mock("../src/main/rar-recovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/main/rar-recovery")>();
  return { ...actual, rarRecoveryAttemptTimeoutMs: (bytes: number) => limits.attemptMs || actual.rarRecoveryAttemptTimeoutMs(bytes) };
});

let environment: RepairEnvironment;
const scopes: RarRepairScope[] = [];

const openScope = (): RarRepairScope => {
  const scope = new RarRepairScope();
  scopes.push(scope);
  return scope;
};

beforeEach(() => {
  environment = createRepairEnvironment();
  limits.attemptMs = 0;
  resetRarRepairMemoryForTests();
});

afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => scope.close()));
  const leftovers = environment.leftovers();
  vi.restoreAllMocks();
  environment.dispose();
  expect({
    leftovers,
    lane: rarRepairLane.snapshot().active + rarRepairLane.snapshot().waiting,
    slots: extractionLimiter.snapshot().active + extractionLimiter.snapshot().waiting,
    disk: getActiveDiskExtractionCount(),
    repairing: [...fakeRar.repairing]
  }).toEqual({ leftovers: [], lane: 0, slots: 0, disk: 0, repairing: [] });
});

function createPackage(name: string, files: Record<string, Buffer>): { packageDir: string; targetDir: string } {
  const packageDir = path.join(environment.tempDir, name, "pkg");
  fs.mkdirSync(packageDir, { recursive: true });
  for (const [file, bytes] of Object.entries(files)) {
    fs.writeFileSync(path.join(packageDir, file), bytes);
    if (!fakeRar.archives.has(file)) fakeRar.archives.set(file, {});
  }
  return { packageDir, targetDir: path.join(environment.tempDir, name, "out") };
}

const extract = (dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}) => extractPackageArchives({
  ...dirs, cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 1, ...options
});

const extractions = (archive: string): number => fakeRar.calls.filter((call) => call.archive === archive && call.args[0] === "x").length;

const repairStarted = async (archive: string): Promise<void> => {
  await vi.waitFor(() => expect(fakeRar.repairing.has(archive)).toBe(true), { timeout: 8_000 });
};

describe("a repair next to other work", () => {
  it("leaves the only extraction slot to another package", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const damaged = extract(createPackage("first", { "a.rar": damagedRarBytes() }));
    await repairStarted("a.rar");
    expect([extractionLimiter.snapshot().active, getActiveDiskExtractionCount()]).toEqual([0, 0]);

    expect(await extract(createPackage("second", { "b.rar": rarBytes() }))).toMatchObject({ extracted: 1, failed: 0 });
    expect(fakeRar.repairing.has("a.rar")).toBe(true);
    gate.open();
    expect(await damaged).toMatchObject({ extracted: 1, failed: 0 });
  }, 20_000);

  it("begins after the other archives of its package", async () => {
    let finishedBefore: string[] = [];
    fakeRar.onRepairStart = () => { finishedBefore = [...fakeRar.finished]; };
    const dirs = createPackage("first", { "a.rar": damagedRarBytes(), "b.rar": rarBytes(), "c.rar": rarBytes() });
    expect(await extract(dirs)).toMatchObject({ extracted: 3, failed: 0 });
    expect(finishedBefore).toEqual(expect.arrayContaining(["b.rar", "c.rar"]));
    expect(fakeRar.finished.at(-1)).toBe("a.rar");
  }, 20_000);

  it("runs one after the other for two packages", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const first = extract(createPackage("first", { "a.rar": damagedRarBytes() }));
    await repairStarted("a.rar");
    const activities: Array<string | undefined> = [];
    const second = extract(createPackage("second", { "b.rar": damagedRarBytes() }), { onProgress: ({ activity }) => activities.push(activity) });
    await vi.waitFor(() => expect(activities.at(-1)).toBe("repair_wait"), { timeout: 8_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fakeRar.repairs).toEqual(["a.rar"]);
    gate.open();
    expect([await first, await second]).toEqual([expect.objectContaining({ extracted: 1 }), expect.objectContaining({ extracted: 1 })]);
    expect(fakeRar.repairs).toEqual(["a.rar", "b.rar"]);
    expect(fakeRar.mostRepairsAtOnce).toBe(1);
    expect(activities).toContain("repairing");
  }, 20_000);

  it("goes on with archives that are offered in the meantime", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const dirs = createPackage("first", { "a.rar": damagedRarBytes() });
    const offered: string[] = [];
    let notify = (): void => {};
    const run = extract(dirs, {
      archiveSource: { take: () => offered.shift() ?? null, subscribe: (listener) => { notify = listener; return () => {}; } }
    });
    await repairStarted("a.rar");
    createPackage("first", { "b.rar": rarBytes() });
    offered.push(path.join(dirs.packageDir, "b.rar"));
    notify();
    await vi.waitFor(() => expect(fakeRar.finished).toContain("b.rar"), { timeout: 8_000 });
    expect(fakeRar.repairing.has("a.rar")).toBe(true);
    gate.open();
    expect(await run).toMatchObject({ extracted: 2, failed: 0 });
  }, 20_000);

  it("repairs a damaged archive inside an archive without a slot", async () => {
    const gate = createGate();
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "other.rar": rarBytes() } });
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" }, repair: { gate: gate.promise } });
    fakeRar.archives.set("other.rar", {});
    const updates: ExtractProgressUpdate[] = [];
    const dirs = createPackage("first", { "outer.rar": rarBytes() });
    const run = extract(dirs, { onProgress: (update) => updates.push(update) });
    await repairStarted("inner.rar");
    expect(fakeRar.finished).toEqual(expect.arrayContaining(["other.rar"]));
    expect(extractionLimiter.snapshot().active).toBe(0);
    expect(updates.some(({ archiveName, archiveDone }) => archiveName === "outer.rar" && archiveDone)).toBe(false);
    gate.open();
    expect(await run).toMatchObject({ extracted: 3, failed: 0 });
    expect(updates.filter(({ archiveName, archiveDone }) => archiveName === "outer.rar" && archiveDone)).toHaveLength(1);
    expect(fs.readFileSync(path.join(dirs.targetDir, "inner.mkv"), "utf8")).toBe("film");
  }, 20_000);
});

describe("a repair handled by the caller", () => {
  it("ends the run while the repair goes on and extracts the repaired copy in the next run", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const repairs = openScope();
    const dirs = createPackage("first", { "a.rar": damagedRarBytes(), "b.rar": rarBytes() });
    expect(await extract(dirs, { repairs })).toMatchObject({ extracted: 1, failed: 0 });
    expect(repairs.unfinished.map(({ archivePath }) => path.basename(archivePath))).toEqual(["a.rar"]);
    expect(await extract(dirs, { repairs })).toMatchObject({ failed: 0 });
    expect(extractions("a.rar")).toBe(1);
    gate.open();
    await repairs.nextSettled();
    expect(await extract(dirs, { repairs })).toMatchObject({ failed: 0 });
    expect([repairs.all.length, fs.existsSync(path.join(dirs.targetDir, "a.mkv"))]).toEqual([0, true]);
  }, 20_000);

  it.each(["none", "delete"] as const)("keeps an outer archive open until its damaged inner archives are done (%s)", async (cleanupMode) => {
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "broken.rar": damagedRarBytes({ content: "b" }) } });
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" } });
    fakeRar.archives.set("broken.rar", { repair: { result: "nothing" } });
    const repairs = openScope();
    const updates: ExtractProgressUpdate[] = [];
    const onProgress = (update: ExtractProgressUpdate): void => { updates.push(update); };
    const ownerDone = (): ExtractProgressUpdate[] => updates.filter(({ archiveName, archiveDone }) => archiveName === "outer.rar" && archiveDone);
    const dirs = createPackage("first", { "outer.rar": rarBytes() });
    await extract(dirs, { repairs, onProgress, cleanupMode });
    expect(repairs.all).toHaveLength(2);
    expect(ownerDone()).toEqual([]);
    for (let round = 0; round < 3 && repairs.all.length > 0; round += 1) {
      await repairs.nextSettled();
      await extract(dirs, { repairs, onProgress, cleanupMode });
    }
    expect(repairs.all).toHaveLength(0);
    expect(ownerDone().at(-1)).toMatchObject({ archiveSuccess: true, nestedFailedNames: ["broken.rar"] });
    expect(extractions("outer.rar")).toBe(1);
    expect(fs.readFileSync(path.join(dirs.targetDir, "inner.mkv"), "utf8")).toBe("film");
  }, 20_000);
});

describe("a new download before a repair", () => {
  it("leaves the archive to the new download while one is possible", async () => {
    const failures: ExtractArchiveFailureInfo[] = [];
    const result = await extract(createPackage("first", { "a.rar": damagedRarBytes() }), {
      canDownloadAgain: () => true,
      onArchiveFailure: (failure) => { failures.push(failure); return true; }
    });
    expect(result).toMatchObject({ extracted: 0, failed: 1 });
    expect(failures).toEqual([expect.objectContaining({ archiveName: "a.rar", category: "crc_error" })]);
    expect(fakeRar.repairs).toEqual([]);
  }, 20_000);

  it("repairs when a new download is not possible or could not be queued", async () => {
    const queued = vi.fn(() => false);
    expect(await extract(createPackage("first", { "a.rar": damagedRarBytes() }), { canDownloadAgain: () => false, onArchiveFailure: queued })).toMatchObject({ extracted: 1 });
    expect(queued).not.toHaveBeenCalled();
    expect(await extract(createPackage("second", { "b.rar": damagedRarBytes() }), { canDownloadAgain: () => true, onArchiveFailure: queued })).toMatchObject({ extracted: 1 });
    expect(queued).toHaveBeenCalledTimes(1);
    expect(fakeRar.repairs).toEqual(["a.rar", "b.rar"]);
  }, 20_000);
});

describe("memory of failed repairs", () => {
  it("does not repair the same files twice until the user asks for it", async () => {
    fakeRar.archives.set("a.rar", { repair: { result: "still-damaged" } });
    const dirs = createPackage("first", { "a.rar": damagedRarBytes() });
    const failures: ExtractArchiveFailureInfo[] = [];
    const onArchiveFailure = (failure: ExtractArchiveFailureInfo): void => { failures.push(failure); };
    expect(await extract(dirs, { onArchiveFailure })).toMatchObject({ extracted: 0, failed: 1 });
    expect(await extract(dirs, { onArchiveFailure, hybridMode: true })).toMatchObject({ extracted: 0, failed: 1 });
    expect(fakeRar.repairs).toEqual(["a.rar"]);
    expect(failures.map(({ category, repairFailed }) => [category, repairFailed])).toEqual([["crc_error", true], ["crc_error", true]]);
    expect(failures[1].errorText).toMatch(/crc|checksum/i);

    await forgetFailedRepairs([path.join(environment.tempDir, "other")]);
    await extract(dirs);
    expect(fakeRar.repairs).toHaveLength(1);
    await forgetFailedRepairs([dirs.packageDir]);
    await extract(dirs);
    expect(fakeRar.repairs).toHaveLength(2);
  }, 30_000);

  it("remembers a repair that took too long and ends its process", async () => {
    limits.attemptMs = 150;
    fakeRar.archives.set("a.rar", { repair: { gate: new Promise(() => undefined) } });
    const dirs = createPackage("first", { "a.rar": damagedRarBytes() });
    expect(await extract(dirs)).toMatchObject({ extracted: 0, failed: 1 });
    expect(await extract(dirs)).toMatchObject({ extracted: 0, failed: 1 });
    expect(fakeRar.repairs).toEqual(["a.rar"]);
  }, 20_000);

  it("still knows the files after a restart and repairs changed files again", async () => {
    const file = path.join(environment.tempDir, "memory.json");
    configureRarRepairMemory(file);
    fakeRar.archives.set("a.rar", { repair: { result: "nothing" } });
    const dirs = createPackage("first", { "a.rar": damagedRarBytes() });
    await extract(dirs);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    resetRarRepairMemoryForTests();
    configureRarRepairMemory(file);
    await extract(dirs);
    expect(fakeRar.repairs).toHaveLength(1);

    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dirs.packageDir, "a.rar"), later, later);
    await extract(dirs);
    expect(fakeRar.repairs).toHaveLength(2);
  }, 30_000);

  it("does not remember a repair that had no room for its copy", async () => {
    const reserveRepairSpace = vi.fn(async () => { throw new Error("kein Platz"); });
    const dirs = createPackage("first", { "a.rar": damagedRarBytes() });
    const failures: ExtractArchiveFailureInfo[] = [];
    expect(await extract(dirs, { reserveRepairSpace, onArchiveFailure: (failure) => { failures.push(failure); } })).toMatchObject({ failed: 1 });
    expect(reserveRepairSpace).toHaveBeenCalledWith(damagedRarBytes().length * 2);
    expect([fakeRar.repairs, failures[0].repairFailed]).toEqual([[], undefined]);
    fakeRar.archives.set("a.rar", { repair: { result: "nothing", exitCode: 5 } });
    expect(await extract(dirs)).toMatchObject({ failed: 1 });
    fakeRar.archives.set("a.rar", {});
    const release = vi.fn();
    expect(await extract(dirs, { reserveRepairSpace: async () => release })).toMatchObject({ extracted: 1, failed: 0 });
    expect(fakeRar.repairs).toHaveLength(2);
    expect(release).toHaveBeenCalledTimes(1);
  }, 20_000);
});

describe("end of a repair", () => {
  it("ends the process, the wait and the copies on an abort", async () => {
    fakeRar.archives.set("a.rar", { repair: { gate: new Promise(() => undefined) } });
    const controllers = [new AbortController(), new AbortController()];
    const running = extract(createPackage("first", { "a.rar": damagedRarBytes() }), { signal: controllers[0].signal });
    const runningEnd = expect(running).rejects.toThrow("aborted:extract");
    await repairStarted("a.rar");
    const waiting = extract(createPackage("second", { "b.rar": damagedRarBytes() }), { signal: controllers[1].signal });
    const waitingEnd = expect(waiting).rejects.toThrow("aborted:extract");
    await vi.waitFor(() => expect(rarRepairLane.snapshot().waiting).toBe(1), { timeout: 8_000 });
    controllers[1].abort();
    await waitingEnd;
    expect(fakeRar.repairing.has("a.rar")).toBe(true);
    controllers[0].abort();
    await runningEnd;
    expect([fakeRar.repairing.size, environment.leftovers()]).toEqual([0, []]);
  }, 20_000);

  it("extracts the repaired copy with a slot and removes the original like any extracted archive", async () => {
    const slotsHeld: number[] = [];
    fakeRar.onStart = () => slotsHeld.push(extractionLimiter.snapshot().active);
    const dirs = createPackage("first", { "a.rar": damagedRarBytes() });
    const updates: ExtractProgressUpdate[] = [];
    expect(await extract(dirs, { cleanupMode: "delete", onProgress: (update) => updates.push(update) })).toMatchObject({ extracted: 1, failed: 0 });
    expect(slotsHeld.every((held) => held === 1)).toBe(true);
    expect(fs.readFileSync(path.join(dirs.targetDir, "a.mkv"), "utf8")).toBe("film");
    expect(fs.existsSync(path.join(dirs.packageDir, "a.rar"))).toBe(false);
    expect(updates.filter(({ archiveDone }) => archiveDone)).toEqual([expect.objectContaining({ archiveName: "a.rar", archiveSuccess: true, current: 1 })]);
    expect(updates.filter(({ activity }) => activity === "repairing" || activity === "repair_wait").every(({ percentKnown }) => percentKnown === false)).toBe(true);
  }, 20_000);

  it("writes start, end, duration and result to the program log", async () => {
    const lines: string[] = [];
    for (const level of ["info", "warn"] as const) vi.spyOn(logger, level).mockImplementation((message: string) => { lines.push(message); });
    fakeRar.archives.set("b.rar", { repair: { result: "nothing" } });
    await extract(createPackage("first", { "a.rar": damagedRarBytes(), "b.rar": damagedRarBytes() }));
    const repairs = lines.filter((line) => line.startsWith("RAR-Wiederherstellung"));
    const about = (archive: string): string[] => repairs.filter((line) => line.includes(`archive=${archive}`));
    expect(about("a.rar")).toEqual([
      expect.stringMatching(/auf Arbeitskopie gestartet.*zu reparieren=1/),
      expect.stringMatching(/fertig.*Dauer=\d+/),
      expect.stringMatching(/erfolgreich geprüft/)
    ]);
    expect(about("b.rar")).toEqual([
      expect.stringMatching(/auf Arbeitskopie gestartet/),
      expect.stringMatching(/nicht erfolgreich.*Dauer=\d+.*Grund=/)
    ]);
  }, 20_000);
});
