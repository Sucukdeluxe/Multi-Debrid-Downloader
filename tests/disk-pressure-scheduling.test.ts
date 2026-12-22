import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { DiskCapacityError, DiskReservationCoordinator } from "../src/main/disk-space";
import { logger } from "../src/main/logger";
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

  describe("release after a capacity error", () => {
    const gib = 1024 ** 3;
    const volumeKey = path.parse(os.tmpdir()).root.toLowerCase();
    const freeSpace = (gigabytes: number) => ({ bavail: gigabytes * 1024, bsize: 1024 * 1024 }) as unknown as fs.StatsFs;

    function setupBacklogAfterCapacityError() {
      const context = setup([
        { id: "pkgStarted", items: [{ id: "s1", status: "queued" }] },
        { id: "pkgNew", items: [{ id: "n1", status: "queued" }] }
      ]);
      const { internal, session } = context;
      internal.session.running = true;
      vi.spyOn(internal, "isPostProcessBackpressureActive").mockReturnValue(true);
      vi.spyOn(internal, "queueRetry").mockImplementation(() => undefined);
      const error = new DiskCapacityError({
        phase: "download",
        ownerId: "s1",
        volumeKey,
        requiredBytes: 1024,
        availableBytes: 0,
        deficitBytes: 1024,
        safetyBytes: 50 * gib,
        retryAt: Date.now() + 10_000
      });
      const block = () => internal.registerDownloadDiskCapacityBlock(error, session.items.s1, session.packages.pkgStarted, {});
      const probe = async () => {
        internal.lastDiskReserveProbeAt = 0;
        internal.probeDownloadDiskHeadroom();
        await vi.waitFor(() => expect(internal.diskReserveProbeInFlight).toBe(false));
      };
      block();
      return { ...context, block, probe };
    }

    it("starts new packages as soon as enough space is free again", async () => {
      const { internal, probe } = setupBacklogAfterCapacityError();
      expect(internal.findNextQueuedItem()).toBeNull();
      vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(97));
      await probe();
      expect(internal.findNextQueuedItem()).not.toBeNull();
    });

    it("also releases the hold when the configured reserve is zero", async () => {
      const { internal, probe } = setupBacklogAfterCapacityError();
      internal.settings.downloadDiskReserveGb = 0;
      vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(97));
      await probe();
      expect(internal.findNextQueuedItem()).not.toBeNull();
    });

    it("never reports tight space without a configured reserve", async () => {
      const { internal, probe } = setupBacklogAfterCapacityError();
      internal.settings.downloadDiskReserveGb = 0;
      vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(10));
      await probe();
      expect(internal.lastDiskReserveTight).toBe(false);
      expect(internal.findNextQueuedItem()).toBeNull();
    });

    it("keeps holding new packages while space is still tight", async () => {
      const { internal, probe } = setupBacklogAfterCapacityError();
      vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(70));
      await probe();
      expect(internal.findNextQueuedItem()).toBeNull();
    });

    it("counts space already reserved by running work", async () => {
      const { internal, probe } = setupBacklogAfterCapacityError();
      vi.spyOn(internal.diskReservations, "getReservedBytesByVolume").mockReturnValue(new Map([[volumeKey, 30 * gib]]));
      vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(97));
      await probe();
      expect(internal.findNextQueuedItem()).toBeNull();
    });

    it("does not let an older measurement lift a newer capacity error", async () => {
      const { internal, block } = setupBacklogAfterCapacityError();
      let answer: (value: fs.StatsFs) => void = () => undefined;
      vi.spyOn(fs.promises, "statfs").mockReturnValue(new Promise<fs.StatsFs>((resolve) => { answer = resolve; }));
      internal.lastDiskReserveProbeAt = 0;
      internal.probeDownloadDiskHeadroom();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
      block();
      answer(freeSpace(97));
      await vi.waitFor(() => expect(internal.diskReserveProbeInFlight).toBe(false));
      expect(internal.findNextQueuedItem()).toBeNull();
    });
  });
});

describe("disk space accounting of running downloads", () => {
  it("stops reserving bytes a running download has already written", async () => {
    const gb = 1024 ** 3;
    const { internal, session } = setup([
      { id: "pkgA", items: [{ id: "a1", status: "downloading" }, { id: "a2", status: "queued" }] }
    ]);
    let freeBytes = 52 * gb;
    const coordinator = new DiskReservationCoordinator({
      statVolume: async (targetPath) => ({ path: targetPath, volumeKey: "c:\\", freeBytes, totalBytes: 480 * gb })
    });
    internal.diskReservations = coordinator;
    const item = internal.session.items.a1;
    item.status = "downloading";
    item.totalBytes = gb;
    item.downloadedBytes = 0;
    internal.activeTasks.set("a1", { itemId: "a1", packageId: "pkgA", abortController: new AbortController() });
    internal.diskLeasesByOwner.set("a1", await coordinator.reserve({
      phase: "download",
      ownerId: "a1",
      targetPath: "C:\\x",
      requiredBytes: gb,
      headroomBytes: 50 * gb
    }));

    item.downloadedBytes = Math.floor(gb * 0.9);
    freeBytes -= item.downloadedBytes;
    await internal.refreshDownloadDiskLeases();

    expect(coordinator.getReservedBytesByVolume().get("c:\\")).toBe(gb - item.downloadedBytes);
    await expect(coordinator.reserve({
      phase: "download",
      ownerId: "a2",
      targetPath: "C:\\x",
      requiredBytes: gb,
      headroomBytes: 50 * gb
    })).resolves.toBeTruthy();
    internal.activeTasks.clear();
  });

  it("keeps the reservation when a restarted download no longer fits", async () => {
    const gb = 1024 ** 3;
    const { internal } = setup([{ id: "pkgA", items: [{ id: "a1", status: "downloading" }] }]);
    let freeBytes = 60 * gb;
    const coordinator = new DiskReservationCoordinator({
      statVolume: async (targetPath) => ({ path: targetPath, volumeKey: "c:\\", freeBytes, totalBytes: 480 * gb })
    });
    internal.diskReservations = coordinator;
    const item = internal.session.items.a1;
    item.status = "downloading";
    item.totalBytes = gb;
    item.downloadedBytes = Math.floor(gb / 2);
    internal.activeTasks.set("a1", { itemId: "a1", packageId: "pkgA", abortController: new AbortController() });
    internal.diskLeasesByOwner.set("a1", await coordinator.reserve({
      phase: "download",
      ownerId: "a1",
      targetPath: "C:\\x",
      requiredBytes: gb,
      headroomBytes: 50 * gb
    }));
    await internal.refreshDownloadDiskLeases();
    freeBytes = 10 * gb;
    item.downloadedBytes = 0;

    await expect(internal.refreshDownloadDiskLeases()).resolves.toBeUndefined();
    expect(coordinator.getReservedBytesByVolume().get("c:\\")).toBe(gb - Math.floor(gb / 2));
    internal.activeTasks.clear();
  });

  it("writes one log line when downloads start waiting for disk space and one when they continue", () => {
    const { internal, session } = setup([{ id: "pkgA", items: [{ id: "a1", status: "queued" }] }]);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    vi.spyOn(internal, "queueRetry").mockImplementation(() => undefined);
    const error = new DiskCapacityError({
      phase: "download",
      ownerId: "a1",
      volumeKey: "c:\\",
      requiredBytes: 1024 ** 3,
      availableBytes: 0,
      deficitBytes: 1024 ** 3,
      safetyBytes: 50 * 1024 ** 3,
      retryAt: Date.now() + 30_000
    });
    const active = { itemId: "a1", packageId: "pkgA", abortController: new AbortController() };

    internal.registerDownloadDiskCapacityBlock(error, session.items.a1, session.packages.pkgA, active);
    internal.registerDownloadDiskCapacityBlock(error, session.items.a1, session.packages.pkgA, active);
    const waiting = warn.mock.calls.filter(([message]) => String(message).startsWith("Festplatte knapp"));
    expect(waiting).toHaveLength(1);
    expect(String(waiting[0][0])).toContain("Reserve 50.0 GB");

    internal.noteDownloadDiskAdmitted();
    internal.noteDownloadDiskAdmitted();
    expect(info.mock.calls.filter(([message]) => String(message).includes("Wartezeit auf Speicherplatz"))).toHaveLength(1);
  });

  it("shrinks the reservation while the scheduler runs a real download", async () => {
    const chunk = Buffer.alloc(1024 * 1024, 7);
    const chunks = 8;
    const totalBytes = chunk.length * chunks;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": String(totalBytes), "Accept-Ranges": "bytes" });
      let sent = 0;
      const timer = setInterval(() => {
        res.write(chunk);
        sent += 1;
        if (sent === chunks) {
          clearInterval(timer);
          res.end();
        }
      }, 700);
      res.on("close", () => clearInterval(timer));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const directUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/file.rar`;
    const originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://127.0.0.1:")) {
        return originalFetch(input, init);
      }
      if (url.includes("/unrestrict/link")) {
        return new Response(JSON.stringify({ download: directUrl, filename: "a1.rar", filesize: totalBytes }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response("not found", { status: 404 });
    });
    const { manager, internal } = setup([{ id: "pkgA", items: [{ id: "a1", status: "queued" }] }]);
    internal.settings.autoExtract = false;
    internal.settings.downloadDiskReserveGb = 1;
    internal.session.items.a1.totalBytes = totalBytes;
    const samples: Array<{ reserved: number; written: number }> = [];
    const sampler = setInterval(() => {
      const item = internal.session.items.a1;
      const lease = internal.diskLeasesByOwner.get("a1");
      if (item?.status === "downloading" && lease) {
        samples.push({ reserved: lease.reservedBytes, written: item.downloadedBytes });
      }
    }, 50);
    try {
      await manager.start();
      await vi.waitFor(() => expect(internal.session.items.a1?.status ?? "completed").toBe("completed"), { timeout: 20_000, interval: 50 });
    } finally {
      clearInterval(sampler);
      server.close();
    }

    expect(samples[0].reserved).toBe(totalBytes);
    expect(samples.at(-1)!.reserved).toBeLessThanOrEqual(totalBytes / 2);
    expect(samples.every((sample) => sample.reserved + sample.written >= totalBytes)).toBe(true);
    expect([...internal.diskReservations.getReservedBytesByVolume().values()].reduce((sum: number, value) => sum + Number(value), 0)).toBe(0);
  }, 30_000);

  it("never lets parallel downloads eat into the configured reserve", async () => {
    const chunk = Buffer.alloc(512 * 1024, 7);
    const chunks = 8;
    const fileBytes = chunk.length * chunks;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": String(fileBytes), "Accept-Ranges": "bytes" });
      let sent = 0;
      const timer = setInterval(() => {
        res.write(chunk);
        sent += 1;
        if (sent === chunks) {
          clearInterval(timer);
          res.end();
        }
      }, 400);
      res.on("close", () => clearInterval(timer));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://127.0.0.1:")) {
        return originalFetch(input, init);
      }
      if (url.includes("/unrestrict/link")) {
        const id = /(p\d+)/.exec(decodeURIComponent(String(init?.body ?? "")))?.[1] ?? "p0";
        return new Response(JSON.stringify({ download: `${base}/${id}.rar`, filename: `${id}.rar`, filesize: fileBytes }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response("not found", { status: 404 });
    });
    const ids = Array.from({ length: 12 }, (_, index) => `p${index}`);
    const { manager, internal } = setup([{ id: "pkgA", items: ids.map((id) => ({ id, status: "queued" as const })) }]);
    internal.settings.autoExtract = false;
    internal.settings.downloadDiskReserveGb = 1;
    const reserve = 1024 ** 3;
    const outputDir = internal.session.packages.pkgA.outputDir;
    let capacity = reserve + fileBytes * 4;
    const freeBytes = () => {
      let used = 0;
      for (const name of fs.readdirSync(outputDir)) {
        used += fs.statSync(path.join(outputDir, name)).size;
      }
      return capacity - used;
    };
    internal.diskReservations = new DiskReservationCoordinator({
      statVolume: async (targetPath) => ({ path: targetPath, volumeKey: "c:\\", freeBytes: freeBytes(), totalBytes: 480 * 1024 ** 3 })
    });
    for (const id of ids) {
      internal.session.items[id].totalBytes = fileBytes;
    }
    let lowest = Number.POSITIVE_INFINITY;
    let mostActive = 0;
    const sampler = setInterval(() => {
      lowest = Math.min(lowest, freeBytes());
      mostActive = Math.max(mostActive, ids.filter((id) => internal.session.items[id]?.status === "downloading").length);
    }, 25);
    const completed = () => ids.filter((id) => internal.session.items[id]?.status === "completed").length;
    try {
      await manager.start();
      await vi.waitFor(() => expect(completed()).toBe(4), { timeout: 20_000, interval: 50 });
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(completed()).toBe(4);
      expect(lowest).toBeGreaterThanOrEqual(reserve);
      capacity = reserve + fileBytes * 12;
      await vi.waitFor(() => expect(completed()).toBe(12), { timeout: 40_000, interval: 50 });
    } finally {
      clearInterval(sampler);
      server.close();
    }

    expect(lowest).toBeGreaterThanOrEqual(reserve);
    expect(mostActive).toBeGreaterThanOrEqual(4);
  }, 80_000);
});
