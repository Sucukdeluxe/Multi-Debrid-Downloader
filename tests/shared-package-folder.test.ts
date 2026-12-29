import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import type { AppSettings } from "../src/shared/types";
import { damagedRarBytes, fakeRar, rarBytes } from "./support/fake-rar-tool";
import { createManagerFixture, createTempRoot, disposeFixtures, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";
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

const loaded = (id: string, spec: Partial<ItemSpec> = {}): ItemSpec => ({
  id, fileName: `${id}.rar`, status: "completed", statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000, archiveRecoveryRedownloads: 1, ...spec
});

const loading = (id: string, bytes: number): ItemSpec => ({
  id, fileName: `${id}.rar`, status: "downloading", downloadedBytes: bytes, totalBytes: bytes * 4
});

function createSharedFolder(packages: Record<string, ItemSpec[]>, files: Record<string, Buffer>, settings: Partial<AppSettings> = {}): ManagerFixture {
  const root = createTempRoot();
  const outputDir = path.join(root, "downloads", "show");
  const extractDir = path.join(root, "extract", "show");
  fs.mkdirSync(outputDir, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    fs.writeFileSync(path.join(outputDir, name), bytes);
    if (!fakeRar.archives.has(name)) fakeRar.archives.set(name, {});
  }
  return createManagerFixture({
    root,
    packages: Object.entries(packages).map(([id, items]) => ({
      id, outputDir, extractDir, name: "show",
      items: items.map((item) => ({ targetPath: path.join(outputDir, item.fileName!), ...item }))
    })),
    settings: { autoExtract: true, hybridExtract: true, maxParallelExtract: 1, cleanupMode: "delete", autoExtractWhenStopped: false, ...settings }
  });
}

const run = async (fixture: ManagerFixture, packageId: string): Promise<void> => {
  await fixture.internal.runPackagePostProcessing(packageId);
  await Promise.all([...fixture.internal.packageDeferredPostProcessTasks.get(packageId) ?? []]);
  await fixture.internal.cleanupQueue;
};
const phase = (fixture: ManagerFixture, itemId: string): string | undefined => fixture.item(itemId)?.statusInfo?.phase;
const onDisk = (fixture: ManagerFixture, name: string): boolean => fs.existsSync(path.join(fixture.outputDir, "show", name));

describe("a package with one archive next to archives of others", () => {
  it("keeps its damaged archive when the archive of another package is intact", async () => {
    fakeRar.archives.set("s01e01.rar", { repair: { result: "nothing" } });
    const fixture = createSharedFolder(
      { first: [loaded("s01e01")], second: [loaded("s01e02")] },
      { "s01e01.rar": damagedRarBytes(), "s01e02.rar": rarBytes() }
    );
    await run(fixture, "first");
    expect(phase(fixture, "s01e01")).toBe("extract_error");
    expect(onDisk(fixture, "s01e01.rar")).toBe(true);
  }, 30_000);

  it("does not load its archive again when the archive of another package is unfinished", async () => {
    const fixture = createSharedFolder(
      { first: [loaded("s01e02", { archiveRecoveryRedownloads: 0 })], second: [loading("s01e01", 40)] },
      { "s01e02.rar": rarBytes(), "s01e01.rar": damagedRarBytes() }
    );
    await run(fixture, "first");
    expect(fixture.item("s01e02").status).toBe("completed");
    expect(phase(fixture, "s01e02")).toBe("extracted");
    expect(fakeRar.started).toEqual(["s01e02.rar"]);
  }, 30_000);

  it("keeps its damaged archive when a file without a link is intact", async () => {
    fakeRar.archives.set("s01e02.rar", { repair: { result: "nothing" } });
    const fixture = createSharedFolder(
      { first: [loaded("s01e02")] },
      { "s01e02.rar": damagedRarBytes(), "s01e01.rar": rarBytes() }
    );
    await run(fixture, "first");
    expect(phase(fixture, "s01e02")).toBe("extract_error");
    expect(onDisk(fixture, "s01e02.rar")).toBe(true);
  }, 30_000);
});

describe("a package next to an archive whose name begins like its own archives", () => {
  it("keeps its damaged archive", async () => {
    fakeRar.archives.set("show.s01e02.rar", { repair: { result: "nothing" } });
    const fixture = createSharedFolder(
      { first: [loaded("show.s01e01"), loaded("show.s01e02")] },
      { "show.s01e01.rar": rarBytes(), "show.s01e02.rar": damagedRarBytes(), "show.rar": rarBytes() }
    );
    await run(fixture, "first");
    expect([phase(fixture, "show.s01e01"), phase(fixture, "show.s01e02")]).toEqual(["extracted", "extract_error"]);
    expect(onDisk(fixture, "show.s01e02.rar")).toBe(true);
  }, 30_000);
});

describe("a package whose archive is waiting under the same name in another package", () => {
  it("unpacks its own file and deletes it", async () => {
    fakeRar.archives.set("s01e01.rar", { files: { "s01e01.mkv": "video" } });
    const root = createTempRoot();
    const shared = { name: "show", outputDir: path.join(root, "downloads", "show"), extractDir: path.join(root, "extract", "show") };
    const fixture = createManagerFixture({
      root,
      settings: { autoExtract: true, hybridExtract: true, cleanupMode: "delete" },
      files: { "downloads/show/s01e01.rar": rarBytes() },
      packages: [
        { id: "first", ...shared, items: [loaded("s01e01", { targetPath: path.join(shared.outputDir, "s01e01.rar") })] },
        { id: "second", ...shared, items: [{ id: "again", fileName: "s01e01.rar", status: "queued" }] }
      ]
    });
    await run(fixture, "first");
    expect(fs.existsSync(path.join(shared.extractDir, "s01e01.mkv"))).toBe(true);
    expect(phase(fixture, "s01e01")).toBe("extracted");
    expect(fs.existsSync(path.join(shared.outputDir, "s01e01.rar"))).toBe(false);
  }, 30_000);
});

describe("the same multi volume release in two packages", () => {
  const release = (root: string, firstPart2: Partial<ItemSpec>, packageSettings: Partial<AppSettings> = {}): ManagerFixture => {
    const outputDir = path.join(root, "downloads", "show");
    const shared = { name: "show", outputDir, extractDir: path.join(root, "extract", "show") };
    const volume = (id: string, fileName: string, spec: Partial<ItemSpec> = {}): ItemSpec =>
      loaded(id, { fileName: fileName.replace(/ \(\d+\)/, ""), targetPath: path.join(outputDir, fileName), ...spec });
    return createManagerFixture({
      root,
      settings: { autoExtract: true, hybridExtract: true, cleanupMode: "delete", ...packageSettings },
      packages: [
        { id: "first", ...shared, items: [volume("a1", "show.part1.rar"), volume("a2", "show.part2.rar", firstPart2)] },
        { id: "second", ...shared, items: [volume("b1", "show.part1 (1).rar"), volume("b2", "show.part2 (1).rar")] }
      ]
    });
  };

  it.each([
    ["still loads", { status: "downloading", downloadedBytes: 4, totalBytes: 400, statusInfo: undefined }],
    ["failed", { status: "failed", downloadedBytes: 4, totalBytes: 400, statusInfo: undefined }]
  ] as const)("unpacks the complete copy when the other one %s", async (_name, part2) => {
    const root = createTempRoot();
    const outputDir = path.join(root, "downloads", "show");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "show.part1.rar"), rarBytes());
    fs.writeFileSync(path.join(outputDir, "show.part2.rar"), "Rar!");
    fs.writeFileSync(path.join(outputDir, "show.part1 (1).rar"), rarBytes());
    fs.writeFileSync(path.join(outputDir, "show.part2 (1).rar"), rarBytes());
    fakeRar.archives.set("show.part1.rar", { files: { "show.mkv": "video" } });
    fakeRar.archives.set("show.part1 (1).rar", { files: { "show.mkv": "video" } });
    const fixture = release(root, part2 as Partial<ItemSpec>);
    await run(fixture, "second");
    expect([phase(fixture, "b1"), phase(fixture, "b2")]).toEqual(["extracted", "extracted"]);
    expect(fs.existsSync(path.join(root, "extract", "show", "show.mkv"))).toBe(true);
    expect(fs.readdirSync(outputDir).sort()).toEqual(["show.part1.rar", "show.part2.rar"]);
  }, 30_000);
});
