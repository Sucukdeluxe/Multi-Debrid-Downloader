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
import { DiskCapacityError } from "../src/main/disk-space";
import { shutdownItemLogs } from "../src/main/item-log";
import { shutdownPackageLogs } from "../src/main/package-log";
import { shutdownRenameLog } from "../src/main/rename-log";
import { processVideoFile, resolveVideoTooling, type VideoProcessResult } from "../src/main/video-processor";

const mockedProcess = processVideoFile as unknown as ReturnType<typeof vi.fn>;
const mockedTooling = resolveVideoTooling as unknown as ReturnType<typeof vi.fn>;
const roots: string[] = [];

afterEach(async () => {
  mockedProcess.mockReset();
  mockedTooling.mockReset();
  await shutdownItemLogs();
  await shutdownPackageLogs();
  shutdownRenameLog();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-pp-flow-"));
  roots.push(root);
  return root;
}

describe("deferred post-processing archive cleanup and remux concurrency", () => {
  it("deletes extracted outer archives before audio cleanup finishes", async () => {
    const root = createRoot();
    const outDir = path.join(root, "downloads", "Show.S01");
    const extDir = path.join(root, "_entpackt", "Show.S01");
    const mkvDir = path.join(root, "_mkv");
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(mkvDir, { recursive: true });

    const rarPath = path.join(outDir, "Show.S01E01.rar");
    const mkvPath = path.join(extDir, "Show.S01E01.German.DL.720p.mkv");
    fs.writeFileSync(mkvPath, "mkv-data");
    await recordVerifiedExtractionOutput(extDir, mkvPath);

    const session = emptySession();
    const now = Date.now();
    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        mkvLibraryDir: mkvDir,
        autoExtract: true,
        cleanupMode: "delete",
        keepGermanAudioOnly: true,
        collectMkvToLibrary: true,
        autoRename4sf4sj: false
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    const internals = manager as unknown as Record<string, any>;
    session.packageOrder = ["pkg1"];
    session.packages.pkg1 = {
      id: "pkg1",
      name: "Show.S01",
      outputDir: outDir,
      extractDir: extDir,
      status: "completed",
      itemIds: ["item1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    } as never;
    session.items.item1 = {
      id: "item1",
      packageId: "pkg1",
      url: "https://example.invalid/1",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 8,
      totalBytes: 8,
      progressPercent: 100,
      fileName: "Show.S01E01.rar",
      targetPath: rarPath,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done (1.0s)",
      createdAt: now,
      updatedAt: now
    } as never;
    fs.writeFileSync(rarPath, "rar-data");

    let releaseRemux: (() => void) | null = null;
    let rarExistsDuringRemux = true;
    mockedTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    mockedProcess.mockImplementation(async () => {
      rarExistsDuringRemux = fs.existsSync(rarPath);
      await new Promise<void>((resolve) => {
        releaseRemux = resolve;
      });
      return { action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 } as VideoProcessResult;
    });

    const task = internals.runDeferredPostExtraction("pkg1", session.packages.pkg1, 1, 0, true, 1);

    await vi.waitFor(() => expect(releaseRemux).not.toBeNull(), { timeout: 4000 });
    expect(rarExistsDuringRemux).toBe(false);
    releaseRemux!();
    await task;
  });

  it("limits concurrent packages running deferred audio cleanup to remux budget and marks waiting ones as queued", async () => {
    const root = createRoot();
    const mkvDir = path.join(root, "_mkv");
    fs.mkdirSync(mkvDir, { recursive: true });
    const session = emptySession();
    const now = Date.now();

    for (let i = 1; i <= 5; i += 1) {
      const id = `pkg${i}`;
      const outDir = path.join(root, "downloads", `Show.S0${i}`);
      const extDir = path.join(root, "_entpackt", `Show.S0${i}`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(extDir, { recursive: true });
      const mkvPath = path.join(extDir, `Show.S0${i}E01.German.DL.720p.mkv`);
      fs.writeFileSync(mkvPath, "mkv-data");
      await recordVerifiedExtractionOutput(extDir, mkvPath);
      session.packageOrder.push(id);
      session.packages[id] = {
        id,
        name: `Show.S0${i}`,
        outputDir: outDir,
        extractDir: extDir,
        status: "completed",
        itemIds: [],
        cancelled: false,
        enabled: true,
        createdAt: now,
        updatedAt: now
      } as never;
    }

    let active = 0;
    let peakActive = 0;
    let sawQueuedLabel = false;
    mockedTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    mockedProcess.mockImplementation(async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      if (Object.values(session.packages).some((pkg: any) => pkg.postProcess?.phase === "audio_queued")) {
        sawQueuedLabel = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      active -= 1;
      return { action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 } as VideoProcessResult;
    });

    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        mkvLibraryDir: mkvDir,
        autoExtract: true,
        cleanupMode: "delete",
        keepGermanAudioOnly: true,
        collectMkvToLibrary: false,
        autoRename4sf4sj: false
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    const internals = manager as unknown as Record<string, any>;
    const tasks = session.packageOrder.map((id) =>
      internals.runDeferredPostExtraction(id, session.packages[id], 1, 0, true, 1)
    );
    await Promise.all(tasks);

    expect(peakActive).toBe(1);
    expect(sawQueuedLabel).toBe(true);
    expect(mockedProcess).toHaveBeenCalledTimes(5);
  });

  it("retries disk-waiting completed packages once their retry timestamp expires", async () => {
    const root = createRoot();
    const outDir = path.join(root, "downloads", "Wait.S01");
    const extDir = path.join(root, "_entpackt", "Wait.S01");
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });

    const session = emptySession();
    const now = Date.now();
    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        autoExtract: true
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    session.packageOrder = ["wait1"];
    session.packages.wait1 = {
      id: "wait1",
      name: "Wait.S01",
      outputDir: outDir,
      extractDir: extDir,
      status: "queued",
      itemIds: ["w1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    } as never;
    session.items.w1 = {
      id: "w1",
      packageId: "wait1",
      url: "https://example.invalid/w1",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 100,
      totalBytes: 100,
      progressPercent: 100,
      fileName: "Wait.S01E01.rar",
      targetPath: path.join(outDir, "Wait.S01E01.rar"),
      resumable: true,
      attempts: 1,
      lastError: "Zu wenig Speicherplatz",
      fullStatus: "Warte auf Festplatte",
      createdAt: now,
      updatedAt: now
    } as never;

    const internals = manager as unknown as Record<string, any>;
    const spy = vi.spyOn(internals, "runPackagePostProcessing").mockResolvedValue(undefined);
    internals.packageDiskRetryAfterByPackage.set("wait1", now - 10);

    expect(typeof internals.retryDiskWaitingPackages).toBe("function");
    internals.retryDiskWaitingPackages(now);

    expect(spy).toHaveBeenCalledWith("wait1");
    expect(internals.packageDiskRetryAfterByPackage.has("wait1")).toBe(false);
    expect(session.items.w1.statusInfo).toEqual({ phase: "extract_queued" });
  });

  it("checks disk reserve before calling debrid unrestrict", async () => {
    const root = createRoot();
    const outDir = path.join(root, "downloads", "Full.S01");
    fs.mkdirSync(outDir, { recursive: true });
    const session = emptySession();
    const now = Date.now();
    session.running = true;
    session.packageOrder = ["full1"];
    session.packages.full1 = {
      id: "full1",
      name: "Full.S01",
      outputDir: outDir,
      extractDir: path.join(root, "_entpackt", "Full.S01"),
      status: "queued",
      itemIds: ["f1"],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    } as never;
    session.items.f1 = {
      id: "f1",
      packageId: "full1",
      url: "https://rapidgator.net/file/abcdef123456/Full.S01E01.rar.html",
      provider: null,
      status: "queued",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 0,
      totalBytes: 1024 * 1024 * 1024,
      progressPercent: 0,
      fileName: "Full.S01E01.rar",
      targetPath: "",
      resumable: true,
      attempts: 0,
      lastError: "",
      fullStatus: "Wartet",
      createdAt: now,
      updatedAt: now
    } as never;

    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        downloadDiskReserveGb: 50
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    const internals = manager as unknown as Record<string, any>;
    const unrestrictSpy = vi.spyOn(internals.debridService, "unrestrictLink");
    vi.spyOn(internals.diskReservations, "reserve").mockRejectedValue(
      new DiskCapacityError({
        phase: "download",
        ownerId: "f1",
        volumeKey: "c:\\",
        requiredBytes: 1024 * 1024 * 1024,
        availableBytes: 0,
        deficitBytes: 1024 * 1024 * 1024,
        safetyBytes: 50 * 1024 ** 3,
        retryAt: now + 30_000
      })
    );

    const active = {
      itemId: "f1",
      packageId: "full1",
      abortController: new AbortController(),
      abortReason: "",
      phase: "validating",
      phaseStartedAt: now,
      phaseDeadlineAt: 0,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0,
      unrestrictRetries: 0
    };
    await internals.processItem(active);

    expect(unrestrictSpy).not.toHaveBeenCalled();
    expect(session.items.f1.statusInfo).toEqual(expect.objectContaining({ phase: "waiting_disk_space" }));
  });

  it("retries transient disk capacity errors during audio cleanup instead of failing immediately", async () => {
    const root = createRoot();
    const extDir = path.join(root, "_entpackt", "Retry.S01");
    fs.mkdirSync(extDir, { recursive: true });
    const mkvPath = path.join(extDir, "Retry.S01E01.German.DL.720p.mkv");
    fs.writeFileSync(mkvPath, "mkv-data");
    await recordVerifiedExtractionOutput(extDir, mkvPath);

    const session = emptySession();
    const now = Date.now();
    const pkg: any = {
      id: "retry1",
      name: "Retry.S01",
      outputDir: path.join(root, "downloads", "Retry.S01"),
      extractDir: extDir,
      status: "completed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder = ["retry1"];
    session.packages.retry1 = pkg;

    mockedTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    mockedProcess.mockResolvedValue({ action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 } as VideoProcessResult);

    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        mkvLibraryDir: path.join(root, "_mkv"),
        keepGermanAudioOnly: true,
        autoRename4sf4sj: false
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    const internals = manager as unknown as Record<string, any>;
    internals.session.running = true;
    internals.remuxDiskRetryDelayMs = 15;
    let calls = 0;
    vi.spyOn(internals.diskReservations, "reserve").mockImplementation(async () => {
      calls += 1;
      if (calls < 2) {
        throw new DiskCapacityError({
          phase: "remux",
          ownerId: "retry1",
          volumeKey: "c:\\",
          requiredBytes: 100,
          availableBytes: 0,
          deficitBytes: 100,
          safetyBytes: 0,
          retryAt: Date.now() + 15
        });
      }
      return { volumeKey: "c:\\", released: false, reservedBytes: 100, update: async () => {}, release: () => {} };
    });

    const processed = await internals.keepGermanAudioOnlyImpl(extDir, pkg);

    expect(calls).toBe(2);
    expect(processed).toBe(1);
    expect(pkg.audioStripSummary?.remuxed).toBe(1);
    expect(pkg.audioStripSummary?.failed).toBe(0);
  });

  it("recovers completed packages on startup when unmoved MKVs remain in extractDir despite terminalAt", async () => {
    const root = createRoot();
    const outDir = path.join(root, "downloads", "Orphan.S01");
    const extDir = path.join(root, "_entpackt", "Orphan.S01");
    const mkvDir = path.join(root, "_mkv");
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(mkvDir, { recursive: true });
    const mkvPath = path.join(extDir, "Orphan.S01E01.German.DL.720p.mkv");
    fs.writeFileSync(mkvPath, "mkv-data");
    await recordVerifiedExtractionOutput(extDir, mkvPath);

    const session = emptySession();
    const now = Date.now() - 60_000;
    session.packageOrder = ["orphan1"];
    session.packages.orphan1 = {
      id: "orphan1",
      name: "Orphan.S01",
      outputDir: outDir,
      extractDir: extDir,
      status: "completed",
      itemIds: ["item1"],
      cancelled: false,
      enabled: true,
      terminalAt: now,
      postProcessCompletedAt: now,
      createdAt: now,
      updatedAt: now
    } as never;
    session.items.item1 = {
      id: "item1",
      packageId: "orphan1",
      url: "https://example.invalid/orphan",
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 8,
      totalBytes: 8,
      progressPercent: 100,
      fileName: "Orphan.S01E01.rar",
      targetPath: path.join(outDir, "Orphan.S01E01.rar"),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpackt - Done",
      onlineStatus: "unknown",
      onlineCheckedAt: 0,
      createdAt: now,
      updatedAt: now
    } as never;

    mockedTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    mockedProcess.mockResolvedValue({ action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 } as VideoProcessResult);

    new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        mkvLibraryDir: mkvDir,
        autoExtract: true,
        cleanupMode: "delete",
        keepGermanAudioOnly: true,
        collectMkvToLibrary: true,
        autoRename4sf4sj: false
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(mkvDir, "Orphan.S01E01.German.720p.mkv"))).toBe(true);
    }, { timeout: 5000 });
    expect(mockedProcess).toHaveBeenCalledTimes(1);
  });

  it("cleans stale ffmpeg ~rd temp files and mdd-rar-recovery temp dirs from previous runs", async () => {
    const root = createRoot();
    const extRoot = path.join(root, "_entpackt");
    const pkgDir = path.join(extRoot, "OldShow.S01");
    fs.mkdirSync(pkgDir, { recursive: true });
    const staleTemp = path.join(pkgDir, "~rdabc1234.mkv");
    const freshTemp = path.join(pkgDir, "~rddef5678.mkv");
    fs.writeFileSync(staleTemp, "old-partial");
    fs.writeFileSync(freshTemp, "new-partial");
    const past = new Date(Date.now() - 120_000);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(staleTemp, past, past);
    fs.utimesSync(freshTemp, future, future);

    const staleRecovery = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-rar-recovery-stale-"));
    const recentRecovery = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-rar-recovery-recent-"));
    roots.push(staleRecovery, recentRecovery);
    const beforeYesterday = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(staleRecovery, beforeYesterday, beforeYesterday);
    fs.utimesSync(recentRecovery, past, past);

    const session = emptySession();
    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: extRoot,
        mkvLibraryDir: path.join(root, "_mkv"),
        autoExtract: true
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    const internals = manager as unknown as Record<string, any>;
    const cutoff = Date.now() - 30_000;
    await internals.cleanupStaleWorkingFiles(cutoff);

    expect(fs.existsSync(staleTemp)).toBe(false);
    expect(fs.existsSync(freshTemp)).toBe(true);
    expect(fs.existsSync(staleRecovery)).toBe(false);
    expect(fs.existsSync(recentRecovery)).toBe(true);
  });

  it("pauses new post-process extraction slots while 6 or more packages wait for audio cleanup", async () => {
    const root = createRoot();
    const session = emptySession();
    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: path.join(root, "downloads"),
        extractDir: path.join(root, "_entpackt"),
        mkvLibraryDir: path.join(root, "_mkv"),
        autoExtract: true,
        keepGermanAudioOnly: true,
        maxParallelExtract: 4
      },
      session,
      createStoragePaths(path.join(root, "state"))
    );

    const internals = manager as unknown as Record<string, any>;
    const releases: Array<() => void> = [];
    for (let i = 0; i < 3; i += 1) {
      releases.push(await internals.deferredAudioStripLimiter.acquire(3));
    }
    const waitingPromises: Array<Promise<() => void>> = [];
    for (let i = 0; i < 6; i += 1) {
      waitingPromises.push(internals.deferredAudioStripLimiter.acquire(3));
    }
    expect(internals.deferredAudioStripLimiter.snapshot().waiting).toBe(6);

    let slotGranted = false;
    const slotPromise = internals.acquirePostProcessSlot("pkg-backpressure").then(() => {
      slotGranted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(slotGranted).toBe(false);

    releases.shift()!();
    const grantedWaiter = await waitingPromises.shift()!;
    internals.drainPostProcessWaiters();
    await slotPromise;
    expect(slotGranted).toBe(true);

    internals.releasePostProcessSlot();
    grantedWaiter();
    for (const rel of releases) rel();
    for (const p of waitingPromises) (await p)();
  });
});
