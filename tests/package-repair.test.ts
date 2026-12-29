import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { logger } from "../src/main/logger";
import { getActiveDiskExtractionCount } from "../src/main/processing-budget";
import { rarRepairLane } from "../src/main/rar-repair";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import type { AppSettings } from "../src/shared/types";
import { damagedRarBytes, fakeRar, rarBytes } from "./support/fake-rar-tool";
import { createManagerFixture, disposeFixtures, waitUntil, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";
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

beforeEach(() => {
  environment = createRepairEnvironment();
  limits.attemptMs = 0;
  resetRarRepairMemoryForTests();
});

afterEach(async () => {
  await disposeFixtures();
  await vi.waitFor(() => expect({
    leftovers: environment.leftovers(),
    lane: rarRepairLane.snapshot().active + rarRepairLane.snapshot().waiting,
    slots: extractionLimiter.snapshot().active + extractionLimiter.snapshot().waiting,
    disk: getActiveDiskExtractionCount(),
    repairing: [...fakeRar.repairing]
  }).toEqual({ leftovers: [], lane: 0, slots: 0, disk: 0, repairing: [] }), { timeout: 5_000 });
  vi.restoreAllMocks();
  environment.dispose();
});

const FOREVER = new Promise<never>(() => undefined);
const WAITING_FOR_EXTRACTION = { phase: "extract_queued" } as const;

const finished = (id: string, spec: Partial<ItemSpec> = {}): ItemSpec => ({
  id, fileName: `${id}.rar`, status: "completed", statusInfo: WAITING_FOR_EXTRACTION, completedAt: Date.now() - 60_000, archiveRecoveryRedownloads: 1, ...spec
});

const pending = (id: string): ItemSpec => ({ id, fileName: `${id}.rar`, status: "queued" });

function createPackages(
  packages: Record<string, Array<ItemSpec & { bytes?: Buffer }>>,
  settings: Partial<AppSettings> = {}
): ManagerFixture {
  const files: Record<string, Buffer> = {};
  for (const [packageId, items] of Object.entries(packages)) {
    for (const { fileName, bytes } of items) {
      if (!bytes) continue;
      files[path.join("downloads", packageId, fileName!)] = bytes;
      if (!fakeRar.archives.has(fileName!)) fakeRar.archives.set(fileName!, {});
    }
  }
  return createManagerFixture({
    files,
    packages: Object.entries(packages).map(([id, items]) => ({ id, items: items.map(({ bytes: _bytes, ...item }) => item) })),
    settings: { autoExtract: true, hybridExtract: true, maxParallelExtract: 1, cleanupMode: "delete", autoExtractWhenStopped: false, ...settings }
  });
}

const run = (fixture: ManagerFixture, packageId: string): Promise<void> => fixture.internal.runPackagePostProcessing(packageId);
const phase = (fixture: ManagerFixture, itemId: string): string | undefined => fixture.item(itemId)?.statusInfo?.phase;
const activity = (fixture: ManagerFixture, packageId: string): string | undefined => fixture.pkg(packageId)?.postProcess?.phase;
const extractions = (archive: string): number => fakeRar.calls.filter((call) => call.archive === archive && call.args[0] === "x").length;
const repairStarted = (archive: string): Promise<void> => waitUntil(() => fakeRar.repairing.has(archive), 10_000);

function finishDownload(fixture: ManagerFixture, packageId: string, itemId: string, bytes: Buffer): void {
  const item = fixture.item(itemId);
  const targetPath = path.join(fixture.pkg(packageId).outputDir, item.fileName);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, bytes);
  if (!fakeRar.archives.has(item.fileName)) fakeRar.archives.set(item.fileName, {});
  Object.assign(item, {
    status: "completed", targetPath, downloadedBytes: bytes.length, totalBytes: bytes.length, progressPercent: 100,
    completedAt: Date.now() - 60_000, statusInfo: WAITING_FOR_EXTRACTION
  });
}

describe("other work next to a repair", () => {
  it("unpacks another package with one slot and treats the repaired archive like any other", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackages({
      first: [{ ...finished("a"), bytes: damagedRarBytes() }],
      second: [{ ...finished("b"), bytes: rarBytes() }]
    });
    const first = run(fixture, "first");
    await repairStarted("a.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    expect(fixture.item("a").statusInfo).toMatchObject({ phase: "extract_repair", name: "a.rar" });
    expect(activity(fixture, "first")).toBe("repair");
    expect([fixture.item("a").statusInfo?.percent, fixture.pkg("first").postProcess?.percent]).toEqual([undefined, undefined]);
    expect(fixture.pkg("first").status).toBe("extracting");

    await run(fixture, "second");
    expect([phase(fixture, "b"), fakeRar.repairing.has("a.rar"), phase(fixture, "a")]).toEqual(["extracted", true, "extract_repair"]);

    gate.open();
    await first;
    expect(fixture.item("a").statusInfo).toMatchObject({ phase: "extracted" });
    expect(fixture.item("a").statusInfo?.reason).toBeUndefined();
    expect(fixture.pkg("first").status).toBe("completed");
    expect(fs.readFileSync(path.join(fixture.pkg("first").extractDir, "a.mkv"), "utf8")).toBe("film");
    await waitUntil(() => !fs.existsSync(path.join(fixture.outputDir, "first", "a.rar")));
    expect(extractions("a.rar")).toBe(2);
  }, 40_000);

  it("shows an honest wait while another package is repaired", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackages({
      first: [{ ...finished("a"), bytes: damagedRarBytes() }],
      second: [{ ...finished("b"), bytes: damagedRarBytes() }, { ...finished("c"), bytes: rarBytes() }]
    });
    const first = run(fixture, "first");
    await repairStarted("a.rar");
    const second = run(fixture, "second");
    await waitUntil(() => activity(fixture, "second") === "repair_wait" && fixture.internal.packagePostProcessActive === 0, 10_000);
    expect([phase(fixture, "b"), phase(fixture, "c")]).toEqual(["extract_repair_wait", "extracted"]);
    expect(fixture.pkg("second").postProcess).toMatchObject({ completed: 1, total: 2 });
    expect(fakeRar.repairs).toEqual(["a.rar"]);
    gate.open();
    await Promise.all([first, second]);
    expect(fakeRar.repairs).toEqual(["a.rar", "b.rar"]);
    expect([fakeRar.mostRepairsAtOnce, phase(fixture, "a"), phase(fixture, "b")]).toEqual([1, "extracted", "extracted"]);
  }, 40_000);

  it("goes on with archives of the same package that become ready in the meantime", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }, pending("b"), pending("c")] });
    const task = run(fixture, "first");
    await repairStarted("a.rar");
    for (const itemId of ["b", "c"]) {
      finishDownload(fixture, "first", itemId, rarBytes());
      void run(fixture, "first");
      await waitUntil(() => phase(fixture, itemId) === "extracted", 10_000);
      expect([phase(fixture, "a"), fakeRar.repairing.has("a.rar")]).toEqual(["extract_repair", true]);
    }
    await waitUntil(() => activity(fixture, "first") === "repair");
    expect(fixture.pkg("first").status).toBe("extracting");
    gate.open();
    await task;
    expect([phase(fixture, "a"), fixture.pkg("first").status, fakeRar.repairs]).toEqual(["extracted", "completed", ["a.rar"]]);
  }, 60_000);

  it("notices a changed package while it waits for the repair", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }, pending("b"), pending("c")] }, { autoExtractWhenStopped: true });
    const task = run(fixture, "first");
    await repairStarted("a.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    finishDownload(fixture, "first", "b", rarBytes());
    fixture.internal.notePackageReadinessChanged("first");
    await waitUntil(() => phase(fixture, "b") === "extracted", 10_000);
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    expect([phase(fixture, "a"), activity(fixture, "first"), fakeRar.repairs]).toEqual(["extract_repair", "repair", ["a.rar"]]);
    finishDownload(fixture, "first", "c", rarBytes());
    gate.open();
    await task;
    await waitUntil(() => phase(fixture, "a") === "extracted", 10_000);
  }, 40_000);

  it("shares its place with a waiting package without ending the repair", async () => {
    const repair = createGate();
    const extraction = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: repair.promise } });
    fakeRar.archives.set("b.rar", { gate: extraction.promise });
    const fixture = createPackages({
      first: [{ ...finished("a"), bytes: damagedRarBytes() }, pending("b"), pending("c"), pending("d")],
      second: [pending("x")]
    });
    const first = run(fixture, "first");
    await repairStarted("a.rar");
    finishDownload(fixture, "first", "b", rarBytes());
    void run(fixture, "first");
    await waitUntil(() => fakeRar.running.has("b.rar"), 10_000);
    finishDownload(fixture, "second", "x", rarBytes());
    const second = run(fixture, "second");
    for (const itemId of ["c", "d"]) {
      finishDownload(fixture, "first", itemId, rarBytes());
      fixture.internal.updatePackageReadiness(fixture.pkg("first"));
      void run(fixture, "first");
    }
    extraction.open();
    await second;
    await waitUntil(() => ["b", "c", "d"].every((itemId) => phase(fixture, itemId) === "extracted"), 20_000);
    expect(fakeRar.started.filter((archive) => archive !== "a.rar")).toEqual(["b.rar", "c.rar", "x.rar", "d.rar"]);
    expect([phase(fixture, "a"), fakeRar.repairing.has("a.rar"), fakeRar.repairs]).toEqual(["extract_repair", true, ["a.rar"]]);
    repair.open();
    await first;
    expect([phase(fixture, "a"), fixture.pkg("first").status, fakeRar.repairs]).toEqual(["extracted", "completed", ["a.rar"]]);
  }, 60_000);

  it("keeps the repair state when the user presses start", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }] });
    const task = run(fixture, "first");
    await repairStarted("a.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    await fixture.internal.triggerPendingExtractionsAsync();
    await waitUntil(() => phase(fixture, "a") === "extract_repair" && activity(fixture, "first") === "repair");
    expect([fakeRar.repairs, extractions("a.rar")]).toEqual([["a.rar"], 1]);
    gate.open();
    await task;
    expect(phase(fixture, "a")).toBe("extracted");
  }, 40_000);

  it("retries archives that waited for disk space during the repair", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    fakeRar.archives.set("b.rar", { exitCode: 9, output: "There is not enough space on the disk" });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }, { ...finished("b"), bytes: rarBytes() }] });
    const task = run(fixture, "first");
    await repairStarted("a.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    expect([phase(fixture, "a"), phase(fixture, "b"), activity(fixture, "first")]).toEqual(["extract_repair", "extract_disk", "repair"]);
    fakeRar.archives.set("b.rar", {});
    fixture.internal.retryDiskWaitingPackages(Date.now(), true);
    await waitUntil(() => phase(fixture, "b") === "extracted", 10_000);
    expect([phase(fixture, "a"), fakeRar.repairing.has("a.rar")]).toEqual(["extract_repair", true]);
    gate.open();
    await task;
    expect([phase(fixture, "a"), fixture.pkg("first").status]).toEqual(["extracted", "completed"]);
  }, 40_000);

  it("does not hold back downloads", async () => {
    fakeRar.archives.set("a0.rar", { repair: { gate: FOREVER } });
    const names = Array.from({ length: 6 }, (_, index) => `a${index}`);
    const fixture = createPackages(Object.fromEntries(names.map((name) => [name, [{ ...finished(name), bytes: damagedRarBytes() }]])));
    for (const name of names) void run(fixture, name);
    await waitUntil(() => names.every((name) => ["repair", "repair_wait"].includes(activity(fixture, name) || "")), 20_000);
    expect(fixture.internal.isPostProcessBackpressureActive()).toBe(false);
    expect(await fixture.internal.getExtractionDiskFloorBytesAsync(fixture.outputDir)).toBe(0);
    expect(fixture.internal.getExtractionDiskFloorBytes(fixture.outputDir)).toBe(0);
    expect(await fixture.internal.hasPendingMkvOrNestedWorkAsync()).toBe(false);
    expect(names.map((name) => fixture.internal.getPackageProgressInfo(fixture.pkg(name)).hasActiveWork)).toEqual(names.map(() => false));
  }, 40_000);
});

describe("a new download before a repair", () => {
  it("repairs only after the second damage", async () => {
    const fixture = createPackages({ first: [{ ...finished("a", { archiveRecoveryRedownloads: 0 }), bytes: damagedRarBytes() }] });
    await run(fixture, "first");
    expect(fixture.item("a")).toMatchObject({ status: "queued", archiveRecoveryRedownloads: 1, statusInfo: { phase: "redownload" } });
    expect(fakeRar.repairs).toEqual([]);

    finishDownload(fixture, "first", "a", damagedRarBytes());
    await run(fixture, "first");
    expect(fakeRar.repairs).toEqual(["a.rar"]);
    expect([phase(fixture, "a"), fixture.pkg("first").status]).toEqual(["extracted", "completed"]);
  }, 40_000);
});

describe("a repair that does not help", () => {
  it.each(["damaged", "timeout"] as const)("is not repeated by the hybrid and the full pass, only on request (%s)", async (result) => {
    if (result === "timeout") limits.attemptMs = 150;
    fakeRar.archives.set("a.rar", { repair: result === "timeout" ? { gate: FOREVER } : { result: "still-damaged" } });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }, pending("b")] });
    await run(fixture, "first");
    const finalError = { phase: "extract_error", reason: "crc_error", name: "a.rar" };
    expect(fixture.item("a").statusInfo).toMatchObject(finalError);
    expect(fixture.item("a").statusInfo?.retryable).toBeUndefined();
    const attempts = extractions("a.rar");
    expect(fs.existsSync(path.join(fixture.root, "state", "rd_repair_memory.json"))).toBe(true);

    finishDownload(fixture, "first", "b", rarBytes());
    await run(fixture, "first");
    expect([phase(fixture, "b"), fixture.pkg("first").status]).toEqual(["extracted", "failed"]);
    expect(fixture.item("a").statusInfo).toMatchObject(finalError);
    expect([fakeRar.repairs.length, extractions("a.rar")]).toEqual([1, attempts]);
    expect([fixture.internal.isPostProcessBackpressureActive(), await fixture.internal.getExtractionDiskFloorBytesAsync(fixture.outputDir)]).toEqual([false, 0]);
    await fixture.internal.triggerPendingExtractionsAsync();
    expect(fixture.internal.packagePostProcessTasks.size).toBe(0);

    for (const request of ["retryExtraction", "extractNow"] as const) {
      const before = fakeRar.repairs.length;
      fixture.manager[request]("first");
      await waitUntil(() => fixture.internal.packagePostProcessTasks.size === 0, 20_000);
      expect(fakeRar.repairs.length).toBe(before + 1);
      expect(fixture.item("a").statusInfo).toMatchObject(finalError);
    }
  }, 60_000);

  it("keeps the result of the other archives while it runs", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    fakeRar.archives.set("b.rar", { exitCode: 3, output: "b.rar: checksum error in film.mkv" });
    const fixture = createPackages({
      first: [{ ...finished("a"), bytes: damagedRarBytes() }, { ...finished("b"), bytes: rarBytes() }, { ...finished("c"), bytes: rarBytes() }]
    });
    const task = run(fixture, "first");
    await repairStarted("a.rar");
    await waitUntil(() => activity(fixture, "first") === "repair");
    expect([phase(fixture, "b"), phase(fixture, "c"), phase(fixture, "a")]).toEqual(["extract_error", "extracted", "extract_repair"]);
    expect(fixture.item("b").statusInfo?.retryable).toBeUndefined();
    const attempts = extractions("b.rar");
    gate.open();
    await task;
    expect([phase(fixture, "a"), phase(fixture, "b"), fixture.pkg("first").status]).toEqual(["extracted", "extract_error", "failed"]);
    expect(extractions("b.rar")).toBe(attempts);
  }, 40_000);
});

describe("a damaged archive inside an archive", () => {
  it.each([
    ["repaired", "full"], ["repaired", "hybrid"], ["nothing", "full"]
  ] as const)("holds back the outer archive until its repair is over (%s, %s)", async (result, pass) => {
    const gate = createGate();
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "outer.mkv": "film" } });
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" }, repair: { gate: gate.promise, result } });
    const fixture = createPackages({
      first: [{ ...finished("outer"), bytes: rarBytes() }, ...(pass === "hybrid" ? [pending("b")] : [])]
    });
    const task = run(fixture, "first");
    await repairStarted("inner.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    expect(phase(fixture, "outer")).toBe("extract_repair");
    gate.open();
    await task;
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    expect([fakeRar.repairs, extractions("outer.rar")]).toEqual([["inner.rar"], 1]);
    expect(fixture.item("outer").statusInfo).toMatchObject(result === "repaired"
      ? { phase: "extracted" }
      : { phase: "extract_error", reason: "nested_archive", name: "inner.rar" });
    expect(fs.existsSync(path.join(fixture.pkg("first").extractDir, "inner.mkv"))).toBe(result === "repaired");
    if (result === "repaired") await waitUntil(() => !fs.existsSync(path.join(fixture.outputDir, "first", "outer.rar")), 10_000);
    else expect(fs.existsSync(path.join(fixture.outputDir, "first", "outer.rar"))).toBe(true);
  }, 60_000);

  it("repairs a leftover inner archive once and extracts it before the package ends", async () => {
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" } });
    fakeRar.archives.set("outer.rar", { files: { "outer.mkv": "film" } });
    const fixture = createPackages({ first: [{ ...finished("outer"), bytes: rarBytes() }] });
    fixture.file(path.join("extract", "first", "outer", "inner.rar"), damagedRarBytes());
    await run(fixture, "first");
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    expect([fakeRar.repairs, phase(fixture, "outer"), fixture.pkg("first").status]).toEqual([["inner.rar"], "extracted", "completed"]);
    expect(fs.existsSync(path.join(fixture.pkg("first").extractDir, "outer", "inner.mkv"))).toBe(true);
  }, 60_000);
});

describe("the end of a repair", () => {
  it.each(["stop", "package off", "package removed", "shutdown"] as const)("ends at once on %s", async (reason) => {
    fakeRar.archives.set("a.rar", { repair: { gate: FOREVER } });
    const fixture = createPackages({
      first: [{ ...finished("a"), bytes: damagedRarBytes() }],
      second: [{ ...finished("b"), bytes: damagedRarBytes() }]
    });
    const tasks = [run(fixture, "first"), run(fixture, "second")];
    await repairStarted("a.rar");
    await waitUntil(() => activity(fixture, "second") === "repair_wait", 10_000);
    if (reason === "stop") fixture.manager.stop();
    if (reason === "shutdown") fixture.manager.prepareForShutdown();
    if (reason === "package off") for (const id of ["second", "first"]) fixture.manager.togglePackage(id);
    if (reason === "package removed") for (const id of ["second", "first"]) fixture.manager.cancelPackage(id);
    await Promise.all(tasks);
    expect([[...fakeRar.repairing], environment.leftovers(), rarRepairLane.snapshot().active, rarRepairLane.snapshot().waiting]).toEqual([[], [], 0, 0]);
    expect([fixture.internal.packagePostProcessActive, fixture.internal.packagePostProcessWaiters.length, fixture.internal.packageRepairs.size]).toEqual([0, 0, 0]);
    expect(fixture.internal.diskReservations.getReservedBytesByVolume().values().reduce((total: number, bytes: number) => total + bytes, 0)).toBe(0);
    if (reason === "package removed") expect(fixture.pkg("first")).toBeUndefined();
    else {
      expect([phase(fixture, "a"), phase(fixture, "b")]).toEqual(["extract_paused", "extract_paused"]);
      expect([activity(fixture, "first"), activity(fixture, "second")]).toEqual([undefined, undefined]);
    }
  }, 40_000);

  it("starts again after a package was switched off and on", async () => {
    fakeRar.archives.set("a.rar", { repair: { gate: FOREVER } });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }] });
    const task = run(fixture, "first");
    await repairStarted("a.rar");
    fixture.manager.togglePackage("first");
    await task;
    fakeRar.archives.set("a.rar", {});
    fixture.manager.togglePackage("first");
    await fixture.internal.triggerPendingExtractionsAsync();
    await waitUntil(() => phase(fixture, "a") === "extracted", 20_000);
    expect(fakeRar.repairs).toHaveLength(2);
  }, 40_000);

  it("is visible in the program log", async () => {
    const lines: string[] = [];
    for (const level of ["info", "warn"] as const) vi.spyOn(logger, level).mockImplementation((message: string) => { lines.push(message); });
    const fixture = createPackages({ first: [{ ...finished("a"), bytes: damagedRarBytes() }] });
    await run(fixture, "first");
    expect(lines.filter((line) => line.startsWith("RAR-Wiederherstellung"))).toEqual([
      expect.stringMatching(/gestartet: archive=a\.rar/),
      expect.stringMatching(/fertig: archive=a\.rar, Dauer=\d+ s/),
      expect.stringMatching(/erfolgreich geprüft: archive=a\.rar/)
    ]);
  }, 40_000);
});
