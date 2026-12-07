import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { DiskCapacityError } from "../src/main/disk-space";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function setup(packageSpecs: Array<{ id: string; items: Array<{ id: string; status: DownloadItem["status"]; fullStatus?: string; downloadedBytes?: number }> }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-disk-sched-"));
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
      if (entry.status === "completed") {
        fs.writeFileSync(targetPath, Buffer.alloc(1024, 1));
      }
      session.items[entry.id] = {
        id: entry.id,
        packageId: spec.id,
        url: `https://example.invalid/${spec.id}/${entry.id}`,
        provider: "realdebrid",
        status: entry.status,
        retries: 0,
        speedBps: 0,
        downloadedBytes: entry.downloadedBytes ?? (entry.status === "completed" ? 1024 : 0),
        totalBytes: 1024,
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
  const manager = new DownloadManager(
    {
      ...defaultSettings(),
      token: "rd-token",
      outputDir: downloadsRoot,
      extractDir: extractRoot,
      spreadDownloadsAcrossPackages: true,
      downloadDiskReserveGb: 50,
      maxParallel: 6
    },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internal = manager as any;
  vi.spyOn(internal, "persistSoon").mockImplementation(() => undefined);
  vi.spyOn(internal, "persistNow").mockImplementation(() => undefined);
  vi.spyOn(internal, "emitState").mockImplementation(() => undefined);
  return { manager, internal, session };
}

describe("disk pressure download scheduling", () => {
  it("blocks starting further packages globally during DiskCapacityError cooldown and unblocks when space frees up", async () => {
    const { internal, session } = setup([
      { id: "pkgA", items: [{ id: "a1", status: "queued" }, { id: "a2", status: "queued" }] },
      { id: "pkgB", items: [{ id: "b1", status: "queued" }] },
      { id: "pkgC", items: [{ id: "c1", status: "queued" }] }
    ]);
    internal.session.running = true;
    const retryAt = Date.now() + 30_000;
    internal.diskReservations.reserve = vi.fn(async () => {
      throw new DiskCapacityError({
        phase: "download",
        ownerId: "a1",
        volumeKey: "c:\\",
        requiredBytes: 1024,
        availableBytes: 0,
        deficitBytes: 1024,
        safetyBytes: 50 * 1024 ** 3,
        retryAt
      });
    });

    const active = {
      itemId: "a1",
      packageId: "pkgA",
      abortController: new AbortController(),
      phase: "validating",
      phaseStartedAt: Date.now(),
      phaseDeadlineAt: 0,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0
    };
    await internal.processItem(active);

    expect(session.items.a1.fullStatus).toBe("Warte auf Festplatte");
    expect(internal.findNextQueuedItem()).toBeNull();
    expect(session.items.b1.fullStatus).toBe("Wartet");
    expect(session.items.c1.fullStatus).toBe("Wartet");

    internal.retryDiskWaitingPackages(Date.now(), true);
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgA", itemId: "a2" });
  });

  it("finishes already-started packages with unextracted parts on disk first under tight disk pressure instead of opening untouched packages", () => {
    const { internal } = setup([
      { id: "pkgUntouched1", items: [{ id: "u1", status: "queued" }] },
      { id: "pkgStarted", items: [{ id: "s1", status: "completed", fullStatus: "Fertig" }, { id: "s2", status: "queued" }, { id: "s3", status: "queued" }] },
      { id: "pkgUntouched2", items: [{ id: "u2", status: "queued" }] }
    ]);
    internal.lastDiskReserveTight = true;

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgStarted", itemId: "s2" });

    internal.activeTasks.set("s2", { itemId: "s2", packageId: "pkgStarted", abortController: new AbortController() });
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgStarted", itemId: "s3" });

    internal.activeTasks.set("s3", { itemId: "s3", packageId: "pkgStarted", abortController: new AbortController() });
    expect(internal.findNextQueuedItem()).toBeNull();
  });

  it("limits concurrent untouched packages to one at a time under tight disk pressure when no package has disk work yet", () => {
    const { internal } = setup([
      { id: "pkgA", items: [{ id: "a1", status: "queued" }, { id: "a2", status: "queued" }] },
      { id: "pkgB", items: [{ id: "b1", status: "queued" }, { id: "b2", status: "queued" }] }
    ]);
    internal.lastDiskReserveTight = true;

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgA", itemId: "a1" });
    internal.activeTasks.set("a1", { itemId: "a1", packageId: "pkgA", abortController: new AbortController() });
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgA", itemId: "a2" });
    internal.activeTasks.set("a2", { itemId: "a2", packageId: "pkgA", abortController: new AbortController() });
    expect(internal.findNextQueuedItem()).toBeNull();
  });

  it("keeps normal package spreading when disk headroom is not tight", () => {
    const { internal } = setup([
      { id: "pkgA", items: [{ id: "a1", status: "queued" }, { id: "a2", status: "queued" }] },
      { id: "pkgB", items: [{ id: "b1", status: "queued" }] }
    ]);
    internal.lastDiskReserveTight = false;
    internal.downloadDiskTightUntil = 0;
    internal.downloadDiskBlockedUntil = 0;

    internal.activeTasks.set("a1", { itemId: "a1", packageId: "pkgA", abortController: new AbortController() });
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgB", itemId: "b1" });
  });

  it("does not stall the queue when a failed extraction package waits for cleanup under disk pressure", () => {
    const { internal, session } = setup([
      { id: "pkgFailedCrc", items: [{ id: "f1", status: "completed", fullStatus: "Entpack-Fehler [f1.rar]: Checksum/CRC-Fehler im Archiv" }] },
      { id: "pkgNext", items: [{ id: "n1", status: "queued" }] }
    ]);
    session.packages.pkgFailedCrc.status = "failed";
    internal.lastDiskReserveTight = true;

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgNext", itemId: "n1" });
  });

  it("falls back to next runnable package when a started package has all queued items delayed and no active work", () => {
    const { internal } = setup([
      { id: "pkgParked", items: [{ id: "p1", status: "completed", fullStatus: "Fertig" }, { id: "p2", status: "queued" }] },
      { id: "pkgOther", items: [{ id: "o1", status: "queued" }] }
    ]);
    internal.lastDiskReserveTight = true;
    internal.retryAfterByItem.set("p2", Date.now() + 60_000);

    expect(internal.findNextQueuedItem()).toEqual({ packageId: "pkgOther", itemId: "o1" });
  });
});
