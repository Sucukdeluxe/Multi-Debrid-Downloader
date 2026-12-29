import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { checkRapidgatorOnline } from "../src/main/debrid";
import {
  getDesktopRenameLogPath,
  initDesktopRenameLogAt,
  logDesktopRename,
  shutdownDesktopRenameLog
} from "../src/main/desktop-rename-log";
import { flushDiagnosticLogWrites } from "../src/main/diagnostic-log-writer";
import {
  acquirePersistenceBarrier,
  addHistoryEntry,
  addHistoryEntryForRetentionAsync,
  cancelPendingAsyncSaves,
  clearHistory,
  createStoragePaths,
  emptySession,
  flushPendingHistorySaves,
  hasPendingHistorySaves,
  loadHistory,
  loadSession,
  replaceHistory,
  saveHistory,
  saveHistoryAsync,
  saveSession,
  saveSessionAsync
} from "../src/main/storage";
import { processVideoFile, type VideoSpawnResult } from "../src/main/video-processor";
import type { HistoryEntry } from "../src/shared/types";

const electronState = vi.hoisted(() => ({ userDataDir: "" }));

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => name === "desktop" ? path.join(electronState.userDataDir, "Desktop") : electronState.userDataDir
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: vi.fn(), decryptString: vi.fn() },
  shell: {},
  Tray: class {}
}));

import { AppController } from "../src/main/app-controller";

const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHistoryEntry(id: string, extraBytes = 0): HistoryEntry {
  const padding = extraBytes > 0 ? "x".repeat(extraBytes) : "";
  return {
    id,
    name: `Paket-${id}${padding ? `-${padding.slice(0, 16)}` : ""}`,
    totalBytes: 1_048_576,
    downloadedBytes: 1_048_576,
    fileCount: 4,
    provider: "realdebrid",
    completedAt: Date.now(),
    durationSeconds: 42,
    status: "completed",
    outputDir: `C:\\Downloads\\Paket-${id}`,
    urls: padding ? [`https://rapidgator.net/file/${id}/${padding}`] : [`https://rapidgator.net/file/${id}`]
  };
}

function holdFileOpen(filePath: string, holdMs: number): Promise<{ released: Promise<void> }> {
  const worker = new Worker(`
    const { workerData, parentPort } = require("node:worker_threads");
    const fs = require("node:fs");
    const fd = fs.openSync(workerData.filePath, "r");
    parentPort.postMessage("open");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
    fs.closeSync(fd);
  `, { eval: true, workerData: { filePath, holdMs } });
  const released = new Promise<void>((resolve, reject) => {
    worker.once("exit", () => resolve());
    worker.once("error", reject);
  });
  return new Promise((resolve, reject) => {
    worker.once("message", () => resolve({ released }));
    worker.once("error", reject);
  });
}

async function measureMaxTimerDelay(operation: () => Promise<void>): Promise<number> {
  let previous = performance.now();
  let largest = 0;
  const timer = setInterval(() => {
    const current = performance.now();
    largest = Math.max(largest, current - previous);
    previous = current;
  }, 5);
  try {
    await wait(20);
    await operation();
    await wait(20);
    return largest;
  } finally {
    clearInterval(timer);
  }
}

function createRedirectedResponse(body: string, status: number, finalUrl: string, headers: Record<string, string> = {}): Response {
  const response = new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers }
  });
  Object.defineProperty(response, "url", { value: finalUrl, configurable: true });
  return response;
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  shutdownDesktopRenameLog();
  await flushDiagnosticLogWrites();
  cancelPendingAsyncSaves();
  const barrier = await acquirePersistenceBarrier();
  await barrier.release({ replayBlocked: false });
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Bug M1: saveSessionAsync rename retries and queued snapshot preservation", () => {
  it("retries transient EPERM and EBUSY renames on session commits instead of failing immediately", async () => {
    const dir = makeTempDir("mdd-m1-retry-");
    const paths = createStoragePaths(dir);
    saveSession(paths, { ...emptySession(), summaryText: "initial" });

    const realRename = fs.promises.rename.bind(fs.promises);
    let primaryRenameAttempts = 0;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      if (String(destination) === paths.sessionFile) {
        primaryRenameAttempts += 1;
        if (primaryRenameAttempts === 1) {
          throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        }
        if (primaryRenameAttempts === 2) {
          throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
        }
      }
      return realRename(source, destination);
    });

    await expect(saveSessionAsync(paths, { ...emptySession(), summaryText: "after-transient-locks" })).resolves.toBeUndefined();
    expect(primaryRenameAttempts).toBe(3);
    expect(loadSession(paths).summaryText).toBe("after-transient-locks");
  });

  it.runIf(process.platform === "win32")("recovers when Windows briefly holds rd_session_state.json open during saveSessionAsync", async () => {
    const dir = makeTempDir("mdd-m1-winlock-");
    const paths = createStoragePaths(dir);
    saveSession(paths, { ...emptySession(), summaryText: "locked-before" });

    const { released } = await holdFileOpen(paths.sessionFile, 120);
    await expect(saveSessionAsync(paths, { ...emptySession(), summaryText: "locked-after" })).resolves.toBeUndefined();
    await released;

    expect(loadSession(paths).summaryText).toBe("locked-after");
  });

  it("drains a newer queued session snapshot after an earlier async session save fails without looping", async () => {
    const dir = makeTempDir("mdd-m1-queue-");
    const paths = createStoragePaths(dir);
    saveSession(paths, { ...emptySession(), summaryText: "baseline" });

    const realOpen = fs.promises.open.bind(fs.promises);
    let firstStarted = () => {};
    let releaseFirst = () => {};
    const firstOpenStarted = new Promise<void>((resolve) => { firstStarted = resolve; });
    const firstOpenGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let openAttempts = 0;

    vi.spyOn(fs.promises, "open").mockImplementation(async (filePath, flags, mode) => {
      if (String(filePath) === `${paths.sessionFile}.async.tmp`) {
        openAttempts += 1;
        if (openAttempts === 1) {
          firstStarted();
          await firstOpenGate;
          throw Object.assign(new Error("first session write failed"), { code: "EIO" });
        }
      }
      return realOpen(filePath, flags, mode);
    });

    const first = saveSessionAsync(paths, { ...emptySession(), summaryText: "stale-failed" })
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);
    await firstOpenStarted;
    const second = saveSessionAsync(paths, { ...emptySession(), summaryText: "newer-queued" })
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);

    releaseFirst();

    expect(await first).toBe("rejected:first session write failed");
    expect(await second).toBe("resolved");
    expect(openAttempts).toBe(2);
    expect(loadSession(paths).summaryText).toBe("newer-queued");
  });

  it("stops cleanly without an infinite loop when the queued follow-up snapshot also fails", async () => {
    const dir = makeTempDir("mdd-m1-noloop-");
    const paths = createStoragePaths(dir);
    const realOpen = fs.promises.open.bind(fs.promises);
    let firstStarted = () => {};
    let releaseFirst = () => {};
    const firstOpenStarted = new Promise<void>((resolve) => { firstStarted = resolve; });
    const firstOpenGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let openAttempts = 0;

    vi.spyOn(fs.promises, "open").mockImplementation(async (filePath, flags, mode) => {
      if (String(filePath) === `${paths.sessionFile}.async.tmp`) {
        openAttempts += 1;
        if (openAttempts === 1) {
          firstStarted();
          await firstOpenGate;
        }
        throw Object.assign(new Error(`persistent-fail-${openAttempts}`), { code: "EIO" });
      }
      return realOpen(filePath, flags, mode);
    });

    const first = saveSessionAsync(paths, { ...emptySession(), summaryText: "one" })
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);
    await firstOpenStarted;
    const second = saveSessionAsync(paths, { ...emptySession(), summaryText: "two" })
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);

    releaseFirst();

    expect(await first).toBe("rejected:persistent-fail-1");
    expect(await second).toBe("rejected:persistent-fail-2");
    await wait(50);
    expect(openAttempts).toBe(2);
  });
});

describe("Bug M6a: non-blocking async history persistence, cache, and rename retries", () => {
  it("avoids re-parsing JSON inside saveHistory while keeping cache consistency and external invalidation", () => {
    const dir = makeTempDir("mdd-m6a-noparse-");
    const paths = createStoragePaths(dir);
    const first = makeHistoryEntry("first");
    addHistoryEntry(paths, first);

    const parseSpy = vi.spyOn(JSON, "parse");
    const readSpy = vi.spyOn(fs, "readFileSync");
    const second = {
      ...makeHistoryEntry("second"),
      archiveOperations: [
        { id: "bad id with spaces", status: "completed" },
        { id: "ok-op", status: "completed", name: "part1.rar" }
      ]
    } as unknown as HistoryEntry;

    saveHistory(paths, [second, first]);

    expect(parseSpy).not.toHaveBeenCalled();
    expect(readSpy.mock.calls.filter(([file]) => String(file).startsWith(paths.historyFile))).toHaveLength(0);

    const fromCache = loadHistory(paths);
    expect(readSpy.mock.calls.filter(([file]) => String(file).startsWith(paths.historyFile))).toHaveLength(0);
    expect(fromCache.map((entry) => entry.id)).toEqual(["second", "first"]);
    expect(fromCache[0].archiveOperations?.map((op) => op.id)).toEqual(["ok-op"]);

    parseSpy.mockRestore();
    readSpy.mockRestore();

    fs.writeFileSync(paths.historyFile, JSON.stringify([makeHistoryEntry("external-update")]), "utf8");
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(paths.historyFile, future, future);
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["external-update"]);
  });

  it("retries transient Windows EPERM/EBUSY renames during synchronous saveHistory", () => {
    const dir = makeTempDir("mdd-m6a-syncretry-");
    const paths = createStoragePaths(dir);
    saveHistory(paths, [makeHistoryEntry("before")]);

    const realRenameSync = fs.renameSync.bind(fs);
    let primaryAttempts = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      if (String(destination) === paths.historyFile) {
        primaryAttempts += 1;
        if (primaryAttempts <= 2) {
          throw Object.assign(new Error("locked"), { code: primaryAttempts === 1 ? "EPERM" : "EBUSY" });
        }
      }
      return realRenameSync(source, destination);
    });

    expect(() => saveHistory(paths, [makeHistoryEntry("after")])).not.toThrow();
    expect(primaryAttempts).toBe(3);
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["after"]);
  });

  it("persists large history asynchronously without blocking event-loop timers and preserves rapid concurrent entries", async () => {
    const dir = makeTempDir("mdd-m6a-async-");
    const paths = createStoragePaths(dir);
    const seedEntries = Array.from({ length: 80 }, (_, index) => makeHistoryEntry(`seed-${index}`, 60_000));
    saveHistory(paths, seedEntries, { maxEntries: 500, maxAgeDays: 0 });
    expect(fs.statSync(paths.historyFile).size).toBeGreaterThan(4_500_000);

    const writeSyncSpy = vi.spyOn(fs, "writeFileSync");
    const realWriteAsync = fs.promises.writeFile.bind(fs.promises);
    const realRenameAsync = fs.promises.rename.bind(fs.promises);
    let renameEbusyInjected = false;

    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (filePath, data, options) => {
      if (String(filePath).startsWith(paths.historyFile)) {
        await wait(120);
      }
      return realWriteAsync(filePath, data, options);
    });
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      if (!renameEbusyInjected && String(destination) === paths.historyFile) {
        renameEbusyInjected = true;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return realRenameAsync(source, destination);
    });

    const maxDelay = await measureMaxTimerDelay(async () => {
      await Promise.all([
        addHistoryEntryForRetentionAsync(paths, "permanent", makeHistoryEntry("pkg-1"), { maxEntries: 500, maxAgeDays: 0 }),
        addHistoryEntryForRetentionAsync(paths, "permanent", makeHistoryEntry("pkg-2"), { maxEntries: 500, maxAgeDays: 0 }),
        addHistoryEntryForRetentionAsync(paths, "permanent", makeHistoryEntry("pkg-3"), { maxEntries: 500, maxAgeDays: 0 })
      ]);
    });

    expect(writeSyncSpy.mock.calls.filter(([file]) => String(file).startsWith(paths.historyFile))).toHaveLength(0);
    expect(renameEbusyInjected).toBe(true);
    expect(maxDelay).toBeLessThan(120);

    const loaded = loadHistory(paths, { maxEntries: 500, maxAgeDays: 0 });
    expect(loaded.slice(0, 3).map((entry) => entry.id)).toEqual(["pkg-3", "pkg-2", "pkg-1"]);
    expect(loaded).toHaveLength(83);
  });

  it("cancels queued async history saves via cancelPendingAsyncSaves and flushes cleanly in AppController.shutdown", async () => {
    const dir = makeTempDir("mdd-m6a-controller-");
    electronState.userDataDir = dir;
    const paths = createStoragePaths(path.join(dir, "runtime"));
    saveHistory(paths, [makeHistoryEntry("existing")]);

    const controller = Object.create(AppController.prototype) as any;
    controller.storagePaths = paths;
    controller.settings = { ...defaultSettings(), historyRetentionMode: "permanent", historyMaxEntries: 500, historyMaxAgeDays: 0 };
    const addedEvents: string[] = [];
    controller.onHistoryEntryAddedHandler = (entry: HistoryEntry) => { addedEvents.push(entry.id); };
    controller.manager = {
      suspendDownloadHealthMonitoring: vi.fn(),
      prepareForShutdown: vi.fn(),
      flushNotificationsForShutdown: vi.fn(async () => undefined)
    };
    controller.notificationOutbox = { drainForShutdown: vi.fn(async () => undefined) };
    controller.megaWebFallback = { dispose: vi.fn() };
    controller.realDebridWebFallbacks = new Map();
    controller.pendingRealDebridWebAccountIds = new Map();
    controller.allDebridWebFallback = { dispose: vi.fn() };
    controller.bestDebridWebFallback = { dispose: vi.fn() };
    controller.shutdownLogStorage = vi.fn();
    controller.flushLogs = vi.fn(async () => undefined);
    controller.audit = vi.fn();

    const writeSyncSpy = vi.spyOn(fs, "writeFileSync");
    const realWriteAsync = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (filePath, data, options) => {
      if (String(filePath).startsWith(paths.historyFile)) {
        await wait(60);
      }
      return realWriteAsync(filePath, data, options);
    });

    controller.recordHistoryEntry(makeHistoryEntry("completed-a"));
    controller.recordHistoryEntry(makeHistoryEntry("completed-b"));

    expect(writeSyncSpy.mock.calls.filter(([file]) => String(file).startsWith(paths.historyFile))).toHaveLength(0);

    await controller.shutdown();

    expect(addedEvents).toEqual(["completed-a", "completed-b"]);
    const persisted = JSON.parse(fs.readFileSync(paths.historyFile, "utf8")) as HistoryEntry[];
    expect(persisted.map((entry) => entry.id)).toEqual(["completed-b", "completed-a", "existing"]);
  });

  it("discards queued async history saves on cancelPendingAsyncSaves and supports explicit flush", async () => {
    const dir = makeTempDir("mdd-m6a-cancel-");
    const paths = createStoragePaths(dir);
    saveHistory(paths, [makeHistoryEntry("initial")]);

    const realWriteAsync = fs.promises.writeFile.bind(fs.promises);
    let markFirstWrite = () => {};
    let releaseFirstWrite = () => {};
    const firstWriteStarted = new Promise<void>((resolve) => { markFirstWrite = resolve; });
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    let asyncWrites = 0;

    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (filePath, data, options) => {
      if (String(filePath) === `${paths.historyFile}.async.tmp`) {
        asyncWrites += 1;
        if (asyncWrites === 1) {
          markFirstWrite();
          await firstWriteGate;
        }
      }
      return realWriteAsync(filePath, data, options);
    });

    const first = saveHistoryAsync(paths, [makeHistoryEntry("first-async")]);
    await firstWriteStarted;
    const queued = saveHistoryAsync(paths, [makeHistoryEntry("cancelled-queued")]);
    expect(hasPendingHistorySaves()).toBe(true);

    cancelPendingAsyncSaves();
    saveHistory(paths, [makeHistoryEntry("sync-winner")]);
    releaseFirstWrite();
    await Promise.all([first, queued]);
    await flushPendingHistorySaves();

    expect(hasPendingHistorySaves()).toBe(false);
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["sync-winner"]);
  });

  it("captures generation synchronously so clearHistory or cancelPendingAsyncSaves prevents zombie writes from addHistoryEntryForRetentionAsync", async () => {
    const dir = makeTempDir("mdd-m6a-zombie-");
    const paths = createStoragePaths(dir);
    saveHistory(paths, [makeHistoryEntry("seed")]);

    const addAfterClear = addHistoryEntryForRetentionAsync(paths, "permanent", makeHistoryEntry("zombie-after-clear"));
    clearHistory(paths);
    const clearResult = await addAfterClear;

    expect(clearResult).toEqual([]);
    expect(loadHistory(paths)).toEqual([]);

    saveHistory(paths, [makeHistoryEntry("seed-2")]);
    const addAfterCancel = addHistoryEntryForRetentionAsync(paths, "permanent", makeHistoryEntry("zombie-after-cancel"));
    cancelPendingAsyncSaves();
    const cancelResult = await addAfterCancel;

    expect(cancelResult).toEqual([]);
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["seed-2"]);
  });

  it("propagates an activeHistorySave failure to acquirePersistenceBarrier even while historyAddPrepChain is still reading", async () => {
    const dir = makeTempDir("mdd-m6a-barrier-activefail-");
    const paths = createStoragePaths(dir);
    saveHistory(paths, [makeHistoryEntry("initial")]);

    const realWriteAsync = fs.promises.writeFile.bind(fs.promises);
    const realStatAsync = fs.promises.stat.bind(fs.promises);
    let markActiveStarted = () => {};
    let rejectActiveWrite = (_err: Error) => {};
    const activeWriteStarted = new Promise<void>((resolve) => { markActiveStarted = resolve; });
    const activeWritePromise = new Promise<void>((_resolve, reject) => { rejectActiveWrite = reject; });
    let markPrepReading = () => {};
    let releasePrepRead = () => {};
    const prepReading = new Promise<void>((resolve) => { markPrepReading = resolve; });
    const prepReadGate = new Promise<void>((resolve) => { releasePrepRead = resolve; });
    let writeCalls = 0;
    let statCalls = 0;

    const dir2 = makeTempDir("mdd-m6a-barrier-prep-");
    const paths2 = createStoragePaths(dir2);
    saveHistory(paths2, [makeHistoryEntry("other-initial")]);

    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (filePath, data, options) => {
      if (String(filePath) === `${paths.historyFile}.async.tmp` && writeCalls++ === 0) {
        markActiveStarted();
        return activeWritePromise;
      }
      return realWriteAsync(filePath, data, options);
    });
    vi.spyOn(fs.promises, "stat").mockImplementation(async (filePath, options) => {
      if (String(filePath) === paths2.historyFile && statCalls++ === 0) {
        markPrepReading();
        await prepReadGate;
      }
      return realStatAsync(filePath, options);
    });

    const active = saveHistoryAsync(paths, [makeHistoryEntry("active-fail")])
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);
    await activeWriteStarted;

    const queued = saveHistoryAsync(paths, [makeHistoryEntry("queued-must-requeue")])
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);
    const prep = addHistoryEntryForRetentionAsync(paths2, "permanent", makeHistoryEntry("prep-entry"))
      .then(() => "resolved", (error: unknown) => `rejected:${String((error as Error).message || error)}`);
    await prepReading;

    const barrierAttempt = acquirePersistenceBarrier();
    rejectActiveWrite(new Error("active history write exploded"));
    await wait(30);
    releasePrepRead();

    let acquiredBarrier: Awaited<ReturnType<typeof acquirePersistenceBarrier>> | null = null;
    try {
      const outcome = await barrierAttempt.then(
        (barrier) => {
          acquiredBarrier = barrier;
          return "resolved";
        },
        (error: unknown) => `rejected:${String((error as Error).message || error)}`
      );
      expect(outcome).toBe("rejected:active history write exploded");
      expect(await active).toBe("rejected:active history write exploded");
      expect(await queued).toBe("resolved");
      await prep;
      expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["queued-must-requeue"]);
    } finally {
      if (acquiredBarrier) {
        await (acquiredBarrier as Awaited<ReturnType<typeof acquirePersistenceBarrier>>).release({ replayBlocked: false });
      }
    }
  });

  it("does not poison historyFileCache when a synchronous saveHistory wins during rememberHistoryFileAsync stat", async () => {
    const dir = makeTempDir("mdd-m6a-cache-poison-");
    const paths = createStoragePaths(dir);
    saveHistory(paths, [makeHistoryEntry("baseline")]);

    const realStatAsync = fs.promises.stat.bind(fs.promises);
    let markStatEntered = () => {};
    let releaseStat = () => {};
    const statEntered = new Promise<void>((resolve) => { markStatEntered = resolve; });
    const statGate = new Promise<void>((resolve) => { releaseStat = resolve; });
    let intercepted = false;

    const realRenameAsync = fs.promises.rename.bind(fs.promises);
    let primaryCommitted = false;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      const result = await realRenameAsync(source, destination);
      if (String(destination) === paths.historyFile) {
        primaryCommitted = true;
      }
      return result;
    });
    vi.spyOn(fs.promises, "stat").mockImplementation(async (filePath, options) => {
      if (primaryCommitted && !intercepted && String(filePath) === paths.historyFile) {
        intercepted = true;
        markStatEntered();
        await statGate;
      }
      return realStatAsync(filePath, options);
    });

    const asyncWrite = saveHistoryAsync(paths, [makeHistoryEntry("async-old-stale")]);
    await statEntered;
    saveHistory(paths, [makeHistoryEntry("sync-new-winner")]);
    releaseStat();
    await asyncWrite;

    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["sync-new-winner"]);
  });

  it("invalidates blockedHistory in loadHistory after synchronous replaceHistory or clearHistory inside a barrier", async () => {
    const dir = makeTempDir("mdd-m6a-blocked-gen-");
    const paths = createStoragePaths(dir);
    saveHistory(paths, [makeHistoryEntry("before-barrier")]);

    const barrier = await acquirePersistenceBarrier();
    try {
      const blockedAdd = addHistoryEntryForRetentionAsync(paths, "permanent", makeHistoryEntry("blocked-stale"));
      await vi.waitFor(() => expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["blocked-stale", "before-barrier"]));

      replaceHistory(paths, [makeHistoryEntry("imported-sync")]);
      expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["imported-sync"]);

      clearHistory(paths);
      expect(loadHistory(paths)).toEqual([]);

      await barrier.release({ replayBlocked: false });
      expect(await blockedAdd).toEqual([]);
      expect(loadHistory(paths)).toEqual([]);
    } finally {
      await barrier.release({ replayBlocked: false });
    }
  });

  it("replays blocked history entries instead of dropping them during AppController.applySettingsOnlyBackup", async () => {
    const dir = makeTempDir("mdd-m6a-settings-only-backup-");
    electronState.userDataDir = dir;
    const paths = createStoragePaths(path.join(dir, "runtime"));
    saveHistory(paths, [makeHistoryEntry("existing")]);

    const controller = Object.create(AppController.prototype) as any;
    controller.storagePaths = paths;
    controller.logDirectory = paths.baseDir;
    controller.settings = { ...defaultSettings(), historyRetentionMode: "permanent", historyMaxEntries: 500, historyMaxAgeDays: 0 };
    const addedEvents: string[] = [];
    controller.onHistoryEntryAddedHandler = (entry: HistoryEntry) => { addedEvents.push(entry.id); };
    controller.restartRemoteDiagnosticsRestore = vi.fn(async () => {
      controller.recordHistoryEntry(makeHistoryEntry("completed-during-settings-import"));
      await wait(40);
    });
    controller.manager = {
      getSettings: () => controller.settings,
      getLiveTotalRuntimeMs: () => 0,
      setSettings: vi.fn(),
      persistNowSync: vi.fn()
    };
    controller.applyNetworkProxyConfiguration = vi.fn();
    controller.auditRemoteDiagnosticsRestore = vi.fn();

    await controller.applySettingsOnlyBackup({ ...controller.settings, maxParallel: 4 });
    await flushPendingHistorySaves();

    expect(addedEvents).toEqual(["completed-during-settings-import"]);
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["completed-during-settings-import", "existing"]);
    const onDisk = JSON.parse(fs.readFileSync(paths.historyFile, "utf8")) as HistoryEntry[];
    expect(onDisk.map((entry) => entry.id)).toEqual(["completed-during-settings-import", "existing"]);
  });
});

describe("Bug M11a: ffprobe timeout retry and explicit timeout reporting", () => {
  const tooling = async () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
  const dualTrackProbeJson = JSON.stringify({
    streams: [{ tags: { language: "eng" } }, { tags: { language: "ger" } }]
  });

  function makeVideoFile(): string {
    const dir = makeTempDir("mdd-m11a-");
    const filePath = path.join(dir, "Dark.Matter.S01E04.German.DL.720p.mkv");
    fs.writeFileSync(filePath, "ORIGINAL-MKV");
    return filePath;
  }

  it("retries once after an ffprobe timeout and completes remux when the retry succeeds", async () => {
    const filePath = makeVideoFile();
    let probeCalls = 0;
    let ffmpegCalls = 0;

    const runProcess = async (_command: string, args: string[]): Promise<VideoSpawnResult> => {
      if (args.includes("-show_entries")) {
        probeCalls += 1;
        if (probeCalls === 1) {
          return { ok: false, aborted: false, timedOut: true, missing: false, exitCode: null, stdout: "", stderr: "" };
        }
        return { ok: true, aborted: false, timedOut: false, missing: false, exitCode: 0, stdout: dualTrackProbeJson, stderr: "" };
      }
      ffmpegCalls += 1;
      fs.writeFileSync(args[args.length - 1], "REMUXED-MKV");
      return { ok: true, aborted: false, timedOut: false, missing: false, exitCode: 0, stdout: "", stderr: "" };
    };

    const result = await processVideoFile(filePath, { mode: "tag" }, {
      resolveTooling: tooling,
      runProcess,
      probeTimeoutRetryDelayMs: 10
    });

    expect(probeCalls).toBe(2);
    expect(ffmpegCalls).toBe(1);
    expect(result.action).toBe("remuxed");
    expect(fs.readFileSync(filePath, "utf8")).toBe("REMUXED-MKV");
  });

  it("reports an explicit timeout error instead of exit null when both ffprobe attempts time out", async () => {
    const filePath = makeVideoFile();
    let probeCalls = 0;

    const runProcess = async (): Promise<VideoSpawnResult> => {
      probeCalls += 1;
      return { ok: false, aborted: false, timedOut: true, missing: false, exitCode: null, stdout: "", stderr: "" };
    };

    const result = await processVideoFile(filePath, { mode: "tag" }, {
      resolveTooling: tooling,
      runProcess,
      probeTimeoutRetryDelayMs: 10
    });

    expect(probeCalls).toBe(2);
    expect(result.action).toBe("error");
    expect(`${result.reason} ${result.error || ""}`).toMatch(/timeout/i);
    expect(result.error || "").not.toMatch(/exit null/i);
  });

  it("respects AbortSignal during ffprobe timeout retry backoff without spawning a second probe", async () => {
    const filePath = makeVideoFile();
    const controller = new AbortController();
    let probeCalls = 0;

    const runProcess = async (): Promise<VideoSpawnResult> => {
      probeCalls += 1;
      setTimeout(() => controller.abort(), 15);
      return { ok: false, aborted: false, timedOut: true, missing: false, exitCode: null, stdout: "", stderr: "" };
    };

    const result = await processVideoFile(filePath, { mode: "tag", signal: controller.signal }, {
      resolveTooling: tooling,
      runProcess,
      probeTimeoutRetryDelayMs: 500
    });

    expect(probeCalls).toBe(1);
    expect(result).toEqual({ action: "aborted", reason: "aborted" });
  });

  it("does not retry non-timeout ffprobe errors", async () => {
    const filePath = makeVideoFile();
    let probeCalls = 0;

    const runProcess = async (): Promise<VideoSpawnResult> => {
      probeCalls += 1;
      return { ok: false, aborted: false, timedOut: false, missing: false, exitCode: 1, stdout: "", stderr: "invalid data" };
    };

    const result = await processVideoFile(filePath, { mode: "tag" }, {
      resolveTooling: tooling,
      runProcess,
      probeTimeoutRetryDelayMs: 10
    });

    expect(probeCalls).toBe(1);
    expect(result).toEqual({ action: "error", reason: "ffprobe fehlgeschlagen", error: "invalid data" });
  });
});

describe("Bug M12: desktop rename log rotation and startup pruning", () => {
  it("rotates the active rename-session log file once it reaches the default 5 MB size cap", async () => {
    const dir = makeTempDir("mdd-m12-rotate-");
    initDesktopRenameLogAt(dir);
    const activePath = getDesktopRenameLogPath();
    expect(activePath).toBeTruthy();

    fs.writeFileSync(activePath as string, Buffer.alloc(5 * 1024 * 1024 + 64, "a"));
    logDesktopRename("INFO", "Nach-Rotation-Zeile", { target: "episode.mkv" });
    await flushDiagnosticLogWrites();

    expect(fs.existsSync(`${activePath}.old`)).toBe(true);
    expect(fs.statSync(`${activePath}.old`).size).toBeGreaterThanOrEqual(5 * 1024 * 1024);
    const freshContent = fs.readFileSync(activePath as string, "utf8");
    expect(freshContent).toContain("Rename-Session gestartet");
    expect(freshContent).toContain("Nach-Rotation-Zeile");
    expect(fs.statSync(activePath as string).size).toBeLessThan(64 * 1024);
  });

  it("prunes old rename-session files on startup by file count while keeping newest files and unrelated files", () => {
    const dir = makeTempDir("mdd-m12-count-");
    const baseTime = Date.now() - 20 * 60_000;
    for (let i = 1; i <= 15; i += 1) {
      const filePath = path.join(dir, `rename-session_2026-11-${String(i).padStart(2, "0")}_10-00-00.txt`);
      fs.writeFileSync(filePath, `old-session-${i}\n`, "utf8");
      const mtime = new Date(baseTime + i * 1_000);
      fs.utimesSync(filePath, mtime, mtime);
    }
    const unrelatedPath = path.join(dir, "rename.log");
    fs.writeFileSync(unrelatedPath, "keep-me\n", "utf8");

    initDesktopRenameLogAt(dir);
    const activePath = getDesktopRenameLogPath() as string;

    const remainingSessionFiles = fs.readdirSync(dir)
      .filter((name) => /^rename-session_.*\.txt(?:\.old)?$/i.test(name))
      .sort();

    expect(remainingSessionFiles).toContain(path.basename(activePath));
    expect(remainingSessionFiles.length).toBeLessThanOrEqual(10);
    expect(remainingSessionFiles).toContain("rename-session_2026-11-15_10-00-00.txt");
    expect(remainingSessionFiles).not.toContain("rename-session_2026-11-01_10-00-00.txt");
    expect(fs.existsSync(unrelatedPath)).toBe(true);
  });

  it("prunes oversized old rename-session files on startup to respect the ~25 MB total budget", () => {
    const dir = makeTempDir("mdd-m12-size-");
    const baseTime = Date.now() - 10 * 60_000;
    const chunk = Buffer.alloc(9 * 1024 * 1024, "b");
    for (let i = 1; i <= 4; i += 1) {
      const filePath = path.join(dir, `rename-session_2026-12-0${i}_10-00-00.txt`);
      fs.writeFileSync(filePath, chunk);
      const mtime = new Date(baseTime + i * 1_000);
      fs.utimesSync(filePath, mtime, mtime);
    }

    initDesktopRenameLogAt(dir);
    const activePath = getDesktopRenameLogPath() as string;

    const remaining = fs.readdirSync(dir)
      .filter((name) => /^rename-session_.*\.txt(?:\.old)?$/i.test(name))
      .map((name) => ({ name, size: fs.statSync(path.join(dir, name)).size }));
    const totalBytes = remaining.reduce((sum, entry) => sum + entry.size, 0);

    expect(remaining.some((entry) => entry.name === path.basename(activePath))).toBe(true);
    expect(totalBytes).toBeLessThanOrEqual(25 * 1024 * 1024);
    expect(remaining.some((entry) => entry.name === "rename-session_2026-12-04_10-00-00.txt")).toBe(true);
    expect(remaining.some((entry) => entry.name === "rename-session_2026-12-01_10-00-00.txt")).toBe(false);
  });
});

describe("Bug M2b: checkRapidgatorOnline non-404 redirect handling", () => {
  const sampleLink = "https://rapidgator.net/file/0123456789abcdef0123456789abcdef/Show.S01E01.rar.html";

  it.each([
    ["homepage bounce", "https://rapidgator.net/", "<html><title>Rapidgator.net: Fast, safe and secure file hosting</title><body>Welcome</body></html>"],
    ["login redirect", "https://rapidgator.net/auth/login", "<html><title>Login - Rapidgator</title><body><form>Sign in</form></body></html>"],
    ["maintenance redirect", "https://rapidgator.net/site/maintenance", "<html><title>Maintenance</title><body>We will be back shortly</body></html>"],
    ["rate-limit redirect", "https://rapidgator.net/rate-limit", "<html><title>Too Many Requests</title><body>Please wait a moment</body></html>"],
    ["cloudflare challenge", "https://rapidgator.net/cdn-cgi/challenge-platform/h/b", "<html><title>Just a moment...</title><body>Checking your browser</body></html>"],
    ["5xx error redirect", "https://rapidgator.net/error/503", "<html><title>Error 503</title><body>Service temporarily unavailable</body></html>"]
  ])("returns null instead of false offline on non-404 redirect (%s)", async (_label, redirectedUrl, html) => {
    globalThis.fetch = (async () => createRedirectedResponse(html, 200, redirectedUrl)) as typeof fetch;

    const result = await checkRapidgatorOnline(sampleLink);

    expect(result).toBeNull();
  });

  it("still marks genuine 404 and file-not-found responses as offline", async () => {
    globalThis.fetch = (async () => createRedirectedResponse("", 404, sampleLink)) as typeof fetch;
    expect(await checkRapidgatorOnline(sampleLink)).toEqual({ online: false, fileName: "", fileSizeBytes: null });

    globalThis.fetch = (async () => createRedirectedResponse(
      "<html><body><h1>404 File not found</h1></body></html>",
      200,
      sampleLink
    )) as typeof fetch;
    expect(await checkRapidgatorOnline(sampleLink)).toEqual({ online: false, fileName: "", fileSizeBytes: null });

    globalThis.fetch = (async () => createRedirectedResponse(
      "<html><title>404 File not found</title><body><div>File not found</div></body></html>",
      200,
      "https://rapidgator.net/article/error/404"
    )) as typeof fetch;
    expect(await checkRapidgatorOnline(sampleLink)).toEqual({ online: false, fileName: "", fileSizeBytes: null });
  });

  it("still treats valid file pages (including rg.to redirect preserving fileId) as online", async () => {
    globalThis.fetch = (async () => createRedirectedResponse(
      "<html><title>Download file Show.S01E01.rar</title><div>File size: <strong>512.00 MB</strong></div></html>",
      200,
      "https://rapidgator.net/file/0123456789ABCDEF0123456789ABCDEF/Show.S01E01.rar.html"
    )) as typeof fetch;

    const result = await checkRapidgatorOnline("https://rg.to/file/0123456789abcdef0123456789abcdef/Show.S01E01.rar.html");

    expect(result).toEqual({
      online: true,
      fileName: "Show.S01E01.rar",
      fileSizeBytes: 536_870_912
    });
  });
});
