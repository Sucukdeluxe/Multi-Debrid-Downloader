import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import { fakeRar, rarBytes } from "./support/fake-rar-tool";
import { createManagerFixture, createTempRoot, disposeFixtures } from "./support/manager-fixture";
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

async function unpack(ownerless: readonly string[], own: ReadonlyArray<{ part: number; name: string }>, hybridExtract: boolean) {
  const root = createTempRoot();
  const outputDir = path.join(root, "downloads", "show");
  fs.mkdirSync(outputDir, { recursive: true });
  for (const name of [...ownerless, ...own.map((entry) => entry.name)]) {
    fs.writeFileSync(path.join(outputDir, name), rarBytes());
    fakeRar.archives.set(name, { files: { "show.mkv": "film" } });
  }
  const fixture = createManagerFixture({
    root,
    packages: [{
      id: "first", outputDir, extractDir: path.join(root, "extract", "show"), name: "show",
      items: own.map(({ part, name }) => ({
        id: name, fileName: `show.part${part}.rar`, targetPath: path.join(outputDir, name), status: "completed",
        statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000, archiveRecoveryRedownloads: 1
      }))
    }],
    settings: { autoExtract: true, hybridExtract, maxParallelExtract: 1, cleanupMode: "delete", autoExtractWhenStopped: false }
  });
  await fixture.internal.runPackagePostProcessing("first");
  await Promise.all([...fixture.internal.packageDeferredPostProcessTasks.get("first") ?? []]);
  await fixture.internal.cleanupQueue;
  return {
    unpacked: fs.existsSync(path.join(fixture.pkg("first").extractDir, "show.mkv")),
    phases: own.map(({ name }) => fixture.item(name).statusInfo?.phase),
    status: fixture.pkg("first").status
  };
}

describe("volumes in the package folder that belong to no link", () => {
  it.each([
    ["a complete older copy", ["show.part1.rar", "show.part2.rar"], [" (1)"], true],
    ["a complete older copy", ["show.part1.rar", "show.part2.rar"], [" (1)"], false],
    ["only the first older volume", ["show.part1.rar"], [" (1)"], true],
    ["a complete older copy next to two own copies", ["show.part1.rar", "show.part2.rar"], [" (2)", " (1)"], true],
    ["a complete older copy next to two own copies", ["show.part1.rar", "show.part2.rar"], [" (2)", " (1)"], false]
  ] as const)("do not keep the loaded copy from being unpacked: %s (ownerless %j, own copies %j, ready archives first: %s)", async (_case, ownerless, copies, hybridExtract) => {
    const own = copies.flatMap((copy) => [1, 2].map((part) => ({ part, name: `show.part${part}${copy}.rar` })));
    expect(await unpack(ownerless, own, hybridExtract)).toEqual({ unpacked: true, phases: own.map(() => "extracted"), status: "completed" });
  }, 30_000);

  it.each([
    [["show.part1.rar"], ["show.part1 (1).rar", "show.part2.rar"], true],
    [["show.part1.rar"], ["show.part1 (1).rar", "show.part2.rar"], false],
    [["show.part1.rar", "show.part1 (1).rar"], ["show.part1 (2).rar", "show.part2.rar"], false],
    [["show.part2.rar"], ["show.part1.rar", "show.part2 (1).rar"], false]
  ] as const)("do not keep a set with one numbered volume from being unpacked (ownerless %j, own %j, ready archives first: %s)", async (ownerless, names, hybridExtract) => {
    const own = names.map((name, index) => ({ part: index + 1, name }));
    expect(await unpack(ownerless, own, hybridExtract)).toEqual({ unpacked: true, phases: ["extracted", "extracted"], status: "completed" });
  }, 30_000);
});
