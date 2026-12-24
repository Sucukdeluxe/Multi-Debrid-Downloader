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
import { createManagerFixture, createTempRoot, disposeFixtures, waitUntil, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";
import { createGate, createRepairEnvironment, type RepairEnvironment } from "./support/repair-environment";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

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
const repairStarted = (archive: string): Promise<void> => waitUntil(() => fakeRar.repairing.has(archive), 10_000);

async function interruptNestedRepair(fixture: ManagerFixture, result: "repaired" | "nothing"): Promise<{ finishRepair: () => void }> {
  const task = run(fixture, "first");
  await repairStarted("inner.rar");
  fixture.manager.togglePackage("first");
  await task;
  const gate = createGate();
  fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" }, repair: { gate: gate.promise, result } });
  fixture.manager.togglePackage("first");
  await fixture.internal.triggerPendingExtractionsAsync();
  await repairStarted("inner.rar");
  await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
  return { finishRepair: gate.open };
}

const outerOnDisk = (fixture: ManagerFixture): boolean => fs.existsSync(path.join(fixture.outputDir, "first", "outer.rar"));

describe("an interrupted repair inside an archive", () => {
  it.each([
    ["repaired", "full"], ["repaired", "hybrid"], ["nothing", "full"], ["nothing", "hybrid"]
  ] as const)("keeps the outer archive until the second repair is over (%s, %s)", async (result, pass) => {
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "outer.mkv": "film" } });
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" }, repair: { gate: FOREVER } });
    const fixture = createPackages({
      first: [{ ...finished("outer"), bytes: rarBytes() }, ...(pass === "hybrid" ? [pending("b")] : [])]
    });
    const { finishRepair } = await interruptNestedRepair(fixture, result);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([phase(fixture, "outer"), outerOnDisk(fixture)]).toEqual([expect.stringMatching(/^extract_repair/), true]);
    finishRepair();
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    if (result === "repaired") {
      expect(phase(fixture, "outer")).toBe("extracted");
      expect(fs.existsSync(path.join(fixture.pkg("first").extractDir, "inner.mkv"))).toBe(true);
      await waitUntil(() => !outerOnDisk(fixture), 10_000);
    } else {
      expect(fixture.item("outer").statusInfo).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "inner.rar" });
      expect(outerOnDisk(fixture)).toBe(true);
    }
  }, 60_000);

  it("does not leave the outer archive waiting for a repair that was stopped", async () => {
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "outer.mkv": "film" } });
    fakeRar.archives.set("inner.rar", { repair: { gate: FOREVER } });
    const fixture = createPackages({ first: [{ ...finished("outer"), bytes: rarBytes() }] });
    await interruptNestedRepair(fixture, "nothing");
    fixture.manager.stop();
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    expect([phase(fixture, "outer"), outerOnDisk(fixture)]).toEqual(["extract_paused", true]);
  }, 60_000);

  it("does not count an archive as extracted while the repair of its known failure starts again", async () => {
    const gate = createGate();
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "outer.mkv": "film" } });
    fakeRar.archives.set("inner.rar", { repair: { result: "nothing" } });
    const fixture = createPackages({ first: [{ ...finished("outer"), bytes: rarBytes() }] });
    await run(fixture, "first");
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    expect(phase(fixture, "outer")).toBe("extract_error");
    resetRarRepairMemoryForTests();
    fakeRar.archives.set("inner.rar", { repair: { gate: gate.promise, result: "nothing" } });
    const task = run(fixture, "first");
    await repairStarted("inner.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([phase(fixture, "outer"), outerOnDisk(fixture)]).not.toEqual(["extracted", false]);
    gate.open();
    await task;
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    expect([phase(fixture, "outer"), outerOnDisk(fixture)]).toEqual(["extract_error", true]);
  }, 60_000);
});

describe("a repair whose inner archive disappears", () => {
  it("still moves the finished video to the library", async () => {
    const gate = createGate();
    fakeRar.archives.set("outer.rar", { files: { "outer.mkv": Buffer.alloc(4096, 7) } });
    fakeRar.archives.set("inner.rar", { repair: { gate: gate.promise, result: "nothing" } });
    const libraryDir = path.join(createTempRoot(), "library");
    const fixture = createPackages({ first: [{ ...finished("outer"), bytes: rarBytes() }] }, { collectMkvToLibrary: true, mkvLibraryDir: libraryDir });
    const inner = fixture.file(path.join("extract", "first", "inner.rar"), damagedRarBytes());
    const task = run(fixture, "first");
    await repairStarted("inner.rar");
    fs.rmSync(inner);
    gate.open();
    await task;
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    await waitUntil(() => fs.existsSync(path.join(libraryDir, "outer.mkv")), 5_000);
  }, 60_000);
});

describe("a repair that ends while another archive of the package fails", () => {
  it.each(["nothing", "repaired"] as const)("does not count the outer archive as extracted before the result was used (%s)", async (result) => {
    const repairGate = createGate();
    const failureGate = createGate();
    fakeRar.archives.set("outer.rar", { files: { "inner.rar": damagedRarBytes(), "outer.mkv": "film" } });
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" }, repair: { gate: repairGate.promise, result } });
    fakeRar.archives.set("b.rar", { gate: failureGate.promise });
    fakeRar.archives.set("c.rar", { files: { "c.mkv": "film" } });
    const fixture = createPackages({
      first: [{ ...finished("outer"), bytes: rarBytes() }, { ...pending("b"), archiveRecoveryRedownloads: 0 }, pending("c")]
    }, { maxParallelExtract: 2 });
    const finishDownload = (itemId: string, bytes: Buffer): void => {
      const item = fixture.item(itemId);
      item.targetPath = fixture.file(path.join("downloads", "first", item.fileName), bytes);
      Object.assign(item, { status: "completed", downloadedBytes: bytes.length, totalBytes: bytes.length, progressPercent: 100 });
      fixture.internal.noteItemDownloadCompleted(item, fixture.pkg("first"));
      void run(fixture, "first");
    };
    const task = run(fixture, "first");
    await repairStarted("inner.rar");
    await waitUntil(() => fixture.internal.packagePostProcessActive === 0);
    finishDownload("b", damagedRarBytes());
    await waitUntil(() => fakeRar.running.has("b.rar"), 10_000);
    repairGate.open();
    await waitUntil(() => phase(fixture, "outer") === "extract_queued", 10_000);
    finishDownload("c", rarBytes());
    await waitUntil(() => phase(fixture, "c") === "extracted" && phase(fixture, "outer") === "extract_finalize", 10_000);
    failureGate.open();
    await task;
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    if (result === "nothing") {
      expect(fixture.item("outer").statusInfo).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "inner.rar" });
      expect(outerOnDisk(fixture)).toBe(true);
    } else {
      expect([phase(fixture, "outer"), fs.existsSync(path.join(fixture.pkg("first").extractDir, "inner.mkv"))]).toEqual(["extracted", true]);
    }
  }, 60_000);
});
