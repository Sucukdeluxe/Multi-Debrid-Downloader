import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { initItemLogs, shutdownItemLogs } from "../src/main/item-log";
import { initPackageLogs, shutdownPackageLogs } from "../src/main/package-log";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownPackageLogs();
  await shutdownItemLogs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const parkedStatus = "Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use), neuer Versuch um 12:30";

function setup(items: Array<{ id: string; fullStatus: string }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-rd-park-"));
  roots.push(root);
  const storagePaths = createStoragePaths(path.join(root, "state"));
  initPackageLogs(storagePaths.baseDir);
  initItemLogs(storagePaths.baseDir);
  const session = emptySession();
  const packageId = "park-package";
  const outputDir = path.join(root, "downloads", "Park");
  fs.mkdirSync(outputDir, { recursive: true });
  const now = Date.now();
  session.packageOrder = [packageId];
  session.packages[packageId] = {
    id: packageId, name: "Park", outputDir, extractDir: path.join(root, "extract", "Park"),
    status: "downloading", itemIds: items.map((item) => item.id), cancelled: false, enabled: true,
    createdAt: now, updatedAt: now
  } as never;
  for (const item of items) {
    session.items[item.id] = {
      id: item.id, packageId, url: `https://hoster.example/${item.id}.rar`, provider: null,
      status: "queued", retries: 0, speedBps: 0, downloadedBytes: 0, totalBytes: null,
      progressPercent: 0, fileName: `${item.id}.rar`, targetPath: "", resumable: true,
      attempts: 0, lastError: "", fullStatus: item.fullStatus, createdAt: now, updatedAt: now
    } as never;
  }
  const settings = {
    ...defaultSettings(),
    token: "",
    realDebridUseWebLogin: false,
    realDebridApiTokens: serializeRealDebridApiAccounts([{ id: "rda_one", token: "token-one" }]),
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extract")
  };
  const manager = new DownloadManager(settings, session, storagePaths);
  for (const item of items) {
    session.items[item.id].status = "queued";
    session.items[item.id].fullStatus = item.fullStatus;
  }
  return { manager, session, settings, internals: manager as unknown as Record<string, any> };
}

describe("files parked by the Real-Debrid fair-use limit", () => {
  it("wait until Real-Debrid is asked again instead of retrying every five minutes", async () => {
    const { session, internals } = setup([{ id: "file", fullStatus: "Wartet" }]);
    session.items.file.status = "downloading";
    internals.debridService.unrestrictLink = async () => {
      throw new Error("real_debrid_cooldown:1500000:Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use)");
    };
    const active = { itemId: "file", packageId: "park-package", abortController: new AbortController(), abortReason: "none", resumable: true, nonResumableCounted: false, blockedOnDiskWrite: false, blockedOnDiskSince: 0 };
    internals.activeTasks.set("file", active);

    await internals.processItem(active);

    expect(session.items.file.status).toBe("queued");
    expect(session.items.file.fullStatus).toContain("Tageslimit aller Accounts erreicht (Fair Use), neuer Versuch um");
    const retryAt = internals.retryAfterByItem.get("file") as number;
    expect(retryAt - Date.now()).toBeGreaterThan(24 * 60_000);
  });

  it("are released at once when the Real-Debrid accounts change", () => {
    const { manager, session, settings, internals } = setup([
      { id: "parked", fullStatus: parkedStatus },
      { id: "locked", fullStatus: "Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), neuer Versuch um 12:30" },
      { id: "network", fullStatus: "Netzwerk-Retry in 60s" }
    ]);
    session.running = true;
    internals.retryAfterByItem.set("parked", Date.now() + 25 * 60_000);
    internals.retryAfterByItem.set("locked", Date.now() + 25 * 60_000);
    internals.retryAfterByItem.set("network", Date.now() + 60_000);
    const scheduler = vi.spyOn(internals, "ensureScheduler").mockResolvedValue(undefined);
    vi.spyOn(internals, "cleanupExistingExtractedArchives").mockResolvedValue(0);

    manager.setSettings({
      ...settings,
      realDebridApiTokens: serializeRealDebridApiAccounts([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }])
    });

    expect(internals.retryAfterByItem.has("parked")).toBe(false);
    expect(session.items.parked.fullStatus).toBe("Wartet");
    expect(internals.retryAfterByItem.has("locked")).toBe(false);
    expect(internals.retryAfterByItem.has("network")).toBe(true);
    expect(session.items.network.fullStatus).toBe("Netzwerk-Retry in 60s");
    expect(scheduler).toHaveBeenCalled();
  });

  it("park only the file that Real-Debrid keeps locked", async () => {
    const { session, internals } = setup([{ id: "file", fullStatus: "Wartet" }]);
    session.items.file.status = "downloading";
    internals.debridService.unrestrictLink = async () => {
      throw new Error("Unrestrict fehlgeschlagen: Real-Debrid: Error: real_debrid_file_cooldown:1800000:Real-Debrid: Datei derzeit nicht freigegeben (Fair Use)");
    };
    const active = { itemId: "file", packageId: "park-package", abortController: new AbortController(), abortReason: "none", resumable: true, nonResumableCounted: false, blockedOnDiskWrite: false, blockedOnDiskSince: 0 };
    internals.activeTasks.set("file", active);

    await internals.processItem(active);

    expect(session.items.file.status).toBe("queued");
    expect(session.items.file.fullStatus).toContain("Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), neuer Versuch um");
    expect((internals.retryAfterByItem.get("file") as number) - Date.now()).toBeGreaterThan(25 * 60_000);
    expect(internals.getProviderCooldownRemaining("realdebrid")).toBe(0);
  });

  it("do not count as provider failures however many files stay locked", async () => {
    const ids = Array.from({ length: 25 }, (_, index) => `file${index}`);
    const { session, internals } = setup(ids.map((id) => ({ id, fullStatus: "Wartet" })));
    internals.debridService.unrestrictLink = async () => {
      throw new Error("Unrestrict fehlgeschlagen: Real-Debrid: Error: real_debrid_file_cooldown:600000:Real-Debrid: Datei derzeit nicht freigegeben (Fair Use)");
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const id of ids) {
        vi.setSystemTime(Date.now() + 3000);
        session.items[id].status = "downloading";
        const active = { itemId: id, packageId: "park-package", abortController: new AbortController(), abortReason: "none", resumable: true, nonResumableCounted: false, blockedOnDiskWrite: false, blockedOnDiskSince: 0 };
        internals.activeTasks.set(id, active);
        await internals.processItem(active);
        internals.activeTasks.delete(id);
      }
    } finally {
      vi.useRealTimers();
    }

    for (const id of ids) {
      expect(session.items[id].statusInfo).toEqual(expect.objectContaining({ phase: "fair_use", park: "rd_file", provider: "Real-Debrid" }));
    }
    expect(internals.getProviderCooldownRemaining("realdebrid")).toBe(0);
    expect(internals.providerFailures.get("realdebrid")?.count ?? 0).toBe(0);
  });

  it("are released at once when another provider is added", () => {
    const { manager, session, settings, internals } = setup([{ id: "parked", fullStatus: parkedStatus }]);
    session.running = true;
    internals.retryAfterByItem.set("parked", Date.now() + 25 * 60_000);
    vi.spyOn(internals, "ensureScheduler").mockResolvedValue(undefined);
    vi.spyOn(internals, "cleanupExistingExtractedArchives").mockResolvedValue(0);

    manager.setSettings({ ...settings, allDebridToken: "alldebrid-token" });

    expect(internals.retryAfterByItem.has("parked")).toBe(false);
    expect(session.items.parked.fullStatus).toBe("Wartet");
  });

  it("stay parked when unrelated settings change", () => {
    const { manager, session, settings, internals } = setup([{ id: "parked", fullStatus: parkedStatus }]);
    session.running = true;
    internals.retryAfterByItem.set("parked", Date.now() + 25 * 60_000);
    vi.spyOn(internals, "ensureScheduler").mockResolvedValue(undefined);
    vi.spyOn(internals, "cleanupExistingExtractedArchives").mockResolvedValue(0);

    manager.setSettings({ ...settings, maxParallel: settings.maxParallel + 1 });

    expect(internals.retryAfterByItem.has("parked")).toBe(true);
    expect(session.items.parked.fullStatus).toBe(parkedStatus);
  });
});
