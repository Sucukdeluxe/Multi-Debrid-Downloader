import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { crc32Buffer } from "../src/main/integrity";

const processFixture = vi.hoisted(() => ({
  spawn: null as null | ((command: string, args: string[]) => any),
  execFile: null as null | ((file: string, args: string[], options: any, cb: any) => void)
}));

vi.mock("../src/main/process-host", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/process-host")>();
  return {
    ...actual,
    spawnHosted: (command: string, args: string[], options?: any) => {
      if (processFixture.spawn) return processFixture.spawn(command, args);
      return actual.spawnHosted(command, args, options);
    },
    execFileHosted: (file: string, args: string[], options: any, cb: any) => {
      if (processFixture.execFile) return processFixture.execFile(file, args, options, cb);
      return actual.execFileHosted(file, args, options, cb);
    }
  };
});

import {
  extractPackageArchives,
  HIGH_PROGRESS_CORRUPT_PERCENT,
  JVM_DAEMON_IDLE_SHUTDOWN_MS,
  jvmMaxHeapArg,
  shouldFallbackLegacyRarToJvm,
  type ExtractArchiveFailureInfo
} from "../src/main/extractor";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { buildWorkingSetScript, selectWorkingSetBounds } from "../src/main/working-set";

const tempDirs: string[] = [];

afterEach(() => {
  processFixture.spawn = null;
  processFixture.execFile = null;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid?: number;
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: () => boolean;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => true;
  return child;
}

function buildDamagedRar4(): Buffer {
  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const mainBody = Buffer.alloc(11);
  mainBody[0] = 0x73;
  mainBody.writeUInt16LE(0x0000, 1);
  mainBody.writeUInt16LE(13, 3);
  const mainHeader = Buffer.concat([Buffer.alloc(2), mainBody]);
  mainHeader.writeUInt16LE(crc32Buffer(mainBody) & 0xffff, 0);

  const fileName = Buffer.from("episode.mkv", "utf8");
  const payload = Buffer.from("corrupted-encrypted-stream-bytes", "utf8");
  const fileHeadSize = 32 + fileName.length;
  const fileBody = Buffer.alloc(fileHeadSize - 2);
  fileBody[0] = 0x74;
  fileBody.writeUInt16LE(0x0004, 1);
  fileBody.writeUInt16LE(fileHeadSize, 3);
  fileBody.writeUInt32LE(payload.length, 5);
  fileBody.writeUInt32LE(payload.length, 9);
  fileBody[13] = 0x02;
  fileBody.writeUInt32LE(crc32Buffer(payload) >>> 0, 14);
  fileBody[22] = 29;
  fileBody[23] = 0x30;
  fileBody.writeUInt16LE(fileName.length, 24);
  fileName.copy(fileBody, 30);
  const fileHeader = Buffer.concat([Buffer.alloc(2), fileBody]);
  fileHeader.writeUInt16LE(crc32Buffer(fileBody) & 0xffff, 0);

  const damagedPayload = Buffer.from(payload);
  damagedPayload[0] ^= 0xff;
  return Buffer.concat([marker, mainHeader, fileHeader, damagedPayload]);
}

describe("corrupt RAR >= 50% short-circuit and JVM heap tuning", () => {
  it("tries every password once and skips alternative extractor and legacy retry on encrypted RAR CRC at >= 50%", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-crc-short-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, "show.part1.rar"), buildDamagedRar4());

    let extractAttempts = 0;
    const seenPasswords: string[] = [];
    processFixture.spawn = (_command, args) => {
      const child = createFakeChild();
      queueMicrotask(() => {
        if (!args.includes("x")) {
          child.emit("close", 0);
          return;
        }
        extractAttempts += 1;
        seenPasswords.push(args.find((arg) => arg.startsWith("-p")) || "");
        child.stdout.emit("data", "Extracting episode.mkv   67%\r\n");
        child.stderr.emit("data", "Checksum error in the encrypted file episode.mkv. Corrupt file or wrong password.\nTotal errors: 1\n");
        child.emit("close", 3);
      });
      return child;
    };

    const failures: ExtractArchiveFailureInfo[] = [];
    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      passwordList: "pw1\npw2\npw3\npw4",
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      maxParallel: 1,
      onArchiveFailure: (failure) => { failures.push(failure); }
    });

    expect(result).toMatchObject({ extracted: 0, failed: 1 });
    expect(extractAttempts).toBe(8);
    expect(new Set(seenPasswords).size).toBe(8);
    expect(seenPasswords).toEqual(expect.arrayContaining(["-ppw1", "-ppw2", "-ppw3", "-ppw4"]));
    expect(failures[0]?.category).toBe("crc_error");
    expect(failures[0]?.suggestRedownload).toBe(true);
  }, 15_000);

  it("skips alternative extractor and legacy retry after every password even when volume CRC check cannot prove damage", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-crc-noproof-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "out");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, "show.rar"), Buffer.from("526172211a07010000000000", "hex"));

    const seenPasswords: string[] = [];
    processFixture.spawn = (_command, args) => {
      const child = createFakeChild();
      queueMicrotask(() => {
        if (!args.includes("x")) {
          child.emit("close", 0);
          return;
        }
        seenPasswords.push(args.find((arg) => arg.startsWith("-p")) || "");
        child.stdout.emit("data", "Extracting episode.mkv   82%\r\n");
        child.stderr.emit("data", "Checksum error in the encrypted file episode.mkv. Corrupt file or wrong password.\nTotal errors: 1\n");
        child.emit("close", 3);
      });
      return child;
    };

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      passwordList: "pw1\npw2\npw3",
      cleanupMode: "none",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      maxParallel: 1
    });

    expect(result).toMatchObject({ extracted: 0, failed: 1 });
    expect(seenPasswords).toHaveLength(7);
    expect(new Set(seenPasswords).size).toBe(7);
    expect(seenPasswords).toEqual(expect.arrayContaining(["-ppw1", "-ppw2", "-ppw3"]));
  }, 15_000);

  it("suppresses legacy->JVM fallback on >= 50% CRC failures and caps JVM heap on <= 16 GB hosts", () => {
    expect(HIGH_PROGRESS_CORRUPT_PERCENT).toBe(50);
    expect(JVM_DAEMON_IDLE_SHUTDOWN_MS).toBe(180_000);
    expect(shouldFallbackLegacyRarToJvm("movie.rar", "auto", "legacy", "Checksum error in the encrypted file. Corrupt file or wrong password.", 72, "win32")).toBe(false);
    expect(shouldFallbackLegacyRarToJvm("movie.rar", "auto", "legacy", "episode.mkv - checksum error", 50, "win32")).toBe(false);
    expect(shouldFallbackLegacyRarToJvm("movie.rar", "auto", "legacy", "episode.mkv - checksum error", 10, "win32")).toBe(true);
    expect(jvmMaxHeapArg(4 * 1024 ** 3)).toBe("-Xmx1g");
    expect(jvmMaxHeapArg(16 * 1024 ** 3)).toBe("-Xmx2g");
    expect(jvmMaxHeapArg(32 * 1024 ** 3)).toBe("-Xmx4g");
    expect(jvmMaxHeapArg(64 * 1024 ** 3)).toBe("-Xmx8g");
  });

  it("tunes working-set pin bounds to 256-512 MB on 16 GB RAM and skips < 8 GB hosts", () => {
    const MIB = 1024 * 1024;
    const GIB = 1024 ** 3;
    expect(selectWorkingSetBounds(4 * GIB)).toBeNull();
    expect(selectWorkingSetBounds(16 * GIB)).toEqual({ minBytes: 256 * MIB, maxBytes: 512 * MIB });
    expect(selectWorkingSetBounds(32 * GIB)).toEqual({ minBytes: 384 * MIB, maxBytes: 768 * MIB });
    const script = buildWorkingSetScript(1234, 256 * MIB, 512 * MIB);
    expect(script).toContain("SetProcessWorkingSetSizeEx");
    expect(script).toContain(String(256 * MIB));
    expect(script).toContain(String(512 * MIB));
  });

  it("throttles persistSoon to 30s for >= 1500 items while running and flushes fast on pause/stop/user edit", () => {
    vi.useFakeTimers();
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-persist-throttle-"));
      tempDirs.push(root);
      const manager = new DownloadManager(
        { ...defaultSettings(), outputDir: path.join(root, "dl"), extractDir: path.join(root, "ex") },
        emptySession(),
        createStoragePaths(path.join(root, "state"))
      ) as any;
      const persistNowSpy = vi.spyOn(manager, "persistNow").mockImplementation(() => {
        manager.lastPersistAt = Date.now();
      });
      manager.clearPersistTimer();
      manager.session.running = true;
      manager.session.paused = false;
      manager.itemCount = 2000;
      manager.lastPersistAt = Date.now();

      manager.persistSoon();
      vi.advanceTimersByTime(29_000);
      expect(persistNowSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_500);
      expect(persistNowSpy).toHaveBeenCalledTimes(1);

      manager.persistSoon();
      vi.advanceTimersByTime(5_000);
      expect(persistNowSpy).toHaveBeenCalledTimes(1);
      manager.togglePause();
      vi.advanceTimersByTime(350);
      expect(persistNowSpy).toHaveBeenCalledTimes(2);

      manager.prepareForShutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});
