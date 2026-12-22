import fs from "node:fs/promises";
import fsSync from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { extractPackageArchives } from "../src/main/extractor";
import { keepFilePageCacheWarm } from "../src/main/file-cache-warmup";
import { rarRecoveryAttemptTimeoutMs, rarRecoveryTotalTimeoutMs } from "../src/main/rar-recovery";

const RAR_BIN = "C:\\Program Files\\WinRAR\\Rar.exe";
const HAS_RAR = fsSync.existsSync(RAR_BIN);
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function createDamagedArchive(damagedBytes: number): Promise<{ packageDir: string; targetDir: string; archive: string; video: Buffer }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-rr-real-"));
  roots.push(root);
  const packageDir = path.join(root, "package");
  await fs.mkdir(packageDir);
  const video = crypto.randomBytes(8 * MIB);
  await fs.writeFile(path.join(root, "show.s01e01.mkv"), video);
  const archive = path.join(packageDir, "show.s01e01.rar");
  execFileSync(RAR_BIN, ["a", "-m0", "-rr5", "-ep", "-idq", archive, path.join(root, "show.s01e01.mkv")], { windowsHide: true });
  const handle = await fs.open(archive, "r+");
  await handle.write(Buffer.alloc(damagedBytes, 0x5a), 0, damagedBytes, 3 * MIB);
  await handle.close();
  return { packageDir, targetDir: path.join(root, "out"), archive, video };
}

async function extract(packageDir: string, targetDir: string): Promise<{ extracted: number; failed: number; log: string[] }> {
  const log: string[] = [];
  const result = await extractPackageArchives({
    packageDir,
    targetDir,
    cleanupMode: "none",
    conflictMode: "overwrite",
    removeLinks: false,
    removeSamples: false,
    onLog: (_level, message) => { log.push(message); }
  });
  return { extracted: result.extracted, failed: result.failed, log: log.filter((line) => line.startsWith("RAR-Wiederherstellung")) };
}

describe("RAR repair time", () => {
  it("scales the time limits with the archive size and keeps them bounded", () => {
    expect(rarRecoveryAttemptTimeoutMs(863 * MIB)).toBeGreaterThanOrEqual(150_000);
    expect(rarRecoveryAttemptTimeoutMs(1_497 * MIB)).toBeGreaterThanOrEqual(230_000);
    expect(rarRecoveryAttemptTimeoutMs(200 * GIB)).toBe(600_000);
    expect(rarRecoveryTotalTimeoutMs(0)).toBe(180_000);
    expect(rarRecoveryTotalTimeoutMs(1_497 * MIB)).toBeGreaterThan(rarRecoveryAttemptTimeoutMs(1_497 * MIB));
    expect(rarRecoveryTotalTimeoutMs(200 * GIB)).toBe(900_000);
  });

  it("keeps reading the source again until the repair ends", async () => {
    const reads: string[] = [];
    let reachedThree: () => void = () => {};
    const three = new Promise<void>((resolve) => { reachedThree = resolve; });
    const warm = keepFilePageCacheWarm("source.rar", {
      intervalMs: 1,
      warm: async (file) => {
        reads.push(file);
        if (reads.length === 2) throw new Error("read failed");
        if (reads.length === 3) reachedThree();
      }
    });
    await three;
    await warm.stop();
    const afterStop = reads.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reads.length).toBe(afterStop);
    expect(new Set(reads)).toEqual(new Set(["source.rar"]));
  });

  it("stops waiting for the next read as soon as the extraction is cancelled", async () => {
    const controller = new AbortController();
    const warm = keepFilePageCacheWarm("source.rar", { signal: controller.signal, intervalMs: 60_000, warm: async () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const startedAt = Date.now();
    await warm.stop();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it.skipIf(!HAS_RAR)("extracts a damaged archive after repairing it", async () => {
    const f = await createDamagedArchive(4_096);
    const result = await extract(f.packageDir, f.targetDir);
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(result.log.at(-1)).toContain("erfolgreich geprüft");
    const files = (await fs.readdir(f.targetDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.name === "show.s01e01.mkv");
    expect(files).toHaveLength(1);
    expect((await fs.readFile(path.join(files[0].parentPath, files[0].name))).equals(f.video)).toBe(true);
  }, 60_000);

  it.skipIf(!HAS_RAR)("does not repeat a failed repair until the archive changes", async () => {
    const f = await createDamagedArchive(3 * MIB);
    const first = await extract(f.packageDir, f.targetDir);
    expect(first).toMatchObject({ extracted: 0, failed: 1 });
    expect(first.log.at(-1)).toContain("nicht erfolgreich");

    const second = await extract(f.packageDir, f.targetDir);
    expect(second).toMatchObject({ extracted: 0, failed: 1 });
    expect(second.log).toHaveLength(1);
    expect(second.log[0]).toContain("übersprungen");

    const redownloadedAt = new Date(Date.now() + 60_000);
    await fs.utimes(f.archive, redownloadedAt, redownloadedAt);
    const third = await extract(f.packageDir, f.targetDir);
    expect(third.log.some((line) => line.includes("auf Arbeitskopie"))).toBe(true);
  }, 120_000);
});
