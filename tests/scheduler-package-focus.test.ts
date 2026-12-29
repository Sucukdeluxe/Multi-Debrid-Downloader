import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager, isProviderUnrestrictFailure } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { primeRealDebridRuntimeCooldownForTests, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-sched-focus-"));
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

describe("scheduler package focus, cooldown protection, and stall recovery", () => {
  it("prioritizes already-started packages by highest completion ratio before untouched packages even without disk pressure", () => {
    const { internal } = createTestManager([
      { id: "untouchedFirst", items: [{ id: "u1", status: "queued" }, { id: "u2", status: "queued" }] },
      {
        id: "started25",
        items: [
          { id: "s25_1", status: "completed" },
          { id: "s25_2", status: "queued" },
          { id: "s25_3", status: "queued" },
          { id: "s25_4", status: "queued" }
        ]
      },
      {
        id: "started75",
        items: [
          { id: "s75_1", status: "completed" },
          { id: "s75_2", status: "completed" },
          { id: "s75_3", status: "completed" },
          { id: "s75_4", status: "queued" }
        ]
      },
      {
        id: "started90",
        items: [
          ...Array.from({ length: 9 }, (_, idx) => ({ id: `s90_${idx}`, status: "completed" as const })),
          { id: "s90_last", status: "queued" }
        ]
      }
    ]);

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "started90", itemId: "s90_last" });
    internal.activeTasks.set("s90_last", { itemId: "s90_last", packageId: "started90", abortController: new AbortController() });

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "started75", itemId: "s75_4" });
    internal.activeTasks.set("s75_4", { itemId: "s75_4", packageId: "started75", abortController: new AbortController() });

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "started25", itemId: "s25_2" });
  });

  it("recognizes packages with already hybrid-extracted items as started packages", () => {
    const { internal } = createTestManager([
      { id: "untouched", items: [{ id: "u1", status: "queued" }] },
      {
        id: "hybridStarted",
        items: [
          { id: "h1", status: "completed", fullStatus: "Entpackt - Done (12.0s)" },
          { id: "h2", status: "queued" }
        ]
      }
    ]);

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "hybridStarted", itemId: "h2" });

    internal.lastDiskReserveTight = true;
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "hybridStarted", itemId: "h2" });
  });

  it("caps open untouched packages to a tight window with spread enabled instead of fanning out across all slots", () => {
    const { internal } = createTestManager([
      { id: "pkg1", items: [{ id: "p1_1", status: "queued" }, { id: "p1_2", status: "queued" }, { id: "p1_3", status: "queued" }] },
      { id: "pkg2", items: [{ id: "p2_1", status: "queued" }, { id: "p2_2", status: "queued" }, { id: "p2_3", status: "queued" }] },
      { id: "pkg3", items: [{ id: "p3_1", status: "queued" }, { id: "p3_2", status: "queued" }] },
      { id: "pkg4", items: [{ id: "p4_1", status: "queued" }, { id: "p4_2", status: "queued" }] }
    ], { maxParallel: 6, spreadDownloadsAcrossPackages: true });

    const pickedPackages: string[] = [];
    for (let slot = 0; slot < 6; slot += 1) {
      const next = internal.findNextQueuedItem();
      expect(next).not.toBeNull();
      pickedPackages.push(next.packageId);
      internal.activeTasks.set(next.itemId, { itemId: next.itemId, packageId: next.packageId, abortController: new AbortController() });
    }

    expect(new Set(pickedPackages)).toEqual(new Set(["pkg1", "pkg2"]));
  });

  it("skips items in findNextQueuedItem when provider is in cooldown or Real-Debrid pool is blocked without sweeping queue", () => {
    const { internal, session } = createTestManager([
      { id: "pkg1", items: [{ id: "p1", status: "queued" }] },
      { id: "pkg2", items: [{ id: "p2", status: "queued" }] }
    ]);

    internal.applyProviderBusyBackoff("realdebrid", 15 * 60_000);
    expect(internal.findNextQueuedItem()).toBeNull();
    expect(session.packages.pkg1.status).toBe("queued");
    expect(session.packages.pkg2.status).toBe("queued");

    internal.providerFailures.clear();
    primeRealDebridRuntimeCooldownForTests("rda_1", 10 * 60_000, "Real-Debrid: Fair Use", "quota");
    expect(internal.findNextQueuedItem()).toBeNull();
    expect(internal.lastSchedulerBlockedWakeAt).toBeGreaterThan(Date.now());
  });

  it("does not truncate provider cooldown to 310s in processItem and recognizes real-debrid in isProviderUnrestrictFailure", async () => {
    expect(isProviderUnrestrictFailure("Real-Debrid Account-Pool fehlgeschlagen")).toBe(true);
    const { internal, session } = createTestManager([
      { id: "pkg1", items: [{ id: "p1", status: "queued" }] }
    ]);
    internal.applyProviderBusyBackoff("realdebrid", 30 * 60_000);
    const active = {
      itemId: "p1",
      packageId: "pkg1",
      abortController: new AbortController(),
      abortReason: "none",
      resumable: true,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0
    };
    internal.activeTasks.set("p1", active);

    await internal.processItem(active);

    const retryAt = internal.retryAfterByItem.get("p1") as number;
    expect(retryAt - Date.now()).toBeGreaterThan(25 * 60_000);
    expect(session.items.p1.statusInfo).toEqual(expect.objectContaining({ phase: "cooldown", park: "cooldown", provider: "Real-Debrid" }));
  });

  it("releases a damped batch of Fair-Use parked items from highest-progress started packages on Real-Debrid recovery", () => {
    const { internal, session } = createTestManager([
      {
        id: "untouched",
        items: [{ id: "u1", status: "queued", fullStatus: "Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), neuer Versuch um 14:00" }]
      },
      {
        id: "startedLow",
        items: [
          { id: "sl_1", status: "completed" },
          { id: "sl_2", status: "queued", fullStatus: "Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), neuer Versuch um 14:00" },
          { id: "sl_3", status: "queued" },
          { id: "sl_4", status: "queued" }
        ]
      },
      {
        id: "startedHigh",
        items: [
          { id: "sh_1", status: "completed" },
          { id: "sh_2", status: "completed" },
          { id: "sh_3", status: "completed" },
          { id: "sh_4", status: "queued", fullStatus: "Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), neuer Versuch um 14:00" }
        ]
      }
    ], { maxParallel: 2 });

    const future = Date.now() + 60 * 60_000;
    const parkLabel = "Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), neuer Versuch um 14:00";
    session.items.u1.fullStatus = parkLabel;
    session.items.sl_2.fullStatus = parkLabel;
    session.items.sh_4.fullStatus = parkLabel;
    internal.hadRealDebridFairUseOrCooldown = true;
    internal.retryAfterByItem.set("u1", future);
    internal.retryAfterByItem.set("sl_2", future);
    internal.retryAfterByItem.set("sh_4", future);

    const released = internal.releaseStartedPackageRealDebridParks(Date.now());
    expect(released).toBe(2);
    expect(internal.retryAfterByItem.has("sh_4")).toBe(false);
    expect(session.items.sh_4.fullStatus).toBe("Wartet");
    expect(internal.retryAfterByItem.has("sl_2")).toBe(false);
    expect(internal.retryAfterByItem.has("u1")).toBe(true);

    expect(internal.releaseStartedPackageRealDebridParks(Date.now() + 1000)).toBe(0);
  });

  it("preserves and rewinds partial file on resumable stall instead of deleting it", async () => {
    const { internal, session } = createTestManager([
      { id: "pkg1", items: [{ id: "p1", status: "downloading", downloadedBytes: 1024 * 1024, totalBytes: 4 * 1024 * 1024 }] }
    ]);
    const filePath = session.items.p1.targetPath;
    fs.writeFileSync(filePath, Buffer.alloc(1024 * 1024, 7));
    internal.claimedTargetPathByItem.set("p1", filePath);
    internal.debridService.unrestrictLink = async () => {
      throw new Error("stall_timeout");
    };
    const active = {
      itemId: "p1",
      packageId: "pkg1",
      abortController: new AbortController(),
      abortReason: "stall",
      resumable: true,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0
    };
    internal.activeTasks.set("p1", active);

    await internal.processItem(active);

    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.statSync(filePath).size).toBe(768 * 1024);
    expect(session.items.p1.downloadedBytes).toBe(768 * 1024);
    expect((internal.retryAfterByItem.get("p1") as number) - Date.now()).toBeGreaterThanOrEqual(1500);
  });

  it("preserves and rewinds partial file on resumable ECONNRESET/fetch failure instead of deleting it", async () => {
    const { internal, session } = createTestManager([
      { id: "pkg1", items: [{ id: "p1", status: "downloading", downloadedBytes: 1024 * 1024, totalBytes: 4 * 1024 * 1024 }] }
    ]);
    const filePath = session.items.p1.targetPath;
    fs.writeFileSync(filePath, Buffer.alloc(1024 * 1024, 9));
    internal.claimedTargetPathByItem.set("p1", filePath);
    internal.debridService.unrestrictLink = async () => {
      throw new Error("fetch failed: ECONNRESET");
    };
    const active = {
      itemId: "p1",
      packageId: "pkg1",
      abortController: new AbortController(),
      abortReason: "none",
      resumable: true,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0
    };
    internal.activeTasks.set("p1", active);

    await internal.processItem(active);

    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.statSync(filePath).size).toBe(768 * 1024);
    expect(session.items.p1.downloadedBytes).toBe(768 * 1024);
    expect(session.items.p1.statusInfo).toEqual(expect.objectContaining({ phase: "retry", reason: "network" }));
    expect((internal.retryAfterByItem.get("p1") as number) - Date.now()).toBeGreaterThanOrEqual(1500);
  });

  it("does not abort tasks waiting in legitimate origin backoff during runGlobalStallWatchdog", () => {
    const { internal, session } = createTestManager([
      { id: "pkg1", items: [{ id: "p1", status: "downloading" }] }
    ]);
    session.running = true;
    const now = Date.now();
    internal.lastGlobalProgressBytes = 0;
    internal.lastGlobalProgressAt = now - 120_000;
    const active = {
      itemId: "p1",
      packageId: "pkg1",
      abortController: new AbortController(),
      abortReason: "none",
      resumable: true,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0,
      waitingOnOriginBackoff: true,
      phase: "downloading",
      phaseStartedAt: now - 120_000,
      lastProgressAt: now - 120_000
    };
    internal.activeTasks.set("p1", active);

    internal.runGlobalStallWatchdog(now);

    expect(active.abortController.signal.aborted).toBe(false);
  });

  it("emits lightweight delta snapshots with only changed items and updates provider usage in-place", () => {
    const { manager, internal, session } = createTestManager([
      { id: "pkg1", items: [{ id: "p1", status: "queued" }, { id: "p2", status: "queued" }] },
      { id: "pkg2", items: [{ id: "p3", status: "queued" }] }
    ]);
    session.running = true;

    const first = manager.getSnapshotForEmit();
    expect(first.payloadKind).toBe("full");
    expect(Object.keys(first.session.items)).toHaveLength(3);

    session.items.p1.status = "downloading";
    session.items.p1.downloadedBytes = 1000;
    session.items.p1.updatedAt = Date.now() + 100;
    internal.markItemDirty("p1", "pkg1");

    const delta = manager.getSnapshotForEmit();
    expect(delta.payloadKind).toBe("delta");
    expect(Object.keys(delta.session.items)).toEqual(["p1"]);
    expect(delta.session.items.p1.downloadedBytes).toBe(1000);

    const dailyRef = internal.settings.providerDailyUsageBytes;
    internal.recordProviderDownloadedBytes("realdebrid", 4096, "rda_1", "RD 1");
    expect(internal.settings.providerDailyUsageBytes).toBe(dailyRef);
    expect(internal.settings.providerDailyUsageBytes.realdebrid).toBe(4096);
    expect(internal.settings.realDebridAccountDailyUsageBytes.rda_1).toBe(4096);
  });
});
