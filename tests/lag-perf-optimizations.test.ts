import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cancelPendingAsyncSaves,
  createStoragePaths,
  emptySession,
  loadSession,
  loadSettings,
  saveSession,
  saveSessionAsync
} from "../src/main/storage";
import {
  STATISTICS_PERSIST_INTERVAL_MS,
  createStatisticsLedger,
  saveStatisticsLedger
} from "../src/main/statistics-ledger";
import {
  configureArchivePasswordDiagnostics,
  flushArchivePasswordDiagnostics,
  readArchivePasswordDiagnostics,
  recordArchivePasswordAttempt
} from "../src/main/archive-password-diagnostics";
import {
  ensureItemLog,
  flushItemLogs,
  getItemLogPath,
  initItemLogs,
  logItemEvent,
  shutdownItemLogs
} from "../src/main/item-log";
import {
  ensurePackageLog,
  flushPackageLogs,
  getPackageLogPath,
  initPackageLogs,
  logPackageEvent,
  shutdownPackageLogs
} from "../src/main/package-log";
import {
  computeExtractorThreadCount,
  extractOsPriority
} from "../src/main/extractor";
import { processVideoFile } from "../src/main/video-processor";
import {
  getRealDebridAccounts,
  parseRealDebridApiAccounts
} from "../src/shared/real-debrid-accounts";
import { extractHoster } from "../src/renderer/download-format";
import {
  buildDownloadsViewModel,
  getDownloadQueueStatusMetrics
} from "../src/renderer/views/downloads/downloads-model";
import { arePackageCardPropsEqual } from "../src/renderer/views/downloads/DownloadsTable";
import { getSnapshotRenderDelay } from "../src/renderer/App";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  cancelPendingAsyncSaves();
  await shutdownItemLogs();
  await shutdownPackageLogs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("lag and performance optimizations", () => {
  it("coalesces deferred session encoding, skips fsync on routine saves, and throttles .bak copies", async () => {
    const dir = createTempDir("mdd-lag-storage-");
    const paths = createStoragePaths(dir);
    saveSession(paths, emptySession());

    const realOpen = fsp.open.bind(fsp);
    const openSpy = vi.spyOn(fsp, "open");
    const copySpy = vi.spyOn(fsp, "copyFile");
    let syncCalls = 0;
    openSpy.mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await realOpen(...args);
      const originalSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        syncCalls += 1;
        return originalSync();
      });
      return handle;
    });

    const first = emptySession();
    first.packageOrder = ["pkg-1"];
    await saveSessionAsync(paths, first);
    expect(syncCalls).toBe(0);
    expect(copySpy).toHaveBeenCalledTimes(1);

    const second = emptySession();
    second.packageOrder = ["pkg-1", "pkg-2"];
    await saveSessionAsync(paths, second);
    expect(syncCalls).toBe(0);
    expect(copySpy).toHaveBeenCalledTimes(1);

    const third = emptySession();
    third.packageOrder = ["pkg-1", "pkg-2", "pkg-3"];
    await saveSessionAsync(paths, third, { durable: true });
    expect(syncCalls).toBe(1);
    expect(copySpy).toHaveBeenCalledTimes(2);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const burstSessions = Array.from({ length: 6 }, (_, index) => {
      const next = emptySession();
      next.reconnectReason = `burst-${index}`;
      return next;
    });
    await Promise.all(burstSessions.map((session) => saveSessionAsync(paths, session)));
    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(loadSession(paths).reconnectReason).toBe("burst-5");
  });

  it("persists statistics ledger as compact JSON with 30s cadence constant", () => {
    expect(STATISTICS_PERSIST_INTERVAL_MS).toBe(30_000);
    const dir = createTempDir("mdd-lag-stats-");
    const filePath = path.join(dir, "statistics_ledger.json");
    const ledger = createStatisticsLedger();
    saveStatisticsLedger(filePath, ledger);
    const raw = fs.readFileSync(filePath, "utf8");
    expect(raw.includes("\n  ")).toBe(false);
    expect(JSON.parse(raw).version).toBe(ledger.version);
  });

  it("coalesces item and package logs and flushes cleanly", async () => {
    const dir = createTempDir("mdd-lag-logs-");
    initItemLogs(dir);
    initPackageLogs(dir);
    ensureItemLog({ itemId: "item-1", fileName: "a.rar", targetPath: path.join(dir, "a.rar"), packageName: "Pkg 1", packageId: "pkg-1" });
    ensurePackageLog({ packageId: "pkg-1", name: "Pkg 1", outputDir: dir, extractDir: dir });
    for (let i = 0; i < 10; i += 1) {
      logItemEvent("item-1", "INFO", `line-${i}`);
      logPackageEvent("pkg-1", "INFO", `pkg-line-${i}`);
    }
    await flushItemLogs();
    await flushPackageLogs();
    const itemPath = getItemLogPath("item-1");
    const packagePath = getPackageLogPath("pkg-1");
    expect(itemPath).toBeTruthy();
    expect(packagePath).toBeTruthy();
    const itemLog = fs.readFileSync(itemPath!, "utf8");
    const packageLog = fs.readFileSync(packagePath!, "utf8");
    expect(itemLog).toContain("line-0");
    expect(itemLog).toContain("line-9");
    expect(packageLog).toContain("pkg-line-0");
    expect(packageLog).toContain("pkg-line-9");
  });

  it("debounces archive password diagnostics writes and links started/finished candidates", async () => {
    const dir = createTempDir("mdd-lag-pwd-");
    configureArchivePasswordDiagnostics(dir, {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value, "utf8"),
      decryptString: (buffer: Buffer) => buffer.toString("utf8")
    });
    const writeSpy = vi.spyOn(fsp, "writeFile");
    for (let i = 0; i < 8; i += 1) {
      recordArchivePasswordAttempt({
        attemptId: `att-${i}`,
        archivePath: "C:\\dl\\test.rar",
        packageId: "pkg-1",
        backend: "winrar",
        phase: "started",
        attempt: i + 1,
        total: 8,
        password: ""
      });
      recordArchivePasswordAttempt({
        attemptId: `att-${i}`,
        archivePath: "C:\\dl\\test.rar",
        packageId: "pkg-1",
        backend: "winrar",
        phase: "finished",
        attempt: i + 1,
        total: 8,
        password: "",
        outcome: "wrong_password",
        durationMs: 25
      });
    }
    expect(writeSpy).toHaveBeenCalledTimes(0);
    await flushArchivePasswordDiagnostics();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const report = await readArchivePasswordDiagnostics(dir) as {
      events: Array<{ attemptId: string; phase: string; candidateId: string }>;
    };
    expect(report.events.length).toBe(16);
    const started = report.events.find((e) => e.attemptId === "att-3" && e.phase === "started");
    const finished = report.events.find((e) => e.attemptId === "att-3" && e.phase === "finished");
    expect(started?.candidateId).toBeTruthy();
    expect(finished?.candidateId).toBe(started?.candidateId);
  });

  it("memoizes real-debrid account parsing across repeated calls", () => {
    const dir = createTempDir("mdd-lag-rd-");
    const paths = createStoragePaths(dir);
    const raw = JSON.stringify([
      { id: "acc-1", token: "tok-1", label: "One" },
      { id: "acc-2", token: "tok-2", label: "Two" }
    ]);
    const parseSpy = vi.spyOn(JSON, "parse");
    const first = parseRealDebridApiAccounts(raw);
    const second = parseRealDebridApiAccounts(raw);
    expect(first).toEqual(second);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const settings = {
      ...loadSettings(paths),
      realDebridApiTokens: raw
    };
    const a1 = getRealDebridAccounts(settings);
    const a2 = getRealDebridAccounts(settings);
    expect(a1).toBe(a2);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("caps extractor OS priority below normal and divides threads across active extractors", () => {
    expect(extractOsPriority("high")).toBe(os.constants.priority.PRIORITY_BELOW_NORMAL);
    expect(extractOsPriority("middle")).toBe(os.constants.priority.PRIORITY_BELOW_NORMAL);
    expect(extractOsPriority(undefined)).toBe(os.constants.priority.PRIORITY_BELOW_NORMAL);
    expect(extractOsPriority("low")).toBe(os.constants.priority.PRIORITY_LOW);

    const single = computeExtractorThreadCount(16, true, "high", 1);
    const dual = computeExtractorThreadCount(16, true, "high", 2);
    const quad = computeExtractorThreadCount(16, true, "high", 4);
    expect(single).toBe(12);
    expect(dual).toBe(6);
    expect(quad).toBe(3);
  });

  it("skips page-cache warmup by default in video remux and passes cpuPriority to ffprobe", async () => {
    const dir = createTempDir("mdd-lag-video-");
    const mkvPath = path.join(dir, "Movie.German.2026.mkv");
    fs.writeFileSync(mkvPath, Buffer.alloc(64 * 1024, 1));
    const prevEnv = process.env.RD_REMUX_WARM_PAGE_CACHE;
    delete process.env.RD_REMUX_WARM_PAGE_CACHE;
    try {
      const openSpy = vi.spyOn(fsp, "open");
      const seenCalls: Array<{ bin: string; cpuPriority?: string }> = [];
      const result = await processVideoFile(mkvPath, { mode: "tag", cpuPriority: "high" }, {
        resolveTooling: async () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe", source: "path" }),
        runProcess: async (bin, args, runOpts) => {
          seenCalls.push({ bin, cpuPriority: runOpts?.cpuPriority });
          if (bin === "ffprobe") {
            return {
              ok: true,
              exitCode: 0,
              stdout: JSON.stringify({
                streams: [
                  { index: 1, codec_type: "audio", tags: { language: "ger" } },
                  { index: 2, codec_type: "audio", tags: { language: "eng" } }
                ]
              }),
              stderr: "",
              timedOut: false,
              aborted: false,
              missing: false
            };
          }
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, Buffer.alloc(32 * 1024, 2));
          return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, missing: false };
        }
      });
      expect(result.action).toBe("remuxed");
      expect(seenCalls[0]).toEqual({ bin: "ffprobe", cpuPriority: "high" });
      expect(seenCalls[1]).toEqual({ bin: "ffmpeg", cpuPriority: "high" });
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      if (prevEnv !== undefined) process.env.RD_REMUX_WARM_PAGE_CACHE = prevEnv;
    }
  });

  it("builds 12000-item downloads model with single-pass queueMetrics parity and large-queue render delay", () => {
    expect(getSnapshotRenderDelay(5_000, true, "downloads")).toBe(450);
    expect(getSnapshotRenderDelay(11_700, true, "downloads")).toBe(450);
    expect(getSnapshotRenderDelay(2_470, true, "downloads")).toBe(0);
    expect(getSnapshotRenderDelay(11_700, true, "statistics")).toBe(800);

    const packageOrder: string[] = [];
    const packages: Record<string, PackageEntry> = {};
    const items: Record<string, DownloadItem> = {};
    const now = Date.now();
    for (let p = 0; p < 375; p += 1) {
      const pkgId = `pkg-${p}`;
      packageOrder.push(pkgId);
      const itemIds: string[] = [];
      for (let i = 0; i < 32; i += 1) {
        const itemId = `item-${p}-${i}`;
        itemIds.push(itemId);
        const completed = i < 16;
        items[itemId] = {
          id: itemId,
          packageId: pkgId,
          url: `https://rapidgator.net/file/${p}_${i}/Archive.part${i + 1}.rar`,
          fileName: `Archive_${p}.part${i + 1}.rar`,
          provider: "realdebrid",
          targetPath: "",
          resumable: true,
          attempts: 0,
          status: completed ? "completed" : "queued",
          fullStatus: completed ? "Entpackt" : "Wartet",
          progressPercent: completed ? 100 : 0,
          downloadedBytes: completed ? 1_000_000 : 0,
          totalBytes: 1_000_000,
          speedBps: 0,
          retries: 0,
          lastError: "",
          createdAt: now,
          updatedAt: now
        };
      }
      packages[pkgId] = {
        id: pkgId,
        name: `Release ${p}`,
        itemIds,
        status: "queued",
        enabled: true,
        priority: "normal",
        outputDir: "",
        extractDir: "",
        cancelled: false,
        createdAt: now,
        updatedAt: now
      };
    }

    expect(extractHoster("https://rapidgator.net/file/1/a.rar")).toBe("rapidgator");
    expect(extractHoster("https://rapidgator.net/file/1/a.rar")).toBe("rapidgator");

    const startedAt = performance.now();
    const model = buildDownloadsViewModel({
      packageOrder,
      packages,
      items,
      displayMode: "packages",
      filter: "all",
      providerFilter: "all",
      query: "",
      collapsedPackageIds: packageOrder,
      selectedIds: new Set(),
      hideExtractedItems: false,
      showAllPackages: false,
      renderLimit: 260
    });
    const elapsedMs = performance.now() - startedAt;
    const referenceMetrics = getDownloadQueueStatusMetrics(model.eligibleItems);

    expect(model.queueMetrics).toEqual(referenceMetrics);
    expect(model.logicalRows.length).toBe(375);
    expect(model.packageRows.length).toBe(375);
    expect(elapsedMs).toBeLessThan(150);

    const stableActions = {} as Parameters<typeof arePackageCardPropsEqual>[0]["actions"];
    const selectedIds = new Set<string>();
    const columnOrder = ["name", "size", "progress"];
    const cardProps = {
      row: model.packageRows[0],
      selectedIds,
      selectedVersion: 0,
      editing: false,
      editingName: "",
      packageSpeedBps: 0,
      sessionRunning: true,
      columnOrder,
      gridTemplate: "1fr 1fr 1fr",
      actions: stableActions
    };
    expect(arePackageCardPropsEqual(cardProps, { ...cardProps })).toBe(true);
  });
});
