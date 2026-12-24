import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import { damagedRarBytes, fakeRar } from "./support/fake-rar-tool";
import { createManagerFixture, disposeFixtures, waitUntil } from "./support/manager-fixture";
import { createRepairEnvironment, type RepairEnvironment } from "./support/repair-environment";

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
  vi.restoreAllMocks();
  environment.dispose();
});

it("saves the new download of a damaged archive soon after its file was deleted, also with a long list", async () => {
  fakeRar.archives.set("a.rar", {});
  const fixture = createManagerFixture({
    settings: { autoExtract: true, hybridExtract: true, cleanupMode: "delete" },
    files: { "downloads/first/a.rar": damagedRarBytes() },
    packages: [{ id: "first", items: [{ id: "a", fileName: "a.rar", status: "completed", statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000 }] }]
  });
  fixture.internal.session.running = true;
  Object.defineProperty(fixture.internal, "itemCount", { get: () => 2000, set: () => undefined });
  fixture.internal.clearPersistTimer();
  fixture.internal.persistNow();
  const sessionFile = fixture.internal.storagePaths.sessionFile;
  const savedStatus = (): string => JSON.parse(fs.readFileSync(sessionFile, "utf8")).items.a.status;
  await waitUntil(() => fs.existsSync(sessionFile) && savedStatus() === "completed", 5_000);
  const archivePath = path.join(fixture.pkg("first").outputDir, "a.rar");
  void fixture.internal.runPackagePostProcessing("first");
  await waitUntil(() => !fs.existsSync(archivePath), 10_000);
  await waitUntil(() => savedStatus() === "queued", 2_000);
  expect(savedStatus()).toBe("queued");
}, 30_000);

it("deletes the damaged file only after the new download was saved", async () => {
  fakeRar.archives.set("a.rar", {});
  const fixture = createManagerFixture({
    settings: { autoExtract: true, hybridExtract: true, cleanupMode: "delete" },
    files: { "downloads/first/a.rar": damagedRarBytes() },
    packages: [{ id: "first", items: [{ id: "a", fileName: "a.rar", status: "completed", statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000 }] }]
  });
  fixture.internal.session.running = true;
  const sessionFile = fixture.internal.storagePaths.sessionFile;
  const savedStatus = (): string => JSON.parse(fs.readFileSync(sessionFile, "utf8")).items.a.status;
  fixture.internal.persistNow();
  await waitUntil(() => fs.existsSync(sessionFile) && savedStatus() === "completed", 5_000);
  const remove = fs.promises.rm.bind(fs.promises);
  const savedAtRemoval: string[] = [];
  vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
    if (String(target).endsWith(".quarantine")) savedAtRemoval.push(savedStatus());
    return remove(target, options);
  });
  void fixture.internal.runPackagePostProcessing("first");
  await waitUntil(() => savedAtRemoval.length > 0, 10_000);
  expect(savedAtRemoval).toEqual(["queued"]);
  await waitUntil(() => fs.readdirSync(fixture.pkg("first").outputDir).length === 0, 5_000);
}, 30_000);

it("loads a damaged archive again when the app ended before that was saved", async () => {
  fakeRar.archives.set("a.rar", {});
  const fixture = createManagerFixture({
    settings: { autoExtract: true, hybridExtract: true, cleanupMode: "delete" },
    files: { "downloads/first/a.rar.crc-recovery-11111111-2222-4333-8444-555555555555.quarantine": damagedRarBytes() },
    packages: [{ id: "first", items: [{ id: "a", fileName: "a.rar", status: "completed", statusInfo: { phase: "extract_queued" }, totalBytes: damagedRarBytes().length, downloadedBytes: damagedRarBytes().length, completedAt: Date.now() - 60_000 }] }]
  });
  fixture.internal.session.running = true;
  await fixture.internal.runPackagePostProcessing("first");
  await waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 10_000);
  expect([fixture.item("a").status, fixture.item("a").archiveRecoveryRedownloads]).toEqual(["queued", 1]);
}, 30_000);
