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
