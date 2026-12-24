import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { crc32 } from "node:zlib";
import { isVerifiedExtractionOutput } from "../src/main/extraction-output";
import { ExtractionStatusTracker } from "../src/main/extraction-status-tracker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildExternalExtractArgs,
  cleanErrorText,
  collectArchiveCleanupTargets,
  extractPackageArchives,
  cleanupStaleSubstDrives,
  type ExtractArchiveFailureInfo,
  archiveFilenamePasswords,
  detectArchiveSignature,
  classifyExtractionError,
  ExtractionError,
  selectZipFallbackError,
  shouldSerialRetryParallelFailures,
  findArchiveCandidates,
  orderExtractorCandidatesForArchive,
  resolveExtractorBackendModeForArchive,
  resolveExtractorBackendMode,
  shouldFallbackLegacyRarToJvm,
  hasAnyFilesRecursive,
  removeEmptyDirectoryTree,
} from "../src/main/extractor";

const processFixture = vi.hoisted(() => ({ spawn: undefined as ((command: string, args: string[]) => unknown) | undefined, execFile: undefined as any }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: any[]) => processFixture.execFile ? processFixture.execFile(...args) : processFixture.spawn ? args.at(-1)(new Error("test subprocess unavailable"), "", "") : (actual.execFile as any)(...args),
    spawn: (...args: Parameters<typeof actual.spawn>) => processFixture.spawn
      ? processFixture.spawn(String(args[0]), args[1] as string[])
      : actual.spawn(...args),
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => processFixture.spawn
      ? { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      : actual.spawnSync(...args)
  };
});

const tempDirs: string[] = [];
const originalExtractBackend = process.env.RD_EXTRACT_BACKEND;
const originalStatfs = fs.promises.statfs;

beforeEach(() => {
  process.env.RD_EXTRACT_BACKEND = "legacy";
});

afterEach(() => {
  processFixture.spawn = undefined;
  processFixture.execFile = undefined;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (originalExtractBackend === undefined) {
    delete process.env.RD_EXTRACT_BACKEND;
  } else {
    process.env.RD_EXTRACT_BACKEND = originalExtractBackend;
  }
  (fs.promises as any).statfs = originalStatfs;
});

describe("extractor", () => {
  it("keeps the archive limit global across packages and preserves extracted bytes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-global-extract-"));
    tempDirs.push(root);
    const active = new Set<string>();
    let peak = 0;
    const runs = Array.from({ length: 4 }, (_, index) => {
      const packageDir = path.join(root, `pkg-${index}`);
      const targetDir = path.join(root, `out-${index}`);
      fs.mkdirSync(packageDir);
      for (let archive = 0; archive < 4; archive++) {
        const zip = new AdmZip();
        zip.addFile(`file-${archive}.txt`, Buffer.from(`payload-${index}-${archive}`));
        zip.writeZip(path.join(packageDir, `${archive}.zip`));
      }
      return extractPackageArchives({
        packageDir, targetDir, maxParallel: 4, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false,
        onProgress: progress => {
          if (!progress.archiveName) return;
          const key = `${index}:${progress.archiveName}`;
          if (progress.archiveDone) active.delete(key);
          else if (progress.phase === "extracting") active.add(key);
          peak = Math.max(peak, active.size);
        }
      });
    });
    const results = await Promise.all(runs);
    expect(results.every(result => result.extracted === 4 && result.failed === 0)).toBe(true);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    for (let index = 0; index < 4; index++) {
      for (let archive = 0; archive < 4; archive++) {
        expect(fs.readFileSync(path.join(root, `out-${index}`, `file-${archive}.txt`), "utf8")).toBe(`payload-${index}-${archive}`);
      }
    }
  });

  it("ignores output-registry metadata and protects private staging during recursive cleanup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-metadata-"));
    tempDirs.push(root);
    const targetDir = path.join(root, "output");
    const stageDir = path.join(targetDir, ".mdd-extract-0123456789ab-ABC123");
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(path.join(stageDir, "partial.mkv"), "unverified");
    fs.writeFileSync(path.join(targetDir, ".rd_verified_extraction.json"), "{}");
    expect(await hasAnyFilesRecursive(targetDir)).toBe(false);
    expect(await removeEmptyDirectoryTree(targetDir)).toBe(0);
    expect(fs.existsSync(path.join(stageDir, "partial.mkv"))).toBe(true);
    fs.rmSync(stageDir, { recursive: true });
    expect(await removeEmptyDirectoryTree(targetDir)).toBe(1);
    expect(fs.existsSync(targetDir)).toBe(false);
  });

  it("maps external extractor args by conflict mode", () => {
    const overwriteArgs = buildExternalExtractArgs("WinRAR.exe", "archive.rar", "C:\\target", "overwrite");
    expect(overwriteArgs.slice(0, 4)).toEqual(["x", "-o+", "-p-", "-y"]);
    expect(overwriteArgs).toContain("-idc");
    expect(overwriteArgs.some((value) => /^-mt\d+$/i.test(value))).toBe(true);
    expect(overwriteArgs[overwriteArgs.length - 2]).toBe("archive.rar");
    expect(overwriteArgs[overwriteArgs.length - 1]).toBe("C:\\target\\");

    const askArgs = buildExternalExtractArgs("WinRAR.exe", "archive.rar", "C:\\target", "ask", "serienfans.org");
    expect(askArgs.slice(0, 4)).toEqual(["x", "-o-", "-pserienfans.org", "-y"]);
    expect(askArgs).toContain("-idc");
    expect(askArgs.some((value) => /^-mt\d+$/i.test(value))).toBe(true);
    expect(askArgs[askArgs.length - 2]).toBe("archive.rar");
    expect(askArgs[askArgs.length - 1]).toBe("C:\\target\\");

    const compatibilityArgs = buildExternalExtractArgs("WinRAR.exe", "archive.rar", "C:\\target", "overwrite", "", false);
    expect(compatibilityArgs).not.toContain("-idc");
    expect(compatibilityArgs.some((value) => /^-mt\d+$/i.test(value))).toBe(false);

    const unrarRename = buildExternalExtractArgs("unrar", "archive.rar", "C:\\target", "rename");
    expect(unrarRename[0]).toBe("x");
    expect(unrarRename[1]).toBe("-or");
    expect(unrarRename[2]).toBe("-p-");
    expect(unrarRename[3]).toBe("-y");
    expect(unrarRename[unrarRename.length - 2]).toBe("archive.rar");

    const rarCliArgs = buildExternalExtractArgs("Rar.exe", "archive.rar", "C:\\target", "overwrite", "serienjunkies.org");
    expect(rarCliArgs.slice(0, 4)).toEqual(["x", "-o+", "-pserienjunkies.org", "-y"]);
    expect(rarCliArgs[rarCliArgs.length - 2]).toBe("archive.rar");
    expect(rarCliArgs[rarCliArgs.length - 1]).toBe("C:\\target\\");
  });

  it("deletes only successfully extracted archives", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const validZipPath = path.join(packageDir, "ok.zip");
    const invalidZipPath = path.join(packageDir, "bad.zip");

    const zip = new AdmZip();
    zip.addFile("release.txt", Buffer.from("ok"));
    zip.writeZip(validZipPath);
    fs.writeFileSync(invalidZipPath, "not-a-zip", "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(1);
    expect(result.failed).toBe(1);
    expect(fs.existsSync(validZipPath)).toBe(false);
    expect(fs.existsSync(invalidZipPath)).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "release.txt"))).toBe(true);
  });

  it("collects companion rar parts for cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    fs.mkdirSync(packageDir, { recursive: true });

    const part1 = path.join(packageDir, "show.s01e01.part01.rar");
    const part2 = path.join(packageDir, "show.s01e01.part02.rar");
    const part3 = path.join(packageDir, "show.s01e01.part03.rar");
    const other = path.join(packageDir, "other.s01e01.part01.rar");

    fs.writeFileSync(part1, "a", "utf8");
    fs.writeFileSync(part2, "b", "utf8");
    fs.writeFileSync(part3, "c", "utf8");
    fs.writeFileSync(other, "x", "utf8");

    const targets = new Set(collectArchiveCleanupTargets(part1));
    expect(targets.has(part1)).toBe(true);
    expect(targets.has(part2)).toBe(true);
    expect(targets.has(part3)).toBe(true);
    expect(targets.has(other)).toBe(false);
  });

  it("collects split 7z companion parts for cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    fs.mkdirSync(packageDir, { recursive: true });

    const part1 = path.join(packageDir, "release.7z.001");
    const part2 = path.join(packageDir, "release.7z.002");
    const part3 = path.join(packageDir, "release.7z.003");
    const other = path.join(packageDir, "other.7z.001");

    fs.writeFileSync(part1, "a", "utf8");
    fs.writeFileSync(part2, "b", "utf8");
    fs.writeFileSync(part3, "c", "utf8");
    fs.writeFileSync(other, "x", "utf8");

    const targets = new Set(collectArchiveCleanupTargets(part1));
    expect(targets.has(part1)).toBe(true);
    expect(targets.has(part2)).toBe(true);
    expect(targets.has(part3)).toBe(true);
    expect(targets.has(other)).toBe(false);
  });

  it("extracts archives in natural episode order", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zip10 = new AdmZip();
    zip10.addFile("e10.txt", Buffer.from("10"));
    zip10.writeZip(path.join(packageDir, "Show.S01E10.zip"));

    const zip2 = new AdmZip();
    zip2.addFile("e02.txt", Buffer.from("02"));
    zip2.writeZip(path.join(packageDir, "Show.S01E02.zip"));

    const zip1 = new AdmZip();
    zip1.addFile("e01.txt", Buffer.from("01"));
    zip1.writeZip(path.join(packageDir, "Show.S01E01.zip"));

    const seenOrder: string[] = [];
    await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onProgress: (update) => {
        if (update.phase !== "extracting" || !update.archiveName) {
          return;
        }
        if (seenOrder[seenOrder.length - 1] === update.archiveName) {
          return;
        }
        seenOrder.push(update.archiveName);
      }
    });

    expect(seenOrder.slice(0, 3)).toEqual([
      "Show.S01E01.zip",
      "Show.S01E02.zip",
      "Show.S01E10.zip"
    ]);
  });

  it("includes the normalized archive path in archive progress updates", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-progress-path-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });
    const archivePath = path.join(packageDir, "episode.zip");
    const zip = new AdmZip();
    zip.addFile("episode.txt", Buffer.from("episode"));
    zip.writeZip(archivePath);
    const progressPaths: string[] = [];

    await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onProgress: (update) => {
        if (update.archiveName === "episode.zip") {
          progressPaths.push(String(update.archivePath || ""));
        }
      }
    });

    expect(progressPaths.length).toBeGreaterThan(0);
    expect(new Set(progressPaths)).toEqual(new Set([path.resolve(archivePath)]));
  });

  it("deletes split zip companion parts when cleanup is enabled", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zipPath = path.join(packageDir, "season.zip");
    const z01Path = path.join(packageDir, "season.z01");
    const z02Path = path.join(packageDir, "season.z02");
    const otherPath = path.join(packageDir, "other.z01");

    const zip = new AdmZip();
    zip.addFile("episode.txt", Buffer.from("ok"));
    zip.writeZip(zipPath);
    fs.writeFileSync(z01Path, "part1", "utf8");
    fs.writeFileSync(z02Path, "part2", "utf8");
    fs.writeFileSync(otherPath, "keep", "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(1);
    expect(result.failed).toBe(0);
    expect(fs.existsSync(zipPath)).toBe(false);
    expect(fs.existsSync(z01Path)).toBe(false);
    expect(fs.existsSync(z02Path)).toBe(false);
    expect(fs.existsSync(otherPath)).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "episode.txt"))).toBe(true);
  });

  it("removes empty package directory after archive cleanup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zipPath = path.join(packageDir, "release.zip");
    const zip = new AdmZip();
    zip.addFile("video.mkv", Buffer.from("ok"));
    zip.writeZip(zipPath);

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(1);
    expect(result.failed).toBe(0);
    expect(fs.existsSync(packageDir)).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "video.mkv"))).toBe(true);
  });

  it("keeps package directory when non-archive files remain", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zipPath = path.join(packageDir, "release.zip");
    const keepPath = path.join(packageDir, "notes.nfo");
    const zip = new AdmZip();
    zip.addFile("video.mkv", Buffer.from("ok"));
    zip.writeZip(zipPath);
    fs.writeFileSync(keepPath, "keep", "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(1);
    expect(result.failed).toBe(0);
    expect(fs.existsSync(packageDir)).toBe(true);
    expect(fs.existsSync(keepPath)).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "video.mkv"))).toBe(true);
  });

  it("reports extraction progress from 0 to 100", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zip1 = new AdmZip();
    zip1.addFile("a.txt", Buffer.from("a"));
    zip1.writeZip(path.join(packageDir, "a.zip"));

    const zip2 = new AdmZip();
    zip2.addFile("b.txt", Buffer.from("b"));
    zip2.writeZip(path.join(packageDir, "b.zip"));

    const updates: number[] = [];
    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onProgress: (update) => {
        updates.push(update.percent);
      }
    });

    expect(result.extracted).toBe(2);
    expect(result.failed).toBe(0);
    expect(updates[0]).toBe(0);
    expect(updates.some((value) => value > 0 && value < 100)).toBe(true);
    expect(updates[updates.length - 1]).toBe(100);
  });

  it("preserves differing existing output in ask mode and reports the conflict without cleanup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    const zipPath = path.join(packageDir, "conflict.zip");
    const zip = new AdmZip();
    zip.addFile("same.txt", Buffer.from("new"));
    zip.writeZip(zipPath);

    const existingPath = path.join(targetDir, "same.txt");
    fs.writeFileSync(existingPath, "old", "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "ask",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.lastError).toContain("Vorhandene Entpackausgabe weicht vom geprüften Archiv ab");
    expect(fs.readFileSync(existingPath, "utf8")).toBe("old");
    expect(fs.existsSync(zipPath)).toBe(true);
  });

  it("does not keep empty target dir when extraction fails", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    fs.writeFileSync(path.join(packageDir, "broken.zip"), "not-a-zip", "utf8");
    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(0);
    expect(result.failed).toBe(1);
    expect(fs.existsSync(targetDir)).toBe(false);
  });

  it("resumes extraction from persisted progress file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zipA = new AdmZip();
    zipA.addFile("a.txt", Buffer.from("a"));
    zipA.writeZip(path.join(packageDir, "a.zip"));

    const zipB = new AdmZip();
    zipB.addFile("b.txt", Buffer.from("b"));
    zipB.writeZip(path.join(packageDir, "b.zip"));

    fs.writeFileSync(path.join(packageDir, ".rd_extract_progress.json"), JSON.stringify({ completedArchives: ["a.zip"] }), "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(2);
    expect(result.failed).toBe(0);
    expect(fs.existsSync(path.join(targetDir, "b.txt"))).toBe(true);
    expect(fs.existsSync(path.join(packageDir, ".rd_extract_progress.json"))).toBe(false);
  });

  it("aborts extraction immediately when abort signal is set", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zip = new AdmZip();
    zip.addFile("file.txt", Buffer.from("x"));
    zip.writeZip(path.join(packageDir, "file.zip"));

    const controller = new AbortController();
    controller.abort();

    await expect(extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      signal: controller.signal
    })).rejects.toThrow("aborted:extract");
  });

  it("handles missing package source directory without throwing", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg-missing");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, "video.mkv"), "ok", "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.failed).toBe(0);
    expect(result.extracted).toBe(0);
  });

  it("rejects zip entries with path traversal", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const zip = new AdmZip();
    zip.addFile("safe.txt", Buffer.from("safe"));
    zip.addFile("../escaped.txt", Buffer.from("malicious"));
    zip.writeZip(path.join(packageDir, "traversal.zip"));

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(1);
    expect(fs.existsSync(path.join(targetDir, "safe.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "escaped.txt"))).toBe(false);
  });

  it("builds external extract args for 7z-style extractor", () => {
    const args7z = buildExternalExtractArgs("7z.exe", "archive.7z", "C:\\target", "overwrite");
    expect(args7z[0]).toBe("x");
    expect(args7z).toContain("-y");
    expect(args7z).toContain("-aoa");
    expect(args7z).toContain("-p");
    expect(args7z).toContain("archive.7z");
    expect(args7z).toContain("-oC:\\target");
  });

  it("builds 7z args with skip conflict mode", () => {
    const args = buildExternalExtractArgs("7z", "archive.zip", "/out", "skip");
    expect(args).toContain("-aos");
  });

  it("builds 7z args with rename conflict mode", () => {
    const args = buildExternalExtractArgs("7z", "archive.zip", "/out", "rename");
    expect(args).toContain("-aou");
  });

  it("builds 7z args with password", () => {
    const args = buildExternalExtractArgs("7z", "archive.7z", "/out", "overwrite", "secretpass");
    expect(args).toContain("-psecretpass");
  });

  it("builds WinRAR args with empty password uses -p-", () => {
    const args = buildExternalExtractArgs("WinRAR.exe", "archive.rar", "/out", "overwrite", "");
    expect(args).toContain("-p-");
  });

  it("builds WinRAR args with skip conflict mode uses -o-", () => {
    const args = buildExternalExtractArgs("WinRAR.exe", "archive.rar", "/out", "skip");
    expect(args[1]).toBe("-o-");
  });

  it("collects split zip companion parts for cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    fs.mkdirSync(packageDir, { recursive: true });

    const mainZip = path.join(packageDir, "release.zip");
    const z01 = path.join(packageDir, "release.z01");
    const z02 = path.join(packageDir, "release.z02");
    const otherZip = path.join(packageDir, "other.zip");

    fs.writeFileSync(mainZip, "a", "utf8");
    fs.writeFileSync(z01, "b", "utf8");
    fs.writeFileSync(z02, "c", "utf8");
    fs.writeFileSync(otherZip, "x", "utf8");

    const targets = new Set(collectArchiveCleanupTargets(mainZip));
    expect(targets.has(mainZip)).toBe(true);
    expect(targets.has(z01)).toBe(true);
    expect(targets.has(z02)).toBe(true);
    expect(targets.has(otherZip)).toBe(false);
  });

  it("collects numbered split zip parts (.zip.001, .zip.002) for cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    fs.mkdirSync(packageDir, { recursive: true });

    const part1 = path.join(packageDir, "movie.zip.001");
    const part2 = path.join(packageDir, "movie.zip.002");
    const part3 = path.join(packageDir, "movie.zip.003");
    const mainZip = path.join(packageDir, "movie.zip");
    const other = path.join(packageDir, "other.zip.001");

    fs.writeFileSync(part1, "a", "utf8");
    fs.writeFileSync(part2, "b", "utf8");
    fs.writeFileSync(part3, "c", "utf8");
    fs.writeFileSync(mainZip, "d", "utf8");
    fs.writeFileSync(other, "x", "utf8");

    const targets = new Set(collectArchiveCleanupTargets(part1));
    expect(targets.has(part1)).toBe(true);
    expect(targets.has(part2)).toBe(true);
    expect(targets.has(part3)).toBe(true);
    expect(targets.has(mainZip)).toBe(true);
    expect(targets.has(other)).toBe(false);
  });

  it("collects old-style rar split parts (.r00, .r01) for cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    fs.mkdirSync(packageDir, { recursive: true });

    const mainRar = path.join(packageDir, "show.rar");
    const r00 = path.join(packageDir, "show.r00");
    const r01 = path.join(packageDir, "show.r01");
    const r02 = path.join(packageDir, "show.r02");

    fs.writeFileSync(mainRar, "a", "utf8");
    fs.writeFileSync(r00, "b", "utf8");
    fs.writeFileSync(r01, "c", "utf8");
    fs.writeFileSync(r02, "d", "utf8");

    const targets = new Set(collectArchiveCleanupTargets(mainRar));
    expect(targets.has(mainRar)).toBe(true);
    expect(targets.has(r00)).toBe(true);
    expect(targets.has(r01)).toBe(true);
    expect(targets.has(r02)).toBe(true);
  });

  it("preserves the original ZIP size guard error when no external extractor is available", () => {
    const internalError = new Error("ZIP-Eintrag zu groß für sichere Speicher-Extraktion");
    const externalError = new ExtractionError("Kein nativer Entpacker gefunden", "no_extractor");

    expect(selectZipFallbackError(internalError, externalError)).toBe(internalError);
  });

  it("revalidates legacy resume outputs once without replacing unrelated user files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-resume-verify-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    const zip = new AdmZip();
    zip.addFile("episode.mkv", Buffer.from("verified"));
    zip.writeZip(path.join(packageDir, "episode.zip"));
    fs.writeFileSync(path.join(targetDir, "episode.mkv"), "verified");
    fs.writeFileSync(path.join(targetDir, "user-note.txt"), "keep");
    fs.writeFileSync(path.join(packageDir, ".rd_extract_progress.json"), JSON.stringify({ completedArchives: ["episode.zip"] }));
    const logs: string[] = [];
    const options = {
      packageDir, targetDir, cleanupMode: "none" as const, conflictMode: "skip" as const,
      removeLinks: false, removeSamples: false, skipPostCleanup: true,
      onLog: (_level: string, message: string) => { logs.push(message); }
    };
    expect(await extractPackageArchives(options)).toMatchObject({ extracted: 1, failed: 0 });
    expect(await isVerifiedExtractionOutput(targetDir, path.join(targetDir, "episode.mkv"))).toBe(true);
    expect(logs.some((message) => message.startsWith("Entpacke Archiv:"))).toBe(true);
    logs.length = 0;
    expect(await extractPackageArchives(options)).toMatchObject({ extracted: 1, failed: 0 });
    expect(logs.some((message) => message.startsWith("Entpacke Archiv:"))).toBe(false);
    expect(fs.readFileSync(path.join(targetDir, "user-note.txt"), "utf8")).toBe("keep");
  });

  it("preserves the original ZIP size guard error for an unsupported external archive format", () => {
    const internalError = new Error("ZIP-Eintrag zu groß für sichere Speicher-Extraktion");
    const externalError = new ExtractionError("Is not archive", "unsupported_format");

    expect(selectZipFallbackError(internalError, externalError)).toBe(internalError);
  });

  it("returns other external ZIP fallback errors unchanged", () => {
    const internalError = new Error("ZIP-Eintrag zu groß für sichere Speicher-Extraktion");
    const externalError = new ExtractionError("CRC failed", "crc_error");

    expect(selectZipFallbackError(internalError, externalError)).toBe(externalError);
  });

  it.skipIf(process.platform !== "win32")("matches resume-state archive names case-insensitively on Windows", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });

    const archivePath = path.join(packageDir, "episode.zip");
    fs.writeFileSync(archivePath, "not-a-zip", "utf8");
    fs.writeFileSync(path.join(packageDir, ".rd_extract_progress.json"), JSON.stringify({ completedArchives: ["EPISODE.ZIP"] }), "utf8");

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false
    });

    expect(result.extracted).toBe(1);
    expect(result.failed).toBe(0);
  });

  describe("disk space check", () => {
    it("aborts extraction when disk space is insufficient", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-diskspace-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      const zip = new AdmZip();
      zip.addFile("test.txt", Buffer.alloc(1024, 0x41));
      zip.writeZip(path.join(packageDir, "test.zip"));

      (fs.promises as any).statfs = async () => ({ bfree: 1, bsize: 1 });

      await expect(
        extractPackageArchives({
          packageDir,
          targetDir,
          cleanupMode: "none" as any,
          conflictMode: "overwrite" as any,
          removeLinks: false,
          removeSamples: false,
        })
      ).rejects.toThrow(/Nicht genug Speicherplatz/);
    });

    it("proceeds when disk space is sufficient", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-diskspace-ok-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      const zip = new AdmZip();
      zip.addFile("test.txt", Buffer.alloc(1024, 0x41));
      zip.writeZip(path.join(packageDir, "test.zip"));

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none" as any,
        conflictMode: "overwrite" as any,
        removeLinks: false,
        removeSamples: false,
      });
      expect(result.extracted).toBe(1);
      expect(result.failed).toBe(0);
    });
  });

  describe("nested extraction", () => {
    it("extracts archives found inside extracted output", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-nested-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      const innerZip = new AdmZip();
      innerZip.addFile("deep.txt", Buffer.from("deep content"));

      const outerZip = new AdmZip();
      outerZip.addFile("inner.zip", innerZip.toBuffer());
      outerZip.writeZip(path.join(packageDir, "outer.zip"));

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none" as any,
        conflictMode: "overwrite" as any,
        removeLinks: false,
        removeSamples: false,
      });

      expect(result.extracted).toBe(2);
      expect(result.failed).toBe(0);
      expect(fs.existsSync(path.join(targetDir, "deep.txt"))).toBe(true);
    });

    it("does not extract blacklisted extensions like .iso", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-nested-bl-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      const zip = new AdmZip();
      zip.addFile("disc.iso", Buffer.alloc(64, 0));
      zip.addFile("readme.txt", Buffer.from("hello"));
      zip.writeZip(path.join(packageDir, "package.zip"));

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none" as any,
        conflictMode: "overwrite" as any,
        removeLinks: false,
        removeSamples: false,
      });

      expect(result.extracted).toBe(1);
      expect(fs.existsSync(path.join(targetDir, "disc.iso"))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, "readme.txt"))).toBe(true);
    });
  });

  describe("archiveFilenamePasswords", () => {
    it("extracts stem and spaced variant from archive name", () => {
      const result = archiveFilenamePasswords("MyRelease.S01E01.rar");
      expect(result).toContain("MyRelease.S01E01");
      expect(result).toContain("MyRelease S01E01");
    });

    it("strips multipart rar suffix", () => {
      const result = archiveFilenamePasswords("Show.S02E03.part01.rar");
      expect(result).toContain("Show.S02E03");
      expect(result).toContain("Show S02E03");
    });

    it("strips .zip.001 suffix", () => {
      const result = archiveFilenamePasswords("Movie.2024.zip.001");
      expect(result).toContain("Movie.2024");
    });

    it("strips .tar.gz suffix", () => {
      const result = archiveFilenamePasswords("backup.tar.gz");
      expect(result).toContain("backup");
    });

    it("returns empty array for empty input", () => {
      expect(archiveFilenamePasswords("")).toEqual([]);
    });

    it("returns single entry when no dots/underscores", () => {
      const result = archiveFilenamePasswords("simple.zip");
      expect(result).toEqual(["simple"]);
    });

    it("replaces underscores with spaces", () => {
      const result = archiveFilenamePasswords("my_archive_name.7z");
      expect(result).toContain("my_archive_name");
      expect(result).toContain("my archive name");
    });
  });

  describe(".rev cleanup", () => {
    it("collects .rev files for single RAR cleanup", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-rev-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      const mainRar = path.join(packageDir, "show.rar");
      const rev = path.join(packageDir, "show.rev");
      const r00 = path.join(packageDir, "show.r00");

      fs.writeFileSync(mainRar, "a", "utf8");
      fs.writeFileSync(rev, "b", "utf8");
      fs.writeFileSync(r00, "c", "utf8");

      const targets = new Set(collectArchiveCleanupTargets(mainRar));
      expect(targets.has(mainRar)).toBe(true);
      expect(targets.has(rev)).toBe(true);
      expect(targets.has(r00)).toBe(true);
    });

    it("collects .rev files for multipart RAR cleanup", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-rev-mp-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      const part1 = path.join(packageDir, "show.part01.rar");
      const part2 = path.join(packageDir, "show.part02.rar");
      const rev = path.join(packageDir, "show.rev");

      fs.writeFileSync(part1, "a", "utf8");
      fs.writeFileSync(part2, "b", "utf8");
      fs.writeFileSync(rev, "c", "utf8");

      const targets = new Set(collectArchiveCleanupTargets(part1));
      expect(targets.has(part1)).toBe(true);
      expect(targets.has(part2)).toBe(true);
      expect(targets.has(rev)).toBe(true);
    });
  });

  describe("generic .001 split cleanup", () => {
    it("collects all numbered parts for generic splits", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-split-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      const p001 = path.join(packageDir, "movie.001");
      const p002 = path.join(packageDir, "movie.002");
      const p003 = path.join(packageDir, "movie.003");
      const other = path.join(packageDir, "other.001");

      fs.writeFileSync(p001, "a", "utf8");
      fs.writeFileSync(p002, "b", "utf8");
      fs.writeFileSync(p003, "c", "utf8");
      fs.writeFileSync(other, "x", "utf8");

      const targets = new Set(collectArchiveCleanupTargets(p001));
      expect(targets.has(p001)).toBe(true);
      expect(targets.has(p002)).toBe(true);
      expect(targets.has(p003)).toBe(true);
      expect(targets.has(other)).toBe(false);
    });

    it("does NOT delete a non-archive .00x family that sits beside a real archive (no-signature data-loss guard)", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-split-noarch-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });

      const realZip = new AdmZip();
      realZip.addFile("release.txt", Buffer.from("ok"));
      realZip.writeZip(path.join(packageDir, "movie.zip"));

      const d001 = path.join(packageDir, "mydata.001");
      const d002 = path.join(packageDir, "mydata.002");
      const d003 = path.join(packageDir, "mydata.003");
      fs.writeFileSync(d001, "raw user split data, not an archive at all 0123456789", "utf8");
      fs.writeFileSync(d002, "second raw chunk, also no archive magic bytes here", "utf8");
      fs.writeFileSync(d003, "third raw chunk likewise plain content payload", "utf8");

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "delete",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false
      });

      expect(result.failed).toBe(0);
      expect(fs.existsSync(path.join(targetDir, "release.txt"))).toBe(true);
      expect(fs.existsSync(d001)).toBe(true);
      expect(fs.existsSync(d002)).toBe(true);
      expect(fs.existsSync(d003)).toBe(true);
    });

    it("emits terminal skipped progress for a generic split without an archive signature", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-split-skip-progress-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      const archivePath = path.join(packageDir, "data.001");
      fs.writeFileSync(archivePath, "plain data without archive signature", "utf8");
      const progress: Array<{ archiveDone?: boolean; archiveSkipped?: boolean; archivePath?: string }> = [];

      await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        onlyArchives: new Set([process.platform === "win32" ? path.resolve(archivePath).toLowerCase() : path.resolve(archivePath)]),
        onProgress: (update) => {
          if (update.archiveName === "data.001") {
            progress.push(update);
          }
        }
      });

      expect(progress.at(-1)).toMatchObject({
        archiveDone: true,
        archiveSkipped: true,
        archivePath: path.resolve(archivePath)
      });
    });
  });

  describe("detectArchiveSignature", () => {
    it("detects RAR signature", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-sig-"));
      tempDirs.push(root);
      const filePath = path.join(root, "test.rar");
      fs.writeFileSync(filePath, Buffer.from("526172211a0700", "hex"));
      const sig = await detectArchiveSignature(filePath);
      expect(sig).toBe("rar");
    });

    it("detects ZIP signature", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-sig-"));
      tempDirs.push(root);
      const filePath = path.join(root, "test.zip");
      fs.writeFileSync(filePath, Buffer.from("504b030414000000", "hex"));
      const sig = await detectArchiveSignature(filePath);
      expect(sig).toBe("zip");
    });

    it("detects 7z signature", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-sig-"));
      tempDirs.push(root);
      const filePath = path.join(root, "test.7z");
      fs.writeFileSync(filePath, Buffer.from("377abcaf271c0004", "hex"));
      const sig = await detectArchiveSignature(filePath);
      expect(sig).toBe("7z");
    });

    it("returns null for non-archive files", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-sig-"));
      tempDirs.push(root);
      const filePath = path.join(root, "test.txt");
      fs.writeFileSync(filePath, "Hello World", "utf8");
      const sig = await detectArchiveSignature(filePath);
      expect(sig).toBeNull();
    });

    it("returns null for non-existent file", async () => {
      const sig = await detectArchiveSignature("/nonexistent/file.rar");
      expect(sig).toBeNull();
    });
  });

  describe("findArchiveCandidates extended formats", () => {
    it("finds .tar.gz files", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-tar-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "backup.tar.gz"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "readme.txt"), "info", "utf8");

      const candidates = await findArchiveCandidates(packageDir);
      expect(candidates.map((c) => path.basename(c))).toContain("backup.tar.gz");
    });

    it("finds .tar.bz2 files", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-tar-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "archive.tar.bz2"), "data", "utf8");

      const candidates = await findArchiveCandidates(packageDir);
      expect(candidates.map((c) => path.basename(c))).toContain("archive.tar.bz2");
    });

    it("finds generic .001 split files", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-split-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "movie.001"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "movie.002"), "data", "utf8");

      const candidates = await findArchiveCandidates(packageDir);
      const names = candidates.map((c) => path.basename(c));
      expect(names).toContain("movie.001");
      expect(names).not.toContain("movie.002");
    });

    it("does not duplicate .zip.001 as generic split", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-dedup-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "movie.zip.001"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "movie.zip.002"), "data", "utf8");

      const candidates = await findArchiveCandidates(packageDir);
      const names = candidates.map((c) => path.basename(c));
      expect(names.filter((n) => n === "movie.zip.001")).toHaveLength(1);
    });

    it("ignores duplicate-suffixed multipart rar volumes as standalone candidates", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-rar-dup-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "Sanctuary720-01x07.part1.rar"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "Sanctuary720-01x07.part2.rar"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "Sanctuary720-01x07.part1 (1).rar"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "Sanctuary720-01x07.part2 (1).rar"), "data", "utf8");
      fs.writeFileSync(path.join(packageDir, "Sanctuary720-01x07.part5 (1).rar"), "data", "utf8");

      const candidates = await findArchiveCandidates(packageDir);
      const names = candidates.map((c) => path.basename(c));

      expect(names).toContain("Sanctuary720-01x07.part1.rar");
      expect(names).not.toContain("Sanctuary720-01x07.part1 (1).rar");
      expect(names).not.toContain("Sanctuary720-01x07.part2 (1).rar");
      expect(names).not.toContain("Sanctuary720-01x07.part5 (1).rar");
    });

    it("keeps single rar files with duplicate suffix as valid candidates", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-single-rar-dup-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "Movie (1).rar"), "data", "utf8");

      const candidates = await findArchiveCandidates(packageDir);
      expect(candidates.map((c) => path.basename(c))).toContain("Movie (1).rar");
    });
  });

  describe("classifyExtractionError", () => {
    it.each(["Cannot find volume episode.part2.rar", "Kann das Volumen episode.part2.rar nicht finden."])("retains the missing volume root error before secondary CRC: %s", missing => {
      const output = `${"progress ".repeat(1000)}${missing}\n${"progress ".repeat(1000)}Checksum error in the encrypted file. Corrupt file or wrong password.${"progress ".repeat(1000)}`;
      expect(classifyExtractionError(output)).toBe("missing_parts");
      expect(classifyExtractionError(cleanErrorText(output))).toBe("missing_parts");
    });
    it("preserves a checksum diagnostic between long legacy progress sections", () => {
      const output = `Extracting from episode.rar ${"Creating folder OK ".repeat(30)} episode.mkv - checksum error ${" 97%\b\b\b\b".repeat(200)} Extracting episode.nfo OK Total errors: 1`;
      const cleaned = cleanErrorText(output);
      expect(cleaned.length).toBeLessThanOrEqual(500);
      expect(cleaned).toContain("checksum error");
      expect(classifyExtractionError(cleaned)).toBe("crc_error");
    });

    it("recognizes JVM CRCERROR and structured fallback failures", () => {
      expect(classifyExtractionError("7z-Fehler: CRCERROR")).toBe("crc_error");
      const error = Object.assign(new Error("Extracting episode.nfo OK Total errors: 1"), {
        jvmFailureReason: "7z-Fehler: CRCERROR"
      });
      expect(classifyExtractionError(error)).toBe("crc_error");
    });

    it("retains explicit terminal failures over a secondary CRC diagnostic", () => {
      for (const text of ["aborted:extract", "Entpacken Timeout", "No space left on device"]) {
        const error = Object.assign(new Error(text), { jvmFailureReason: "7z-Fehler: CRCERROR" });
        expect(classifyExtractionError(error)).toBe(classifyExtractionError(text));
      }
    });

    it("classifies CRC errors", () => {
      expect(classifyExtractionError("CRC failed for file.txt")).toBe("crc_error");
      expect(classifyExtractionError("Checksum error in data")).toBe("crc_error");
      expect(classifyExtractionError("episode.mkv - Prüfsummenfehler")).toBe("crc_error");
      expect(classifyExtractionError("episode.mkv - Pr\uFFFDfsummenfehler")).toBe("crc_error");
    });

    it("classifies wrong password", () => {
      expect(classifyExtractionError("Wrong password")).toBe("wrong_password");
      expect(classifyExtractionError("Falsches Passwort")).toBe("wrong_password");
    });

    it("classifies missing parts", () => {
      expect(classifyExtractionError("Missing volume: part2.rar")).toBe("missing_parts");
      expect(classifyExtractionError("Unexpected end of archive")).toBe("missing_parts");
    });

    it("classifies unsupported format", () => {
      expect(classifyExtractionError("kein RAR-Archiv")).toBe("unsupported_format");
      expect(classifyExtractionError("UNSUPPORTEDMETHOD")).toBe("unsupported_format");
    });

    it("classifies native 7-Zip Cannot open the file as archive errors as unsupported format", () => {
      expect(classifyExtractionError(
        new Error("Open ERROR: Cannot open the file as [zip] archive ERRORS: Is not archive")
      )).toBe("unsupported_format");
    });

    it("classifies disk full", () => {
      expect(classifyExtractionError("Nicht genug Speicherplatz")).toBe("disk_full");
      expect(classifyExtractionError("No space left on device")).toBe("disk_full");
    });

    it("classifies timeout", () => {
      expect(classifyExtractionError("Entpacken Timeout nach 360s")).toBe("timeout");
    });

    it("classifies abort", () => {
      expect(classifyExtractionError("aborted:extract")).toBe("aborted");
    });

    it("classifies no extractor", () => {
      expect(classifyExtractionError("WinRAR/UnRAR nicht gefunden")).toBe("no_extractor");
    });

    it("prioritizes checksum errors over embedded wrong-password wording", () => {
      expect(classifyExtractionError("Checksum error in the encrypted file. Corrupt file or wrong password.")).toBe("crc_error");
    });

    it("returns unknown for unrecognized errors", () => {
      expect(classifyExtractionError("something weird happened")).toBe("unknown");
    });

    it("keeps important tail markers when long extractor output is trimmed", () => {
      const noisy = `Extracting from archive.rar ${"x".repeat(700)} Unexpected end of archive`;
      const cleaned = cleanErrorText(noisy);
      expect(cleaned).toContain("Unexpected end of archive");
      expect(classifyExtractionError(cleaned)).toBe("missing_parts");
    });
  });

  describe("shouldSerialRetryParallelFailures", () => {
    it("keeps serial recovery enabled after mixed parallel results", () => {
      expect(shouldSerialRetryParallelFailures(1, ["wrong_password"])).toBe(true);
      expect(shouldSerialRetryParallelFailures(2, ["missing_parts"])).toBe(true);
    });

    it("only retries a total parallel wipe-out for contention-like failures", () => {
      expect(shouldSerialRetryParallelFailures(0, ["crc_error", "wrong_password", "unknown"])).toBe(true);
      expect(shouldSerialRetryParallelFailures(0, ["missing_parts"])).toBe(false);
      expect(shouldSerialRetryParallelFailures(0, ["unsupported_format", "crc_error"])).toBe(false);
    });
  });

  describe("password discovery", () => {
    it("skips password and backend retries after independently proving volume damage", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-proven-damage-")); tempDirs.push(root);
      const packageDir = path.join(root, "pkg"); fs.mkdirSync(packageDir);
      const header = (type: number, flags: number, size: number) => { const b = Buffer.alloc(size); b[2] = type; b.writeUInt16LE(flags, 3); b.writeUInt16LE(size, 5); return b; };
      const sign = (b: Buffer) => { b.writeUInt16LE(crc32(b.subarray(2)) & 0xffff, 0); return b; };
      const file = header(0x74, 0x8004, 32); file.writeUInt32LE(8, 7);
      const body = Buffer.concat([Buffer.from("526172211a0700", "hex"), sign(header(0x73, 1, 13)), sign(file), Buffer.from("original")]);
      const end = header(0x7b, 2, 11); end.writeUInt32LE(crc32(body), 7); sign(end); body[55] ^= 8;
      const archive = path.join(packageDir, "damaged.rar"); const bytes = Buffer.concat([body, end]); fs.writeFileSync(archive, bytes);
      let attempts = 0;
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true });
        queueMicrotask(() => {
          if (args.includes("x")) { attempts++; child.stderr.emit("data", "Checksum error in encrypted file"); child.emit("close", 3); }
          else child.emit("close", 0);
        });
        return child;
      };
      let passwordCount = 0;
      const result = await extractPackageArchives({ packageDir, targetDir: path.join(root, "out"), passwordList: "one\ntwo", cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, onProgress: p => { passwordCount = Math.max(passwordCount, p.passwordTotal ?? 0); } });
      expect(result).toMatchObject({ extracted: 0, failed: 1 });
      expect(passwordCount).toBeGreaterThan(1);
      expect(attempts).toBe(passwordCount);
      expect(fs.readFileSync(archive)).toEqual(bytes);
      expect(result.lastError).toContain("Volume-CRC");
    }, 15000);
    it("waits asynchronously for Windows drive cleanup without blocking timers", async () => {
      let heartbeat = false;
      const calls: string[][] = [];
      processFixture.execFile = (_command: string, args: string[], options: any, callback: any) => {
        calls.push(args);
        expect(options.windowsHide).toBe(true);
        setTimeout(() => { heartbeat = true; }, 5);
        setTimeout(() => callback(null, "", ""), 25);
      };
      await cleanupStaleSubstDrives();
      expect(calls).toEqual([[]]);
      expect(heartbeat).toBe(true);
    });
    it("uses real activity rather than completion percentages for the extraction status", () => {
      const status = (update: object) => new ExtractionStatusTracker(1).update("test.rar", {
        current: 0, total: 1, percent: 99, archiveName: "test.rar", archivePercent: 99, phase: "extracting", ...update
      }, 1).itemStatus;
      expect(status({ activity: "checking" })).toEqual({ phase: "extract_switch", name: "test.rar", since: 1 });
      expect(status({ activity: "repairing" })).toEqual({ phase: "extract_repair", name: "test.rar", since: 1 });
      expect(status({ activity: "retrying" })).toEqual({ phase: "extract_retry", name: "test.rar", since: 1 });
      expect(status({ activity: "publishing" })).toEqual({ phase: "extract_publish", name: "test.rar", since: 1 });
      expect(status({ activity: "password", passwordAttempt: 7, passwordTotal: 7 })).toEqual({ phase: "extract_password", attempt: 7, maxAttempts: 7, name: "test.rar", since: 1 });
    });
    it("resets failed attempt progress and shows the password attempt until its first percent", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-progress-state-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "test.rar"), Buffer.from("526172211a070100", "hex"));
      const updates: any[] = [];
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true });
        queueMicrotask(() => {
          if (!args.includes("x")) { child.emit("close", 0); return; }
          if (!args.includes("-pcorrect")) {
            child.stdout.emit("data", "99% Checksum error");
            child.emit("close", 3);
          } else {
            child.stdout.emit("data", "10%");
            setTimeout(() => {
              const output = args.find(arg => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
              fs.mkdirSync(output, { recursive: true });
              fs.writeFileSync(path.join(output, "test.mkv"), "verified");
              child.emit("close", 0);
            }, 1300);
          }
        });
        return child;
      };
      const result = await extractPackageArchives({ packageDir, targetDir, passwordList: "correct", cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, onProgress: update => updates.push(update) });
      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      const nextAttempt = updates.findIndex(update => update.passwordAttempt === 2);
      expect(updates[nextAttempt].archivePercent).toBe(0);
      const active = updates.slice(nextAttempt).filter(update => update.phase === "extracting" && !update.archiveDone && !["publish_wait", "publishing"].includes(update.activity));
      expect(active.length).toBeGreaterThan(1);
      expect(active.every(update => update.activity === "password"
        ? update.passwordAttempt >= 2 && update.archivePercent === 0 && update.percentKnown === false
        : update.activity === "extracting" && [10, 98, 99].includes(update.archivePercent) && update.percentKnown === true)).toBe(true);
      expect(active.at(-1)).toMatchObject({ activity: "extracting", archivePercent: 10 });
    });

    it("retries real parallel failures once and counts only recovered archives", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-parallel-retry-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      const attempts = new Map<string, number>();
      const failures = new Map<string, number>();
      const logs: string[] = [];
      for (const name of ["a.rar", "b.rar", "c.rar"]) fs.writeFileSync(path.join(packageDir, name), Buffer.from("526172211a070100", "hex"));
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (!args.includes("x")) { child.emit("close", 0); return; }
          const archive = path.basename(args.find(arg => arg.endsWith(".rar")) || "");
          const count = (attempts.get(archive) || 0) + 1;
          attempts.set(archive, count);
          if (archive === "a.rar" && count > 1) {
            const output = args.find(arg => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
            fs.mkdirSync(output, { recursive: true });
            fs.writeFileSync(path.join(output, "a.mkv"), "verified");
            child.emit("close", 0);
          } else {
            child.stdout.emit("data", "Extraction failed: worker unavailable");
            child.emit("close", 2);
          }
        });
        return child;
      };
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 3,
        onArchiveFailure: failure => { failures.set(failure.archiveName, (failures.get(failure.archiveName) || 0) + 1); },
        onLog: (_level, text) => { logs.push(text); }
      });
      expect(result).toMatchObject({ extracted: 1, failed: 2 });
      expect(failures.get("b.rar")).toBe(2);
      expect(failures.get("c.rar")).toBe(2);
      expect(fs.readFileSync(path.join(targetDir, "a.mkv"), "utf8")).toBe("verified");
    });

    it("does not repeat a serial archive as parallel contention recovery", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-single-worker-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "failed.rar"), Buffer.from("526172211a070100", "hex"));
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("x")) {
            child.stdout.emit("data", "Checksum error in archive. Total errors: 1");
            child.emit("close", 3);
          } else child.emit("close", 0);
        });
        return child;
      };
      let failures = 0;
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 4,
        onArchiveFailure: () => { failures += 1; }
      });
      expect(result).toMatchObject({ extracted: 0, failed: 1 });
      expect(failures).toBe(1);
      expect(fs.existsSync(path.join(packageDir, "failed.rar"))).toBe(true);
    }, 15000);

    it("does not serially retry an archive whose failure handler queued a replacement", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-replaced-archive-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      for (const name of ["a-success.rar", "b-failed.rar", "c-success.rar"]) {
        fs.writeFileSync(path.join(packageDir, name), Buffer.from("526172211a070100", "hex"));
      }
      let attemptsAfterReplacement = 0;
      let replacements = 0;
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const archive = args.find((arg) => arg.endsWith(".rar")) || "";
          const output = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
          if (!fs.existsSync(archive)) attemptsAfterReplacement += 1;
          if (archive.endsWith("b-failed.rar")) {
            child.stdout.emit("data", "Extracting metadata OK Total errors: 1");
            child.emit("close", 2);
          } else {
            fs.mkdirSync(output, { recursive: true });
            fs.writeFileSync(path.join(output, `${path.basename(archive)}.mkv`), "verified");
            child.emit("close", 0);
          }
        });
        return child;
      };
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 2,
        onArchiveFailure: (failure) => {
          replacements += 1;
          fs.rmSync(path.join(packageDir, failure.archiveName), { force: true });
          return true;
        }
      });
      expect(result).toMatchObject({ extracted: 2, failed: 1 });
      expect(replacements).toBe(1);
      expect(attemptsAfterReplacement).toBe(0);
    });

    it("overwrites only recovered archives while keeping the configured conflict mode for unrelated output", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-recovery-overwrite-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });
      for (const name of ["recovered", "unrelated"]) {
        const zip = new AdmZip();
        zip.addFile(`${name}.mkv`, Buffer.from("verified"));
        zip.writeZip(path.join(packageDir, `${name}.zip`));
        fs.writeFileSync(path.join(targetDir, `${name}.mkv`), name === "recovered" ? "existing" : "verified");
      }
      const archivePath = path.resolve(packageDir, "recovered.zip");
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "skip",
        removeLinks: false, removeSamples: false, maxParallel: 1,
        overwriteArchives: new Set([process.platform === "win32" ? archivePath.toLowerCase() : archivePath])
      });
      expect(result).toMatchObject({ extracted: 2, failed: 0 });
      expect(fs.readFileSync(path.join(targetDir, "recovered.mkv"), "utf8")).toBe("verified");
      expect(fs.readFileSync(path.join(targetDir, "unrelated.mkv"), "utf8")).toBe("verified");
    });

    it("retains a CRC failure when later password candidates fail", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-crc-password-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "episode.rar"), Buffer.from("526172211a070100", "hex"));
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("x")) {
            child.stderr.emit("data", args.includes("-pcorrect") ? "episode.mkv - checksum error\n" : "Wrong password\n");
            child.emit("close", 3);
          } else child.emit("close", 0);
        });
        return child;
      };
      const failures: ExtractArchiveFailureInfo[] = [];
      await extractPackageArchives({ packageDir, targetDir: path.join(root, "out"), passwordList: "correct\nwrong", cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 1, onArchiveFailure: failure => { failures.push(failure); } });
      expect(failures[0].category).toBe("crc_error");
      expect(failures[0].errorText).toContain("checksum error");
    }, 10000);

    it("retains an early native CRC diagnostic beyond the output buffer and rejects warning exit codes", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-early-crc-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "episode.rar"), Buffer.from("526172211a070100", "hex"));
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("x")) {
            child.stderr.emit("data", "episode.mkv - checksum error\n");
            child.stdout.emit("data", `${"Extracting metadata OK 97% ".repeat(3000)}Total errors: 1`);
            child.emit("close", 1);
          } else {
            child.emit("close", 0);
          }
        });
        return child;
      };
      const failures: ExtractArchiveFailureInfo[] = [];
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 1,
        onArchiveFailure: (failure) => { failures.push(failure); }
      });
      expect(result).toMatchObject({ extracted: 0, failed: 1 });
      expect(failures[0]).toMatchObject({ category: "crc_error", suggestRedownload: true });
      expect(failures[0].errorText).toContain("checksum error");
    }, 10000);

    it.runIf(process.platform === "win32")("clears failed native output before a successful JVM fallback", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-clean-fallback-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "episode.rar"), Buffer.from("526172211a070100", "hex"));
      process.env.RD_EXTRACT_BACKEND = "auto";
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("--archive")) {
            const output = args[args.indexOf("--target") + 1];
            fs.mkdirSync(path.join(output, "episode"), { recursive: true });
            fs.writeFileSync(path.join(output, "episode", "verified.mkv"), "verified");
            child.stdout.emit("data", "RD_BACKEND 7zjbinding\nRD_PROGRESS 100%\n");
            child.emit("close", 0);
          } else if (args.includes("x")) {
            const output = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
            fs.mkdirSync(output, { recursive: true });
            fs.writeFileSync(path.join(output, "unverified-flat.mkv"), "partial");
            child.stdout.emit("data", "Extracting episode.rar 97% Total errors: 1");
            child.emit("close", 2);
          } else {
            child.emit("close", 0);
          }
        });
        return child;
      };
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "skip",
        removeLinks: false, removeSamples: false, maxParallel: 1
      });
      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      expect(fs.existsSync(path.join(targetDir, "unverified-flat.mkv"))).toBe(false);
      expect(fs.readFileSync(path.join(targetDir, "episode", "verified.mkv"), "utf8")).toBe("verified");
    });

    it.runIf(process.platform === "win32")("skips remaining passwords after a Cannot create path error and switches directly to flat mode", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-fastflat-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "episode.rar"), Buffer.from("526172211a070100", "hex"));
      process.env.RD_EXTRACT_BACKEND = "legacy";
      let normalCalls = 0;
      let flatCalls = 0;
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("x")) {
            normalCalls += 1;
            child.stderr.emit("data", "Cannot create X:\\\\VeryLong\\\\Sample\\\\sample.mkv Die Syntax fuer den Dateinamen ist falsch. Total errors: 1");
            child.emit("close", 2);
          } else if (args.includes("e")) {
            flatCalls += 1;
            const output = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
            fs.mkdirSync(output, { recursive: true });
            fs.writeFileSync(path.join(output, "episode.mkv"), "flat-ok");
            child.stdout.emit("data", "All OK");
            child.emit("close", 0);
          } else {
            child.emit("close", 0);
          }
        });
        return child;
      };
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 1,
        passwordList: "pw1\npw2\npw3\npw4\npw5"
      });
      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      expect(normalCalls).toBe(1);
      expect(flatCalls).toBe(1);
      expect(fs.readFileSync(path.join(targetDir, "episode.mkv"), "utf8")).toBe("flat-ok");
    });

    it("does not publish a failed archive's partial video when a later archive succeeds", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-partial-output-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      for (const name of ["a-failed.rar", "b-success.rar"]) {
        fs.writeFileSync(path.join(packageDir, name), Buffer.from("526172211a070100", "hex"));
      }
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const archive = args.find((arg) => arg.endsWith(".rar")) || "";
          const output = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
          fs.mkdirSync(output, { recursive: true });
          const failed = archive.endsWith("a-failed.rar");
          fs.writeFileSync(path.join(output, failed ? "unverified.mkv" : "verified.mkv"), failed ? "partial" : "complete");
          if (failed) child.stdout.emit("data", "Extracting metadata OK Total errors: 1");
          child.emit("close", failed ? 2 : 0);
        });
        return child;
      };
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 1
      });
      expect(result).toMatchObject({ extracted: 1, failed: 1 });
      expect(fs.existsSync(path.join(targetDir, "unverified.mkv"))).toBe(false);
      expect(fs.readFileSync(path.join(targetDir, "verified.mkv"), "utf8")).toBe("complete");
    });

    it.runIf(process.platform === "win32")("reports a legacy-unknown plus JVM CRCERROR failure as recoverable CRC", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-crc-fallback-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, "episode.rar"), Buffer.from("526172211a070100", "hex"));
      process.env.RD_EXTRACT_BACKEND = "auto";
      let jvmCalls = 0;
      processFixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("--archive")) {
            jvmCalls += 1;
            child.stdout.emit("data", "RD_BACKEND 7zjbinding\nRD_ERROR 7z-Fehler: CRCERROR\n");
            child.emit("close", 2);
          } else if (args.includes("x")) {
            child.stdout.emit("data", `Extracting from episode.rar ${"97%\b\b\b\b ".repeat(200)} Extracting episode.nfo OK Total errors: 1`);
            child.emit("close", 2);
          } else {
            child.emit("close", 0);
          }
        });
        return child;
      };
      const failures: ExtractArchiveFailureInfo[] = [];
      const result = await extractPackageArchives({
        packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite",
        removeLinks: false, removeSamples: false, maxParallel: 1,
        onArchiveFailure: (failure) => { failures.push(failure); }
      });
      expect(jvmCalls).toBe(1);
      expect(result.failed).toBe(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        category: "crc_error", suggestRedownload: true, jvmFailureReason: "7z-Fehler: CRCERROR"
      });
    });

    it("reports per-archive failures through onArchiveFailure", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-extract-failure-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });

      fs.writeFileSync(path.join(packageDir, "broken.zip"), "not-a-zip", "utf8");
      const failures: ExtractArchiveFailureInfo[] = [];

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        onArchiveFailure: (failure) => {
          failures.push(failure);
        }
      });

      expect(result.extracted).toBe(0);
      expect(result.failed).toBe(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.archiveName).toBe("broken.zip");
      expect(failures[0]?.category).toBe("unsupported_format");
      expect(failures[0]?.suggestRedownload).toBe(false);
    });

    it("extracts first archive serially before parallel pool when multiple passwords", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-pwdisc-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });

      for (const name of ["ep01.zip", "ep02.zip", "ep03.zip"]) {
        const zip = new AdmZip();
        zip.addFile(`${name}.txt`, Buffer.from(name));
        zip.writeZip(path.join(packageDir, name));
      }

      const seenOrder: string[] = [];
      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 2,
        passwordList: "pw1|pw2|pw3",
        onProgress: (update) => {
          if (update.phase !== "extracting" || !update.archiveName) return;
          if (seenOrder[seenOrder.length - 1] !== update.archiveName) {
            seenOrder.push(update.archiveName);
          }
        }
      });

      expect(result.extracted).toBe(3);
      expect(result.failed).toBe(0);
      expect(seenOrder[0]).toBe("ep01.zip");
    });

    it("skips discovery when only one password candidate", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-pwdisc-skip-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });

      for (const name of ["a.zip", "b.zip"]) {
        const zip = new AdmZip();
        zip.addFile(`${name}.txt`, Buffer.from(name));
        zip.writeZip(path.join(packageDir, name));
      }

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 4
      });

      expect(result.extracted).toBe(2);
      expect(result.failed).toBe(0);
    });

    it("skips discovery when only one archive", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-pwdisc-one-"));
      tempDirs.push(root);
      const packageDir = path.join(root, "pkg");
      const targetDir = path.join(root, "out");
      fs.mkdirSync(packageDir, { recursive: true });

      const zip = new AdmZip();
      zip.addFile("single.txt", Buffer.from("single"));
      zip.writeZip(path.join(packageDir, "only.zip"));

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 4,
        passwordList: "pw1|pw2|pw3"
      });

      expect(result.extracted).toBe(1);
      expect(result.failed).toBe(0);
    });
  });

  describe("backend selection", () => {
    it("defaults to auto in production when no backend override is set", () => {
      expect(resolveExtractorBackendMode(undefined, false)).toBe("auto");
    });

    it("defaults to legacy in vitest when no backend override is set", () => {
      expect(resolveExtractorBackendMode(undefined, true)).toBe("legacy");
    });

    it("respects explicit backend overrides", () => {
      expect(resolveExtractorBackendMode("legacy", false)).toBe("legacy");
      expect(resolveExtractorBackendMode("jvm", false)).toBe("jvm");
      expect(resolveExtractorBackendMode("auto", false)).toBe("auto");
    });

    it("prefers legacy for rar archives in auto mode on Windows", () => {
      expect(resolveExtractorBackendModeForArchive("C:\\Downloads\\episode.part01.rar", undefined, false, "win32")).toBe("legacy");
      expect(resolveExtractorBackendModeForArchive("C:\\Downloads\\episode.r00", undefined, false, "win32")).toBe("legacy");
    });

    it("falls back from legacy rar to jvm after partial-progress failure in auto mode on Windows", () => {
      expect(
        shouldFallbackLegacyRarToJvm(
          "C:\\Downloads\\episode.part01.rar",
          "auto",
          "legacy",
          "Error: Extracting from C:\\Downloads\\episode.part01.rar",
          38,
          "win32"
        )
      ).toBe(true);
    });

    it("skips legacy rar to jvm fallback for explicit legacy mode and non-rar cases", () => {
      expect(shouldFallbackLegacyRarToJvm("C:\\Downloads\\episode.part01.rar", "legacy", "legacy", "checksum error", 38, "win32")).toBe(false);
      expect(shouldFallbackLegacyRarToJvm("C:\\Downloads\\episode.zip", "auto", "legacy", "unknown failure", 38, "win32")).toBe(false);
      expect(shouldFallbackLegacyRarToJvm("C:\\Downloads\\episode.part01.rar", "auto", "legacy", "timeout", 38, "win32")).toBe(false);
    });

    it("keeps auto for non-rar archives and respects explicit overrides", () => {
      expect(resolveExtractorBackendModeForArchive("C:\\Downloads\\episode.zip", undefined, false, "win32")).toBe("auto");
      expect(resolveExtractorBackendModeForArchive("C:\\Downloads\\episode.part01.rar", "jvm", false, "win32")).toBe("jvm");
      expect(resolveExtractorBackendModeForArchive("C:\\Downloads\\episode.part01.rar", "legacy", false, "win32")).toBe("legacy");
    });
  });

  describe("orderExtractorCandidatesForArchive", () => {
    it("prefers RAR-native CLIs over 7-Zip for rar archives", () => {
      const ordered = orderExtractorCandidatesForArchive(
        ["7z.exe", "Rar.exe", "UnRAR.exe", "WinRAR.exe"],
        "C:\\Downloads\\archive.part01.rar"
      );
      expect(ordered.slice(0, 3)).toEqual(["Rar.exe", "UnRAR.exe", "WinRAR.exe"]);
      expect(ordered[3]).toBe("7z.exe");
    });

    it("keeps 7-Zip first for non-rar archives", () => {
      const ordered = orderExtractorCandidatesForArchive(
        ["UnRAR.exe", "7z.exe", "WinRAR.exe"],
        "C:\\Downloads\\archive.zip"
      );
      expect(ordered[0]).toBe("7z.exe");
    });

    it("prefers the remembered command within the matching archive class", () => {
      const ordered = orderExtractorCandidatesForArchive(
        ["UnRAR.exe", "WinRAR.exe", "7z.exe"],
        "C:\\Downloads\\archive.part01.rar",
        "WinRAR.exe"
      );
      expect(ordered[0]).toBe("WinRAR.exe");
      expect(ordered[1]).toBe("UnRAR.exe");
    });
  });
});
