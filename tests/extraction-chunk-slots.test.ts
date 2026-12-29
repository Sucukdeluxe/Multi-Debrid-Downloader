import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { extractPackageArchives, type ExtractOptions } from "../src/main/extractor";
import { getActiveDiskExtractionCount } from "../src/main/processing-budget";
import { createArchive, rarCommand } from "./support/dual-audio-archive";

const roots: string[] = [];
let isolatedTemp = "";

beforeAll(() => {
  isolatedTemp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-chunk-temp-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, isolatedTemp);
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(isolatedTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function season(name: string): { packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-chunk-"));
  roots.push(root);
  const packageDir = path.join(root, "paket");
  const folder = path.join(root, name);
  fs.mkdirSync(packageDir);
  fs.mkdirSync(folder);
  for (const episode of ["E01", "E02", "E03"]) {
    const video = path.join(root, `${name}.${episode}.mkv`);
    fs.writeFileSync(video, crypto.randomBytes(3_000_000));
    createArchive(path.join(folder, `${name}.${episode}.rar`), root, [path.basename(video)], ["-m0"]);
  }
  createArchive(path.join(packageDir, `${name}.rar`), root, [name], ["-m0", "-r"]);
  return { packageDir, targetDir: path.join(root, "ziel") };
}

function limitFreeSpace(bytes: number): void {
  vi.spyOn(fs.promises, "statfs").mockResolvedValue({
    type: 0, bsize: 1, blocks: 1e9, bfree: bytes, bavail: bytes, files: 1000, ffree: 1000
  } as fs.StatsFs);
}

const extract = (dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}) => extractPackageArchives({
  ...dirs, cleanupMode: "delete", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 1, ...options
});

describe.skipIf(!rarCommand)("archive unpacked in batches with one slot", () => {
  it("unpacks the nested archives of every batch", async () => {
    const dirs = season("Staffel");
    limitFreeSpace(5_000_000);
    const log: string[] = [];
    const slotsInCallbacks: number[] = [];
    const result = await extract(dirs, {
      onLog: (_level, message) => log.push(message),
      onNestedArchiveExtracted: async () => { slotsInCallbacks.push(extractionLimiter.snapshot().active); }
    });
    expect(result).toMatchObject({ extracted: 4, failed: 0 });
    expect(log.filter(line => line.startsWith("Chunk-Batch")).length).toBe(3);
    expect(fs.readdirSync(path.join(dirs.targetDir, "Staffel")).filter(name => !name.startsWith(".")).sort()).toEqual(["Staffel.E01.mkv", "Staffel.E02.mkv", "Staffel.E03.mkv"]);
    expect(slotsInCallbacks).toEqual([0, 0, 0]);
    expect([extractionLimiter.snapshot().active, getActiveDiskExtractionCount()]).toEqual([0, 0]);
  }, 60_000);

  it("finishes two such packages at the same time", async () => {
    const packages = [season("Eins"), season("Zwei")];
    limitFreeSpace(5_000_000);
    const results = await Promise.all(packages.map(dirs => extract(dirs)));
    expect(results).toEqual([expect.objectContaining({ extracted: 4, failed: 0 }), expect.objectContaining({ extracted: 4, failed: 0 })]);
    expect([extractionLimiter.snapshot().active, getActiveDiskExtractionCount()]).toEqual([0, 0]);
  }, 90_000);
});
