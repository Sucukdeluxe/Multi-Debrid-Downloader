import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractPackageArchives, type ExtractArchiveFailureInfo, type ExtractOptions } from "../src/main/extractor";
import { logger } from "../src/main/logger";
import { rarRepairLane } from "../src/main/rar-repair";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import { damagedRarBytes, fakeRar } from "./support/fake-rar-tool";
import { createRepairEnvironment, type RepairEnvironment } from "./support/repair-environment";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

let environment: RepairEnvironment;
let packageDir: string;

beforeEach(() => {
  environment = createRepairEnvironment();
  resetRarRepairMemoryForTests();
  packageDir = path.join(environment.tempDir, "package");
  fs.mkdirSync(packageDir);
  fs.writeFileSync(path.join(packageDir, "a.rar"), damagedRarBytes());
  fakeRar.archives.set("a.rar", {});
});

afterEach(() => {
  const state = [environment.leftovers(), rarRepairLane.snapshot().active, rarRepairLane.snapshot().waiting];
  vi.restoreAllMocks();
  environment.dispose();
  expect(state).toEqual([[], 0, 0]);
});

const systemError = (code: string): Error => Object.assign(new Error(`${code}: resource busy or locked`), { code });

async function extract(options: Partial<ExtractOptions> = {}): Promise<{ extracted: number; category?: string; errorText?: string; final: boolean }> {
  let failure: ExtractArchiveFailureInfo | undefined;
  const { extracted } = await extractPackageArchives({
    packageDir, targetDir: path.join(environment.tempDir, "out"), cleanupMode: "none", conflictMode: "overwrite",
    removeLinks: false, removeSamples: false, maxParallel: 1, onArchiveFailure: (info) => { failure = info; }, ...options
  });
  return { extracted, category: failure?.category, errorText: failure?.errorText, final: failure?.repairFailed === true };
}

describe("a repair that failed for a passing reason", () => {
  it("is tried again after a system error at the working copy", async () => {
    const createFolder = fsPromises.mkdtemp.bind(fsPromises) as (prefix: string) => Promise<string>;
    let blocked = true;
    vi.spyOn(fsPromises, "mkdtemp").mockImplementation((async (prefix: string) => {
      if (blocked && prefix.includes("mdd-rar-recovery-")) throw systemError("EBUSY");
      return createFolder(prefix);
    }) as typeof fsPromises.mkdtemp);
    expect(await extract()).toMatchObject({ extracted: 0, category: "crc_error", final: false });
    blocked = false;
    expect(await extract()).toMatchObject({ extracted: 1 });
  }, 20_000);

  it("is tried again when Windows ended the program", async () => {
    fakeRar.archives.set("a.rar", { repair: { result: "nothing", exitCode: 0x40010004 } });
    expect(await extract()).toMatchObject({ extracted: 0, category: "crc_error", final: false });
    fakeRar.archives.set("a.rar", {});
    expect(await extract()).toMatchObject({ extracted: 1 });
  }, 20_000);

  it("is tried again when the repaired files could not be moved to their place", async () => {
    const lines: string[] = [];
    for (const level of ["info", "warn"] as const) vi.spyOn(logger, level).mockImplementation((message: string) => { lines.push(message); });
    const failed = await extract({ publishOutput: async () => { throw systemError("EBUSY"); } });
    expect(failed).toMatchObject({ extracted: 0, final: false, errorText: expect.stringContaining("EBUSY") });
    expect(lines.filter((line) => line.startsWith("RAR-Wiederherstellung")).at(-1)).toMatch(/nicht übernommen: archive=a\.rar, Dauer=\d+ s, Grund=EBUSY/);
    expect(await extract()).toMatchObject({ extracted: 1 });
    expect(fakeRar.repairs).toHaveLength(2);
  }, 20_000);
});

describe("files that change during a repair", () => {
  it("are not taken for the files that could not be repaired", async () => {
    fakeRar.archives.set("a.rar", { repair: { result: "nothing" } });
    fakeRar.onRepairStart = () => {
      fs.writeFileSync(path.join(packageDir, "a.rar"), damagedRarBytes({ content: "another download " }));
    };
    expect(await extract()).toMatchObject({ extracted: 0, final: false });
    fakeRar.onRepairStart = undefined;
    fakeRar.archives.set("a.rar", {});
    expect(await extract()).toMatchObject({ extracted: 1 });
  }, 20_000);
});
