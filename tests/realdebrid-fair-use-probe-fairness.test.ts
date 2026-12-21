import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  resetRealDebridRuntimeStateForTests();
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
    internal.noteRealDebridPackageFairUseFailure(next.packageId, now, true);
    internal.retryAfterByItem.set(itemId, now + parkMs);
  }
  return itemId;
}

describe("Real-Debrid fair use probe fairness", () => {
  it("probes every file of a package before repeating files that were already locked", () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T16:00:00.000Z") });
    try {
      const { internal } = createTestManager([{ id: "pkg", items: queuedItems(7) }]);
      const probed: string[] = [];
      for (let cycle = 0; cycle < 3; cycle += 1) {
        for (let index = 0; index < 3; index += 1) {
          probed.push(lockNext(internal, Date.now(), 10 * 60_000));
        }
        vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
      }
      expect(probed).toEqual(["part1", "part2", "part3", "part4", "part5", "part6", "part7", "part1", "part2"]);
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
