import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyExtractionError,
  cleanupStaleSubstDrives,
  extractPackageArchives,
  type ExtractArchiveFailureInfo,
  type ExtractProgressUpdate
} from "../src/main/extractor";

const processFixture = vi.hoisted(() => ({
  spawn: undefined as ((command: string, args: string[]) => unknown) | undefined,
  execFile: undefined as ((file: string, args: string[], options: any, callback: any) => void) | undefined
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: any[]) => processFixture.execFile
      ? processFixture.execFile(String(args[0]), args[1] as string[], args[2], args.at(-1))
      : processFixture.spawn
        ? args.at(-1)(new Error("test subprocess unavailable"), "", "")
        : (actual.execFile as any)(...args),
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
const originalAccess = fs.promises.access;

function createTempWorkspace(prefix: string): { root: string; packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const packageDir = path.join(root, "pkg");
  const targetDir = path.join(root, "out");
  fs.mkdirSync(packageDir, { recursive: true });
  return { root, packageDir, targetDir };
}

function createLongTargetWorkspace(prefix: string): { root: string; packageDir: string; targetDir: string } {
  const workspace = createTempWorkspace(prefix);
  return { ...workspace, targetDir: path.join(workspace.root, "langer-zielordner-".repeat(6), "out") };
}

function createFakeChild(): EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: () => boolean } {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: () => true
  });
}

function resolveExtractOutputDir(args: string[], mountedDrives?: Map<string, string>): string {
  const raw = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1] || "";
  const driveMatch = raw.match(/^([A-Z]):\\?(.*)$/i);
  if (driveMatch && mountedDrives) {
    const mapped = mountedDrives.get(driveMatch[1].toUpperCase());
    if (mapped) {
      return driveMatch[2] ? path.join(mapped, driveMatch[2]) : mapped;
    }
  }
  return raw;
}

function encodeVint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function buildRar5Block(type: number, flags: number, body: Buffer, extraArea?: Buffer, dataSize?: number): Buffer {
  const parts: Buffer[] = [encodeVint(type), encodeVint(flags)];
  if ((flags & 1) !== 0 && extraArea) parts.push(encodeVint(extraArea.length));
  if ((flags & 2) !== 0 && dataSize !== undefined) parts.push(encodeVint(dataSize));
  parts.push(body);
  if ((flags & 1) !== 0 && extraArea) parts.push(extraArea);
  const content = Buffer.concat(parts);
  const sizeBuf = encodeVint(content.length);
  const crcPayload = Buffer.concat([sizeBuf, content]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32LE(crc32(crcPayload) >>> 0, 0);
  return Buffer.concat([crcBuf, crcPayload]);
}

function buildRar5Archive(options: { encryptedHeader?: boolean; encryptedFile?: boolean } = {}): Buffer {
  const magic = Buffer.from("526172211a070100", "hex");
  if (options.encryptedHeader) {
    const encBody = Buffer.concat([encodeVint(0), encodeVint(0), Buffer.alloc(17)]);
    return Buffer.concat([magic, buildRar5Block(4, 0, encBody), Buffer.alloc(32)]);
  }
  const main = buildRar5Block(1, 0, encodeVint(0));
  const payload = Buffer.from("corrupted-payload");
  const fileName = Buffer.from("episode.mkv", "utf8");
  const fileBody = Buffer.concat([
    encodeVint(0),
    encodeVint(payload.length),
    encodeVint(0),
    encodeVint(0),
    encodeVint(0),
    encodeVint(fileName.length),
    fileName
  ]);
  let fileHeader: Buffer;
  if (options.encryptedFile) {
    const cryptRecord = Buffer.concat([encodeVint(1), Buffer.alloc(16)]);
    const extraArea = Buffer.concat([encodeVint(cryptRecord.length), cryptRecord]);
    fileHeader = buildRar5Block(2, 3, fileBody, extraArea, payload.length);
  } else {
    fileHeader = buildRar5Block(2, 2, fileBody, undefined, payload.length);
  }
  const end = buildRar5Block(5, 0, encodeVint(0));
  return Buffer.concat([magic, main, fileHeader, payload, end]);
}

function buildRar4Archive(options: { encryptedHeader?: boolean; encryptedFile?: boolean; damagePayload?: boolean } = {}): Buffer {
  const header = (type: number, flags: number, size: number): Buffer => {
    const b = Buffer.alloc(size);
    b[2] = type;
    b.writeUInt16LE(flags, 3);
    b.writeUInt16LE(size, 5);
    return b;
  };
  const sign = (b: Buffer): Buffer => {
    b.writeUInt16LE(crc32(b.subarray(2)) & 0xffff, 0);
    return b;
  };
  const mainFlags = 1 | (options.encryptedHeader ? 0x80 : 0);
  const fileFlags = 0x8000 | (options.encryptedFile ? 0x04 : 0);
  const file = header(0x74, fileFlags, 32);
  file.writeUInt32LE(8, 7);
  const body = Buffer.concat([
    Buffer.from("526172211a0700", "hex"),
    sign(header(0x73, mainFlags, 13)),
    sign(file),
    Buffer.from("original")
  ]);
  const end = header(0x7b, 2, 11);
  end.writeUInt32LE(crc32(body) >>> 0, 7);
  sign(end);
  if (options.damagePayload) {
    body[body.length - 1] ^= 8;
  }
  return Buffer.concat([body, end]);
}

function mockFreeSubstDriveProbes(mountedDrives: Map<string, string>, danglingDrives = new Set<string>()): void {
  (fs.promises as any).access = async (targetPath: fs.PathLike, mode?: number) => {
    const text = String(targetPath);
    const match = text.match(/^([G-Z]):\\$/i);
    if (match) {
      const letter = match[1].toUpperCase();
      if (mountedDrives.has(letter) && !danglingDrives.has(letter)) {
        return;
      }
      const err = Object.assign(new Error(`ENOENT: no such file or directory, access '${text}'`), { code: "ENOENT" });
      throw err;
    }
    return originalAccess.call(fs.promises, targetPath, mode);
  };
}

beforeEach(() => {
  process.env.RD_EXTRACT_BACKEND = "legacy";
});

afterEach(async () => {
  processFixture.spawn = undefined;
  processFixture.execFile = undefined;
  (fs.promises as any).access = originalAccess;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (originalExtractBackend === undefined) {
    delete process.env.RD_EXTRACT_BACKEND;
  } else {
    process.env.RD_EXTRACT_BACKEND = originalExtractBackend;
  }
});

describe("log-audit extractor fixes", () => {
  describe("Bug M4: missing_parts preserved and stops password loop", () => {
    it("stops password loop on Cannot find volume and does not overwrite with wrong-password checksum error", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m4-");
      fs.writeFileSync(path.join(packageDir, "s02e11.part01.rar"), buildRar4Archive({ encryptedFile: true }));
      fs.writeFileSync(path.join(packageDir, "s02e11.part02.rar"), buildRar4Archive({ encryptedFile: true }));

      const seenPasswords: string[] = [];
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const pwArg = args.find((arg) => arg.startsWith("-p")) || "";
          seenPasswords.push(pwArg);
          if (pwArg === "-p-") {
            child.stdout.emit("data", "98%");
            child.stderr.emit("data", "Cannot find volume s02e11.part03.rar\nTotal errors: 1\n");
            child.emit("close", 3);
          } else {
            child.stderr.emit("data", "Checksum error in the encrypted file s02e11.part01.rar. Corrupt file or wrong password.\nNo files to extract\n");
            child.emit("close", 3);
          }
        });
        return child;
      };

      const failures: ExtractArchiveFailureInfo[] = [];
      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "pw1\npw2\npw3",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onArchiveFailure: (failure) => { failures.push(failure); }
      });

      expect(result).toMatchObject({ extracted: 0, failed: 1 });
      expect(seenPasswords).toEqual(["-p-"]);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.category).toBe("missing_parts");
      expect(failures[0]?.errorText).toMatch(/Cannot find volume/i);
      expect(failures[0]?.suggestRedownload).toBe(false);
    }, 15000);

    it("does not trigger alternative extractor or retry when missing_parts output also mentions checksum error", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m4-mixed-");
      fs.writeFileSync(path.join(packageDir, "show.part01.rar"), buildRar4Archive({ encryptedFile: true }));

      let extractAttempts = 0;
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          extractAttempts += 1;
          child.stderr.emit("data", "Kann das Volumen show.part02.rar nicht finden.\nChecksum error in the encrypted file. Corrupt file or wrong password.\n");
          child.emit("close", 3);
        });
        return child;
      };

      const failures: ExtractArchiveFailureInfo[] = [];
      await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "pw1\npw2",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onArchiveFailure: (failure) => { failures.push(failure); }
      });

      expect(extractAttempts).toBe(1);
      expect(failures[0]?.category).toBe("missing_parts");
    }, 15000);
  });

  describe("Bug M8: unencrypted RAR CRC skips password loop and runs checkDamage immediately", () => {
    it("aborts after attempt 1 on unencrypted RAR4 with CRC error and reports proven Volume-CRC damage", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m8-rar4-");
      fs.writeFileSync(
        path.join(packageDir, "p2p-tdrs7-S01E05.part1.rar"),
        buildRar4Archive({ encryptedFile: false, damagePayload: true })
      );

      let extractAttempts = 0;
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          extractAttempts += 1;
          child.stderr.emit("data", "tvr-die-tudors-s01e05-720p.mkv - checksum error\nTotal errors: 1\n");
          child.emit("close", 3);
        });
        return child;
      };

      const failures: ExtractArchiveFailureInfo[] = [];
      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "pw1\npw2\npw3",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onArchiveFailure: (failure) => { failures.push(failure); }
      });

      expect(result).toMatchObject({ extracted: 0, failed: 1 });
      expect(extractAttempts).toBe(1);
      expect(failures[0]?.category).toBe("crc_error");
      expect(failures[0]?.errorText).toContain("Volume-CRC");
      expect(failures[0]?.suggestRedownload).toBe(true);
    }, 15000);

    it("skips remaining password candidates on unencrypted RAR5 with CRC error", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m8-rar5-");
      fs.writeFileSync(path.join(packageDir, "episode.rar"), buildRar5Archive({ encryptedFile: false }));

      const progressAttempts: number[] = [];
      const seenPasswords: string[] = [];
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          seenPasswords.push(args.find((arg) => arg.startsWith("-p")) || "");
          child.stderr.emit("data", "episode.mkv - checksum error\nTotal errors: 1\n");
          child.emit("close", 3);
        });
        return child;
      };

      const failures: ExtractArchiveFailureInfo[] = [];
      await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "pw1\npw2\npw3",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onProgress: (update: ExtractProgressUpdate) => {
          if (update.passwordAttempt) progressAttempts.push(update.passwordAttempt);
        },
        onArchiveFailure: (failure) => { failures.push(failure); }
      });

      expect(Math.max(0, ...progressAttempts)).toBe(1);
      expect(seenPasswords.every((pw) => pw === "-p-")).toBe(true);
      expect(failures[0]?.category).toBe("crc_error");
    }, 15000);

    it("still tries all passwords for encrypted RAR4 archives", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m8-enc-rar4-");
      fs.writeFileSync(path.join(packageDir, "secret.rar"), buildRar4Archive({ encryptedFile: true }));

      let attempts = 0;
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          attempts += 1;
          if (!args.includes("-psecretpw")) {
            child.stderr.emit("data", "Checksum error in the encrypted file secret.mkv. Corrupt file or wrong password.\n");
            child.emit("close", 3);
            return;
          }
          const outDir = resolveExtractOutputDir(args);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "secret.mkv"), "verified");
          child.emit("close", 0);
        });
        return child;
      };

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "wrong1\nwrong2\nsecretpw",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1
      });

      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      expect(attempts).toBe(5);
    }, 15000);

    it.each([
      { label: "encrypted RAR5 header", options: { encryptedHeader: true } },
      { label: "encrypted RAR5 file entry", options: { encryptedFile: true } }
    ])("still tries passwords for $label even without encrypted wording in output", async ({ options }) => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m8-enc-rar5-");
      fs.writeFileSync(path.join(packageDir, "secret.rar"), buildRar5Archive(options));

      let attempts = 0;
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          attempts += 1;
          if (!args.includes("-psecretpw")) {
            child.stderr.emit("data", "episode.mkv - checksum error\nTotal errors: 1\n");
            child.emit("close", 3);
            return;
          }
          const outDir = resolveExtractOutputDir(args);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "episode.mkv"), "verified");
          child.emit("close", 0);
        });
        return child;
      };

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "secretpw",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1
      });

      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      expect(attempts).toBe(3);
    }, 15000);
  });

  describe.runIf(process.platform === "win32")("Bug M9: subst drive leak, retry, dangling detection, and fallback", () => {
    it("retries removeSubstMapping on transient failure and reuses Z: instead of leaking it", async () => {
      const mounted = new Map<string, string>();
      mockFreeSubstDriveProbes(mounted);
      const assignedDrives: string[] = [];
      let deleteFailuresRemaining = 1;

      processFixture.execFile = (_file, args, _options, callback) => {
        if (args.length === 0) {
          const out = Array.from(mounted.entries()).map(([d, t]) => `${d}:\\: => ${t}`).join("\r\n");
          callback(null, out, "");
          return;
        }
        if (args[1] === "/d") {
          const drive = args[0].replace(/:$/, "").toUpperCase();
          if (deleteFailuresRemaining > 0) {
            deleteFailuresRemaining -= 1;
            callback(Object.assign(new Error("subst timeout"), { killed: true }), "", "");
            return;
          }
          mounted.delete(drive);
          callback(null, "", "");
          return;
        }
        const drive = args[0].replace(/:$/, "").toUpperCase();
        mounted.set(drive, args[1]);
        assignedDrives.push(drive);
        callback(null, "", "");
      };

      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const outDir = resolveExtractOutputDir(args, mounted);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "video.mkv"), "verified");
          child.emit("close", 0);
        });
        return child;
      };

      for (let i = 0; i < 2; i++) {
        const { packageDir, targetDir } = createLongTargetWorkspace(`mdd-bug-m9-retry-${i}-`);
        fs.writeFileSync(path.join(packageDir, "ep.rar"), buildRar4Archive());
        const res = await extractPackageArchives({
          packageDir,
          targetDir,
          cleanupMode: "none",
          conflictMode: "overwrite",
          removeLinks: false,
          removeSamples: false,
          maxParallel: 1
        });
        expect(res).toMatchObject({ extracted: 1, failed: 0 });
      }

      expect(assignedDrives).toEqual(["Z", "Z"]);
      expect(mounted.size).toBe(0);
    }, 15000);

    it("releases activeSubstDrives when /d errors after OS already removed the mapping", async () => {
      const mounted = new Map<string, string>();
      mockFreeSubstDriveProbes(mounted);
      const assignedDrives: string[] = [];
      let simulateTimeoutAfterDelete = true;

      processFixture.execFile = (_file, args, _options, callback) => {
        if (args.length === 0) {
          const out = Array.from(mounted.entries()).map(([d, t]) => `${d}:\\: => ${t}`).join("\r\n");
          callback(null, out, "");
          return;
        }
        if (args[1] === "/d") {
          const drive = args[0].replace(/:$/, "").toUpperCase();
          mounted.delete(drive);
          if (simulateTimeoutAfterDelete) {
            simulateTimeoutAfterDelete = false;
            callback(Object.assign(new Error("subst timeout"), { killed: true }), "", "");
            return;
          }
          callback(null, "", "");
          return;
        }
        const drive = args[0].replace(/:$/, "").toUpperCase();
        mounted.set(drive, args[1]);
        assignedDrives.push(drive);
        callback(null, "", "");
      };

      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const outDir = resolveExtractOutputDir(args, mounted);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "video.mkv"), "verified");
          child.emit("close", 0);
        });
        return child;
      };

      for (let i = 0; i < 2; i++) {
        const { packageDir, targetDir } = createLongTargetWorkspace(`mdd-bug-m9-gone-${i}-`);
        fs.writeFileSync(path.join(packageDir, "ep.rar"), buildRar4Archive());
        const res = await extractPackageArchives({
          packageDir,
          targetDir,
          cleanupMode: "none",
          conflictMode: "overwrite",
          removeLinks: false,
          removeSamples: false,
          maxParallel: 1
        });
        expect(res).toMatchObject({ extracted: 1, failed: 0 });
      }

      expect(assignedDrives).toEqual(["Z", "Z"]);
    }, 15000);

    it("unblocks cleanupStaleSubstDrives and drive reuse after persistent /d failure", async () => {
      const mounted = new Map<string, string>();
      mockFreeSubstDriveProbes(mounted);
      const assignedDrives: string[] = [];
      let blockZDelete = true;

      processFixture.execFile = (_file, args, _options, callback) => {
        if (args.length === 0) {
          const out = Array.from(mounted.entries()).map(([d, t]) => `${d}:\\: => ${t}`).join("\r\n");
          callback(null, out, "");
          return;
        }
        if (args[1] === "/d") {
          const drive = args[0].replace(/:$/, "").toUpperCase();
          if (drive === "Z" && blockZDelete) {
            callback(Object.assign(new Error("Access denied"), { code: 1 }), "", "");
            return;
          }
          mounted.delete(drive);
          callback(null, "", "");
          return;
        }
        const drive = args[0].replace(/:$/, "").toUpperCase();
        if (mounted.has(drive)) {
          callback(new Error(`Invalid parameter - ${drive}:`), "", "");
          return;
        }
        mounted.set(drive, args[1]);
        assignedDrives.push(drive);
        callback(null, "", "");
      };

      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const outDir = resolveExtractOutputDir(args, mounted);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "video.mkv"), "verified");
          child.emit("close", 0);
        });
        return child;
      };

      const runOne = async (tag: string) => {
        const { packageDir, targetDir } = createLongTargetWorkspace(`mdd-bug-m9-stale-${tag}-`);
        fs.writeFileSync(path.join(packageDir, "ep.rar"), buildRar4Archive());
        const res = await extractPackageArchives({
          packageDir,
          targetDir,
          cleanupMode: "none",
          conflictMode: "overwrite",
          removeLinks: false,
          removeSamples: false,
          maxParallel: 1
        });
        expect(res).toMatchObject({ extracted: 1, failed: 0 });
      };

      await runOne("first");
      expect(mounted.has("Z")).toBe(true);

      await runOne("second");
      expect(assignedDrives).toEqual(["Z", "Y"]);

      blockZDelete = false;
      await cleanupStaleSubstDrives();
      expect(mounted.has("Z")).toBe(false);

      await runOne("third");
      expect(assignedDrives).toEqual(["Z", "Y", "Z"]);
    }, 15000);

    it("skips dangling subst drive detected via subst listing and falls back to next free drive on create error", async () => {
      const mounted = new Map<string, string>([
        ["Z", "C:\\deleted\\rd-extract-dangling"]
      ]);
      const dangling = new Set<string>(["Z"]);
      mockFreeSubstDriveProbes(mounted, dangling);

      const createAttempts: string[] = [];
      let failListing = false;
      let failYCreate = false;

      processFixture.execFile = (_file, args, _options, callback) => {
        if (args.length === 0) {
          if (failListing) {
            callback(new Error("subst list busy"), "", "");
            return;
          }
          const out = Array.from(mounted.entries()).map(([d, t]) => `${d}:\\: => ${t}`).join("\r\n");
          callback(null, out, "");
          return;
        }
        if (args[1] === "/d") {
          const drive = args[0].replace(/:$/, "").toUpperCase();
          mounted.delete(drive);
          dangling.delete(drive);
          callback(null, "", "");
          return;
        }
        const drive = args[0].replace(/:$/, "").toUpperCase();
        createAttempts.push(drive);
        if (mounted.has(drive) || (drive === "Y" && failYCreate)) {
          callback(new Error(`Invalid parameter - ${drive}:`), "", "");
          return;
        }
        mounted.set(drive, args[1]);
        callback(null, "", "");
      };

      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const outDir = resolveExtractOutputDir(args, mounted);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "video.mkv"), "verified");
          child.emit("close", 0);
        });
        return child;
      };

      const first = createLongTargetWorkspace("mdd-bug-m9-dangling-");
      fs.writeFileSync(path.join(first.packageDir, "ep.rar"), buildRar4Archive());
      const firstLogs: string[] = [];
      await extractPackageArchives({
        packageDir: first.packageDir,
        targetDir: first.targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onLog: (_level, message) => { firstLogs.push(message); }
      });

      expect(createAttempts).toEqual(["Y"]);
      expect(firstLogs.some((line) => line.includes("effectiveTargetDir=Y:\\"))).toBe(true);

      createAttempts.length = 0;
      failListing = true;
      failYCreate = true;
      const second = createLongTargetWorkspace("mdd-bug-m9-fallback-");
      fs.writeFileSync(path.join(second.packageDir, "ep.rar"), buildRar4Archive());
      const secondLogs: string[] = [];
      await extractPackageArchives({
        packageDir: second.packageDir,
        targetDir: second.targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onLog: (_level, message) => { secondLogs.push(message); }
      });

      expect(createAttempts).toEqual(["Z", "Y", "X"]);
      expect(secondLogs.some((line) => line.includes("effectiveTargetDir=X:\\"))).toBe(true);
    }, 15000);
  });

  describe("Bug M10a: Falsches Archiv-Passwort classification and JVM fallback detection", () => {
    it("classifies Falsches Archiv-Passwort case-insensitively as wrong_password without breaking WinRAR checksum rule", () => {
      expect(classifyExtractionError("Falsches Archiv-Passwort")).toBe("wrong_password");
      expect(classifyExtractionError("falsches archiv-passwort")).toBe("wrong_password");
      expect(classifyExtractionError("FALSCHES ARCHIV-PASSWORT")).toBe("wrong_password");
      expect(classifyExtractionError("Entpacken fehlgeschlagen: Falsches Archiv-Passwort")).toBe("wrong_password");
      expect(
        classifyExtractionError(Object.assign(new Error("Entpacken fehlgeschlagen"), { jvmFailureReason: "Falsches Archiv-Passwort" }))
      ).toBe("wrong_password");
      expect(classifyExtractionError("Checksum error in the encrypted file. Corrupt file or wrong password.")).toBe("crc_error");
    });

    it.runIf(process.platform === "win32")("recognizes Falsches Archiv-Passwort as wrongPassword in JVM mode and falls back to legacy", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-bug-m10a-jvm-");
      fs.writeFileSync(path.join(packageDir, "encrypted.rar"), buildRar4Archive({ encryptedFile: true }));
      process.env.RD_EXTRACT_BACKEND = "jvm";

      let jvmCalls = 0;
      let legacyCalls = 0;
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (args.includes("--archive")) {
            jvmCalls += 1;
            child.stdout.emit("data", "RD_BACKEND 7zjbinding\nRD_ERROR Falsches Archiv-Passwort\n");
            child.emit("close", 1);
          } else if (args.includes("x")) {
            legacyCalls += 1;
            const outDir = resolveExtractOutputDir(args);
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(outDir, "episode.mkv"), "verified");
            child.emit("close", 0);
          } else {
            child.emit("close", 0);
          }
        });
        return child;
      };

      const logs: string[] = [];
      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        passwordList: "secretpw",
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 1,
        onLog: (_level, message) => { logs.push(message); }
      });

      expect(jvmCalls).toBe(1);
      expect(legacyCalls).toBe(1);
      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      expect(logs.some((line) => line.includes("JVM-Extractor Fallback-Analyse") && line.includes("wrongPassword=true"))).toBe(true);
    }, 15000);
  });

  describe("async onArchiveFailure compatibility", () => {
    it("awaits async onArchiveFailure and respects Promise<true> replacement signal", async () => {
      const { packageDir, targetDir } = createTempWorkspace("mdd-async-failure-hook-");
      for (const name of ["a-failed.rar", "b-success.rar"]) {
        fs.writeFileSync(path.join(packageDir, name), Buffer.from("526172211a070100", "hex"));
      }
      let aFailedPasses = 0;
      let asyncHookCompleted = false;
      processFixture.spawn = (_command, args) => {
        const child = createFakeChild();
        queueMicrotask(() => {
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const archive = args.find((arg) => arg.endsWith(".rar")) || "";
          const outDir = resolveExtractOutputDir(args);
          if (archive.endsWith("a-failed.rar")) {
            if (args.includes("-p-")) aFailedPasses += 1;
            child.stdout.emit("data", "Extracting metadata OK Total errors: 1");
            child.emit("close", 2);
          } else {
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(outDir, "b.mkv"), "verified");
            child.emit("close", 0);
          }
        });
        return child;
      };

      const result = await extractPackageArchives({
        packageDir,
        targetDir,
        cleanupMode: "none",
        conflictMode: "overwrite",
        removeLinks: false,
        removeSamples: false,
        maxParallel: 2,
        onArchiveFailure: async (failure) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          fs.rmSync(path.join(packageDir, failure.archiveName), { force: true });
          asyncHookCompleted = true;
          return true;
        }
      });

      expect(asyncHookCompleted).toBe(true);
      expect(result).toMatchObject({ extracted: 1, failed: 1 });
      expect(aFailedPasses).toBe(1);
    }, 15000);
  });
});
