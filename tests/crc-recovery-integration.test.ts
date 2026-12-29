import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const originalBackend = process.env.RD_EXTRACT_BACKEND;

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.stop();
  await new Promise((resolve) => setTimeout(resolve, 150));
  fixture.spawn = undefined;
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  resetRealDebridRuntimeStateForTests();
  if (originalBackend === undefined) delete process.env.RD_EXTRACT_BACKEND;
  else process.env.RD_EXTRACT_BACKEND = originalBackend;
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 15_000) throw new Error("CRC recovery integration timeout");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("real extractor callback to download recovery", () => {
  it.runIf(process.platform === "win32").each([
    "recovered", "persistent", "blocked-first", "blocked-second", "rollback-failure", "cleanup-failure", "mixed-disk-state"
  ])(
    "handles real CRC callback and fresh requests safely: %s",
    async (mode) => {
      const persistentCorruption = mode === "persistent";
      const blockedRecovery = mode.startsWith("blocked-") || mode === "rollback-failure";
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-crc-integration-"));
      directories.push(root);
      process.env.RD_EXTRACT_BACKEND = "auto";
      const session = emptySession();
      const packageId = "crc-package";
      const outputDir = path.join(root, "downloads", "episode");
      const extractDir = path.join(root, "extracted", "episode");
      const names = ["episode.part1.rar", "episode.part2.rar"];
      const createdAt = Date.now() - 10_000;
      const oldPayload = Buffer.alloc(64 * 1024, 0x33);
      Buffer.from("526172211a070100", "hex").copy(oldPayload);
      const freshPayload = Buffer.from(oldPayload);
      freshPayload.fill(0x77, 8);
      fs.mkdirSync(outputDir, { recursive: true });
      session.packageOrder = [packageId];
      session.packages[packageId] = {
        id: packageId, name: "episode", outputDir, extractDir,
        status: "extracting", itemIds: names, cancelled: false, enabled: true,
        createdAt, updatedAt: createdAt
      };
      for (const name of names) {
        const targetPath = path.join(outputDir, name);
        fs.writeFileSync(targetPath, oldPayload);
        session.items[name] = {
          id: name, packageId, url: `https://source.example/${name}`,
          provider: "realdebrid", status: "completed", retries: 0, speedBps: 0,
          downloadedBytes: oldPayload.length, totalBytes: oldPayload.length,
          progressPercent: 100, fileName: name, targetPath,
          resumable: true, attempts: 1, lastError: "", fullStatus: "Entpacken - Ausstehend",
          createdAt, updatedAt: createdAt
        };
      }
      const unrestrictRequests: string[] = [];
      const downloadRequests: string[] = [];
      globalThis.fetch = async (input, init): Promise<Response> => {
        const url = String(input);
        if (url.endsWith("/unrestrict/link")) {
          expect(init?.method).toBe("POST");
          const source = new URLSearchParams(String(init?.body)).get("link") || "";
          const name = path.posix.basename(new URL(source).pathname);
          expect(names).toContain(name);
          unrestrictRequests.push(name);
          return new Response(JSON.stringify({
            download: `https://fresh.example/${name}?generation=${unrestrictRequests.length}`,
            filename: name, filesize: freshPayload.length
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.startsWith("https://fresh.example/")) {
          const name = path.posix.basename(new URL(url).pathname);
          downloadRequests.push(name);
          expect(new Headers(init?.headers).get("range")).toBeNull();
          return new Response(Buffer.from(persistentCorruption ? oldPayload : freshPayload), {
            status: 200,
            headers: { "Content-Length": String(freshPayload.length), "Accept-Ranges": "bytes" }
          });
        }
        throw new Error("Unexpected external request in isolated CRC integration test");
      };
      let jvmFailures = 0;
      fixture.spawn = (_command, args) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
        });
        queueMicrotask(() => {
          if (args.includes("--archive")) {
            jvmFailures += 1;
            child.stdout.emit("data", "RD_BACKEND 7zjbinding\nRD_ERROR 7z-Fehler: CRCERROR\n");
            child.emit("close", 2);
            return;
          }
          if (!args.includes("x")) {
            child.emit("close", 0);
            return;
          }
          const archivePath = args.find((arg) => arg.endsWith(".rar")) || "";
          const fresh = fs.readFileSync(archivePath)[8] === 0x77;
          if (!fresh || persistentCorruption) {
            child.stdout.emit("data", `Extracting from episode.part1.rar ${"97%\b\b\b\b ".repeat(200)} Extracting metadata OK Total errors: 1`);
            child.emit("close", 2);
            return;
          }
          const target = args.find((arg) => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
          fs.mkdirSync(target, { recursive: true });
          fs.writeFileSync(path.join(target, "verified.mkv"), "verified-payload");
          child.stdout.emit("data", "Extracting verified.mkv 100% OK All OK");
          child.emit("close", 0);
        });
        return child;
      };
      const blockedOriginal = path.join(outputDir, names[mode === "blocked-first" ? 0 : 1]);
      const originalRename = fs.promises.rename.bind(fs.promises);
      const originalRemove = fs.promises.rm.bind(fs.promises);
      vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
        if (blockedRecovery && String(source) === blockedOriginal) {
          throw Object.assign(new Error("archive_locked_for_recovery"), { code: "EBUSY" });
        }
        if (mode === "rollback-failure" && String(source).endsWith(".quarantine")) {
          throw Object.assign(new Error("archive_locked_during_rollback"), { code: "EACCES" });
        }
        return originalRename(source, destination);
      });
      vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
        if (blockedRecovery && String(target) === blockedOriginal) {
          throw Object.assign(new Error("archive_locked_for_recovery"), { code: "EBUSY" });
        }
        if (mode === "cleanup-failure" && String(target).endsWith(".quarantine")) {
          throw Object.assign(new Error("quarantine_cleanup_locked"), { code: "EACCES" });
        }
        return originalRemove(target, options);
      });
      const manager = new DownloadManager({
        ...defaultSettings(), token: "integration-token", outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "extracted"), autoExtract: true, hybridExtract: false,
        autoExtractWhenStopped: false,
        autoReconnect: false, proxyDownloadEnabled: false, maxParallel: 2, maxParallelExtract: 1,
        collectMkvToLibrary: false, keepGermanAudioOnly: false, completedCleanupPolicy: "never"
      }, session, createStoragePaths(path.join(root, "state")));
      managers.push(manager);
      if (mode === "mixed-disk-state") session.items[names[1]].totalBytes = oldPayload.length + 4096;
      await (manager as unknown as { runPackagePostProcessing: (id: string) => Promise<void> })
        .runPackagePostProcessing(packageId);
      expect(jvmFailures).toBe(1);
      expect(unrestrictRequests).toEqual([]);
      if (blockedRecovery) {
        for (const name of names) {
          expect(session.items[name]).toMatchObject({ status: "completed", downloadedBytes: oldPayload.length });
          expect(session.items[name].archiveRecoveryRedownloads).toBeUndefined();
          expect(session.items[name].lastError).toContain("Archiv-Neudownload blockiert");
          const originalPath = path.join(outputDir, name);
          const retainedPath = fs.existsSync(originalPath) ? originalPath : path.join(outputDir,
            fs.readdirSync(outputDir).find((file) => file.startsWith(`${name}.crc-recovery-`)) || "missing");
          expect(fs.readFileSync(retainedPath)).toEqual(oldPayload);
        }
        const quarantines = fs.readdirSync(outputDir).filter((name) => name.endsWith(".quarantine"));
        expect(quarantines).toHaveLength(mode === "rollback-failure" ? 1 : 0);
        expect(downloadRequests).toEqual([]);
        return;
      }
      for (const name of names) {
        expect(session.items[name]).toMatchObject({
          status: "queued", archiveRecoveryRedownloads: 1, downloadedBytes: 0,
          totalBytes: null, targetPath: "", provider: null
        });
        expect(fs.existsSync(path.join(outputDir, name))).toBe(false);
      }
      await manager.start();
      await waitFor(() => !manager.getSnapshot().session.running);
      expect(unrestrictRequests.sort()).toEqual(names);
      expect(downloadRequests.sort()).toEqual(names);
      for (const name of names) {
        expect(session.items[name]).toMatchObject({ status: "completed", archiveRecoveryRedownloads: 1 });
      }
      if (persistentCorruption) {
        expect(jvmFailures).toBeGreaterThan(1);
        expect(session.packages[packageId].status).toBe("failed");
        expect(fs.existsSync(path.join(extractDir, "verified.mkv"))).toBe(false);
      } else {
        expect(jvmFailures).toBe(1);
        expect(fs.readFileSync(path.join(extractDir, "verified.mkv"), "utf8")).toBe("verified-payload");
      }
      if (mode === "cleanup-failure") {
        expect(fs.readdirSync(outputDir).filter((name) => name.endsWith(".quarantine"))).toHaveLength(2);
        for (const name of names) expect(fs.readFileSync(path.join(outputDir, name))).toEqual(freshPayload);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(unrestrictRequests).toHaveLength(2);
    },
    30_000
  );
});
