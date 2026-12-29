import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const RAR_BIN = "C:\\Program Files\\WinRAR\\Rar.exe";
const HAS_REAL_BINARIES = (() => {
  if (process.platform !== "win32" || !fs.existsSync(RAR_BIN)) return false;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

let cachedDualAudioMkv: Buffer | null = null;
let cachedSingleGermanMkv: Buffer | null = null;

function createDualAudioMkvBuffer(): Buffer {
  if (cachedDualAudioMkv) return cachedDualAudioMkv;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-sim-mkv-"));
  try {
    const out = path.join(tmp, "dual.mkv");
    execFileSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.4:r=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
      "-f", "lavfi", "-i", "sine=frequency=880:duration=0.4",
      "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
      "-c:v", "mpeg4", "-c:a", "aac", "-b:a", "32k",
      "-metadata:s:a:0", "language=ger",
      "-metadata:s:a:1", "language=eng",
      out
    ], { stdio: "ignore", windowsHide: true });
    cachedDualAudioMkv = fs.readFileSync(out);
    return cachedDualAudioMkv;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function createSingleGermanMkvBuffer(): Buffer {
  if (cachedSingleGermanMkv) return cachedSingleGermanMkv;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-sim-mkv1-"));
  try {
    const out = path.join(tmp, "single.mkv");
    execFileSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.4:r=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "mpeg4", "-c:a", "aac", "-b:a", "32k",
      "-metadata:s:a:0", "language=ger",
      out
    ], { stdio: "ignore", windowsHide: true });
    cachedSingleGermanMkv = fs.readFileSync(out);
    return cachedSingleGermanMkv;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function probeStreams(mkvPath: string): Array<{ codec_type: string; tags?: { language?: string } }> {
  const raw = execFileSync("ffprobe", [
    "-v", "error",
    "-show_entries", "stream=codec_type:stream_tags=language",
    "-of", "json",
    mkvPath
  ], { encoding: "utf8", windowsHide: true });
  return JSON.parse(raw).streams || [];
}

function packRar(cwd: string, archivePath: string, relativeInputs: string[], extraArgs: string[] = []): void {
  execFileSync(RAR_BIN, ["a", "-r", "-m0", "-idq", ...extraArgs, archivePath, ...relativeInputs], {
    cwd,
    stdio: "ignore",
    windowsHide: true
  });
}

function createSimEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-e2e-sim-"));
  roots.push(root);
  const downloadsRoot = path.join(root, "downloads");
  const extractRoot = path.join(downloadsRoot, "_entpackt");
  const libraryDir = path.join(downloadsRoot, "_mkv");
  fs.mkdirSync(downloadsRoot, { recursive: true });
  fs.mkdirSync(extractRoot, { recursive: true });
  fs.mkdirSync(libraryDir, { recursive: true });
  return { root, downloadsRoot, extractRoot, libraryDir };
}

function createServerLikeManager(
  root: string,
  downloadsRoot: string,
  extractRoot: string,
  libraryDir: string,
  session = emptySession(),
  overrides: Record<string, unknown> = {}
) {
  const manager = new DownloadManager(
    {
      ...defaultSettings(),
      token: "rd-token",
      outputDir: downloadsRoot,
      extractDir: extractRoot,
      mkvLibraryDir: libraryDir,
      autoExtract: true,
      autoExtractWhenStopped: false,
      autoRename4sf4sj: true,
      keepGermanAudioOnly: true,
      germanAudioMode: "tag",
      collectMkvToLibrary: true,
      createExtractSubfolder: true,
      hybridExtract: true,
      cleanupMode: "delete",
      extractConflictMode: "overwrite",
      removeLinkFilesAfterExtract: true,
      removeSamplesAfterExtract: true,
      enableIntegrityCheck: true,
      completedCleanupPolicy: "package_done",
      failedExtractionCleanupMinutes: 10,
      maxParallelExtract: 2,
      ...overrides
    },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internal = manager as any;
  vi.spyOn(internal, "persistSoon").mockImplementation(() => undefined);
  vi.spyOn(internal, "persistNow").mockImplementation(() => undefined);
  vi.spyOn(internal, "emitState").mockImplementation(() => undefined);
  internal.fileStabilizeMinAgeMs = 0;
  internal.diskReservations.reserve = vi.fn(async () => ({ release: vi.fn() }));
  return { manager, internal };
}

async function waitForPackageSettled(internal: any, packageId: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (internal.hasPackageLifecycleWork(packageId)) {
    if (Date.now() > deadline) {
      throw new Error(`Timeout waiting for package lifecycle work: ${packageId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

function makeCompletedItem(packageId: string, id: string, targetPath: string, fullStatus = "Fertig", at = Date.now()): DownloadItem {
  const size = fs.existsSync(targetPath) ? fs.statSync(targetPath).size : 1024;
  return {
    id,
    packageId,
    url: `https://example.invalid/${packageId}/${id}`,
    provider: "realdebrid",
    status: "completed",
    retries: 0,
    speedBps: 0,
    downloadedBytes: size,
    totalBytes: size,
    progressPercent: 100,
    fileName: path.basename(targetPath),
    targetPath,
    resumable: true,
    attempts: 1,
    lastError: "",
    fullStatus,
    createdAt: at,
    updatedAt: at
  };
}

describe.skipIf(!HAS_REAL_BINARIES)("real-binary end-to-end next-run simulation", () => {
  it("Scenario 1: handles partial CRC failure, multi-part RAR, nested subfolder split RAR, Subs/Proof/.r18/Sample/Link, real ffmpeg remux, and timed cleanup with zero leftovers", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const pkgName = "Nova.S01.German.DL.720p.WEB.x264-GROUP";
    const outputDir = path.join(downloadsRoot, pkgName);
    const extractDir = path.join(extractRoot, pkgName);
    fs.mkdirSync(outputDir, { recursive: true });

    const stage = path.join(root, "stage");
    const dualMkv = createDualAudioMkvBuffer();

    const ep1Stage = path.join(stage, "ep1");
    const ep1Dir = path.join(ep1Stage, "Nova.S01E01.German.DL.720p.WEB.x264-GROUP");
    fs.mkdirSync(path.join(ep1Dir, "Subs"), { recursive: true });
    fs.mkdirSync(path.join(ep1Dir, "Proof"), { recursive: true });
    fs.mkdirSync(path.join(ep1Dir, "Sample"), { recursive: true });
    fs.writeFileSync(path.join(ep1Dir, "nova.s01e01.german.dl.720p.web.x264-group.mkv"), dualMkv);
    fs.writeFileSync(path.join(ep1Dir, "Subs", "nova.s01e01-subs.rar"), Buffer.alloc(1024, 9));
    fs.writeFileSync(path.join(ep1Dir, "Proof", "nova.s01e01-proof.rar"), Buffer.alloc(1024, 8));
    fs.writeFileSync(path.join(ep1Dir, "Sample", "nova.s01e01-sample.mkv"), dualMkv);
    fs.writeFileSync(path.join(ep1Dir, "nova.s01e01.r18"), Buffer.alloc(1024, 7));
    fs.writeFileSync(path.join(ep1Dir, "nova.s01e01.nfo"), "release info ".repeat(1200));
    fs.writeFileSync(path.join(ep1Dir, "links.url"), "[InternetShortcut]\r\nURL=https://example.invalid\r\n");
    packRar(ep1Stage, path.join(outputDir, "group-nova-s01e01.rar"), ["Nova.S01E01.German.DL.720p.WEB.x264-GROUP"], ["-v12k"]);

    const ep2Stage = path.join(stage, "ep2");
    fs.mkdirSync(ep2Stage, { recursive: true });
    fs.writeFileSync(path.join(ep2Stage, "Nova.S01E02.German.DL.720p.WEB.x264-GROUP.mkv"), Buffer.concat([dualMkv, Buffer.alloc(4096, 5)]));
    const ep2Rar = path.join(outputDir, "group-nova-s01e02.rar");
    packRar(ep2Stage, ep2Rar, ["Nova.S01E02.German.DL.720p.WEB.x264-GROUP.mkv"]);
    const ep2Bytes = fs.readFileSync(ep2Rar);
    ep2Bytes[Math.floor(ep2Bytes.length * 0.6)] ^= 0xff;
    fs.writeFileSync(ep2Rar, ep2Bytes);

    const ep3InnerStage = path.join(stage, "ep3-inner");
    fs.mkdirSync(ep3InnerStage, { recursive: true });
    fs.writeFileSync(path.join(ep3InnerStage, "Nova.S01E03.German.DL.720p.WEB.x264-GROUP.mkv"), dualMkv);
    const ep3OuterStage = path.join(stage, "ep3-outer");
    const ep3NestedSubdir = path.join(ep3OuterStage, "Nova.S01E03.German.DL.720p.WEB.x264-GROUP");
    fs.mkdirSync(ep3NestedSubdir, { recursive: true });
    packRar(ep3InnerStage, path.join(ep3NestedSubdir, "group-nova-s01e03.rar"), ["Nova.S01E03.German.DL.720p.WEB.x264-GROUP.mkv"], ["-vn", "-v10k"]);
    const ep3OuterRar = path.join(outputDir, "group-nova-s01e03.rar");
    packRar(ep3OuterStage, ep3OuterRar, ["Nova.S01E03.German.DL.720p.WEB.x264-GROUP"]);

    const archiveFiles = fs.readdirSync(outputDir).sort();
    expect(archiveFiles.some((f) => /\.part1\.rar$/i.test(f))).toBe(true);
    expect(archiveFiles.some((f) => /\.part2\.rar$/i.test(f))).toBe(true);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-nova",
      name: pkgName,
      outputDir,
      extractDir,
      status: "downloading",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-nova"];
    session.packages["pkg-nova"] = pkg;
    for (const [idx, file] of archiveFiles.entries()) {
      const id = `item-${idx}`;
      const item = makeCompletedItem("pkg-nova", id, path.join(outputDir, file), "Fertig", now);
      if (file === "group-nova-s01e02.rar") {
        item.archiveRecoveryRedownloads = 1;
      }
      session.items[id] = item;
      pkg.itemIds.push(id);
    }

    const { manager, internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.runPackagePostProcessing("pkg-nova");
    await waitForPackageSettled(internal, "pkg-nova");

    const mkvs = fs.readdirSync(libraryDir).sort();
    expect(mkvs).toEqual([
      "Nova.S01E01.German.720p.WEB.x264-GROUP.mkv",
      "Nova.S01E03.German.720p.WEB.x264-GROUP.mkv"
    ]);
    for (const mkv of mkvs) {
      const streams = probeStreams(path.join(libraryDir, mkv));
      const audio = streams.filter((s) => s.codec_type === "audio");
      expect(audio).toHaveLength(1);
      expect(audio[0].tags?.language).toBe("ger");
    }

    expect(fs.readdirSync(extractRoot)).toEqual([]);
    const remainingInOutput = fs.readdirSync(outputDir).filter((f) => !f.startsWith(".rd_extract_progress_"));
    expect(remainingInOutput).toEqual(["group-nova-s01e02.rar"]);

    expect(await manager.cleanupFailedExtractionArchives(Date.now() + 15 * 60_000)).toBe(1);
    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
    expect(fs.readdirSync(extractRoot)).toEqual([]);
    expect(Object.keys(session.packages)).toEqual([]);
    expect(Object.keys(session.items)).toEqual([]);
  }, 30_000);

  it("Scenario 2: still runs nested extraction, audio strip, sample/residual cleanup, and partial outer cleanup when Hybrid already extracted E01-E02 and only E03 fails final extract", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const pkgName = "Vega.S01.German.DL.720p.WEB.x264-GROUP";
    const outputDir = path.join(downloadsRoot, pkgName);
    const extractDir = path.join(extractRoot, pkgName);
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });

    const dualMkv = createDualAudioMkvBuffer();
    const ep1Subdir = path.join(extractDir, "Vega.S01E01.German.DL.720p.WEB.x264-GROUP");
    const ep2Subdir = path.join(extractDir, "Vega.S01E02.German.DL.720p.WEB.x264-GROUP");
    fs.mkdirSync(path.join(ep1Subdir, "Subs"), { recursive: true });
    fs.mkdirSync(path.join(ep1Subdir, "Sample"), { recursive: true });
    fs.mkdirSync(ep2Subdir, { recursive: true });

    const ep1Mkv = path.join(ep1Subdir, "Vega.S01E01.German.DL.720p.WEB.x264-GROUP.mkv");
    fs.writeFileSync(ep1Mkv, dualMkv);
    await recordVerifiedExtractionOutput(extractDir, ep1Mkv);
    fs.writeFileSync(path.join(ep1Subdir, "Subs", "vega.s01e01-subs.rar"), "subs");
    fs.writeFileSync(path.join(ep1Subdir, "Sample", "vega.s01e01-sample.mkv"), dualMkv);
    fs.writeFileSync(path.join(ep1Subdir, "vega.s01e01.r18"), "orphan-r18");

    const ep2Nested = path.join(ep2Subdir, "vega.s01e02.zip");
    const zip = new AdmZip();
    zip.addFile("Vega.S01E02.German.DL.720p.WEB.x264-GROUP.mkv", dualMkv);
    fs.writeFileSync(ep2Nested, zip.toBuffer());
    await recordVerifiedExtractionOutput(extractDir, ep2Nested);

    const ep1Outer = path.join(outputDir, "group-vega-s01e01.rar");
    const ep2Outer = path.join(outputDir, "group-vega-s01e02.rar");
    const ep3Outer = path.join(outputDir, "group-vega-s01e03.rar");
    fs.writeFileSync(ep1Outer, Buffer.alloc(1024, 1));
    fs.writeFileSync(ep2Outer, Buffer.alloc(1024, 2));
    const stage3 = path.join(root, "stage3");
    fs.mkdirSync(stage3, { recursive: true });
    fs.writeFileSync(path.join(stage3, "ep3.mkv"), Buffer.concat([dualMkv, Buffer.alloc(2048, 3)]));
    packRar(stage3, ep3Outer, ["ep3.mkv"]);
    const bad = fs.readFileSync(ep3Outer);
    bad[Math.floor(bad.length * 0.6)] ^= 0xff;
    fs.writeFileSync(ep3Outer, bad);
    fs.writeFileSync(
      path.join(outputDir, ".rd_extract_progress_pkg-vega.json"),
      JSON.stringify({ completedArchives: ["group-vega-s01e01.rar", "group-vega-s01e02.rar"] })
    );

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-vega",
      name: pkgName,
      outputDir,
      extractDir,
      status: "downloading",
      itemIds: ["e1", "e2", "e3"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-vega"];
    session.packages["pkg-vega"] = pkg;
    session.items.e1 = makeCompletedItem("pkg-vega", "e1", ep1Outer, "Entpackt - Done (1.0s)", now);
    session.items.e2 = makeCompletedItem("pkg-vega", "e2", ep2Outer, "Entpackt - Done (1.0s)", now);
    const e3 = makeCompletedItem("pkg-vega", "e3", ep3Outer, "Fertig", now);
    e3.archiveRecoveryRedownloads = 1;
    session.items.e3 = e3;

    const { manager, internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.runPackagePostProcessing("pkg-vega");
    await waitForPackageSettled(internal, "pkg-vega");

    expect(fs.readdirSync(libraryDir).sort()).toEqual([
      "Vega.S01E01.German.720p.WEB.x264-GROUP.mkv",
      "Vega.S01E02.German.720p.WEB.x264-GROUP.mkv"
    ]);
    expect(fs.existsSync(ep1Outer)).toBe(false);
    expect(fs.existsSync(ep2Outer)).toBe(false);
    expect(fs.existsSync(ep3Outer)).toBe(true);
    expect(fs.readdirSync(extractRoot)).toEqual([]);

    expect(await manager.cleanupFailedExtractionArchives(Date.now() + 15 * 60_000)).toBe(1);
    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
    expect(Object.keys(session.packages)).toEqual([]);
  }, 30_000);

  it("Scenario 3: replaces stale failed remuxOperations on retry success, does not re-add .DL. during Auto-Rename, and removes the completed package from the queue", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const pkgName = "Orion.S01.German.DL.720p.WEB.x264-GROUP";
    const outputDir = path.join(downloadsRoot, pkgName);
    const extractDir = path.join(extractRoot, pkgName);
    const ep1Dir = path.join(extractDir, "Orion.S01E01.German.DL.720p.WEB.x264-GROUP");
    const ep2Dir = path.join(extractDir, "Orion.S01E02.German.DL.720p.WEB.x264-GROUP");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(ep1Dir, { recursive: true });
    fs.mkdirSync(ep2Dir, { recursive: true });

    const ep1Mkv = path.join(ep1Dir, "Orion.S01E01.German.DL.720p.WEB.x264-GROUP.mkv");
    const ep2Mkv = path.join(ep2Dir, "Orion.S01E02.German.720p.WEB.x264-GROUP.mkv");
    fs.writeFileSync(ep1Mkv, createDualAudioMkvBuffer());
    fs.writeFileSync(ep2Mkv, createSingleGermanMkvBuffer());
    await recordVerifiedExtractionOutput(extractDir, ep1Mkv);
    await recordVerifiedExtractionOutput(extractDir, ep2Mkv);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-orion",
      name: pkgName,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: ["e1", "e2"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      remuxOperations: [
        {
          id: "stale-fail-1",
          fileName: "Orion.S01E01.German.DL.720p.WEB.x264-GROUP.mkv",
          startedAt: now - 60_000,
          completedAt: now - 59_000,
          durationMs: 1000,
          status: "failed",
          errorCategory: "Speicherplatz"
        }
      ]
    };
    session.packageOrder = ["pkg-orion"];
    session.packages["pkg-orion"] = pkg;
    session.items.e1 = makeCompletedItem("pkg-orion", "e1", path.join(outputDir, "orion-e01.rar"), "Entpackt - Done (1.0s)", now);
    session.items.e2 = makeCompletedItem("pkg-orion", "e2", path.join(outputDir, "orion-e02.rar"), "Entpackt - Done (1.0s)", now);

    const { internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.runDeferredPostExtraction("pkg-orion", pkg, 2, 0, true, 0);

    expect(fs.readdirSync(libraryDir).sort()).toEqual([
      "Orion.S01E01.German.720p.WEB.x264-GROUP.mkv",
      "Orion.S01E02.German.720p.WEB.x264-GROUP.mkv"
    ]);
    expect(pkg.remuxOperations?.some((op) => op.status === "failed")).toBe(false);
    expect(pkg.remuxOperations?.map((op) => op.fileName)).toEqual([
      "Orion.S01E01.German.720p.WEB.x264-GROUP.mkv"
    ]);
    expect(pkg.status).toBe("completed");
    expect(session.packages["pkg-orion"]).toBeUndefined();
    expect(fs.readdirSync(extractRoot)).toEqual([]);
    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
  }, 20_000);

  it("Scenario 4: removes >270-char Windows Subs paths in extractDir and Thumbs.db in outputDir", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const pkgName = "LongSeriesTitle.2026.S02.German.DL.720p.BluRay.x264-VERYLONGRELEASEGROUPNAME";
    const outputDir = path.join(downloadsRoot, pkgName);
    const extractDir = path.join(extractRoot, pkgName);
    const epFolder = "LongSeriesTitle.2026.S02E06.Extended.Episode.Subtitle.German.DL.720p.BluRay.x264-VERYLONGRELEASEGROUPNAME";
    const subsDir = path.join(extractDir, epFolder, "Subs");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(subsDir, { recursive: true });

    const deepSubsRar = path.join(subsDir, "longseriestitle.2026.s02e06.extended.episode.subtitle.german.dl.720p.bluray.x264-verylongreleasegroupname.subs.rar");
    expect(deepSubsRar.length).toBeGreaterThan(270);
    fs.writeFileSync(deepSubsRar, "subs-payload");
    const epMkv = path.join(extractDir, epFolder, "LongSeriesTitle.2026.S02E06.German.720p.BluRay.x264-GROUP.mkv");
    fs.writeFileSync(epMkv, createSingleGermanMkvBuffer());
    await recordVerifiedExtractionOutput(extractDir, epMkv);
    await recordVerifiedExtractionOutput(extractDir, deepSubsRar);
    fs.writeFileSync(path.join(outputDir, "Thumbs.db"), "explorer-cache");

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-long",
      name: pkgName,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: ["e1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-long"];
    session.packages["pkg-long"] = pkg;
    session.items.e1 = makeCompletedItem("pkg-long", "e1", path.join(outputDir, "long.rar"), "Entpackt - Done (1.0s)", now);

    const { internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.runDeferredPostExtraction("pkg-long", pkg, 1, 0, true, 0);

    expect(fs.readdirSync(libraryDir)).toHaveLength(1);
    expect(fs.readdirSync(extractRoot)).toEqual([]);
    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
    expect(session.packages["pkg-long"]).toBeUndefined();
  }, 20_000);

  it("Scenario 5: removes empty outputDir after collecting a direct (non-archive) MKV package", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const pkgName = "DirectShow.S01.German.720p.WEB.x264-GROUP";
    const outputDir = path.join(downloadsRoot, pkgName);
    const extractDir = path.join(extractRoot, pkgName);
    fs.mkdirSync(outputDir, { recursive: true });
    const directMkv = path.join(outputDir, "DirectShow.S01E01.German.720p.WEB.x264-GROUP.mkv");
    fs.writeFileSync(directMkv, createSingleGermanMkvBuffer());

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-direct",
      name: pkgName,
      outputDir,
      extractDir,
      status: "downloading",
      itemIds: ["d1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-direct"];
    session.packages["pkg-direct"] = pkg;
    session.items.d1 = makeCompletedItem("pkg-direct", "d1", directMkv, "Fertig", now);

    const { internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.runPackagePostProcessing("pkg-direct");
    await waitForPackageSettled(internal, "pkg-direct");

    expect(fs.readdirSync(libraryDir)).toEqual(["DirectShow.S01E01.German.720p.WEB.x264-GROUP.mkv"]);
    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
    expect(fs.readdirSync(extractRoot)).toEqual([]);
    expect(session.packages["pkg-direct"]).toBeUndefined();
  }, 20_000);

  it("Scenario 6: cleans up an all-failed package completely (outputDir, extractDir, progress file, queue) after expiry", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const pkgName = "Broken.S01.German.720p.WEB.x264-GROUP";
    const outputDir = path.join(downloadsRoot, pkgName);
    const extractDir = path.join(extractRoot, pkgName);
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });

    const stage = path.join(root, "stage-broken");
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(path.join(stage, "Broken.S01E01.mkv"), Buffer.concat([createSingleGermanMkvBuffer(), Buffer.alloc(2048, 4)]));
    const badRar = path.join(outputDir, "broken-s01e01.rar");
    packRar(stage, badRar, ["Broken.S01E01.mkv"]);
    const raw = fs.readFileSync(badRar);
    raw[Math.floor(raw.length * 0.6)] ^= 0xff;
    fs.writeFileSync(badRar, raw);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-broken",
      name: pkgName,
      outputDir,
      extractDir,
      status: "downloading",
      itemIds: ["b1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-broken"];
    session.packages["pkg-broken"] = pkg;
    const item = makeCompletedItem("pkg-broken", "b1", badRar, "Fertig", now);
    item.archiveRecoveryRedownloads = 1;
    session.items.b1 = item;

    const { manager, internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.runPackagePostProcessing("pkg-broken");
    await waitForPackageSettled(internal, "pkg-broken");

    expect(fs.existsSync(badRar)).toBe(true);
    expect(await manager.cleanupFailedExtractionArchives(Date.now() + 15 * 60_000)).toBe(1);
    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
    expect(fs.readdirSync(extractRoot)).toEqual([]);
    expect(Object.keys(session.packages)).toEqual([]);
  }, 20_000);

  it("Scenario 7: startup crash recovery removes stale staging dirs, nested remux temps + empty subdirs + .rd_verified_extraction.json, and orphan progress markers", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createSimEnv();
    const oldTime = new Date(Date.now() - 120_000);

    const staleStaging = path.join(extractRoot, ".mdd-extract-0123456789ab-crash1");
    fs.mkdirSync(staleStaging, { recursive: true });
    fs.writeFileSync(path.join(staleStaging, "partial.mkv"), "partial");
    fs.utimesSync(staleStaging, oldTime, oldTime);

    const crashedPkg = path.join(extractRoot, "Crashed.S01.German.DL.720p.WEB.x264-GROUP");
    const crashedEp = path.join(crashedPkg, "Crashed.S01E01");
    fs.mkdirSync(crashedEp, { recursive: true });
    const staleRemux = path.join(crashedEp, "~rd1234abcd.mkv");
    fs.writeFileSync(staleRemux, "remux-temp");
    fs.utimesSync(staleRemux, oldTime, oldTime);
    fs.writeFileSync(path.join(crashedPkg, ".rd_verified_extraction.json"), JSON.stringify({ version: 1, files: {} }));

    const orphanDl = path.join(downloadsRoot, "Removed.S01");
    fs.mkdirSync(orphanDl, { recursive: true });
    fs.writeFileSync(path.join(orphanDl, ".rd_extract_progress_gone-pkg-id.json"), "{}");

    const { internal } = createServerLikeManager(root, downloadsRoot, extractRoot, libraryDir, emptySession());
    await internal.cleanupStaleWorkingFiles(Date.now());

    expect(fs.readdirSync(downloadsRoot).sort()).toEqual(["_entpackt", "_mkv"]);
    expect(fs.readdirSync(extractRoot)).toEqual([]);
  }, 15_000);
});
