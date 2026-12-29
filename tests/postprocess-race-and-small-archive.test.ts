import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DownloadManager, shouldRejectSuspiciousSmallDownload } from "../src/main/download-manager";
import { isVerifiedExtractionOutput, recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import { createStoragePaths, emptySession } from "../src/main/storage";
import type { PackageEntry } from "../src/shared/types";

const tempDirs: string[] = [];
const managers: DownloadManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestManager(root: string, downloadsRoot: string, extractRoot: string, libraryDir: string, session = emptySession()) {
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
      cleanupMode: "delete"
    },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  const internals = manager as unknown as {
    fileStabilizeMinAgeMs: number;
    packagePostProcessTasks: Map<string, Promise<void>>;
    emitState: () => void;
    logPackageForPackage: () => void;
    logRenameProcess: () => void;
    collectMkvFilesToLibrary: (pkgId: string, pkg: PackageEntry, shouldAbort?: () => boolean, deferFreshFiles?: boolean) => Promise<void>;
    cleanupStaleWorkingFiles: (startedAt: number) => Promise<void>;
    recordArchiveOperation: (
      pkg: PackageEntry,
      progress: {
        current: number;
        total: number;
        percent: number;
        archiveName: string;
        archivePath?: string;
        phase: "extracting" | "done" | "preparing";
        archiveDone?: boolean;
        archiveSuccess?: boolean;
      },
      items: unknown[],
      errorCategory?: string,
      validatedPartCount?: number
    ) => void;
    finalizeActiveArchiveOperations: (pkg: PackageEntry) => void;
  };
  vi.spyOn(internals, "emitState").mockImplementation(() => undefined);
  vi.spyOn(internals, "logPackageForPackage").mockImplementation(() => undefined);
  vi.spyOn(internals, "logRenameProcess").mockImplementation(() => undefined);
  internals.fileStabilizeMinAgeMs = 0;
  return { manager, internals };
}

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe("postprocess race, interrupted rename provenance, small archives, and stale proxy parts", () => {
  it("accepts genuine small rar files when downloaded size matches expected totalBytes", () => {
    expect(shouldRejectSuspiciousSmallDownload("C:\\dl\\demo-s01e04-fix.rar", "demo-s01e04-fix.rar", 1024, 1024)).toBe(false);
    expect(shouldRejectSuspiciousSmallDownload("C:\\dl\\demo-s01e04-fix.rar", "demo-s01e04-fix.rar", 400, 400)).toBe(false);
    expect(shouldRejectSuspiciousSmallDownload("C:\\dl\\demo-s01e04-fix.rar", "demo-s01e04-fix.rar", 1024, 50_000_000)).toBe(true);
    expect(shouldRejectSuspiciousSmallDownload("C:\\dl\\demo-s01e04-fix.rar", "demo-s01e04-fix.rar", 1024, null)).toBe(true);
  });

  it("recovers verified extraction output after an interrupted same-directory rename", async () => {
    const extractDir = await makeTempDir("mdd-provenance-rename-");
    const episodeDir = path.join(extractDir, "Example.Show.S01E01.German.DL.720p.WEB.x264-GRP");
    await fs.mkdir(episodeDir, { recursive: true });
    const oldFile = path.join(episodeDir, "Example.Show.S01E01.German.DL.720p.WEB.x264-GRP.mkv");
    const newFile = path.join(episodeDir, "Example.Show.S01E01.German.720p.WEB.x264-GRP.mkv");
    await fs.writeFile(oldFile, "verified remux payload");
    await recordVerifiedExtractionOutput(extractDir, oldFile);

    await fs.rename(oldFile, newFile);

    expect(await isVerifiedExtractionOutput(extractDir, newFile)).toBe(true);
    const registry = JSON.parse(await fs.readFile(path.join(extractDir, ".rd_verified_extraction.json"), "utf8"));
    const keys = Object.keys(registry.files);
    expect(keys.length).toBe(1);
    expect(keys[0].endsWith("example.show.s01e01.german.720p.web.x264-grp.mkv")).toBe(true);
  });

  it("rejects spoofed files when original verified file still exists or payload changed", async () => {
    const extractDir = await makeTempDir("mdd-provenance-spoof-");
    const oldFile = path.join(extractDir, "Example.Show.S01E02.German.DL.mkv");
    const newFile = path.join(extractDir, "Example.Show.S01E02.German.mkv");
    await fs.writeFile(oldFile, "verified payload");
    await recordVerifiedExtractionOutput(extractDir, oldFile);
    await fs.writeFile(newFile, "verified payload");

    expect(await isVerifiedExtractionOutput(extractDir, newFile)).toBe(false);
  });

  it("does not delete root extractDir during deferred hybrid collect", async () => {
    const root = await makeTempDir("mdd-hybrid-collect-");
    const downloadsRoot = path.join(root, "Downloads");
    const extractRoot = path.join(root, "_entpackt");
    const libraryDir = path.join(root, "_mkv");
    const outputDir = path.join(downloadsRoot, "Example.Show.S01");
    const extractDir = path.join(extractRoot, "Example.Show.S01");
    const episodeDir = path.join(extractDir, "Example.Show.S01E01");
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(episodeDir, { recursive: true });
    await fs.mkdir(libraryDir, { recursive: true });

    const mkvPath = path.join(episodeDir, "Example.Show.S01E01.mkv");
    await fs.writeFile(mkvPath, "episode one");
    await recordVerifiedExtractionOutput(extractDir, mkvPath);

    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-hybrid-1",
      name: "Example.Show.S01",
      status: "downloading",
      outputDir,
      extractDir,
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    const { internals } = createTestManager(root, downloadsRoot, extractRoot, libraryDir, session);
    internals.packagePostProcessTasks.set(pkg.id, new Promise(() => undefined));

    await internals.collectMkvFilesToLibrary(pkg.id, pkg, undefined, true);
    expect(await fs.stat(extractDir).then(() => true, () => false)).toBe(true);
    expect(await fs.stat(episodeDir).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(path.join(libraryDir, "Example.Show.S01E01.mkv")).then(() => true, () => false)).toBe(true);

    internals.packagePostProcessTasks.delete(pkg.id);
    await internals.collectMkvFilesToLibrary(pkg.id, pkg, undefined, false);
    expect(await fs.stat(extractDir).then(() => true, () => false)).toBe(false);
  });

  it("cleans stale proxy part files from previous PIDs on startup", async () => {
    const root = await makeTempDir("mdd-stale-proxy-");
    const downloadsRoot = path.join(root, "Downloads");
    const extractRoot = path.join(root, "_entpackt");
    const libraryDir = path.join(root, "_mkv");
    const pkgDir = path.join(downloadsRoot, "Example.Show.S02");
    await fs.mkdir(pkgDir, { recursive: true });

    const deadPart = path.join(pkgDir, "archive.rar.proxy-999999-11111111-2222-3333-4444-555555555555.part");
    const currentPart = path.join(pkgDir, `archive.rar.proxy-${process.pid}-11111111-2222-3333-4444-555555555555.part`);
    await fs.writeFile(deadPart, "stale");
    await fs.writeFile(currentPart, "live");
    const pastTime = new Date(Date.now() - 60_000);
    await fs.utimes(deadPart, pastTime, pastTime);
    await fs.utimes(currentPart, pastTime, pastTime);

    const { internals } = createTestManager(root, downloadsRoot, extractRoot, libraryDir);

    await internals.cleanupStaleWorkingFiles(Date.now());
    expect(await fs.stat(deadPart).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(currentPart).then(() => true, () => false)).toBe(true);
  });

  it("ignores preparing phase progress callbacks so nested extraction never creates cancelled placeholder archive operations", async () => {
    const root = await makeTempDir("mdd-nested-prep-");
    const downloadsRoot = path.join(root, "Downloads");
    const extractRoot = path.join(root, "_entpackt");
    const libraryDir = path.join(root, "_mkv");
    const session = emptySession();
    const pkg: PackageEntry = {
      id: "pkg-nested-prep-1",
      name: "Example.Show.S03",
      status: "downloading",
      outputDir: path.join(downloadsRoot, "Example.Show.S03"),
      extractDir: path.join(extractRoot, "Example.Show.S03"),
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    session.packageOrder = [pkg.id];
    session.packages[pkg.id] = pkg;
    const { internals } = createTestManager(root, downloadsRoot, extractRoot, libraryDir, session);

    internals.recordArchiveOperation(pkg, { current: 0, total: 0, percent: 0, archiveName: "Archive scannen...", phase: "preparing" }, [], "", 1);
    internals.recordArchiveOperation(pkg, { current: 0, total: 1, percent: 0, archiveName: "Speicherplatz prüfen...", phase: "preparing" }, [], "", 1);
    internals.recordArchiveOperation(pkg, { current: 0, total: 1, percent: 10, archiveName: "nested-ep01.rar", archivePath: path.join(pkg.extractDir, "nested-ep01.rar"), phase: "extracting" }, [], "", 1);
    internals.recordArchiveOperation(pkg, { current: 1, total: 1, percent: 100, archiveName: "nested-ep01.rar", archivePath: path.join(pkg.extractDir, "nested-ep01.rar"), phase: "extracting", archiveDone: true, archiveSuccess: true }, [], "", 1);
    internals.finalizeActiveArchiveOperations(pkg);

    expect(pkg.archiveOperations?.length).toBe(1);
    expect(pkg.archiveOperations?.[0].name).toBe("nested-ep01.rar");
    expect(pkg.archiveOperations?.[0].status).toBe("completed");
  });
});
