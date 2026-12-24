import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DownloadManager } from "../src/main/download-manager";
import { resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { createStoragePaths, emptySession } from "../src/main/storage";

const fixture = vi.hoisted(() => ({ spawn: undefined as ((command: string, args: string[]) => unknown) | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => fixture.spawn
      ? fixture.spawn(String(args[0]), args[1] as string[])
      : actual.spawn(...args),
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => fixture.spawn
      ? { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      : actual.spawnSync(...args)
  };
});

const directories: string[] = [];
const managers: DownloadManager[] = [];
const originalFetch = globalThis.fetch;
const names = ["show.part1.rar", "show.part2.rar", "show.part3.rar", "show.part4.rar"];

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.stop();
  await new Promise((resolve) => setTimeout(resolve, 150));
  fixture.spawn = undefined;
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  resetRealDebridRuntimeStateForTests();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function block(type: number, flags: number, size: number, fill: (bytes: Buffer) => void = () => {}): Buffer {
  const bytes = Buffer.alloc(size);
  bytes[2] = type;
  bytes.writeUInt16LE(flags, 3);
  bytes.writeUInt16LE(size, 5);
  fill(bytes);
  bytes.writeUInt16LE(crc32(bytes.subarray(2)) & 0xffff, 0);
  return bytes;
}

function createVolume(index: number): Buffer {
  const payload = Buffer.alloc(32 * 1024, index + 1);
  const body = Buffer.concat([
    Buffer.from("526172211a0700", "hex"),
    block(0x73, 1, 13),
    block(0x74, 0x8004, 32, (bytes) => bytes.writeUInt32LE(payload.length, 7)),
    payload
  ]);
  return Buffer.concat([body, block(0x7b, 2, 11, (bytes) => bytes.writeUInt32LE(crc32(body), 7))]);
}

const damagePayload = (volume: Buffer): Buffer => {
  const damaged = Buffer.from(volume);
  damaged[4_096] ^= 8;
  return damaged;
};

const damageEnd = (volume: Buffer): Buffer => {
  const damaged = Buffer.from(volume);
  damaged[damaged.length - 1] ^= 1;
  return damaged;
};

async function runRecovery(damaged: Map<number, Buffer>, hybridExtract: boolean, sourceStaysDamaged = false, duringOtherDownload = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-crc-volume-"));
  directories.push(root);
  const outputDir = path.join(root, "downloads", "show");
  const extractDir = path.join(root, "extracted", "show");
  fs.mkdirSync(outputDir, { recursive: true });
  const volumes = names.map((_, index) => createVolume(index));
  const packageId = "volume-package";
  const createdAt = Date.now() - 10_000;
  const session = emptySession();
  session.packageOrder = [packageId];
  session.packages[packageId] = {
    id: packageId, name: "show", outputDir, extractDir, status: "extracting", itemIds: [...names],
    cancelled: false, enabled: true, createdAt, updatedAt: createdAt
  };
  names.forEach((name, index) => {
    const targetPath = path.join(outputDir, name);
    const bytes = damaged.get(index) || volumes[index];
    fs.writeFileSync(targetPath, bytes);
    session.items[name] = {
      id: name, packageId, url: `https://source.example/${name}`, provider: "realdebrid", status: "completed",
      retries: 0, speedBps: 0, downloadedBytes: bytes.length, totalBytes: bytes.length, progressPercent: 100,
      fileName: name, targetPath, resumable: true, attempts: 1, lastError: "", fullStatus: "Entpacken - Ausstehend",
      createdAt, updatedAt: createdAt
    };
  });
  if (hybridExtract) {
    session.packages[packageId].itemIds.push("notes.txt");
    session.packages[packageId].status = "downloading";
    session.items["notes.txt"] = {
      ...session.items[names[0]], id: "notes.txt", url: "https://source.example/notes.txt", provider: null, status: "queued",
      downloadedBytes: 0, totalBytes: null, progressPercent: 0, fileName: "notes.txt", targetPath: "", attempts: 0, fullStatus: "Wartet"
    };
  }
  if (duringOtherDownload) {
    session.packageOrder.push("other-package");
    session.packages["other-package"] = {
      ...session.packages[packageId], id: "other-package", name: "other", outputDir: path.join(root, "downloads", "other"),
      extractDir: path.join(root, "extracted", "other"), status: "queued", itemIds: ["other.txt"]
    };
    session.items["other.txt"] = {
      ...session.items[names[0]], id: "other.txt", packageId: "other-package", url: "https://source.example/other.txt", provider: null,
      status: "queued", downloadedBytes: 0, totalBytes: null, progressPercent: 0, fileName: "other.txt", targetPath: "", attempts: 0, fullStatus: "Wartet"
    };
  }
  const contentOf = (name: string): Buffer => name.endsWith(".txt") ? Buffer.alloc(2_048, 0x61) : volumes[names.indexOf(name)];
  const requests: string[] = [];
  globalThis.fetch = async (input, init): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("/unrestrict/link")) {
      const name = path.posix.basename(new URL(new URLSearchParams(String(init?.body)).get("link") || "").pathname);
      requests.push(name);
      return new Response(JSON.stringify({
        download: `https://fresh.example/${name}`, filename: name, filesize: contentOf(name).length
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("https://fresh.example/")) {
      const name = path.posix.basename(new URL(url).pathname);
      if (name === "other.txt") await new Promise((resolve) => setTimeout(resolve, 1_500));
      const bytes = (sourceStaysDamaged ? damaged.get(names.indexOf(name)) : undefined) || contentOf(name);
      return new Response(Buffer.from(bytes), {
        status: 200, headers: { "Content-Length": String(bytes.length), "Accept-Ranges": "bytes" }
      });
    }
    throw new Error("Unexpected external request");
  };
  fixture.spawn = (_command, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
    });
    queueMicrotask(() => {
      if (args.includes("--archive")) {
        child.stdout.emit("data", "RD_BACKEND 7zjbinding\nRD_ERROR 7z-Fehler: CRCERROR\n");
        child.emit("close", 2);
        return;
      }
      if (!args.includes("x")) {
        child.emit("close", 0);
        return;
      }
      const directory = path.dirname(args.find((arg) => arg.endsWith(".rar")) || "");
      const intact = names.every((name, index) => {
        const file = path.join(directory, name);
        return fs.existsSync(file) && fs.readFileSync(file).equals(volumes[index]);
      });
      if (!intact) {
        child.stdout.emit("data", "Extracting show.mkv 40% show.mkv - checksum error Total errors: 1");
        child.emit("close", 3);
        return;
      }
      const target = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "show.mkv"), "verified-payload");
      child.stdout.emit("data", "Extracting show.mkv 100% OK All OK");
      child.emit("close", 0);
    });
    return child;
  };
  const manager = new DownloadManager({
    ...defaultSettings(), token: "integration-token", outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extracted"), autoExtract: true, hybridExtract, autoExtractWhenStopped: false,
    autoReconnect: false, proxyDownloadEnabled: false, maxParallel: 2, maxParallelExtract: 1,
    collectMkvToLibrary: false, keepGermanAudioOnly: false, completedCleanupPolicy: "never"
  }, session, createStoragePaths(path.join(root, "state")));
  managers.push(manager);
  const inodes = names.map((name) => fs.statSync(path.join(outputDir, name), { bigint: true }).ino);
  if (!duringOtherDownload) {
    await (manager as unknown as { runPackagePostProcessing: (id: string) => Promise<void> }).runPackagePostProcessing(packageId);
  }
  const afterFailure = names.map((name) => ({ status: session.items[name].status, label: session.items[name].fullStatus }));
  const keptFiles = names.filter((name, index) => {
    const file = path.join(outputDir, name);
    return fs.existsSync(file) && fs.statSync(file, { bigint: true }).ino === inodes[index];
  });
  await manager.start();
  const deadline = Date.now() + 15_000;
  while (manager.getSnapshot().session.running) {
    if (Date.now() > deadline) throw new Error("volume recovery timeout");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { session, packageId, extractDir, requests: requests.sort(), afterFailure, keptFiles };
}

describe("CRC recovery of multi-volume archives", () => {
  it.runIf(process.platform === "win32").each([false, true])("downloads only the damaged volume again (hybrid extraction: %s)", async (hybridExtract) => {
    const result = await runRecovery(new Map([[2, damagePayload(createVolume(2))]]), hybridExtract);
    expect(result.keptFiles).toEqual([names[0], names[1], names[3]]);
    expect(result.afterFailure.map((entry) => entry.status)).toEqual(["completed", "completed", "queued", "completed"]);
    for (const index of [0, 1, 3]) expect(result.afterFailure[index].label).toBe("Warte auf Parts (3/4)");
    expect(result.requests).toEqual(hybridExtract ? ["notes.txt", names[2]] : [names[2]]);
    expect(result.session.packages[result.packageId].status).toBe("completed");
    expect(fs.readFileSync(path.join(result.extractDir, "show.mkv"), "utf8")).toBe("verified-payload");
    for (const name of names) expect(result.session.items[name].statusInfo).toEqual({ phase: "extracted", durationMs: expect.any(Number) });
  }, 30_000);

  it.runIf(process.platform === "win32")("also downloads volumes again whose checksum cannot be verified", async () => {
    const result = await runRecovery(new Map([[1, damagePayload(createVolume(1))], [3, damageEnd(createVolume(3))]]), false);
    expect(result.requests).toEqual([names[1], names[3]]);
    expect(result.keptFiles).toEqual([names[0], names[2]]);
    expect(result.session.packages[result.packageId].status).toBe("completed");
  }, 30_000);

  it.runIf(process.platform === "win32")("downloads the damaged volume in the current run even if its package was already complete when the run started", async () => {
    const result = await runRecovery(new Map([[2, damagePayload(createVolume(2))]]), false, false, true);
    expect(result.requests).toEqual(["other.txt", names[2]]);
    expect(result.session.items[names[2]].status).toBe("completed");
    expect(result.session.packages[result.packageId].status).toBe("completed");
    expect(fs.readFileSync(path.join(result.extractDir, "show.mkv"), "utf8")).toBe("verified-payload");
  }, 30_000);

  it.runIf(process.platform === "win32")("stops after one attempt when the source itself is damaged", async () => {
    const result = await runRecovery(new Map([[2, damagePayload(createVolume(2))]]), false, true);
    expect(result.requests).toEqual([names[2]]);
    expect(result.session.packages[result.packageId].status).toBe("failed");
    for (const name of names) expect(result.session.items[name].fullStatus).toMatch(/^Entpack-Fehler/);
    expect(fs.existsSync(path.join(result.extractDir, "show.mkv"))).toBe(false);
  }, 30_000);
});
