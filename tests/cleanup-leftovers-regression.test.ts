import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager, isOrphanSplitArchiveFile } from "../src/main/download-manager";
import { removeSampleArtifacts } from "../src/main/cleanup";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { pruneVerifiedExtractionOutputs, recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import { logger } from "../src/main/logger";
import * as extractor from "../src/main/extractor";
import { processVideoFile } from "../src/main/video-processor";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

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

function createTestWorkspace(name = "Show.S01.GERMAN.720p.WEB-TEST") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-leftovers-"));
  roots.push(root);
  const downloadsRoot = path.join(root, "downloads");
  const extractRoot = path.join(downloadsRoot, "_entpackt");
  const libraryDir = path.join(downloadsRoot, "_mkv");
  const outputDir = path.join(downloadsRoot, name);
  const extractDir = path.join(extractRoot, name);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  fs.mkdirSync(libraryDir, { recursive: true });
  return { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name };
}

function createManager(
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
      autoRename4sf4sj: false,
      keepGermanAudioOnly: false,
      collectMkvToLibrary: true,
      cleanupMode: "delete",
      completedCleanupPolicy: "package_done",
      failedExtractionCleanupMinutes: 10,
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
  vi.spyOn(internal, "logPackageForPackage").mockImplementation(() => undefined);
  vi.spyOn(internal, "logRenameProcess").mockImplementation(() => undefined);
  internal.fileStabilizeMinAgeMs = 0;
  return { manager, internal };
}

describe("cleanup leftovers regressions", () => {
  it("cleans already-extracted outer archives during partial extract failure and removes all folders after failed archive expiry", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Alpha.S02.German.DL.720p.BluRay.x264-GROUP");
    const now = Date.now();
    const failedAt = now - 15 * 60_000;
    const ep1 = path.join(outputDir, "group-alpha-720p-s02e01.rar");
    const ep2Part1 = path.join(outputDir, "group-alpha-720p-s02e02.part1.rar");
    const ep2Part2 = path.join(outputDir, "group-alpha-720p-s02e02.part2.rar");
    const progressFile = path.join(outputDir, ".rd_extract_progress_pkg1.json");
    fs.writeFileSync(ep1, Buffer.alloc(512, 1));
    fs.writeFileSync(ep2Part1, Buffer.alloc(512, 2));
    fs.writeFileSync(ep2Part2, Buffer.alloc(512, 3));
    fs.writeFileSync(progressFile, JSON.stringify({ completedArchives: ["group-alpha-720p-s02e02.part1.rar"] }));

    const ep2Mkv = path.join(extractDir, "Alpha.S02E02.mkv");
    fs.writeFileSync(ep2Mkv, "verified video");
    await recordVerifiedExtractionOutput(extractDir, ep2Mkv);
    const subsDir = path.join(extractDir, "Subs");
    fs.mkdirSync(subsDir, { recursive: true });
    fs.writeFileSync(path.join(subsDir, "group-alpha-720p-s02e02-subs.rar"), "subs-archive");

    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg1",
      name,
      outputDir,
      extractDir,
      status: "failed",
      itemIds: ["ep1", "ep2a", "ep2b"],
      cancelled: false,
      enabled: true,
      createdAt: failedAt,
      updatedAt: failedAt
    };
    session.packageOrder = ["pkg1"];
    session.packages.pkg1 = pkg;
    const mkItem = (id: string, fileName: string, targetPath: string, fullStatus: string): DownloadItem => ({
      id,
      packageId: "pkg1",
      url: `https://example.invalid/${id}`,
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName,
      targetPath,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus,
      createdAt: failedAt,
      updatedAt: failedAt
    });
    session.items.ep1 = mkItem("ep1", "group-alpha-720p-s02e01.rar", ep1, "Entpack-Fehler [group-alpha-720p-s02e01.rar]: Checksum/CRC-Fehler im Archiv");
    session.items.ep2a = mkItem("ep2a", "group-alpha-720p-s02e02.part1.rar", ep2Part1, "Entpackt - Done (1.0s)");
    session.items.ep2b = mkItem("ep2b", "group-alpha-720p-s02e02.part2.rar", ep2Part2, "Entpackt - Done (1.0s)");

    const { manager, internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.executeDeferredPostExtraction("pkg1", pkg, 3, 0, true, 1);

    expect(fs.existsSync(ep2Part1)).toBe(false);
    expect(fs.existsSync(ep2Part2)).toBe(false);
    expect(fs.existsSync(ep1)).toBe(true);
    expect(fs.existsSync(path.join(libraryDir, "Alpha.S02E02.mkv"))).toBe(true);
    expect(fs.existsSync(extractDir)).toBe(false);

    expect(await manager.cleanupFailedExtractionArchives()).toBe(1);
    expect(fs.existsSync(ep1)).toBe(false);
    expect(fs.existsSync(progressFile)).toBe(false);
    expect(fs.existsSync(outputDir)).toBe(false);
    expect(session.packages.pkg1).toBeUndefined();
  });

  it("discovers, extracts, verifies, collects, and deletes nested archives inside episode subfolders while ignoring Subs/Proof archives", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Delta.S01.GERMAN.720p.WEB.h264-GROUP");
    const episodeDir = path.join(extractDir, "Delta.S01E04.GERMAN.720p.WEB.h264-GROUP");
    const subsDir = path.join(extractDir, "Subs");
    const proofDir = path.join(extractDir, "Proof");
    fs.mkdirSync(episodeDir, { recursive: true });
    fs.mkdirSync(subsDir, { recursive: true });
    fs.mkdirSync(proofDir, { recursive: true });

    const nestedZipPath = path.join(episodeDir, "delta.s01e04.zip");
    const nestedZip = new AdmZip();
    nestedZip.addFile("Delta.S01E04.GERMAN.720p.WEB.h264-GROUP.mkv", Buffer.from("nested-episode-4-video"));
    fs.writeFileSync(nestedZipPath, nestedZip.toBuffer());
    await recordVerifiedExtractionOutput(extractDir, nestedZipPath);

    const subsArchive = path.join(subsDir, "delta.s01e04-subs.rar");
    const proofArchive = path.join(proofDir, "delta.s01e04-proof.rar");
    fs.writeFileSync(subsArchive, "not-a-video-archive");
    fs.writeFileSync(proofArchive, "not-a-video-archive");

    const findNested = (extractor as any).findNestedArchiveCandidates;
    expect(typeof findNested).toBe("function");
    const foundNested: string[] = await findNested(extractDir);
    expect(foundNested).toEqual([nestedZipPath]);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-nested",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: ["outer"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-nested"];
    session.packages["pkg-nested"] = pkg;
    session.items.outer = {
      id: "outer",
      packageId: "pkg-nested",
      url: "https://example.invalid/outer",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "outer.rar",
      targetPath: path.join(outputDir, "outer.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.executeDeferredPostExtraction("pkg-nested", pkg, 1, 0, true, 1);

    expect(pkg.status).toBe("completed");
    expect(pkg.postProcessErrorCategory).toBeUndefined();
    expect(fs.existsSync(path.join(libraryDir, "Delta.S01E04.GERMAN.720p.WEB.h264-GROUP.mkv"))).toBe(true);
    expect(fs.readFileSync(path.join(libraryDir, "Delta.S01E04.GERMAN.720p.WEB.h264-GROUP.mkv"), "utf8")).toBe("nested-episode-4-video");
    expect(fs.existsSync(nestedZipPath)).toBe(false);
    expect(fs.existsSync(subsArchive)).toBe(false);
    expect(fs.existsSync(proofArchive)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
  });

  it("removes Subs/Proof archives, orphan split fragments (.r18/.r10), and .rd_verified_extraction.json in final collect even when 0 MKVs remain", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Gamma.S07.GERMAN.DL.720P.WEB.H264-GROUP");
    const ep2Dir = path.join(extractDir, "Gamma.S07E02");
    const ep4Dir = path.join(extractDir, "Gamma.S07E04");
    const subsDir = path.join(extractDir, "Subs");
    const proofDir = path.join(extractDir, "Proof");
    fs.mkdirSync(ep2Dir, { recursive: true });
    fs.mkdirSync(ep4Dir, { recursive: true });
    fs.mkdirSync(subsDir, { recursive: true });
    fs.mkdirSync(proofDir, { recursive: true });

    const orphanR18 = path.join(ep2Dir, "group-gamma.s07e02.r18");
    const orphanR10 = path.join(ep4Dir, "group-gamma.s07e04.r10");
    const subsRar = path.join(subsDir, "gamma.s07e02-subs.rar");
    const proofRar = path.join(proofDir, "gamma.s07e02-proof.rar");
    const nfoFile = path.join(ep2Dir, "gamma.s07e02.nfo");
    fs.writeFileSync(orphanR18, "stray-r18");
    fs.writeFileSync(orphanR10, "stray-r10");
    fs.writeFileSync(subsRar, "subs-rar");
    fs.writeFileSync(proofRar, "proof-rar");
    fs.writeFileSync(nfoFile, "nfo");
    await recordVerifiedExtractionOutput(extractDir, orphanR18);
    await recordVerifiedExtractionOutput(extractDir, subsRar);

    const outerArchive = path.join(outputDir, "keep-me-in-output.rar");
    fs.writeFileSync(outerArchive, "outer-rar");

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-residuals",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-residuals"];
    session.packages["pkg-residuals"] = pkg;

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.collectMkvFilesToLibrary("pkg-residuals", pkg, undefined, false);

    expect(fs.existsSync(orphanR18)).toBe(false);
    expect(fs.existsSync(orphanR10)).toBe(false);
    expect(fs.existsSync(subsRar)).toBe(false);
    expect(fs.existsSync(proofRar)).toBe(false);
    expect(fs.existsSync(nfoFile)).toBe(false);
    expect(fs.existsSync(path.join(extractDir, ".rd_verified_extraction.json"))).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
    expect(fs.existsSync(outerArchive)).toBe(true);
  });

  it("preserves intact non-auxiliary split archives (.rar + .r00) in extractDir during residual cleanup", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Intact.Nested.S01");
    const epDir = path.join(extractDir, "Intact.Nested.S01E01");
    fs.mkdirSync(epDir, { recursive: true });
    const mainRar = path.join(epDir, "episode.rar");
    const volR00 = path.join(epDir, "episode.r00");
    fs.writeFileSync(mainRar, "rar-header");
    fs.writeFileSync(volR00, "rar-vol");
    await recordVerifiedExtractionOutput(extractDir, mainRar);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-intact",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-intact"];
    session.packages["pkg-intact"] = pkg;

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.collectMkvFilesToLibrary("pkg-intact", pkg, undefined, false);

    expect(fs.existsSync(mainRar)).toBe(true);
    expect(fs.existsSync(volR00)).toBe(true);
    expect(fs.existsSync(extractDir)).toBe(true);
  });

  it("removes unknown extract directories left with empty episode subfolders and .rd_verified_extraction.json after stale remux temp cleanup", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createTestWorkspace("Active.Show.S01");
    const orphanPkgDir = path.join(extractRoot, "Epsilon.S01.German.DL.720p.BluRay.x264-GROUP");
    const orphanEpDir = path.join(orphanPkgDir, "Epsilon.S01E01");
    fs.mkdirSync(orphanEpDir, { recursive: true });
    const staleTemp = path.join(orphanEpDir, "~rd9abc1234.mkv");
    fs.writeFileSync(staleTemp, "partial-remux");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(staleTemp, oldTime, oldTime);
    fs.writeFileSync(path.join(orphanPkgDir, ".rd_verified_extraction.json"), JSON.stringify({ version: 1, files: {} }));

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, emptySession());
    await internal.cleanupStaleWorkingFiles(Date.now());

    expect(fs.existsSync(staleTemp)).toBe(false);
    expect(fs.existsSync(orphanEpDir)).toBe(false);
    expect(fs.existsSync(orphanPkgDir)).toBe(false);
  });

  it("deletes a top-level nested archive in extractDir after successful deferred nested extraction", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("TopLevel.Nested.S01");
    const nestedZipPath = path.join(extractDir, "episode01.zip");
    const nestedZip = new AdmZip();
    nestedZip.addFile("TopLevel.Nested.S01E01.mkv", Buffer.from("top-level-nested-payload"));
    fs.writeFileSync(nestedZipPath, nestedZip.toBuffer());
    await recordVerifiedExtractionOutput(extractDir, nestedZipPath);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-top-nested",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: ["outer"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["pkg-top-nested"];
    session.packages["pkg-top-nested"] = pkg;
    session.items.outer = {
      id: "outer",
      packageId: "pkg-top-nested",
      url: "https://example.invalid/outer",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "outer.rar",
      targetPath: path.join(outputDir, "outer.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await internal.executeDeferredPostExtraction("pkg-top-nested", pkg, 1, 0, true, 1);

    expect(fs.existsSync(nestedZipPath)).toBe(false);
    expect(fs.existsSync(path.join(libraryDir, "TopLevel.Nested.S01E01.mkv"))).toBe(true);
    expect(fs.existsSync(extractDir)).toBe(false);
  });

  it("cleans already-extracted outer archives and residual extractDir during cleanupFailedExtractionArchives when cleanupMode is delete", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Beta.S01.German.DD51.DL.720p.WEB.AVC-GROUP");
    const now = Date.now();
    const failedAt = now - 15 * 60_000;
    const failedRar = path.join(outputDir, "Beta.S01E09.part1.rar");
    const okPart1 = path.join(outputDir, "Beta.S01E13.part1.rar");
    const okPart2 = path.join(outputDir, "Beta.S01E13.part2.rar");
    const progressFile = path.join(outputDir, ".rd_extract_progress_pkg-beta.json");
    fs.writeFileSync(failedRar, Buffer.alloc(512, 1));
    fs.writeFileSync(okPart1, Buffer.alloc(512, 2));
    fs.writeFileSync(okPart2, Buffer.alloc(512, 3));
    fs.writeFileSync(progressFile, JSON.stringify({ completedArchives: ["beta.s01e13.part1.rar"] }));

    const subsDir = path.join(extractDir, "Subs");
    fs.mkdirSync(subsDir, { recursive: true });
    fs.writeFileSync(path.join(subsDir, "beta.s01e13-subs.rar"), "subs");
    fs.writeFileSync(path.join(extractDir, ".rd_verified_extraction.json"), JSON.stringify({ version: 1, files: {} }));

    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-beta",
      name,
      outputDir,
      extractDir,
      status: "failed",
      itemIds: ["e09", "e13a", "e13b"],
      cancelled: false,
      enabled: true,
      createdAt: failedAt,
      updatedAt: failedAt
    };
    session.packageOrder = ["pkg-beta"];
    session.packages["pkg-beta"] = pkg;
    const mkItem = (id: string, fileName: string, targetPath: string, fullStatus: string): DownloadItem => ({
      id,
      packageId: "pkg-beta",
      url: `https://example.invalid/${id}`,
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName,
      targetPath,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus,
      createdAt: failedAt,
      updatedAt: failedAt
    });
    session.items.e09 = mkItem("e09", "Beta.S01E09.part1.rar", failedRar, "Entpack-Fehler [Beta.S01E09.part1.rar]: Checksum/CRC-Fehler im Archiv");
    session.items.e13a = mkItem("e13a", "Beta.S01E13.part1.rar", okPart1, "Entpackt - Done (1.5s)");
    session.items.e13b = mkItem("e13b", "Beta.S01E13.part2.rar", okPart2, "Entpackt - Done (1.5s)");

    const { manager, internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, { cleanupMode: "none" });
    const deadline = Date.now() + 4000;
    while (internal.hasPackageLifecycleWork("pkg-beta") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    internal.settings.cleanupMode = "delete";
    expect(await manager.cleanupFailedExtractionArchives()).toBe(1);
    expect(fs.existsSync(failedRar)).toBe(false);
    expect(fs.existsSync(okPart1)).toBe(false);
    expect(fs.existsSync(okPart2)).toBe(false);
    expect(fs.existsSync(progressFile)).toBe(false);
    expect(fs.existsSync(outputDir)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
    expect(session.packages["pkg-beta"]).toBeUndefined();
  });

  it("cleans samples, link files, .nfo residuals, auxiliary archives, provenance JSON, empty subfolders, and idle root during hybrid post-processing", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Father.Brown.2013.S08.GERMAN.720p.BluRay.x264-TMSF");
    const epDir = path.join(extractDir, "Father.Brown.2013.S08E06.GERMAN.720p.BluRay.x264-TMSF");
    const sampleDir = path.join(epDir, "Sample");
    const subsDir = path.join(epDir, "Subs-Ger");
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.mkdirSync(subsDir, { recursive: true });

    const episodeMkv = path.join(epDir, "Father.Brown.2013.S08E06.mkv");
    const sampleMkv = path.join(sampleDir, "tmsf-fatherbrown2013-s08e06-720p-sample.mkv");
    const nfoFile = path.join(epDir, "tmsf-fatherbrown2013-s08e06-720p.nfo");
    const urlFile = path.join(epDir, "release.url");
    const auxSubsRar = path.join(subsDir, "tmsf-fatherbrown2013-s08e06-subs-ger.rar");
    const deadNfo = path.join(epDir, "already-gone.nfo");
    const waitingOuterRar = path.join(outputDir, "Father.Brown.2013.S08E07.part1.rar");

    fs.writeFileSync(episodeMkv, "verified-episode-payload");
    fs.writeFileSync(sampleMkv, "sample-video-payload");
    fs.writeFileSync(nfoFile, "release nfo");
    fs.writeFileSync(urlFile, "[InternetShortcut]\nURL=https://example.invalid\n");
    fs.writeFileSync(auxSubsRar, "subs-rar");
    fs.writeFileSync(deadNfo, "gone-nfo");
    fs.writeFileSync(waitingOuterRar, "waiting-outer-part");

    await recordVerifiedExtractionOutput(extractDir, episodeMkv);
    await recordVerifiedExtractionOutput(extractDir, sampleMkv);
    await recordVerifiedExtractionOutput(extractDir, nfoFile);
    await recordVerifiedExtractionOutput(extractDir, urlFile);
    await recordVerifiedExtractionOutput(extractDir, auxSubsRar);
    await recordVerifiedExtractionOutput(extractDir, deadNfo);
    fs.rmSync(deadNfo, { force: true });

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-hybrid-live",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: ["ep6", "ep7"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    session.items.ep6 = {
      id: "ep6",
      packageId: pkg.id,
      url: "https://example.invalid/ep6",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "ep6.rar",
      targetPath: path.join(outputDir, "ep6.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };
    session.items.ep7 = {
      id: "ep7",
      packageId: pkg.id,
      url: "https://example.invalid/ep7",
      provider: "realdebrid",
      status: "queued",
      retries: 1,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 512,
      progressPercent: 0,
      fileName: "Father.Brown.2013.S08E07.part1.rar",
      targetPath: waitingOuterRar,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Wartet (RD Fair-Use)",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      removeSamplesAfterExtract: true,
      removeLinkFilesAfterExtract: true,
      hybridExtract: true
    });

    await internal.runHybridArtifactCleanup(pkg);
    await internal.collectMkvFilesToLibrary(pkg.id, pkg, undefined, true);

    expect(fs.existsSync(path.join(libraryDir, "Father.Brown.2013.S08E06.mkv"))).toBe(true);
    expect(fs.existsSync(sampleMkv)).toBe(false);
    expect(fs.existsSync(sampleDir)).toBe(false);
    expect(fs.existsSync(urlFile)).toBe(false);
    expect(fs.existsSync(nfoFile)).toBe(false);
    expect(fs.existsSync(auxSubsRar)).toBe(false);
    expect(fs.existsSync(path.join(extractDir, ".rd_verified_extraction.json"))).toBe(false);
    expect(fs.existsSync(epDir)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
    expect(fs.existsSync(waitingOuterRar)).toBe(true);
  });

  it("protects unverified fresh samples in hybrid cleanup while removing verified extracted samples immediately", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Hybrid.Sample.Safety.S01");
    const ep1SampleDir = path.join(extractDir, "S01E01", "Sample");
    const ep2SampleDir = path.join(extractDir, "S01E02", "Sample");
    fs.mkdirSync(ep1SampleDir, { recursive: true });
    fs.mkdirSync(ep2SampleDir, { recursive: true });

    const verifiedSample = path.join(ep1SampleDir, "ep01-sample.mkv");
    const freshUnverifiedSample = path.join(ep2SampleDir, "ep02-sample.mkv");
    fs.writeFileSync(verifiedSample, "verified-sample");
    fs.writeFileSync(freshUnverifiedSample, "in-progress-unverified-sample");
    await recordVerifiedExtractionOutput(extractDir, verifiedSample);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-hybrid-sample-safety",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      removeSamplesAfterExtract: true,
      removeLinkFilesAfterExtract: true
    });
    internal.fileStabilizeMinAgeMs = 30_000;

    await internal.runHybridArtifactCleanup(pkg);

    expect(fs.existsSync(verifiedSample)).toBe(false);
    expect(fs.existsSync(ep1SampleDir)).toBe(false);
    expect(fs.existsSync(freshUnverifiedSample)).toBe(true);
    expect(fs.existsSync(ep2SampleDir)).toBe(true);
    expect(fs.existsSync(path.join(extractDir, ".rd_verified_extraction.json"))).toBe(false);
  });

  it("keeps root extractDir during active hybrid extract while pruning emptied subfolders and removes root once idle", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Die.Tudors.S02.GERMAN.720p-TvR");
    const ep1Dir = path.join(extractDir, "S02E01");
    fs.mkdirSync(ep1Dir, { recursive: true });
    const ep1Mkv = path.join(ep1Dir, "Die.Tudors.S02E01.mkv");
    const ep1Nfo = path.join(ep1Dir, "tvr-die-tudors-s02.nfo");
    fs.writeFileSync(ep1Mkv, "episode-1");
    fs.writeFileSync(ep1Nfo, "nfo-data");
    await recordVerifiedExtractionOutput(extractDir, ep1Mkv);
    await recordVerifiedExtractionOutput(extractDir, ep1Nfo);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-tudors",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: ["ep1", "ep2"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    session.items.ep1 = {
      id: "ep1",
      packageId: pkg.id,
      url: "https://example.invalid/ep1",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "ep1.rar",
      targetPath: path.join(outputDir, "ep1.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };
    session.items.ep2 = {
      id: "ep2",
      packageId: pkg.id,
      url: "https://example.invalid/ep2",
      provider: "realdebrid",
      status: "queued",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 512,
      progressPercent: 0,
      fileName: "ep2.rar",
      targetPath: "",
      resumable: true,
      attempts: 0,
      lastError: "",
      fullStatus: "Wartet",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    internal.packagePostProcessTasks.set(pkg.id, new Promise(() => undefined));

    await internal.collectMkvFilesToLibrary(pkg.id, pkg, undefined, true);

    expect(fs.existsSync(path.join(libraryDir, "Die.Tudors.S02E01.mkv"))).toBe(true);
    expect(fs.existsSync(ep1Nfo)).toBe(false);
    expect(fs.existsSync(ep1Dir)).toBe(false);
    expect(fs.existsSync(path.join(extractDir, ".rd_verified_extraction.json"))).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(true);

    internal.packagePostProcessTasks.delete(pkg.id);
    internal.cleanupIdleHybridExtractRoot(pkg.id);
    const pendingChain = internal.packageFileOpChain.get(pkg.id);
    if (pendingChain) await pendingChain;

    expect(fs.existsSync(extractDir)).toBe(false);
  });

  it("retries transient EBUSY on rmdir inside removeEmptyDirectoryTree and logs WARN with blocking paths when final cleanupDir persists", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Busy.Lock.S01");
    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, emptySession());
    await new Promise((resolve) => setTimeout(resolve, 40));

    const subDir = path.join(extractDir, "S01E01");
    fs.mkdirSync(subDir, { recursive: true });

    const realRmdir = fs.promises.rmdir.bind(fs.promises);
    let busyOnce = true;
    const rmdirSpy = vi.spyOn(fs.promises, "rmdir").mockImplementation(async (targetPath) => {
      if (busyOnce && path.resolve(String(targetPath)).toLowerCase() === path.resolve(subDir).toLowerCase()) {
        busyOnce = false;
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      return realRmdir(targetPath);
    });

    const removed = await internal.removeEmptyDirectoryTree(extractDir);
    expect(removed).toBe(2);
    expect(fs.existsSync(subDir)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
    expect(rmdirSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    rmdirSpy.mockRestore();

    const extrasDir = path.join(extractDir, "Extras");
    fs.mkdirSync(extrasDir, { recursive: true });
    const bonusMkv = path.join(extrasDir, "MakingOf.Bonus.mkv");
    fs.writeFileSync(bonusMkv, "bonus-video");
    await recordVerifiedExtractionOutput(extractDir, bonusMkv);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-warn-blocker",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    const { internal: internal2 } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);

    await internal2.collectMkvFilesToLibrary(pkg.id, pkg, undefined, false);

    expect(fs.existsSync(bonusMkv)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("MakingOf.Bonus.mkv"));
  });

  it("retries transient EBUSY when video-processor removes temp file after failed remux", async () => {
    const { extractDir } = createTestWorkspace("Remux.Temp.Retry.S01");
    const videoPath = path.join(extractDir, "Show.S01E01.German.DL.720p.mkv");
    fs.writeFileSync(videoPath, "dual-audio-video");

    const realRm = fs.promises.rm.bind(fs.promises);
    let tempCreated = "";
    let failedOnce = false;
    const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (targetPath, options) => {
      if (tempCreated && !failedOnce && path.resolve(String(targetPath)).toLowerCase() === path.resolve(tempCreated).toLowerCase()) {
        failedOnce = true;
        throw Object.assign(new Error("file locked by exiting ffmpeg"), { code: "EBUSY" });
      }
      return realRm(targetPath, options);
    });

    const result = await processVideoFile(
      videoPath,
      { mode: "tag" },
      {
        resolveTooling: async () => ({ ffmpeg: "mock-ffmpeg", ffprobe: "mock-ffprobe" }),
        runProcess: async (cmd, args) => {
          if (cmd === "mock-ffprobe") {
            return {
              ok: true,
              aborted: false,
              timedOut: false,
              missing: false,
              exitCode: 0,
              stdout: JSON.stringify({
                streams: [
                  { codec_type: "audio", tags: { language: "ger" } },
                  { codec_type: "audio", tags: { language: "eng" } }
                ]
              }),
              stderr: ""
            };
          }
          tempCreated = args[args.length - 1];
          fs.writeFileSync(tempCreated, "partial-remux-output");
          return {
            ok: false,
            aborted: true,
            timedOut: false,
            missing: false,
            exitCode: 1,
            stdout: "",
            stderr: "aborted"
          };
        }
      }
    );

    expect(result.action).toBe("aborted");
    expect(failedOnce).toBe(true);
    expect(tempCreated).not.toBe("");
    expect(fs.existsSync(tempCreated)).toBe(false);
    expect(rmSpy).toHaveBeenCalled();
  });

  it("cleans residual files, empty subfolders, and stale remux temps when final collect has 0 MKVs after sample or bonus filtering", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Sample.Only.DeadCode.S01");
    const ep1Dir = path.join(extractDir, "S01E01");
    const sampleDir = path.join(extractDir, "Sample");
    fs.mkdirSync(ep1Dir, { recursive: true });
    fs.mkdirSync(sampleDir, { recursive: true });

    const sampleMkv = path.join(sampleDir, "show-s01e01-sample.mkv");
    const nfoFile = path.join(ep1Dir, "show-s01e01.nfo");
    const staleTemp = path.join(ep1Dir, "~rd99dead12.mkv");
    fs.writeFileSync(sampleMkv, "sample-payload");
    fs.writeFileSync(nfoFile, "nfo-payload");
    fs.writeFileSync(staleTemp, "partial-remux-temp");
    await recordVerifiedExtractionOutput(extractDir, sampleMkv);
    await recordVerifiedExtractionOutput(extractDir, nfoFile);

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-sample-only",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      removeSamplesAfterExtract: false
    });

    await internal.collectMkvFilesToLibrary(pkg.id, pkg, undefined, false);

    expect(fs.existsSync(sampleMkv)).toBe(true);
    expect(fs.existsSync(nfoFile)).toBe(false);
    expect(fs.existsSync(staleTemp)).toBe(false);
    expect(fs.existsSync(ep1Dir)).toBe(false);

    internal.settings.removeSamplesAfterExtract = true;
    await internal.collectMkvFilesToLibrary(pkg.id, pkg, undefined, false);

    expect(fs.existsSync(sampleMkv)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
  });

  it("does not abort running deferred post-extraction under immediate policy and preserves on_start packages with pending extracted media", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Policy.Race.S01");
    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-immediate-race",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: ["item1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    session.items.item1 = {
      id: "item1",
      packageId: pkg.id,
      url: "https://example.invalid/item1",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "item1.rar",
      targetPath: path.join(outputDir, "item1.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      completedCleanupPolicy: "immediate"
    });
    const controller = new AbortController();
    const pendingDeferred = new Promise<void>(() => undefined);
    internal.packageDeferredPostProcessAbortControllers.set(pkg.id, controller);
    internal.packageDeferredPostProcessTasks.set(pkg.id, new Set([pendingDeferred]));

    internal.applyPackageDoneCleanup(pkg.id);
    internal.applyCompletedCleanupPolicy(pkg.id, "item1", { ignoreDeferred: true });
    internal.applyRetroactiveCleanupPolicy();

    expect(session.packages[pkg.id]).toBeDefined();
    expect(session.items.item1).toBeDefined();
    expect(controller.signal.aborted).toBe(false);

    internal.packageDeferredPostProcessAbortControllers.delete(pkg.id);
    internal.packageDeferredPostProcessTasks.delete(pkg.id);
    internal.applyPackageDoneCleanup(pkg.id);

    expect(session.packages[pkg.id]).toBeUndefined();
    expect(session.items.item1).toBeUndefined();

    const onStartWs = createTestWorkspace("OnStart.PendingMedia.S01");
    const pendingMkv = path.join(onStartWs.extractDir, "OnStart.PendingMedia.S01E01.mkv");
    fs.writeFileSync(pendingMkv, "pending-video");
    await recordVerifiedExtractionOutput(onStartWs.extractDir, pendingMkv);

    const onStartSession = emptySession();
    onStartSession.packageOrder = ["pkg-on-start"];
    onStartSession.packages["pkg-on-start"] = {
      id: "pkg-on-start",
      name: onStartWs.name,
      outputDir: onStartWs.outputDir,
      extractDir: onStartWs.extractDir,
      status: "completed",
      itemIds: ["os1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    onStartSession.items.os1 = {
      id: "os1",
      packageId: "pkg-on-start",
      url: "https://example.invalid/os1",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "os1.rar",
      targetPath: path.join(onStartWs.outputDir, "os1.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };

    createManager(onStartWs.root, onStartWs.downloadsRoot, onStartWs.extractRoot, onStartWs.libraryDir, onStartSession, {
      completedCleanupPolicy: "on_start",
      collectMkvToLibrary: true
    });

    expect(onStartSession.packages["pkg-on-start"]).toBeDefined();
    expect(onStartSession.items.os1).toBeDefined();
  });

  it("matches extended auxiliary archive patterns, orphan split volumes, and honors directoryHasAnyFiles deadline option", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, extractDir } = createTestWorkspace("Patterns.And.Deadline.S01");

    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "Proofs", "release.rar"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "Subpack", "release.rar"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "VobSubs", "release.7z"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "Subs-Ger", "release.rar"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "German.Subs", "release.zip"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "show-subpack.rar"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "show-subs-ger.rar"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "show-german.subs.zip.001"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "show-subs.z01"), extractDir)).toBe(true);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "Show.S01E01.German.720p.rar"), extractDir)).toBe(false);
    expect(extractor.isAuxiliaryArchivePath(path.join(extractDir, "Submarine.S01E01.rar"), extractDir)).toBe(false);

    expect(isOrphanSplitArchiveFile("episode.z01", new Set(["episode.z01"]))).toBe(true);
    expect(isOrphanSplitArchiveFile("episode.z01", new Set(["episode.zip", "episode.z01"]))).toBe(false);
    expect(isOrphanSplitArchiveFile("episode.zip.02", new Set(["episode.zip.02"]))).toBe(true);
    expect(isOrphanSplitArchiveFile("episode.zip.02", new Set(["episode.zip.01", "episode.zip.02"]))).toBe(false);
    expect(isOrphanSplitArchiveFile("episode.zip.002", new Set(["episode.zip.001", "episode.zip.002"]))).toBe(false);
    expect(isOrphanSplitArchiveFile("episode.7z.02", new Set(["episode.7z.02"]))).toBe(true);
    expect(isOrphanSplitArchiveFile("episode.7z.003", new Set(["episode.7z.001", "episode.7z.003"]))).toBe(false);

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, emptySession());
    await new Promise((resolve) => setTimeout(resolve, 40));
    const nestedEmpty = path.join(extractDir, "a", "b");
    fs.mkdirSync(nestedEmpty, { recursive: true });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let delayedOnce = false;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (targetPath: fs.PathLike, options?: unknown) => {
      if (!delayedOnce && path.resolve(String(targetPath)).toLowerCase() === path.resolve(extractDir).toLowerCase()) {
        delayedOnce = true;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      return realReaddir(targetPath, options as any);
    }) as typeof fs.promises.readdir);

    expect(await internal.directoryHasAnyFiles(extractDir)).toBe(false);
    delayedOnce = false;
    expect(await internal.directoryHasAnyFiles(extractDir, { deadlineMs: 20 })).toBe(true);
  });

  it("prunes dead provenance entries via pruneVerifiedExtractionOutputs and removes only aged unknown empty/JSON-only folders in periodic sweep", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Active.Queued.S01");
    const now = Date.now();
    const session = emptySession();
    session.packageOrder = ["active-pkg"];
    session.packages["active-pkg"] = {
      id: "active-pkg",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };

    const { manager } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      failedExtractionCleanupMinutes: 10
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const staleEmptyDir = path.join(extractRoot, "Orphan.Empty.S01");
    const staleJsonDir = path.join(extractRoot, "Orphan.StaleJson.S02");
    const staleJsonSub = path.join(staleJsonDir, "S02E01");
    const freshEmptyDir = path.join(extractRoot, "Fresh.Orphan.S03");
    const orphanWithMedia = path.join(extractRoot, "Orphan.WithMedia.S04");
    const stagingDir = path.join(extractRoot, ".mdd-extract-0123456789ab-live01");
    const staleOutputMarkerDir = path.join(downloadsRoot, "Orphan.Output.S05");
    const userOutputEmptyDir = path.join(downloadsRoot, "My.Personal.Folder");

    for (const dir of [staleEmptyDir, staleJsonSub, freshEmptyDir, orphanWithMedia, stagingDir, staleOutputMarkerDir, userOutputEmptyDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const deletedNfo = path.join(staleJsonSub, "gone.nfo");
    fs.writeFileSync(deletedNfo, "gone");
    await recordVerifiedExtractionOutput(staleJsonDir, deletedNfo);
    fs.rmSync(deletedNfo, { force: true });
    expect(await pruneVerifiedExtractionOutputs(staleJsonDir)).toBe(1);
    expect(fs.existsSync(path.join(staleJsonDir, ".rd_verified_extraction.json"))).toBe(false);

    fs.writeFileSync(path.join(staleJsonDir, ".rd_verified_extraction.json"), JSON.stringify({ version: 1, files: { "s02e01/gone.nfo": { size: 4, mtimeMs: 1, ctimeMs: 1, ino: 1 } } }));
    fs.writeFileSync(path.join(orphanWithMedia, "keep.mkv"), "real-video");
    fs.writeFileSync(path.join(staleOutputMarkerDir, ".rd_extract_progress_removed-pkg-id.json"), "{}");

    const oldDate = new Date(Date.now() - 20 * 60_000);
    for (const target of [
      extractDir,
      outputDir,
      staleEmptyDir,
      staleJsonSub,
      path.join(staleJsonDir, ".rd_verified_extraction.json"),
      staleJsonDir,
      orphanWithMedia,
      path.join(orphanWithMedia, "keep.mkv"),
      stagingDir,
      path.join(staleOutputMarkerDir, ".rd_extract_progress_removed-pkg-id.json"),
      staleOutputMarkerDir,
      userOutputEmptyDir
    ]) {
      fs.utimesSync(target, oldDate, oldDate);
    }

    const removed = await manager.sweepStaleOrphanedDirectories(Date.now());

    expect(removed).toBe(3);
    expect(fs.existsSync(staleEmptyDir)).toBe(false);
    expect(fs.existsSync(staleJsonDir)).toBe(false);
    expect(fs.existsSync(staleOutputMarkerDir)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(true);
    expect(fs.existsSync(outputDir)).toBe(true);
    expect(fs.existsSync(freshEmptyDir)).toBe(true);
    expect(fs.existsSync(orphanWithMedia)).toBe(true);
    expect(fs.existsSync(stagingDir)).toBe(true);
    expect(fs.existsSync(userOutputEmptyDir)).toBe(true);
  });

  it("wires hybridTask to clean sample, link, .nfo, provenance JSON, and empty folders end-to-end via runHybridExtraction", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Grantchester.S02.GERMAN.720p.WEB-FENDT");
    const rarPath = path.join(outputDir, "Grantchester.S02E07.rar");
    fs.writeFileSync(rarPath, Buffer.alloc(1024, 5));

    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-hybrid-e2e",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: ["e07", "e08"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    session.items.e07 = {
      id: "e07",
      packageId: pkg.id,
      url: "https://example.invalid/e07",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 1024,
      totalBytes: 1024,
      progressPercent: 100,
      fileName: "Grantchester.S02E07.rar",
      targetPath: rarPath,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpacken - Ausstehend",
      createdAt: now,
      updatedAt: now
    };
    session.items.e08 = {
      id: "e08",
      packageId: pkg.id,
      url: "https://example.invalid/e08",
      provider: "realdebrid",
      status: "queued",
      retries: 1,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 1024,
      progressPercent: 0,
      fileName: "Grantchester.S02E08.rar",
      targetPath: "",
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Wartet (RD Fair-Use)",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      removeSamplesAfterExtract: true,
      removeLinkFilesAfterExtract: true,
      hybridExtract: true
    });

    vi.spyOn(extractor, "findArchiveCandidates").mockResolvedValue([rarPath]);
    vi.spyOn(extractor, "extractPackageArchives").mockImplementation(async () => {
      const epDir = path.join(extractDir, "Grantchester.S02E07.GERMAN.720p.WEB-FENDT");
      const sampleDir = path.join(epDir, "Sample");
      fs.mkdirSync(sampleDir, { recursive: true });
      const epMkv = path.join(epDir, "Grantchester.S02E07.GERMAN.720p.WEB-FENDT.mkv");
      const sampleMkv = path.join(sampleDir, "grantchester-s02e07-sample.mkv");
      const linkUrl = path.join(epDir, "mirror.url");
      const nfo = path.join(epDir, "grantchester-s02e07.nfo");
      fs.writeFileSync(epMkv, "episode-7-video");
      fs.writeFileSync(sampleMkv, "episode-7-sample");
      fs.writeFileSync(linkUrl, "[InternetShortcut]\nURL=https://example.invalid\n");
      fs.writeFileSync(nfo, "release info");
      await recordVerifiedExtractionOutput(extractDir, epMkv);
      await recordVerifiedExtractionOutput(extractDir, sampleMkv);
      await recordVerifiedExtractionOutput(extractDir, linkUrl);
      await recordVerifiedExtractionOutput(extractDir, nfo);
      return { extracted: 1, failed: 0, lastError: "" };
    });

    await internal.runPackagePostProcessing(pkg.id);

    const hybridTasks = Array.from(internal.packageHybridPostProcessTasks.get(pkg.id) || []) as Promise<void>[];
    await Promise.allSettled(hybridTasks);
    const pendingChain = internal.packageFileOpChain.get(pkg.id);
    if (pendingChain) await pendingChain;

    expect(pkg.status).toBe("queued");
    expect(fs.existsSync(path.join(libraryDir, "Grantchester.S02E07.GERMAN.720p.WEB-FENDT.mkv"))).toBe(true);
    expect(fs.existsSync(extractDir)).toBe(false);
  });

  it("preserves ~rd remux temp files while a remux is actively tracked for the package", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Active.Remux.Guard.S01");
    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-active-remux",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const activeTemp = path.join(extractDir, "~rdactive99.mkv");
    fs.writeFileSync(activeTemp, "in-progress-remux");
    internal.activeRemuxCountByPackage.set(pkg.id, 1);

    await internal.collectMkvFilesToLibrary(pkg.id, pkg, undefined, false);
    expect(fs.existsSync(activeTemp)).toBe(true);

    internal.activeRemuxCountByPackage.delete(pkg.id);
    await internal.collectMkvFilesToLibrary(pkg.id, pkg, undefined, false);
    expect(fs.existsSync(activeTemp)).toBe(false);
    expect(fs.existsSync(extractDir)).toBe(false);
  });

  it("aborts idle root deletion dynamically if a new hybrid extract starts mid-cleanup and protects shared workspace root extractDir", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Dynamic.KeepRoot.S01");
    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-dyn-root",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: ["e01", "e02"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    session.items.e01 = {
      id: "e01",
      packageId: pkg.id,
      url: "https://example.invalid/e01",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "e01.rar",
      targetPath: path.join(outputDir, "e01.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };
    session.items.e02 = {
      id: "e02",
      packageId: pkg.id,
      url: "https://example.invalid/e02",
      provider: "realdebrid",
      status: "queued",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 512,
      progressPercent: 0,
      fileName: "e02.rar",
      targetPath: "",
      resumable: true,
      attempts: 0,
      lastError: "",
      fullStatus: "Wartet",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      hybridExtract: true,
      collectMkvToLibrary: true
    });
    const realRmdir = fs.promises.rmdir.bind(fs.promises);
    const rmdirSpy = vi.spyOn(fs.promises, "rmdir").mockImplementation(async (targetPath) => {
      if (path.resolve(String(targetPath)).toLowerCase() === path.resolve(extractDir).toLowerCase()) {
        internal.packagePostProcessTasks.set(pkg.id, new Promise(() => undefined));
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return realRmdir(targetPath);
    });

    internal.cleanupIdleHybridExtractRoot(pkg.id);
    const pendingChain = internal.packageFileOpChain.get(pkg.id);
    if (pendingChain) await pendingChain;

    expect(rmdirSpy).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(extractDir)).toBe(true);
    rmdirSpy.mockRestore();
    internal.packagePostProcessTasks.delete(pkg.id);

    const sharedWs = createTestWorkspace("Shared.Root.S01");
    const epSubDir = path.join(sharedWs.extractRoot, "Shared.Root.S01E01");
    fs.mkdirSync(epSubDir, { recursive: true });
    const sharedMkv = path.join(epSubDir, "Shared.Root.S01E01.mkv");
    fs.writeFileSync(sharedMkv, "shared-root-video");
    await recordVerifiedExtractionOutput(sharedWs.extractRoot, sharedMkv);

    const sharedSession = emptySession();
    const sharedPkg: PackageEntry = {
      id: "pkg-shared-root",
      name: sharedWs.name,
      outputDir: sharedWs.outputDir,
      extractDir: sharedWs.extractRoot,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    sharedSession.packageOrder = [sharedPkg.id];
    sharedSession.packages[sharedPkg.id] = sharedPkg;
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { internal: sharedInternal } = createManager(sharedWs.root, sharedWs.downloadsRoot, sharedWs.extractRoot, sharedWs.libraryDir, sharedSession, {
      createExtractSubfolder: false
    });

    await sharedInternal.collectMkvFilesToLibrary(sharedPkg.id, sharedPkg, undefined, false);

    expect(fs.existsSync(path.join(sharedWs.libraryDir, "Shared.Root.S01E01.mkv"))).toBe(true);
    expect(fs.existsSync(epSubDir)).toBe(false);
    expect(fs.existsSync(sharedWs.extractRoot)).toBe(true);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Zielordner nach finaler Bereinigung weiterhin vorhanden"));
  });

  it("does not trap completed on_start packages due to bonus videos, 0-byte videos, shared extract root, or autoExtract=false", async () => {
    const now = Date.now();
    const mkItem = (pkgId: string, outputDir: string): DownloadItem => ({
      id: `${pkgId}-item`,
      packageId: pkgId,
      url: `https://example.invalid/${pkgId}`,
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "ep.rar",
      targetPath: path.join(outputDir, "ep.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    });

    const bonusWs = createTestWorkspace("OnStart.BonusOnly.S01");
    const extrasDir = path.join(bonusWs.extractDir, "Extras");
    fs.mkdirSync(extrasDir, { recursive: true });
    fs.writeFileSync(path.join(extrasDir, "MakingOf.Bonus.mkv"), "bonus-bytes");
    fs.writeFileSync(path.join(bonusWs.extractDir, "ZeroByte.S01E01.mkv"), "");
    const bonusSession = emptySession();
    bonusSession.packageOrder = ["pkg-bonus"];
    bonusSession.packages["pkg-bonus"] = {
      id: "pkg-bonus",
      name: bonusWs.name,
      outputDir: bonusWs.outputDir,
      extractDir: bonusWs.extractDir,
      status: "completed",
      itemIds: ["pkg-bonus-item"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    bonusSession.items["pkg-bonus-item"] = mkItem("pkg-bonus", bonusWs.outputDir);
    createManager(bonusWs.root, bonusWs.downloadsRoot, bonusWs.extractRoot, bonusWs.libraryDir, bonusSession, {
      completedCleanupPolicy: "on_start",
      collectMkvToLibrary: true,
      autoExtract: true
    });
    expect(bonusSession.packages["pkg-bonus"]).toBeUndefined();

    const sharedWs = createTestWorkspace("OnStart.SharedRoot.S01");
    fs.writeFileSync(path.join(sharedWs.extractRoot, "Other.Show.S01E01.mkv"), "other-pkg-video");
    const sharedSession = emptySession();
    sharedSession.packageOrder = ["pkg-shared"];
    sharedSession.packages["pkg-shared"] = {
      id: "pkg-shared",
      name: sharedWs.name,
      outputDir: sharedWs.outputDir,
      extractDir: sharedWs.extractRoot,
      status: "completed",
      itemIds: ["pkg-shared-item"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    sharedSession.items["pkg-shared-item"] = mkItem("pkg-shared", sharedWs.outputDir);
    createManager(sharedWs.root, sharedWs.downloadsRoot, sharedWs.extractRoot, sharedWs.libraryDir, sharedSession, {
      completedCleanupPolicy: "on_start",
      collectMkvToLibrary: true,
      autoExtract: true
    });
    expect(sharedSession.packages["pkg-shared"]).toBeUndefined();

    const noAutoWs = createTestWorkspace("OnStart.NoAutoExtract.S01");
    fs.writeFileSync(path.join(noAutoWs.extractDir, "Show.S01E01.mkv"), "video-bytes");
    const noAutoSession = emptySession();
    noAutoSession.packageOrder = ["pkg-noauto"];
    noAutoSession.packages["pkg-noauto"] = {
      id: "pkg-noauto",
      name: noAutoWs.name,
      outputDir: noAutoWs.outputDir,
      extractDir: noAutoWs.extractDir,
      status: "completed",
      itemIds: ["pkg-noauto-item"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    noAutoSession.items["pkg-noauto-item"] = mkItem("pkg-noauto", noAutoWs.outputDir);
    createManager(noAutoWs.root, noAutoWs.downloadsRoot, noAutoWs.extractRoot, noAutoWs.libraryDir, noAutoSession, {
      completedCleanupPolicy: "on_start",
      collectMkvToLibrary: true,
      autoExtract: false
    });
    expect(noAutoSession.packages["pkg-noauto"]).toBeUndefined();
  });

  it("protects active ~rd remux temp files of another package sharing the same extract directory", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Shared.Remux.Dir.S01");
    const now = Date.now();
    const session = emptySession();
    const pkgA: PackageEntry = {
      id: "pkg-remux-a",
      name,
      outputDir,
      extractDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const pkgB: PackageEntry = {
      id: "pkg-remux-b",
      name,
      outputDir: path.join(downloadsRoot, "Other.Output"),
      extractDir,
      status: "extracting",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkgA.id, pkgB.id];
    session.packages[pkgA.id] = pkgA;
    session.packages[pkgB.id] = pkgB;

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const pkgBTemp = path.join(extractDir, "~rdother99.mkv");
    fs.writeFileSync(pkgBTemp, "pkg-b-remux-in-flight");
    internal.activeRemuxDirs.set(path.resolve(extractDir).toLowerCase(), { dir: path.resolve(extractDir), count: 1 });

    await internal.collectMkvFilesToLibrary(pkgA.id, pkgA, undefined, false);
    expect(fs.existsSync(pkgBTemp)).toBe(true);

    internal.activeRemuxDirs.clear();
    await internal.collectMkvFilesToLibrary(pkgA.id, pkgA, undefined, false);
    expect(fs.existsSync(pkgBTemp)).toBe(false);
  });

  it("hardens hybrid artifact cleanup against archives, queued session items, future mtimes, overlapping outputDir, and non-recursive Sample dir deletion", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Hybrid.Safety.Hardened.S01");
    const sampleDir = path.join(outputDir, "Sample");
    fs.mkdirSync(sampleDir, { recursive: true });

    const archiveInSample = path.join(sampleDir, "part1.rar");
    const queuedItemFile = path.join(sampleDir, "queued-sample.mkv");
    const unverifiedInOverlap = path.join(sampleDir, "unverified-sample.mkv");
    const verifiedInOverlap = path.join(sampleDir, "verified-sample.mkv");
    fs.writeFileSync(archiveInSample, "rar-data");
    fs.writeFileSync(queuedItemFile, "queued-download");
    fs.writeFileSync(unverifiedInOverlap, "unverified-overlap");
    fs.writeFileSync(verifiedInOverlap, "verified-overlap");
    await recordVerifiedExtractionOutput(outputDir, verifiedInOverlap);

    const now = Date.now();
    const session = emptySession();
    const overlapPkg: PackageEntry = {
      id: "pkg-overlap-safety",
      name,
      outputDir,
      extractDir: outputDir,
      status: "queued",
      itemIds: ["q1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [overlapPkg.id];
    session.packages[overlapPkg.id] = overlapPkg;
    session.items.q1 = {
      id: "q1",
      packageId: overlapPkg.id,
      url: "https://example.invalid/q1",
      provider: "realdebrid",
      status: "queued",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 512,
      progressPercent: 0,
      fileName: "queued-sample.mkv",
      targetPath: queuedItemFile,
      resumable: true,
      attempts: 0,
      lastError: "",
      fullStatus: "Wartet",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      removeSamplesAfterExtract: true,
      removeLinkFilesAfterExtract: true
    });

    await internal.runHybridArtifactCleanup(overlapPkg);

    expect(fs.existsSync(verifiedInOverlap)).toBe(false);
    expect(fs.existsSync(archiveInSample)).toBe(true);
    expect(fs.existsSync(queuedItemFile)).toBe(true);
    expect(fs.existsSync(unverifiedInOverlap)).toBe(true);
    expect(fs.existsSync(sampleDir)).toBe(true);

    const separateSampleDir = path.join(extractDir, "Sample");
    fs.mkdirSync(separateSampleDir, { recursive: true });
    const futureSample = path.join(separateSampleDir, "future-sample.mkv");
    fs.writeFileSync(futureSample, "future-mtime");
    const futureDate = new Date(Date.now() + 60_000);
    fs.utimesSync(futureSample, futureDate, futureDate);

    const separatePkg: PackageEntry = {
      id: "pkg-sep-future",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    expect(await internal.canRemoveHybridArtifact(separatePkg, futureSample)).toBe(false);

    const sampleOnly = await removeSampleArtifacts(extractDir, {
      shouldRemoveFile: (filePath) => internal.canRemoveHybridArtifact(separatePkg, filePath)
    });
    expect(sampleOnly).toEqual({ files: 0, dirs: 0 });
    expect(fs.existsSync(futureSample)).toBe(true);
    expect(fs.existsSync(separateSampleDir)).toBe(true);
  });

  it("cleans extracted items immediately during multi-item hybrid post-processing and removes finished package once last activeTask exits", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, extractDir, name } = createTestWorkspace("Immediate.Hybrid.And.ActiveTask.S01");
    const now = Date.now();
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-imm-hybrid",
      name,
      outputDir,
      extractDir,
      status: "queued",
      itemIds: ["ep1", "ep2"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    session.items.ep1 = {
      id: "ep1",
      packageId: pkg.id,
      url: "https://example.invalid/ep1",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 512,
      totalBytes: 512,
      progressPercent: 100,
      fileName: "ep1.rar",
      targetPath: path.join(outputDir, "ep1.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    };
    session.items.ep2 = {
      id: "ep2",
      packageId: pkg.id,
      url: "https://example.invalid/ep2",
      provider: "realdebrid",
      status: "queued",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 512,
      progressPercent: 0,
      fileName: "ep2.rar",
      targetPath: path.join(outputDir, "ep2.rar"),
      resumable: true,
      attempts: 0,
      lastError: "",
      fullStatus: "Wartet",
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      completedCleanupPolicy: "immediate"
    });
    internal.packagePostProcessTasks.set(pkg.id, new Promise(() => undefined));

    internal.applyCompletedCleanupPolicy(pkg.id, "ep1");

    expect(session.items.ep1).toBeUndefined();
    expect(session.items.ep2).toBeDefined();
    expect(session.packages[pkg.id]).toBeDefined();
    expect(pkg.itemIds).toEqual(["ep2"]);

    session.items.ep2.status = "completed";
    session.items.ep2.fullStatus = "Entpackt - Done (1.0s)";
    internal.applyCompletedCleanupPolicy(pkg.id, "ep2");
    expect(session.items.ep2).toBeDefined();
    expect(session.packages[pkg.id]).toBeDefined();

    internal.packagePostProcessTasks.delete(pkg.id);
    session.items.ep2.status = "queued";
    let finishItem!: () => void;
    const itemGate = new Promise<void>((resolve) => { finishItem = resolve; });
    vi.spyOn(internal, "processItem").mockImplementation(async () => {
      await itemGate;
      session.items.ep2.status = "completed";
      session.items.ep2.fullStatus = "Entpackt - Done (1.0s)";
      pkg.status = "completed";
    });
    internal.startItem(pkg.id, "ep2");
    expect(internal.activeTasks.has("ep2")).toBe(true);
    pkg.status = "completed";
    internal.applyPackageDoneCleanup(pkg.id);
    expect(session.packages[pkg.id]).toBeDefined();

    finishItem();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(internal.activeTasks.has("ep2")).toBe(false);
    expect(session.packages[pkg.id]).toBeUndefined();
  });

  it("aborts periodic sweep directory removal if a newly added package claims the same folder during EBUSY retry", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir } = createTestWorkspace("Sweep.Claim.Race.S01");
    const session = emptySession();
    const { manager } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      failedExtractionCleanupMinutes: 10
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const orphanDir = path.join(extractRoot, "Claimed.MidSweep.S01");
    fs.mkdirSync(orphanDir, { recursive: true });
    const oldDate = new Date(Date.now() - 20 * 60_000);
    fs.utimesSync(orphanDir, oldDate, oldDate);

    const realRmdir = fs.promises.rmdir.bind(fs.promises);
    const rmdirSpy = vi.spyOn(fs.promises, "rmdir").mockImplementation(async (targetPath) => {
      if (path.resolve(String(targetPath)).toLowerCase() === path.resolve(orphanDir).toLowerCase()) {
        const now = Date.now();
        session.packageOrder.push("new-pkg");
        session.packages["new-pkg"] = {
          id: "new-pkg",
          name: "Claimed.MidSweep.S01",
          outputDir: path.join(downloadsRoot, "Claimed.MidSweep.S01"),
          extractDir: orphanDir,
          status: "queued",
          itemIds: [],
          cancelled: false,
          enabled: true,
          createdAt: now,
          updatedAt: now
        };
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return realRmdir(targetPath);
    });

    const removed = await manager.sweepStaleOrphanedDirectories(Date.now());
    expect(removed).toBe(0);
    expect(rmdirSpy).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(orphanDir)).toBe(true);
  });

  it("never deletes mkvLibraryDir, outputDir siblings, or shared extractDir in cleanupStaleWorkingFiles when createExtractSubfolder is false", async () => {
    const { root, downloadsRoot, extractRoot, libraryDir, outputDir, name } = createTestWorkspace("Shared.Startup.Safe.S01");
    const emptySiblingDir = path.join(downloadsRoot, "User.Empty.Folder");
    fs.mkdirSync(emptySiblingDir, { recursive: true });

    const now = Date.now();
    const session = emptySession();
    session.packageOrder = ["pkg-shared-startup"];
    session.packages["pkg-shared-startup"] = {
      id: "pkg-shared-startup",
      name,
      outputDir,
      extractDir: extractRoot,
      status: "queued",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };

    const { internal } = createManager(root, downloadsRoot, extractRoot, libraryDir, session, {
      createExtractSubfolder: false
    });
    await internal.cleanupStaleWorkingFiles(Date.now());

    expect(fs.existsSync(libraryDir)).toBe(true);
    expect(fs.existsSync(extractRoot)).toBe(true);
    expect(fs.existsSync(outputDir)).toBe(true);
    expect(fs.existsSync(emptySiblingDir)).toBe(true);
  });
});
