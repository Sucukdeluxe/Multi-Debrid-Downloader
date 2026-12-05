import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import * as extractor from "../src/main/extractor";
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
});
