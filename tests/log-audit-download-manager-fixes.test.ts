import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/main/video-processor", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/video-processor")>();
  return { ...actual, processVideoFile: vi.fn(), resolveVideoTooling: vi.fn() };
});

import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import { addLogListener, removeLogListener } from "../src/main/logger";
import { shutdownItemLogs } from "../src/main/item-log";
import { shutdownPackageLogs } from "../src/main/package-log";
import { shutdownRenameLog } from "../src/main/rename-log";
import { processVideoFile, resolveVideoTooling, type VideoProcessResult } from "../src/main/video-processor";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const mockedProcessVideoFile = processVideoFile as unknown as ReturnType<typeof vi.fn>;
const mockedResolveVideoTooling = resolveVideoTooling as unknown as ReturnType<typeof vi.fn>;
const tempDirs: string[] = [];
const managers: DownloadManager[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createManager(root: string, session = emptySession(), overrides: Partial<ReturnType<typeof defaultSettings>> = {}) {
  const manager = new DownloadManager(
    {
      ...defaultSettings(),
      token: "rd-token",
      outputDir: path.join(root, "downloads"),
      extractDir: path.join(root, "_entpackt"),
      mkvLibraryDir: path.join(root, "_mkv"),
      autoExtract: true,
      autoExtractWhenStopped: false,
      autoRename4sf4sj: false,
      keepGermanAudioOnly: false,
      collectMkvToLibrary: false,
      cleanupMode: "delete",
      proxyDownloadEnabled: false,
      ...overrides
    },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internals = manager as unknown as Record<string, any>;
  vi.spyOn(internals, "persistSoon").mockImplementation(() => undefined);
  vi.spyOn(internals, "persistNow").mockImplementation(() => undefined);
  vi.spyOn(internals, "emitState").mockImplementation(() => undefined);
  return { manager, internals, session };
}

function makeItem(overrides: Partial<DownloadItem> & { id: string; packageId: string; fileName: string }): DownloadItem {
  const now = Date.now() - 10_000;
  return {
    id: overrides.id,
    packageId: overrides.packageId,
    url: overrides.url ?? `https://rapidgator.net/file/0123456789abcdef0123456789abcdef/${overrides.fileName}.html`,
    provider: overrides.provider ?? "realdebrid",
    status: overrides.status ?? "queued",
    retries: overrides.retries ?? 0,
    speedBps: overrides.speedBps ?? 0,
    downloadedBytes: overrides.downloadedBytes ?? 0,
    totalBytes: overrides.totalBytes ?? 1_000_000,
    progressPercent: overrides.progressPercent ?? 0,
    fileName: overrides.fileName,
    targetPath: overrides.targetPath ?? "",
    resumable: overrides.resumable ?? true,
    attempts: overrides.attempts ?? 0,
    lastError: overrides.lastError ?? "",
    fullStatus: overrides.fullStatus ?? "Wartet",
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    onlineStatus: overrides.onlineStatus,
    onlineCheckedAt: overrides.onlineCheckedAt
  };
}

function makePackage(root: string, id: string, itemIds: string[], overrides: Partial<PackageEntry> = {}): PackageEntry {
  const now = Date.now() - 10_000;
  const outputDir = overrides.outputDir ?? path.join(root, "downloads", id);
  const extractDir = overrides.extractDir ?? path.join(root, "_entpackt", id);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  return {
    id,
    name: overrides.name ?? id,
    outputDir,
    extractDir,
    status: overrides.status ?? "queued",
    itemIds,
    cancelled: overrides.cancelled ?? false,
    enabled: overrides.enabled ?? true,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides
  };
}

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  mockedProcessVideoFile.mockReset();
  mockedResolveVideoTooling.mockReset();
  vi.restoreAllMocks();
  await shutdownItemLogs();
  await shutdownPackageLogs();
  shutdownRenameLog();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("log-audit download-manager fixes", () => {
  describe("Bug M2a: offline status vs transient RD-440 Fair-Use and retry recovery", () => {
    it("returns null from confirmSourceOfflineAfterFailure for RD-440 Fair-Use and pool cooldowns even when onlineStatus is offline", async () => {
      const root = createTempDir("mdd-m2a-confirm-");
      const { internals } = createManager(root);
      const item = makeItem({
        id: "hassel-e04-p1",
        packageId: "hassel-pkg",
        fileName: "p2p-hssl7-S01E04.part1.rar",
        status: "validating",
        onlineStatus: "offline"
      });

      const fileCooldown = await internals.confirmSourceOfflineAfterFailure(
        item,
        "Unrestrict fehlgeschlagen: Real-Debrid: Error: real_debrid_file_cooldown:600000:Real-Debrid: Datei derzeit nicht freigegeben (Fair Use)",
        new AbortController().signal
      );
      const poolCooldown = await internals.confirmSourceOfflineAfterFailure(
        item,
        "Error: real_debrid_cooldown:180000:Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use)",
        new AbortController().signal
      );

      expect(fileCooldown).toBeNull();
      expect(poolCooldown).toBeNull();
    });

    it("does not re-queue offline or permanent-link-error failed items in recoverRetryableItems", async () => {
      const root = createTempDir("mdd-m2a-recover-");
      const { internals, session } = createManager(root);
      const pkg = makePackage(root, "pkg-m2a", ["offline-item", "perm-item", "transient-item"]);
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["offline-item"] = makeItem({
        id: "offline-item",
        packageId: pkg.id,
        fileName: "up-here-e01.rar",
        status: "failed",
        onlineStatus: "offline",
        lastError: "Quelllink ist nicht mehr verfügbar",
        fullStatus: "Offline",
        retries: 0
      });
      session.items["perm-item"] = makeItem({
        id: "perm-item",
        packageId: pkg.id,
        fileName: "up-here-e02.rar",
        status: "failed",
        lastError: "Real-Debrid: file_unavailable",
        fullStatus: "Fehler: file_unavailable",
        retries: 0
      });
      session.items["transient-item"] = makeItem({
        id: "transient-item",
        packageId: pkg.id,
        fileName: "up-here-e03.rar",
        status: "failed",
        lastError: "HTTP 503 Service Unavailable",
        fullStatus: "Fehler: HTTP 503",
        retries: 0
      });

      const recovered = await internals.recoverRetryableItems("start");

      expect(recovered).toBe(1);
      expect(session.items["offline-item"].status).toBe("failed");
      expect(session.items["offline-item"].onlineStatus).toBe("offline");
      expect(session.items["perm-item"].status).toBe("failed");
      expect(session.items["transient-item"].status).toBe("queued");
    });

    it("clears poisoned offline onlineStatus on queueItemForRetry and resetItems", async () => {
      const root = createTempDir("mdd-m2a-reset-");
      const { manager, internals, session } = createManager(root);
      const pkg = makePackage(root, "pkg-m2a-reset", ["item-retry", "item-reset"]);
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["item-retry"] = makeItem({
        id: "item-retry",
        packageId: pkg.id,
        fileName: "episode1.rar",
        status: "failed",
        onlineStatus: "offline",
        onlineCheckedAt: Date.now() - 5_000,
        lastError: "Offline"
      });
      session.items["item-reset"] = makeItem({
        id: "item-reset",
        packageId: pkg.id,
        fileName: "episode2.rar",
        status: "failed",
        onlineStatus: "offline",
        onlineCheckedAt: Date.now() - 5_000,
        lastError: "Offline"
      });

      internals.queueItemForRetry(session.items["item-retry"], { hardReset: false, status: { phase: "redownload", reason: "generic" } });
      await manager.resetItems(["item-reset"]);

      expect(session.items["item-retry"].status).toBe("queued");
      expect(session.items["item-retry"].onlineStatus).toBeUndefined();
      expect(session.items["item-reset"].status).toBe("queued");
      expect(session.items["item-reset"].onlineStatus).toBeUndefined();
    });
  });

  describe("Bug M3: Item-Recovery preserves resumable partial files and avoids TOCTOU races", () => {
    it("does not delete valid resumable partial downloads of queued or reconnect_wait items during handlePackagePostProcessing", async () => {
      const root = createTempDir("mdd-m3-partial-");
      const { internals, session } = createManager(root, emptySession(), { autoExtract: false, hybridExtract: false });
      const pkg = makePackage(root, "pkg-m3", ["part-queued", "part-reconnect", "part-done"]);
      const queuedPath = path.join(pkg.outputDir, "p2p-thfx7-S01E02.rar");
      const reconnectPath = path.join(pkg.outputDir, "D3LBL37P503.part1.rar");
      const donePath = path.join(pkg.outputDir, "p2p-thfx7-S01E03.rar");
      const partialSize = 754 * 1024;
      const totalSize = 1024 * 1024;
      fs.writeFileSync(queuedPath, Buffer.alloc(partialSize, 0x41));
      fs.writeFileSync(reconnectPath, Buffer.alloc(partialSize, 0x42));
      fs.writeFileSync(donePath, Buffer.alloc(totalSize, 0x43));

      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["part-queued"] = makeItem({
        id: "part-queued",
        packageId: pkg.id,
        fileName: "p2p-thfx7-S01E02.rar",
        status: "queued",
        targetPath: queuedPath,
        downloadedBytes: partialSize,
        totalBytes: totalSize,
        progressPercent: 73,
        resumable: true,
        fullStatus: "Wartet (HTTP 503)"
      });
      session.items["part-reconnect"] = makeItem({
        id: "part-reconnect",
        packageId: pkg.id,
        fileName: "D3LBL37P503.part1.rar",
        status: "reconnect_wait",
        targetPath: reconnectPath,
        downloadedBytes: partialSize,
        totalBytes: totalSize,
        progressPercent: 73,
        resumable: true,
        fullStatus: "Reconnect-Wait (15s)"
      });
      session.items["part-done"] = makeItem({
        id: "part-done",
        packageId: pkg.id,
        fileName: "p2p-thfx7-S01E03.rar",
        status: "completed",
        targetPath: donePath,
        downloadedBytes: totalSize,
        totalBytes: totalSize,
        progressPercent: 100,
        fullStatus: "Fertig"
      });

      await internals.handlePackagePostProcessing(pkg.id);

      expect(fs.existsSync(queuedPath)).toBe(true);
      expect(fs.statSync(queuedPath).size).toBe(partialSize);
      expect(session.items["part-queued"].targetPath).toBe(queuedPath);
      expect(session.items["part-queued"].downloadedBytes).toBe(partialSize);
      expect(session.items["part-queued"].status).toBe("queued");

      expect(fs.existsSync(reconnectPath)).toBe(true);
      expect(fs.statSync(reconnectPath).size).toBe(partialSize);
      expect(session.items["part-reconnect"].targetPath).toBe(reconnectPath);
      expect(session.items["part-reconnect"].downloadedBytes).toBe(partialSize);
      expect(session.items["part-reconnect"].status).toBe("reconnect_wait");
    });

    it("guards partial-size and full-size branches against TOCTOU when an item starts downloading during fs.promises.stat", async () => {
      const root = createTempDir("mdd-m3-toctou-");
      const { internals, session } = createManager(root, emptySession(), { autoExtract: false, hybridExtract: false });
      const pkg = makePackage(root, "pkg-m3-toctou", ["racing-partial", "racing-full"]);
      const racingPartialPath = path.join(pkg.outputDir, "racing-partial.part1.rar");
      const racingFullPath = path.join(pkg.outputDir, "racing-full.part2.rar");
      const partialSize = 256 * 1024;
      const totalSize = 2 * 1024 * 1024;
      fs.writeFileSync(racingPartialPath, Buffer.alloc(partialSize, 0x11));
      fs.writeFileSync(racingFullPath, Buffer.alloc(totalSize, 0));

      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["racing-partial"] = makeItem({
        id: "racing-partial",
        packageId: pkg.id,
        fileName: "racing-partial.part1.rar",
        status: "queued",
        targetPath: racingPartialPath,
        downloadedBytes: partialSize,
        totalBytes: totalSize,
        progressPercent: 12
      });
      session.items["racing-full"] = makeItem({
        id: "racing-full",
        packageId: pkg.id,
        fileName: "racing-full.part2.rar",
        status: "queued",
        targetPath: racingFullPath,
        downloadedBytes: 0,
        totalBytes: totalSize,
        progressPercent: 0
      });

      const originalStat = fs.promises.stat.bind(fs.promises);
      vi.spyOn(fs.promises, "stat").mockImplementation(async (target, opts) => {
        const result = await originalStat(target, opts as never);
        if (String(target) === racingPartialPath) {
          session.items["racing-partial"].status = "downloading";
          internals.activeTasks.set("racing-partial", {
            itemId: "racing-partial",
            packageId: pkg.id,
            abortController: new AbortController(),
            abortReason: "none",
            resumable: true,
            nonResumableCounted: false
          });
        }
        if (String(target) === racingFullPath) {
          session.items["racing-full"].status = "downloading";
          internals.activeTasks.set("racing-full", {
            itemId: "racing-full",
            packageId: pkg.id,
            abortController: new AbortController(),
            abortReason: "none",
            resumable: true,
            nonResumableCounted: false
          });
        }
        return result;
      });

      await internals.handlePackagePostProcessing(pkg.id);

      expect(fs.existsSync(racingPartialPath)).toBe(true);
      expect(session.items["racing-partial"].status).toBe("downloading");
      expect(session.items["racing-partial"].targetPath).toBe(racingPartialPath);
      expect(fs.existsSync(racingFullPath)).toBe(true);
      expect(session.items["racing-full"].status).toBe("downloading");
      expect(session.items["racing-full"].targetPath).toBe(racingFullPath);
    });
  });

  describe("Bug M5: validating phaseDeadlineAt, post-reserve ghost downloads, and young downloading tasks", () => {
    it("respects active.phaseDeadlineAt in runGlobalStallWatchdog instead of aborting validating at hardcoded 75s", () => {
      const root = createTempDir("mdd-m5-deadline-");
      const { internals, session } = createManager(root);
      const pkg = makePackage(root, "pkg-m5-val", ["val-item"]);
      const t0 = 1_000_000;
      session.running = true;
      session.paused = false;
      session.reconnectUntil = 0;
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["val-item"] = makeItem({
        id: "val-item",
        packageId: pkg.id,
        fileName: "wvf-diplomat-720p-s03e04.rar",
        status: "validating",
        updatedAt: t0
      });

      internals.lastGlobalProgressBytes = 0;
      internals.lastGlobalProgressAt = t0;
      const active = {
        itemId: "val-item",
        packageId: pkg.id,
        abortController: new AbortController(),
        abortReason: "none",
        resumable: true,
        nonResumableCounted: false,
        phase: "validating",
        phaseStartedAt: t0,
        phaseDeadlineAt: t0 + 180_000
      };
      internals.activeTasks.set("val-item", active);

      internals.runGlobalStallWatchdog(t0 + 85_000);
      expect(active.abortController.signal.aborted).toBe(false);

      internals.runGlobalStallWatchdog(t0 + 200_000);
      expect(active.abortController.signal.aborted).toBe(true);
      expect(active.abortReason).toBe("stall");
    });

    it("updates item.updatedAt after unrestrictLink and prevents ghost downloads if aborted during diskReservations.reserve", async () => {
      const root = createTempDir("mdd-m5-ghost-");
      const { internals, session } = createManager(root, emptySession(), { downloadDiskReserveGb: 0 });
      const pkg = makePackage(root, "pkg-m5-ghost", ["ghost-item"]);
      const staleUpdatedAt = Date.now() - 40_000;
      session.running = true;
      session.paused = false;
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["ghost-item"] = makeItem({
        id: "ghost-item",
        packageId: pkg.id,
        fileName: "sau-diplomat-720p-s04e02.rar",
        status: "validating",
        totalBytes: 862 * 1024 * 1024,
        updatedAt: staleUpdatedAt
      });

      vi.spyOn(internals.debridService, "unrestrictLink").mockResolvedValue({
        provider: "realdebrid",
        providerLabel: "Real-Debrid",
        directUrl: "https://download.example.invalid/sau-diplomat-720p-s04e02.rar",
        fileName: "sau-diplomat-720p-s04e02.rar",
        fileSize: 862 * 1024 * 1024,
        retriesUsed: 0,
        skipTlsVerify: false
      });

      const active = {
        itemId: "ghost-item",
        packageId: pkg.id,
        abortController: new AbortController(),
        abortReason: "none",
        resumable: true,
        nonResumableCounted: false,
        phase: "validating",
        phaseStartedAt: staleUpdatedAt,
        phaseDeadlineAt: staleUpdatedAt + 120_000
      };
      internals.activeTasks.set("ghost-item", active);

      let updatedAtAtReserve = 0;
      let leaseReleased = false;
      vi.spyOn(internals.diskReservations, "reserve").mockImplementation(async () => {
        updatedAtAtReserve = session.items["ghost-item"].updatedAt;
        active.abortReason = "stall";
        active.abortController.abort("stall");
        return {
          volumeKey: "c:\\",
          get released() { return leaseReleased; },
          reservedBytes: 862 * 1024 * 1024,
          update: async () => undefined,
          release: () => { leaseReleased = true; }
        };
      });
      const downloadSpy = vi.spyOn(internals, "downloadToFile").mockResolvedValue({ resumable: true, finalBytes: 0, totalBytes: 0 });

      await internals.processItem(active);

      expect(updatedAtAtReserve).toBeGreaterThan(staleUpdatedAt);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(leaseReleased).toBe(true);
      expect(internals.diskLeasesByOwner.has("ghost-item")).toBe(false);
      expect(internals.claimedTargetPathByItem.has("ghost-item")).toBe(false);
    });

    it("does not abort young downloading tasks under blockedOnDiskWrite peers before their own timeout elapses", () => {
      const root = createTempDir("mdd-m5-young-");
      const { internals, session } = createManager(root);
      const pkg = makePackage(root, "pkg-m5-young", ["blocked-item", "young-item"]);
      session.running = true;
      session.paused = false;
      session.reconnectUntil = 0;
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["blocked-item"] = makeItem({
        id: "blocked-item",
        packageId: pkg.id,
        fileName: "slot1.rar",
        status: "downloading",
        updatedAt: 10_000
      });
      session.items["young-item"] = makeItem({
        id: "young-item",
        packageId: pkg.id,
        fileName: "family.law.part2.rar",
        status: "downloading",
        updatedAt: 37_000
      });

      internals.lastGlobalProgressBytes = 0;
      internals.lastGlobalProgressAt = 10_000;

      const blockedActive = {
        itemId: "blocked-item",
        packageId: pkg.id,
        abortController: new AbortController(),
        abortReason: "none",
        resumable: true,
        nonResumableCounted: false,
        blockedOnDiskWrite: true,
        blockedOnDiskSince: 10_000,
        phase: "downloading",
        phaseStartedAt: 10_000,
        phaseDeadlineAt: 0
      };
      const youngActive = {
        itemId: "young-item",
        packageId: pkg.id,
        abortController: new AbortController(),
        abortReason: "none",
        resumable: true,
        nonResumableCounted: false,
        blockedOnDiskWrite: false,
        blockedOnDiskSince: 0,
        phase: "downloading",
        phaseStartedAt: 37_000,
        phaseDeadlineAt: 0
      };
      internals.activeTasks.set("blocked-item", blockedActive);
      internals.activeTasks.set("young-item", youngActive);

      internals.runGlobalStallWatchdog(75_000);
      expect(youngActive.abortController.signal.aborted).toBe(false);
      expect(blockedActive.abortController.signal.aborted).toBe(false);

      internals.runGlobalStallWatchdog(100_000);
      expect(youngActive.abortController.signal.aborted).toBe(true);
      expect(youngActive.abortReason).toBe("stall");
      expect(blockedActive.abortController.signal.aborted).toBe(false);
    });
  });

  describe("Bug M6b: async fs.promises I/O in autoRecoverArchiveCrcFailure", () => {
    it("recovers multi-part archives asynchronously without sync lstatSync/renameSync/rmSync and retries transient EBUSY", async () => {
      const root = createTempDir("mdd-m6b-async-");
      const { internals, session } = createManager(root);
      const partNames = Array.from({ length: 12 }, (_, idx) => `show.s01e01.part${String(idx + 1).padStart(2, "0")}.rar`);
      const pkg = makePackage(root, "pkg-m6b", partNames, { status: "extracting" });
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      const payload = Buffer.alloc(64 * 1024, 0x33);
      Buffer.from("526172211a070100", "hex").copy(payload);
      for (const name of partNames) {
        const targetPath = path.join(pkg.outputDir, name);
        fs.writeFileSync(targetPath, payload);
        session.items[name] = makeItem({
          id: name,
          packageId: pkg.id,
          fileName: name,
          targetPath,
          status: "completed",
          downloadedBytes: payload.length,
          totalBytes: payload.length,
          progressPercent: 100,
          fullStatus: "Entpacken - Ausstehend"
        });
      }

      const lstatSyncSpy = vi.spyOn(fs, "lstatSync");
      const renameSyncSpy = vi.spyOn(fs, "renameSync");
      const rmSyncSpy = vi.spyOn(fs, "rmSync");
      const originalAsyncRename = fs.promises.rename.bind(fs.promises);
      let injectedEbusy = false;
      vi.spyOn(fs.promises, "rename").mockImplementation(async (src, dst) => {
        if (!injectedEbusy && String(src).endsWith("part01.rar")) {
          injectedEbusy = true;
          throw Object.assign(new Error("transient_busy"), { code: "EBUSY" });
        }
        return originalAsyncRename(src, dst);
      });

      const resultOrPromise = internals.autoRecoverArchiveCrcFailure(
        pkg,
        partNames.map((name) => session.items[name]),
        {
          archiveName: partNames[0],
          errorText: "CRC error",
          category: "crc_error",
          suggestRedownload: true,
          jvmFailureReason: "7z-Fehler: CRCERROR"
        },
        "full"
      );

      expect(typeof (resultOrPromise as Promise<number>)?.then).toBe("function");
      const changed = await resultOrPromise;
      expect(changed).toBe(12);
      expect(injectedEbusy).toBe(true);
      expect(lstatSyncSpy).not.toHaveBeenCalled();
      expect(renameSyncSpy).not.toHaveBeenCalled();
      expect(rmSyncSpy).not.toHaveBeenCalled();
      for (const name of partNames) {
        expect(session.items[name].status).toBe("queued");
        expect(fs.existsSync(path.join(pkg.outputDir, name))).toBe(false);
      }
    });

    it("rolls back quarantined files asynchronously when a later part is permanently locked", async () => {
      const root = createTempDir("mdd-m6b-rollback-");
      const { internals, session } = createManager(root);
      const partNames = ["ep.part1.rar", "ep.part2.rar"];
      const pkg = makePackage(root, "pkg-m6b-rb", partNames, { status: "extracting" });
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      const payload = Buffer.alloc(64 * 1024, 0x44);
      Buffer.from("526172211a070100", "hex").copy(payload);
      for (const name of partNames) {
        const targetPath = path.join(pkg.outputDir, name);
        fs.writeFileSync(targetPath, payload);
        session.items[name] = makeItem({
          id: name,
          packageId: pkg.id,
          fileName: name,
          targetPath,
          status: "completed",
          downloadedBytes: payload.length,
          totalBytes: payload.length,
          progressPercent: 100,
          fullStatus: "Entpacken - Ausstehend"
        });
      }

      const originalAsyncRename = fs.promises.rename.bind(fs.promises);
      vi.spyOn(fs.promises, "rename").mockImplementation(async (src, dst) => {
        if (String(src).endsWith("ep.part2.rar")) {
          throw Object.assign(new Error("locked_part2"), { code: "EPERM" });
        }
        return originalAsyncRename(src, dst);
      });

      const changed = await internals.autoRecoverArchiveCrcFailure(
        pkg,
        partNames.map((name) => session.items[name]),
        {
          archiveName: partNames[0],
          errorText: "CRC error",
          category: "crc_error",
          suggestRedownload: true
        },
        "full"
      );

      expect(changed).toBe(0);
      for (const name of partNames) {
        expect(session.items[name].status).toBe("completed");
        expect(session.items[name].lastError).toContain("Archiv-Neudownload blockiert");
        expect(fs.existsSync(path.join(pkg.outputDir, name))).toBe(true);
      }
      expect(fs.readdirSync(pkg.outputDir).filter((file) => file.endsWith(".quarantine"))).toEqual([]);
    });
  });

  describe("Bug M7: waitForCompletedArchiveFilesToSettle skips hybrid-extracted deleted archives", () => {
    it("completes immediately without polling deleted hybrid-extracted archives in full settle", async () => {
      const root = createTempDir("mdd-m7-settle-");
      const { internals, session } = createManager(root);
      const pkg = makePackage(root, "pkg-m7", ["ep1-p1", "ep1-p2", "ep2-p1"]);
      const remainingPath = path.join(pkg.outputDir, "show.s01e02.part1.rar");
      fs.writeFileSync(remainingPath, Buffer.alloc(4096, 0x55));

      const oldTs = Date.now() - 10_000;
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["ep1-p1"] = makeItem({
        id: "ep1-p1",
        packageId: pkg.id,
        fileName: "show.s01e01.part1.rar",
        targetPath: path.join(pkg.outputDir, "show.s01e01.part1.rar"),
        status: "completed",
        downloadedBytes: 4096,
        totalBytes: 4096,
        progressPercent: 100,
        fullStatus: "Entpackt - Done (1.2s)",
        updatedAt: oldTs
      });
      session.items["ep1-p2"] = makeItem({
        id: "ep1-p2",
        packageId: pkg.id,
        fileName: "show.s01e01.part2.rar",
        targetPath: path.join(pkg.outputDir, "show.s01e01.part2.rar"),
        status: "completed",
        downloadedBytes: 4096,
        totalBytes: 4096,
        progressPercent: 100,
        fullStatus: "Entpackt - Done (1.2s)",
        updatedAt: oldTs
      });
      session.items["ep2-p1"] = makeItem({
        id: "ep2-p1",
        packageId: pkg.id,
        fileName: "show.s01e02.part1.rar",
        targetPath: remainingPath,
        status: "completed",
        downloadedBytes: 4096,
        totalBytes: 4096,
        progressPercent: 100,
        fullStatus: "Fertig (4.0 KB)",
        updatedAt: oldTs
      });

      const logs: string[] = [];
      const listener = (line: string) => {
        logs.push(line);
      };
      addLogListener(listener);
      try {
        const startedAt = Date.now();
        await internals.waitForCompletedArchiveFilesToSettle(
          pkg,
          [session.items["ep1-p1"], session.items["ep1-p2"], session.items["ep2-p1"]],
          undefined,
          "full"
        );
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(1_500);
        expect(logs.some((line) => line.includes("Extract-Settle (full) Timeout"))).toBe(false);
      } finally {
        removeLogListener(listener);
      }
    }, 10_000);
  });

  describe("Bug M10b: encrypted checksum/password failure summary is reachable", () => {
    it("reports encrypted password/checksum hint before generic checksum error and preserves plain CRC summary", () => {
      const root = createTempDir("mdd-m10b-");
      const { internals, session } = createManager(root);
      const pkg = makePackage(root, "pkg-m10b", ["enc-winrar", "enc-jvm", "plain-crc"]);
      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["enc-winrar"] = makeItem({
        id: "enc-winrar",
        packageId: pkg.id,
        fileName: "enc1.part1.rar",
        status: "completed",
        fullStatus: "Entpacken - Ausstehend"
      });
      session.items["enc-jvm"] = makeItem({
        id: "enc-jvm",
        packageId: pkg.id,
        fileName: "enc2.part1.rar",
        status: "completed",
        fullStatus: "Entpacken - Ausstehend"
      });
      session.items["plain-crc"] = makeItem({
        id: "plain-crc",
        packageId: pkg.id,
        fileName: "plain.part1.rar",
        status: "completed",
        fullStatus: "Entpacken - Ausstehend"
      });

      const completedItems = [
        session.items["enc-winrar"],
        session.items["enc-jvm"],
        session.items["plain-crc"]
      ];
      const failedArchiveErrors = new Map<string, string>([
        ["enc1.part1.rar", "Checksum error in the encrypted file episode.mkv. Corrupt file or wrong password."],
        ["enc2.part1.rar", "CRC error in encrypted archive | JVM: Falsches Archiv-Passwort"],
        ["plain.part1.rar", "episode.mkv - checksum error Total errors: 1"]
      ]);

      internals.applyPackageExtractFailureStatuses(
        completedItems,
        (archiveName: string) => completedItems.filter((entry) => entry.fileName === archiveName),
        failedArchiveErrors,
        "Entpacken fehlgeschlagen",
        new Map()
      );

      expect(session.items["enc-winrar"].fullStatus).toContain("Checksum- oder Passwortfehler im verschlüsselten Archiv");
      expect(session.items["enc-jvm"].fullStatus).toContain("Checksum- oder Passwortfehler im verschlüsselten Archiv");
      expect(session.items["plain-crc"].fullStatus).toContain("Checksum/CRC-Fehler im Archiv");
    });
  });

  describe("Bug M11b: failed remux/probe prevents moving uncleaned .DL. MKV to library in final deferred pass", () => {
    it("keeps failed .DL. MKV in extractDir while moving remuxed and skipped-no-german files to library", async () => {
      const root = createTempDir("mdd-m11b-");
      const libraryDir = path.join(root, "_mkv");
      fs.mkdirSync(libraryDir, { recursive: true });
      const { internals, session } = createManager(root, emptySession(), {
        keepGermanAudioOnly: true,
        collectMkvToLibrary: true,
        mkvLibraryDir: libraryDir,
        cleanupMode: "none"
      });
      const pkg = makePackage(root, "pkg-m11b", ["item-1"], { status: "completed" });

      const failedDlName = "Dark.Matter.S01E04.German.DL.720p.mkv";
      const okDlName = "Dark.Matter.S01E05.German.DL.720p.mkv";
      const okCleanName = "Dark.Matter.S01E05.German.720p.mkv";
      const noGermanDlName = "Dark.Matter.S01E06.German.DL.720p.mkv";

      for (const fileName of [failedDlName, okDlName, noGermanDlName]) {
        const fullPath = path.join(pkg.extractDir, fileName);
        fs.writeFileSync(fullPath, `payload-${fileName}`);
        await recordVerifiedExtractionOutput(pkg.extractDir, fullPath);
      }

      session.packageOrder = [pkg.id];
      session.packages[pkg.id] = pkg;
      session.items["item-1"] = makeItem({
        id: "item-1",
        packageId: pkg.id,
        fileName: "dark-matter.rar",
        status: "completed",
        fullStatus: "Entpackt - Done (1.0s)"
      });

      mockedResolveVideoTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
      mockedProcessVideoFile.mockImplementation(async (filePath: string): Promise<VideoProcessResult> => {
        const base = path.basename(filePath);
        if (base === failedDlName) {
          return { action: "error", reason: "ffprobe fehlgeschlagen", error: "ffprobe timeout" };
        }
        if (base === okDlName) {
          return { action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 };
        }
        return { action: "skipped-no-german", reason: "no-german-track", totalAudioTracks: 1, audioLanguages: ["eng"] };
      });

      internals.fileStabilizeMinAgeMs = 0;

      await internals.runDeferredPostExtraction(pkg.id, pkg, 1, 0, true, 1);

      expect(fs.existsSync(path.join(pkg.extractDir, failedDlName))).toBe(true);
      expect(fs.existsSync(path.join(libraryDir, failedDlName))).toBe(false);
      expect(fs.existsSync(path.join(libraryDir, okCleanName))).toBe(true);
      expect(fs.existsSync(path.join(libraryDir, noGermanDlName))).toBe(true);
    });

    it("clears failedAudioStripPathsByPackage on removePackageFromSession and clearAll without leaking entries", async () => {
      const root = createTempDir("mdd-m11b-leak-");
      const libraryDir = path.join(root, "_mkv");
      fs.mkdirSync(libraryDir, { recursive: true });
      const { manager, internals, session } = createManager(root, emptySession(), {
        keepGermanAudioOnly: true,
        collectMkvToLibrary: false,
        mkvLibraryDir: libraryDir,
        cleanupMode: "none"
      });
      const pkgA = makePackage(root, "pkg-m11b-a", ["item-a"], { status: "completed" });
      const pkgB = makePackage(root, "pkg-m11b-b", ["item-b"], { status: "completed" });
      const dlA = path.join(pkgA.extractDir, "Show.S01E01.German.DL.720p.mkv");
      const dlB = path.join(pkgB.extractDir, "Show.S01E02.German.DL.720p.mkv");
      fs.writeFileSync(dlA, "payload-a");
      fs.writeFileSync(dlB, "payload-b");
      await recordVerifiedExtractionOutput(pkgA.extractDir, dlA);
      await recordVerifiedExtractionOutput(pkgB.extractDir, dlB);

      session.packageOrder = [pkgA.id, pkgB.id];
      session.packages[pkgA.id] = pkgA;
      session.packages[pkgB.id] = pkgB;
      session.items["item-a"] = makeItem({ id: "item-a", packageId: pkgA.id, fileName: "a.rar", status: "completed" });
      session.items["item-b"] = makeItem({ id: "item-b", packageId: pkgB.id, fileName: "b.rar", status: "completed" });

      mockedResolveVideoTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
      mockedProcessVideoFile.mockResolvedValue({ action: "error", reason: "ffprobe fehlgeschlagen", error: "timeout" } as VideoProcessResult);

      await internals.keepGermanAudioOnly(pkgA.extractDir, pkgA);
      await internals.keepGermanAudioOnly(pkgB.extractDir, pkgB);

      expect(internals.failedAudioStripPathsByPackage.has(pkgA.id)).toBe(true);
      expect(internals.failedAudioStripPathsByPackage.has(pkgB.id)).toBe(true);

      internals.removePackageFromSession(pkgA.id, [...pkgA.itemIds], "completed");
      expect(internals.failedAudioStripPathsByPackage.has(pkgA.id)).toBe(false);
      expect(internals.failedAudioStripPathsByPackage.has(pkgB.id)).toBe(true);

      manager.clearAll();
      expect(internals.failedAudioStripPathsByPackage.size).toBe(0);
    });
  });
});
