import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { DebridService, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const originalFetch = globalThis.fetch;
const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  resetRealDebridRuntimeStateForTests();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

type ItemSpec = {
  id: string;
  status: DownloadItem["status"];
  fullStatus?: string;
  downloadedBytes?: number;
  totalBytes?: number | null;
  provider?: DownloadItem["provider"];
};

type PackageSpec = {
  id: string;
  priority?: PackageEntry["priority"];
  items: ItemSpec[];
};

function createTestManager(
  packageSpecs: PackageSpec[],
  settingOverrides: Record<string, unknown> = {}
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-probe-fairness-"));
  roots.push(root);
  const downloadsRoot = path.join(root, "downloads");
  const extractRoot = path.join(downloadsRoot, "_entpackt");
  fs.mkdirSync(extractRoot, { recursive: true });
  const session = emptySession();
  const now = Date.now();
  for (const spec of packageSpecs) {
    const outputDir = path.join(downloadsRoot, spec.id);
    fs.mkdirSync(outputDir, { recursive: true });
    const pkg: PackageEntry = {
      id: spec.id,
      name: spec.id,
      outputDir,
      extractDir: path.join(extractRoot, spec.id),
      status: "queued",
      priority: spec.priority || "normal",
      itemIds: spec.items.map((entry) => entry.id),
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder.push(spec.id);
    session.packages[spec.id] = pkg;
    for (const entry of spec.items) {
      const targetPath = path.join(outputDir, `${entry.id}.rar`);
      const totalBytes = entry.totalBytes !== undefined ? entry.totalBytes : 1024 * 1024;
      const downloadedBytes = entry.downloadedBytes ?? (entry.status === "completed" ? (totalBytes || 1024) : 0);
      session.items[entry.id] = {
        id: entry.id,
        packageId: spec.id,
        url: `https://rapidgator.net/file/${spec.id}_${entry.id}/${entry.id}.rar`,
        provider: entry.provider !== undefined ? entry.provider : "realdebrid",
        status: entry.status,
        retries: 0,
        speedBps: 0,
        downloadedBytes,
        totalBytes,
        progressPercent: entry.status === "completed" ? 100 : 0,
        fileName: `${entry.id}.rar`,
        targetPath,
        resumable: true,
        attempts: 0,
        lastError: "",
        fullStatus: entry.fullStatus ?? (entry.status === "completed" ? "Fertig" : "Wartet"),
        createdAt: now,
        updatedAt: now
      };
    }
  }
  const settings = {
    ...defaultSettings(),
    token: "",
    realDebridApiTokens: serializeRealDebridApiAccounts([{ id: "rda_1", token: "tok-1" }]),
    outputDir: downloadsRoot,
    extractDir: extractRoot,
    spreadDownloadsAcrossPackages: true,
    downloadDiskReserveGb: 50,
    maxParallel: 6,
    autoProviderFallback: false,
    ...settingOverrides
  };
  const manager = new DownloadManager(settings as never, session, createStoragePaths(path.join(root, "state")));
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internal = manager as unknown as Record<string, any>;
  vi.spyOn(internal, "persistSoon").mockImplementation(() => undefined);
  vi.spyOn(internal, "persistNow").mockImplementation(() => undefined);
  vi.spyOn(internal, "emitState").mockImplementation(() => undefined);
  internal.lastDiskReserveTight = false;
  internal.downloadDiskTightUntil = 0;
  internal.downloadDiskBlockedUntil = 0;
  return { manager, internal, session, root, downloadsRoot };
}

function queuedItems(count: number): ItemSpec[] {
  return Array.from({ length: count }, (_, index) => ({ id: `part${index + 1}`, status: "queued" as const }));
}

function lockNext(internal: Record<string, any>, now: number, parkMs: number): string {
  const next = internal.findNextQueuedItem();
  const itemId = String(next?.itemId || "");
  if (itemId) {
    internal.noteRealDebridItemFairUseLock(itemId);
    internal.noteRealDebridPackageFairUseFailure(next.packageId, now);
    internal.retryAfterByItem.set(itemId, now + parkMs);
  }
  return itemId;
}

async function receiveFairUseAnswer(name = "locked"): Promise<void> {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "fair_usage_limit", error_code: 36 }), {
    status: 440,
    headers: { "Content-Type": "application/json" }
  })) as typeof fetch;
  const settings = {
    ...defaultSettings(),
    token: "",
    realDebridApiTokens: serializeRealDebridApiAccounts([{ id: "rda_1", token: "tok-1" }]),
    providerOrder: ["realdebrid"],
    autoProviderFallback: false
  };
  await expect(new DebridService(settings as never).unrestrictLink(`https://rapidgator.net/file/${name}/${name}.rar`)).rejects.toThrow(/Fair Use/);
}

function startNext(internal: Record<string, any>): { packageId: string; itemId: string } | null {
  const next = internal.findNextQueuedItem();
  if (!next) return null;
  internal.session.items[next.itemId].status = "validating";
  internal.activeTasks.set(next.itemId, { itemId: next.itemId, packageId: next.packageId, abortController: new AbortController() });
  return next;
}

function finishLocked(internal: Record<string, any>, started: { packageId: string; itemId: string }): void {
  internal.activeTasks.delete(started.itemId);
  internal.session.items[started.itemId].status = "queued";
  internal.noteRealDebridItemFairUseLock(started.itemId);
  internal.noteRealDebridPackageFairUseFailure(started.packageId, Date.now());
  internal.retryAfterByItem.set(started.itemId, Date.now() + 10 * 60_000);
}

function manyItems(prefix: string, count: number): ItemSpec[] {
  return Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index + 1}`, status: "queued" as const }));
}

describe("Real-Debrid fair use probe limit per package", () => {
  const packages = ["a", "b", "c", "d"].map((id) => ({ id, items: manyItems(id, 12) }));

  it("never checks more than three locked files of a package in one round", async () => {
    const { internal } = createTestManager(packages);
    await receiveFairUseAnswer();
    const running: Array<{ packageId: string; itemId: string }> = [];
    const checked = new Map<string, number>();
    const fill = (): void => {
      while (running.length < 6 && internal.realDebridPackageDeferUntil.size < packages.length) {
        const started = startNext(internal);
        if (!started) return;
        running.push(started);
        checked.set(started.packageId, (checked.get(started.packageId) || 0) + 1);
      }
    };
    fill();
    expect(running).toHaveLength(6);
    while (running.length > 0) {
      finishLocked(internal, running.shift()!);
      fill();
    }
    expect(Object.fromEntries(checked)).toEqual({ a: 3, b: 3, c: 3, d: 3 });
  });

  it("checks a package that was locked before with one file and only one such package at a time", () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T16:00:00.000Z") });
    try {
      const { internal } = createTestManager(packages.slice(0, 3));
      for (const packageId of ["a", "b"]) {
        for (let index = 1; index <= 3; index += 1) {
          internal.noteRealDebridItemFairUseLock(`${packageId}${index}`);
          internal.noteRealDebridPackageFairUseFailure(packageId, Date.now());
        }
      }
      vi.setSystemTime(Date.now() + 11 * 60_000);
      const started = Array.from({ length: 6 }, () => startNext(internal)!);
      const locked = started.filter((entry) => entry.packageId !== "c");
      expect(locked).toHaveLength(1);
      finishLocked(internal, locked[0]);
      const next = Array.from({ length: 2 }, () => startNext(internal)!);
      expect(next.filter((entry) => entry.packageId !== "c")).toHaveLength(1);
      expect(next.some((entry) => entry.packageId === locked[0].packageId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks new packages with one file during a wave of locks", async () => {
    const { internal } = createTestManager(packages);
    for (let index = 0; index < 5; index += 1) await receiveFairUseAnswer(`locked${index}`);
    const started = Array.from({ length: 4 }, () => startNext(internal)!);
    expect(started.map((entry) => entry.packageId).sort()).toEqual(["a", "b", "c", "d"]);
    expect(startNext(internal)).toBeNull();
    for (const entry of started) finishLocked(internal, entry);
    expect(startNext(internal)?.packageId).toBe("a");
    expect(startNext(internal)).toBeNull();
  }, 60_000);

  it("keeps checking one file at a time when every package is set aside", () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T16:00:00.000Z") });
    try {
      const { internal } = createTestManager(packages);
      for (const { id } of packages) {
        for (let index = 1; index <= 3; index += 1) internal.noteRealDebridPackageFairUseFailure(id, Date.now());
        vi.setSystemTime(Date.now() + 6_000);
      }
      const checked: string[] = [];
      for (let index = 0; index < 8; index += 1) {
        const started = startNext(internal)!;
        expect(startNext(internal)).toBeNull();
        checked.push(started.packageId);
        vi.setSystemTime(Date.now() + 6_000);
        finishLocked(internal, started);
      }
      expect(checked).toEqual(["a", "b", "c", "d", "a", "b", "c", "d"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefers a package that may be released over the ones set aside", () => {
    const { internal } = createTestManager(packages.slice(0, 2));
    for (let index = 1; index <= 3; index += 1) internal.noteRealDebridPackageFairUseFailure("a", Date.now());
    expect(Array.from({ length: 6 }, () => startNext(internal)?.packageId)).toEqual(["b", "b", "b", "b", "b", "b"]);
  });

  it("shows why the files of a locked package wait and clears it after the release", () => {
    const { internal } = createTestManager(packages.slice(0, 1));
    for (let index = 1; index <= 3; index += 1) internal.noteRealDebridPackageFairUseFailure("a", Date.now());
    expect(internal.session.items.a5.statusInfo).toEqual(expect.objectContaining({ phase: "fair_use", park: "rd_package", provider: "Real-Debrid" }));
    expect(internal.session.items.a5.fullStatus).toMatch(/Real-Debrid: Datei derzeit nicht freigegeben \(Fair Use\), neuer Versuch um \d{2}:\d{2}$/);
    internal.clearRealDebridPackageLock("a");
    expect(internal.session.items.a5.fullStatus).toBe("Wartet");
  });

  it("gives a released package all slots again", () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T16:00:00.000Z") });
    try {
      const { internal } = createTestManager([packages[0]]);
      for (let index = 1; index <= 3; index += 1) internal.noteRealDebridPackageFairUseFailure("a", Date.now());
      vi.setSystemTime(Date.now() + 11 * 60_000);
      const probe = startNext(internal)!;
      expect(startNext(internal)).toBeNull();
      internal.session.items[probe.itemId].status = "downloading";
      internal.clearRealDebridPackageLock("a");
      expect(Array.from({ length: 5 }, () => startNext(internal)?.packageId)).toEqual(["a", "a", "a", "a", "a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives all slots to one package while nothing is locked", () => {
    const { internal } = createTestManager([packages[0]]);
    const started = Array.from({ length: 6 }, () => startNext(internal)?.packageId);
    expect(started).toEqual(["a", "a", "a", "a", "a", "a"]);
  });

  it("does not count running downloads as checks", async () => {
    const { internal } = createTestManager([packages[0]]);
    await receiveFairUseAnswer();
    for (let index = 0; index < 5; index += 1) {
      const started = startNext(internal);
      expect(started?.packageId).toBe("a");
      internal.session.items[started!.itemId].status = "downloading";
    }
    expect(startNext(internal)?.packageId).toBe("a");
  });
});

describe("Real-Debrid fair use probe fairness", () => {
  it("probes every file of a package before repeating files that were already locked", () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T16:00:00.000Z") });
    try {
      const { internal } = createTestManager([{ id: "pkg", items: queuedItems(7) }]);
      const probed: string[] = [];
      for (let cycle = 0; cycle < 7; cycle += 1) {
        for (let itemId = lockNext(internal, Date.now(), 10 * 60_000); itemId; itemId = lockNext(internal, Date.now(), 10 * 60_000)) {
          probed.push(itemId);
        }
        vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
      }
      expect(probed.slice(0, 9)).toEqual(["part1", "part2", "part3", "part4", "part5", "part6", "part7", "part1", "part2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the list order while no file is locked and after the locks are reset", () => {
    const { internal } = createTestManager([{ id: "pkg", items: queuedItems(3) }]);
    expect(internal.findNextQueuedItem()?.itemId).toBe("part1");
    internal.noteRealDebridItemFairUseLock("part1");
    expect(internal.findNextQueuedItem()?.itemId).toBe("part2");
    internal.lastRealDebridParisDayKey = "2000-01-01";
    internal.checkRealDebridDailyResetRollover();
    expect(internal.findNextQueuedItem()?.itemId).toBe("part1");
  });
});
