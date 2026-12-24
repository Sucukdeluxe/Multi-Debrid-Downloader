import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RollingAccountStatisticsAccumulator,
  addStatisticsAccountBytesInPlace,
  addStatisticsBytesInPlace,
  createStatisticsLedger
} from "../src/main/statistics-ledger";
import {
  addHistoryEntryForRetentionAsync,
  cancelPendingAsyncSaves,
  createStoragePaths,
  emptySession,
  loadHistory,
  loadSession,
  replaceHistory,
  saveHistory,
  saveHistoryAsync,
  saveSession,
  saveSessionAsync
} from "../src/main/storage";
import {
  ensureItemLog,
  flushItemLogs,
  initItemLogs,
  logItemEvent,
  shutdownItemLogs
} from "../src/main/item-log";
import {
  ensurePackageLog,
  flushPackageLogs,
  initPackageLogs,
  logPackageEvent,
  shutdownPackageLogs
} from "../src/main/package-log";
import {
  configureArchivePasswordDiagnostics,
  flushArchivePasswordDiagnostics,
  readArchivePasswordDiagnostics,
  recordArchivePasswordAttempt
} from "../src/main/archive-password-diagnostics";
import type { HistoryEntry } from "../src/shared/types";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHistoryEntry(id: string, name: string, completedAt: number): HistoryEntry {
  return {
    id,
    name,
    totalBytes: 1_048_576,
    downloadedBytes: 1_048_576,
    fileCount: 2,
    provider: "realdebrid",
    completedAt,
    durationSeconds: 12,
    status: "completed",
    outputDir: "C:\\Downloads\\Test"
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cancelPendingAsyncSaves();
  await shutdownItemLogs();
  await shutdownPackageLogs();
  await flushArchivePasswordDiagnostics();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("statistics ledger hot-path optimizations", () => {
  it("defers account sorting from record() to snapshot() and preserves tie-breaking order", () => {
    const now = new Date(2026, 7, 10, 12, 0, 10, 0).getTime();
    const ledger = createStatisticsLedger(now);
    const accumulator = new RollingAccountStatisticsAccumulator(ledger, now);

    const sortSpy = vi.spyOn(Array.prototype, "sort");
    const localeCompareSpy = vi.spyOn(String.prototype, "localeCompare");

    for (let i = 0; i < 200; i += 1) {
      accumulator.record("realdebrid", 100, "acc-z", "Zeta", now + i);
      accumulator.record("realdebrid", 100, "acc-a", "alpha", now + i);
      accumulator.record("debridlink", 150, "acc-m", "Älter", now + i);
    }

    expect(sortSpy).not.toHaveBeenCalled();
    expect(localeCompareSpy).not.toHaveBeenCalled();

    const first = accumulator.snapshot(now + 250);
    expect(sortSpy).toHaveBeenCalledTimes(1);
    expect(first.downloadedBytes).toBe(70_000);
    expect(first.accounts.map((entry) => [entry.id, entry.bytes])).toEqual([
      ["acc-m", 30_000],
      ["acc-a", 20_000],
      ["acc-z", 20_000]
    ]);

    sortSpy.mockClear();
    const second = accumulator.snapshot(now + 300);
    expect(sortSpy).not.toHaveBeenCalled();
    expect(second.accounts).toEqual(first.accounts);
  });

  it("caches the day key per local day across hot-path updates and rolls over cleanly at midnight", () => {
    const beforeMidnight = new Date(2026, 7, 10, 23, 59, 10, 0).getTime();
    const afterMidnight = new Date(2026, 7, 11, 0, 0, 5, 0).getTime();
    const ledger = createStatisticsLedger(beforeMidnight);
    addStatisticsBytesInPlace(ledger, "realdebrid", 1024, beforeMidnight);
    const dayBoundsSpy = vi.spyOn(Date.prototype, "setHours");

    for (let i = 1; i < 50; i += 1) {
      addStatisticsBytesInPlace(ledger, "realdebrid", 1024, beforeMidnight + i * 500);
    }
    expect(dayBoundsSpy).not.toHaveBeenCalled();

    for (let i = 0; i < 50; i += 1) {
      addStatisticsBytesInPlace(ledger, "realdebrid", 2048, afterMidnight + i * 500);
    }
    expect(dayBoundsSpy).toHaveBeenCalledTimes(2);
    expect(ledger.days.map((day) => [day.day, day.downloadedBytes])).toEqual([
      ["2026-08-10", 51_200],
      ["2026-08-11", 102_400]
    ]);
  });

  it("memoizes accountId validation and label masking while maintaining exact minute totals", () => {
    const now = new Date(2026, 7, 10, 14, 15, 0, 0).getTime();
    const ledger = createStatisticsLedger(now);
    const valuesSpy = vi.spyOn(Object, "values");

    const first = addStatisticsAccountBytesInPlace(ledger, "realdebrid", 100, "rd_1", "user@example.test", now);
    const second = addStatisticsAccountBytesInPlace(ledger, "realdebrid", 250, "rd_1", "user@example.test", now + 100);
    const fallback = addStatisticsAccountBytesInPlace(ledger, "debridlink", 50, "bad id!", undefined, now + 200);
    const replaced = addStatisticsAccountBytesInPlace(ledger, "debridlink", 75, "rd_1", "New Label", now + 300);

    expect(valuesSpy).not.toHaveBeenCalled();
    expect(first).toEqual({ id: "rd_1", provider: "realdebrid", label: "u***@example.test", bytes: 100 });
    expect(second).toEqual({ id: "rd_1", provider: "realdebrid", label: "u***@example.test", bytes: 250 });
    expect(fallback).toEqual({ id: "provider:debridlink", provider: "debridlink", label: "Debrid-Link", bytes: 50 });
    expect(replaced).toEqual({ id: "rd_1", provider: "debridlink", label: "New Label", bytes: 75 });
    expect(ledger.minutes).toHaveLength(1);
    expect(ledger.minutes[0].downloadedBytes).toBe(125);
    expect(ledger.minutes[0].accounts).toEqual({
      rd_1: { provider: "debridlink", label: "New Label", bytes: 75 },
      "provider:debridlink": { provider: "debridlink", label: "Debrid-Link", bytes: 50 }
    });
  });
});

describe("storage serialization hot-path optimizations", () => {
  it("uses native JSON.stringify without replacer callback for saveSession and saveSessionAsync", async () => {
    const dir = createTempDir("mdd-hot-session-");
    const paths = createStoragePaths(dir);
    const stringifySpy = vi.spyOn(JSON, "stringify");

    const session = emptySession();
    session.summaryText = "fast-path";
    session.totalDownloadedBytes = Number.NaN;
    session.runStartedAt = Number.POSITIVE_INFINITY;

    saveSession(paths, session);
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy.mock.calls[0].length).toBe(1);

    const rawSync = fs.readFileSync(paths.sessionFile, "utf8");
    expect(rawSync).toContain('"totalDownloadedBytes":null');
    expect(rawSync).toContain('"runStartedAt":null');
    expect(loadSession(paths).summaryText).toBe("fast-path");

    stringifySpy.mockClear();
    await saveSessionAsync(paths, { ...emptySession(), summaryText: "fast-async" });
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy.mock.calls[0].length).toBe(1);
    expect(loadSession(paths).summaryText).toBe("fast-async");
  });

  it("serializes rd_history.json compactly across sync, async, retention, and replace writes", async () => {
    const dir = createTempDir("mdd-hot-history-");
    const paths = createStoragePaths(dir);
    const now = Date.now();
    const entryA = makeHistoryEntry("h-1", "Alpha", now);
    const entryB = makeHistoryEntry("h-2", "Beta", now + 1);
    const entryC = makeHistoryEntry("h-3", "Gamma", now + 2);

    saveHistory(paths, [entryA]);
    const syncRaw = fs.readFileSync(paths.historyFile, "utf8");
    expect(syncRaw).not.toContain("\n  ");
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["h-1"]);

    await saveHistoryAsync(paths, [entryA, entryB]);
    const asyncRaw = fs.readFileSync(paths.historyFile, "utf8");
    expect(asyncRaw).not.toContain("\n  ");
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["h-1", "h-2"]);

    await addHistoryEntryForRetentionAsync(paths, "permanent", entryC);
    const appendedRaw = fs.readFileSync(paths.historyFile, "utf8");
    expect(appendedRaw).not.toContain("\n  ");
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["h-3", "h-1", "h-2"]);

    replaceHistory(paths, [entryB]);
    expect(fs.readFileSync(paths.historyFile, "utf8")).not.toContain("\n  ");
    expect(fs.readFileSync(`${paths.historyFile}.bak`, "utf8")).not.toContain("\n  ");
    expect(loadHistory(paths).map((entry) => entry.id)).toEqual(["h-2"]);
  });
});

describe("item-log and package-log memory bounds and single-pass sanitization", () => {
  it("sanitizes structured field values only once per logged field", async () => {
    const dir = createTempDir("mdd-hot-log-fields-");
    initItemLogs(dir);
    initPackageLogs(dir);

    let itemFieldCalls = 0;
    let packageFieldCalls = 0;

    ensureItemLog({
      itemId: "item-once",
      packageId: "pkg-once",
      packageName: "Once",
      fileName: "file.rar",
      targetPath: path.join(dir, "file.rar")
    });
    ensurePackageLog({
      packageId: "pkg-once",
      name: "Once",
      outputDir: dir,
      extractDir: dir
    });

    logItemEvent("item-once", "INFO", "Check", {
      payload: {
        toJSON() {
          itemFieldCalls += 1;
          return { ok: true };
        }
      },
      ignored: undefined,
      empty: ""
    });
    logPackageEvent("pkg-once", "INFO", "Check", {
      payload: {
        toJSON() {
          packageFieldCalls += 1;
          return { ok: true };
        }
      },
      ignored: null,
      empty: ""
    });

    await flushItemLogs();
    await flushPackageLogs();

    expect(itemFieldCalls).toBe(1);
    expect(packageFieldCalls).toBe(1);
  });

  it("bounds item-log and package-log tracking maps and sets to 4000 entries", async () => {
    const dir = createTempDir("mdd-hot-log-cap-");
    const appendMock = vi.fn(() => Promise.resolve());
    const finishMock = vi.fn(() => undefined);
    const flushMock = vi.fn(() => Promise.resolve());

    vi.resetModules();
    vi.doMock("../src/main/diagnostic-log-writer", () => ({
      appendDiagnosticLog: appendMock,
      finishDiagnosticLog: finishMock,
      flushDiagnosticLogWrites: flushMock
    }));

    try {
      const itemLog = await import("../src/main/item-log");
      const packageLog = await import("../src/main/package-log");

      itemLog.initItemLogs(dir);
      for (let i = 0; i < 4050; i += 1) {
        itemLog.ensureItemLog({
          itemId: `item-${i}`,
          packageId: "pkg-1",
          packageName: "Cap",
          fileName: `part-${i}.rar`,
          targetPath: path.join(dir, `part-${i}.rar`)
        });
      }
      expect(appendMock).toHaveBeenCalledTimes(4050);

      itemLog.ensureItemLog({
        itemId: "item-4049",
        packageId: "pkg-1",
        packageName: "Cap",
        fileName: "part-4049.rar",
        targetPath: path.join(dir, "part-4049.rar")
      });
      expect(appendMock).toHaveBeenCalledTimes(4050);

      itemLog.ensureItemLog({
        itemId: "item-0",
        packageId: "pkg-1",
        packageName: "Cap",
        fileName: "part-0.rar",
        targetPath: path.join(dir, "part-0.rar")
      });
      expect(appendMock).toHaveBeenCalledTimes(4051);

      await itemLog.shutdownItemLogs();
      expect(finishMock).toHaveBeenCalledTimes(4000);

      appendMock.mockClear();
      finishMock.mockClear();

      packageLog.initPackageLogs(dir);
      for (let i = 0; i < 4050; i += 1) {
        packageLog.ensurePackageLog({
          packageId: `pkg-${i}`,
          name: `Pkg ${i}`,
          outputDir: dir,
          extractDir: dir
        });
      }
      expect(appendMock).toHaveBeenCalledTimes(4050);

      packageLog.ensurePackageLog({
        packageId: "pkg-4049",
        name: "Pkg 4049",
        outputDir: dir,
        extractDir: dir
      });
      expect(appendMock).toHaveBeenCalledTimes(4050);

      packageLog.ensurePackageLog({
        packageId: "pkg-0",
        name: "Pkg 0",
        outputDir: dir,
        extractDir: dir
      });
      expect(appendMock).toHaveBeenCalledTimes(4051);

      await packageLog.shutdownPackageLogs();
      expect(finishMock).toHaveBeenCalledTimes(4000);
    } finally {
      vi.doUnmock("../src/main/diagnostic-log-writer");
      vi.resetModules();
    }
  });
});

describe("archive-password-diagnostics hot-path optimizations", () => {
  it("deduplicates encryption across started/finished attempt pairs and uses 30s debounce", async () => {
    vi.useFakeTimers();
    const dir = createTempDir("mdd-hot-pwd-");
    const encryptSpy = vi.fn((value: string) => Buffer.from(value, "utf8"));
    const writeSpy = vi.spyOn(fsp, "writeFile");

    configureArchivePasswordDiagnostics(dir, {
      isEncryptionAvailable: () => true,
      encryptString: encryptSpy,
      decryptString: (buffer: Buffer) => buffer.toString("utf8")
    });
    await flushArchivePasswordDiagnostics();

    recordArchivePasswordAttempt({
      attemptId: "pair-1",
      archivePath: "C:\\dl\\release.part1.rar",
      packageId: "pkg-1",
      backend: "UnRAR",
      phase: "started",
      attempt: 1,
      total: 3,
      password: "secret-password"
    });
    recordArchivePasswordAttempt({
      attemptId: "pair-1",
      archivePath: "C:\\dl\\release.part1.rar",
      packageId: "pkg-1",
      backend: "UnRAR",
      phase: "finished",
      attempt: 1,
      total: 3,
      password: "secret-password",
      outcome: "wrong_password",
      durationMs: 12
    });

    expect(encryptSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(writeSpy).not.toHaveBeenCalled();

    vi.useRealTimers();
    await flushArchivePasswordDiagnostics();
    expect(writeSpy).toHaveBeenCalledTimes(1);

    const report = await readArchivePasswordDiagnostics(dir, true) as {
      events: Array<{ candidateId: string; password?: string; phase: string }>;
    };
    expect(report.events).toHaveLength(2);
    expect(report.events[0].candidateId).toBe(report.events[1].candidateId);
    expect(report.events.map((entry) => entry.password)).toEqual(["secret-password", "secret-password"]);
  });

  it("trims oversized diagnostic stores in batches instead of re-serializing per dropped event", async () => {
    const dir = createTempDir("mdd-hot-pwd-batch-");
    configureArchivePasswordDiagnostics(dir, {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value, "utf8"),
      decryptString: (buffer: Buffer) => buffer.toString("utf8")
    });
    await flushArchivePasswordDiagnostics();

    for (let i = 0; i < 500; i += 1) {
      recordArchivePasswordAttempt({
        attemptId: `bulk-${i}`,
        archivePath: "C:\\dl\\large.rar",
        packageId: "pkg-bulk",
        backend: "UnRAR",
        phase: "started",
        attempt: i + 1,
        total: 500,
        password: `${i}:` + "a".repeat(8000)
      });
    }

    const stringifySpy = vi.spyOn(JSON, "stringify");
    await flushArchivePasswordDiagnostics();
    expect(stringifySpy.mock.calls.length).toBeLessThan(15);

    const report = await readArchivePasswordDiagnostics(dir) as {
      events: Array<{ attemptId: string }>;
      droppedEvents: number;
    };
    expect(report.events.length).toBeLessThan(500);
    expect(report.droppedEvents).toBeGreaterThan(0);
    expect(report.events.at(-1)?.attemptId).toBe("bulk-499");
  });
});
