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

const WAITING_FOR_EXTRACTION = { phase: "extract_queued" } as const;

const finished = (id: string, spec: Partial<ItemSpec> = {}): ItemSpec => ({
  id, fileName: `${id}.rar`, status: "completed", statusInfo: WAITING_FOR_EXTRACTION, completedAt: Date.now() - 60_000, archiveRecoveryRedownloads: 1, ...spec
});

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
const extractions = (archive: string): number => fakeRar.calls.filter((call) => call.archive === archive && call.args[0] === "x").length;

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

describe("an archive that is loaded again while its package is still being unpacked", () => {
  it.each([true, false])("unpacks the new file instead of blaming it for the damage of the old one (ready archives first: %s)", async (hybridExtract) => {
    const gate = createGate();
    for (const name of ["a", "c"]) fakeRar.archives.set(`${name}.rar`, { files: { [`${name}.mkv`]: "film" } });
    fakeRar.archives.set("b.rar", { gate: gate.promise });
    const damaged = { archiveRecoveryRedownloads: 0, bytes: damagedRarBytes() };
    const fixture = createPackages({
      first: [{ ...finished("a"), ...damaged }, { ...finished("c"), ...damaged }, { ...finished("b"), bytes: rarBytes() }]
    }, { hybridExtract, maxParallelExtract: 3 });
    const loadAgain = (itemId: string): Promise<void> => {
      finishDownload(fixture, "first", itemId, rarBytes());
      fixture.internal.noteItemDownloadCompleted(fixture.item(itemId), fixture.pkg("first"));
      return run(fixture, "first");
    };
    const task = run(fixture, "first");
    await waitUntil(() => fixture.item("a").status === "queued" && fixture.item("c").status === "queued", 10_000);
    fixture.item("c").status = "downloading";
    void loadAgain("a");
    gate.open();
    await task;
    expect(phase(fixture, "a")).not.toBe("extract_error");
    await loadAgain("c");
    await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);
    expect([phase(fixture, "a"), phase(fixture, "b"), phase(fixture, "c"), fixture.pkg("first").status]).toEqual(["extracted", "extracted", "extracted", "completed"]);
    expect(fs.readdirSync(fixture.pkg("first").extractDir).filter((name) => name.endsWith(".mkv")).sort()).toEqual(["a.mkv", "b.mkv", "c.mkv"]);
  }, 60_000);
});
