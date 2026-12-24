import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { logger } from "../src/main/logger";
import { rarRepairLane } from "../src/main/rar-repair";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import type { AppSettings } from "../src/shared/types";
import { damagedRarBytes, fakeRar, rarBytes } from "./support/fake-rar-tool";
import { createManagerFixture, disposeFixtures, waitUntil, type ManagerFixture } from "./support/manager-fixture";
import { createGate, createRepairEnvironment, type Gate, type RepairEnvironment } from "./support/repair-environment";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

const FOREVER = new Promise<never>(() => undefined);
let environment: RepairEnvironment;

beforeEach(() => {
  environment = createRepairEnvironment();
  resetRarRepairMemoryForTests();
});

afterEach(async () => {
  await disposeFixtures();
  await vi.waitFor(() => expect({
    leftovers: environment.leftovers(),
    lane: rarRepairLane.snapshot().active + rarRepairLane.snapshot().waiting,
    slots: extractionLimiter.snapshot().active + extractionLimiter.snapshot().waiting,
    repairing: [...fakeRar.repairing]
  }).toEqual({ leftovers: [], lane: 0, slots: 0, repairing: [] }), { timeout: 5_000 });
  vi.restoreAllMocks();
  environment.dispose();
});

function createPackages(packages: Record<string, Record<string, Buffer>>, settings: Partial<AppSettings> = {}): ManagerFixture {
  const files: Record<string, Buffer> = {};
  for (const [packageId, archives] of Object.entries(packages)) {
    for (const [name, bytes] of Object.entries(archives)) {
      files[path.join("downloads", packageId, `${name}.rar`)] = bytes;
      if (!fakeRar.archives.has(`${name}.rar`)) fakeRar.archives.set(`${name}.rar`, {});
    }
  }
  return createManagerFixture({
    files,
    packages: Object.entries(packages).map(([id, archives]) => ({
      id,
      items: Object.keys(archives).map((name) => ({
        id: name, status: "completed", statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000, archiveRecoveryRedownloads: 1
      }))
    })),
    settings: { autoExtract: true, hybridExtract: true, maxParallelExtract: 1, cleanupMode: "delete", autoExtractWhenStopped: false, ...settings }
  });
}

function addDamagedInnerArchive(): void {
  fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "outer.mkv": "film" } });
  fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" } });
}

const run = (fixture: ManagerFixture, packageId = "first"): Promise<void> => fixture.internal.runPackagePostProcessing(packageId);
const phase = (fixture: ManagerFixture, itemId: string): string | undefined => fixture.item(itemId)?.statusInfo?.phase;
const repairStarted = (archive: string): Promise<void> => waitUntil(() => fakeRar.repairing.has(archive), 10_000);
const extractedFile = (fixture: ManagerFixture, name: string): boolean => fs.existsSync(path.join(fixture.extractDir, "first", name));

async function finishes(fixture: ManagerFixture, itemId: string): Promise<void> {
  await waitUntil(() => fixture.pkg("first").status === "completed" && !fixture.internal.hasPackageLifecycleWork("first"), 10_000).catch(() => undefined);
  expect([phase(fixture, itemId), fixture.pkg("first").status, fixture.internal.packagePostProcessActive]).toEqual(["extracted", "completed", 0]);
}

async function startRepairThatEndsLate(): Promise<{ fixture: ManagerFixture; task: Promise<void>; end: Gate }> {
  const end = createGate();
  fakeRar.archives.set("a.rar", { repair: { gate: FOREVER, end: end.promise } });
  const fixture = createPackages({ first: { a: damagedRarBytes() } });
  const task = run(fixture);
  await repairStarted("a.rar");
  return { fixture, task, end };
}

describe("restart while Rar.exe still ends", () => {
  const restarts: Record<string, (fixture: ManagerFixture) => Promise<unknown> | void> = {
    "stop and start": (fixture) => { fixture.manager.stop(); return fixture.manager.start(); },
    "stop and extract now": (fixture) => { fixture.manager.stop(); fixture.manager.extractNow("first"); },
    "stop and retry": (fixture) => { fixture.manager.stop(); fixture.manager.retryExtraction("first"); },
    "package off and on": (fixture) => {
      fixture.manager.togglePackage("first");
      fixture.manager.togglePackage("first");
      return fixture.internal.triggerPendingExtractionsAsync();
    }
  };

  it.each(Object.keys(restarts))("goes on after %s", async (name) => {
    const { fixture, task, end } = await startRepairThatEndsLate();
    await restarts[name](fixture);
    fakeRar.archives.set("a.rar", { repair: {} });
    end.open();
    await task;
    await finishes(fixture, "a");
  }, 30_000);
});

describe("inner archives of an extracted and deleted archive", () => {
  it("are repaired after a stop during their repair", async () => {
    addDamagedInnerArchive();
    fakeRar.archives.get("inner.rar")!.repair = { gate: FOREVER };
    const fixture = createPackages({ first: { outer: rarBytes() } });
    const task = run(fixture);
    await repairStarted("inner.rar");
    fixture.manager.stop();
    await task;
    fakeRar.archives.get("inner.rar")!.repair = {};
    await fixture.manager.start();
    await finishes(fixture, "outer");
    expect(extractedFile(fixture, "inner.mkv")).toBe(true);
  }, 30_000);

  it("are not repaired twice when archives are kept", async () => {
    addDamagedInnerArchive();
    const fixture = createPackages({ first: { outer: rarBytes() } }, { cleanupMode: "none" });
    await run(fixture);
    await finishes(fixture, "outer");
    expect([fakeRar.repairs, extractedFile(fixture, "inner.mkv")]).toEqual([["inner.rar"], true]);
  }, 30_000);

  it.each(["none", "delete"] as const)("are repaired in the deferred stage with cleanup mode %s", async (cleanupMode) => {
    addDamagedInnerArchive();
    fakeRar.archives.set("outer.rar", {});
    const gate = createGate();
    fakeRar.archives.get("inner.rar")!.repair = { gate: gate.promise };
    const fixture = createPackages({ first: { outer: rarBytes() } }, { cleanupMode });
    await run(fixture);
    await finishes(fixture, "outer");
    fixture.file(path.join("extract", "first", "inner.rar"), damagedRarBytes());
    const deferred = fixture.internal.runDeferredPostExtraction("first", fixture.pkg("first"), 1, 0, true, 0);
    await repairStarted("inner.rar");
    await waitUntil(() => fixture.pkg("first").postProcess?.phase === "repair");
    expect(fixture.pkg("first").postProcess?.names).toEqual(["inner.rar"]);
    gate.open();
    await deferred;
    await finishes(fixture, "outer");
    expect([fakeRar.repairs, extractedFile(fixture, "inner.mkv")]).toEqual([["inner.rar"], true]);
    expect(fixture.pkg("first").archiveOperations?.filter((operation) => operation.status !== "completed")).toEqual([]);
  }, 30_000);
});

describe("package result", () => {
  it("is not reported as failed when the package is switched off during a repair", async () => {
    fakeRar.archives.set("a.rar", { repair: { gate: FOREVER } });
    const fixture = createPackages({ first: { a: damagedRarBytes() } });
    const results: string[] = [];
    fixture.internal.onHistoryEntryCallback = (entry: { status: string }) => results.push(entry.status);
    const task = run(fixture);
    await repairStarted("a.rar");
    fixture.manager.togglePackage("first");
    await task;
    expect(fixture.pkg("first").status).not.toBe("failed");
    expect(results).toEqual([]);
    fakeRar.archives.set("a.rar", { repair: {} });
    fixture.manager.togglePackage("first");
    await fixture.internal.triggerPendingExtractionsAsync();
    await finishes(fixture, "a");
    expect(results).toEqual(["completed"]);
  }, 30_000);
});

describe("waiting time and disk space", () => {
  it("does not wait for the deleted file of an archive whose inner archive is repaired", async () => {
    const warnings: string[] = [];
    vi.spyOn(logger, "warn").mockImplementation((message: string) => { warnings.push(message); });
    addDamagedInnerArchive();
    const fixture = createPackages({ first: { a: damagedRarBytes(), outer: rarBytes() } });
    await run(fixture);
    await finishes(fixture, "outer");
    expect(warnings.filter((message) => message.includes("Settle"))).toEqual([]);
    expect([...fakeRar.repairs].sort()).toEqual(["a.rar", "inner.rar"]);
  }, 30_000);

  it("reserves space for the working copy and for extracting it", async () => {
    const fixture = createPackages({ first: {} });
    const reserved = (): number => [...fixture.internal.diskReservations.getReservedBytesByVolume().values()]
      .reduce((total: number, bytes) => total + Number(bytes), 0);
    const release = await fixture.internal.reserveRepairSpace("first", 200);
    expect(reserved()).toBe(210);
    release();
    expect(reserved()).toBe(0);
  });
});
