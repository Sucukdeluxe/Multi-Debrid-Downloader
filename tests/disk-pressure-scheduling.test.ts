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
import * as extractor from "../src/main/extractor";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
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

    expect(session.items.a1.statusInfo).toEqual(expect.objectContaining({ phase: "waiting_disk_space" }));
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
      }, 700);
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
    let capacity = reserve + fileBytes * 4;
    const freeBytes = () => capacity - ids.reduce((sum, id) => sum + (internal.session.items[id]?.downloadedBytes || 0), 0);
    internal.diskReservations = new DiskReservationCoordinator({
      retryDelayMs: 1000,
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

describe("proactive extraction headroom and chunked batch coordination", () => {
  const gib = 1024 ** 3;
  const volumeKey = path.parse(os.tmpdir()).root.toLowerCase();
  const freeSpace = (gigabytes: number) => ({
    bavail: gigabytes * 1024,
    bsize: 1024 * 1024,
    blocks: 480 * 1024
  }) as unknown as fs.StatsFs;

  function setupSeasonBacklog(options?: { hybridExtract?: boolean; cleanupMode?: "delete" | "trash" | "none"; allDone?: boolean }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-extract-headroom-"));
    roots.push(root);
    const downloadsRoot = path.join(root, "downloads");
    const extractRoot = path.join(downloadsRoot, "_entpackt");
    const mkvDir = path.join(downloadsRoot, "_mkv");
    const outputDir = path.join(downloadsRoot, "ChicagoFire");
    const extractDir = path.join(extractRoot, "ChicagoFire");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });
    fs.mkdirSync(mkvDir, { recursive: true });

    const session = emptySession();
    const now = Date.now();
    const pkgId = "pkgCF";
    const partSize = 30 * gib;
    const files: Record<string, string> = {};
    const makeItem = (
      id: string,
      fileName: string,
      status: DownloadItem["status"],
      totalBytes: number | null,
      downloadedBytes: number,
      fullStatus: string
    ): DownloadItem => {
      const targetPath = path.join(outputDir, fileName);
      if (status === "completed") {
        fs.writeFileSync(targetPath, Buffer.alloc(1024, 1));
        files[id] = targetPath;
      }
      return {
        id,
        packageId: pkgId,
        url: `https://ddownload.com/abc/${fileName}`,
        provider: "ddownload",
        status,
        retries: 0,
        speedBps: 0,
        downloadedBytes,
        totalBytes,
        progressPercent: status === "completed" ? 100 : 0,
        fileName,
        targetPath: status === "completed" ? targetPath : "",
        resumable: true,
        attempts: status === "completed" ? 1 : 0,
        lastError: "",
        fullStatus,
        createdAt: now,
        updatedAt: now
      };
    };

    const manager = new DownloadManager(
      {
        ...defaultSettings(),
        token: "rd-token",
        outputDir: downloadsRoot,
        extractDir: extractRoot,
        mkvLibraryDir: mkvDir,
        autoExtract: true,
        hybridExtract: options?.hybridExtract ?? true,
        cleanupMode: options?.cleanupMode ?? "delete",
        collectMkvToLibrary: true,
        keepGermanAudioOnly: false,
        autoRename4sf4sj: false,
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

    const items: DownloadItem[] = [
      makeItem("s04p1", "108BD-CFS04.part01.rar", "completed", partSize, partSize, "Warte auf Speicherplatz"),
      makeItem("s04p2", "108BD-CFS04.part02.rar", "completed", partSize, partSize, "Warte auf Speicherplatz")
    ];
    if (!options?.allDone) {
      items.push(
        makeItem("s07p1", "108BD-CFS07.part01.rar", "queued", null, 0, "Wartet"),
        makeItem("s07p2", "108BD-CFS07.part02.rar", "queued", 2 * gib, 0, "Wartet")
      );
    }

    session.packageOrder = [pkgId];
    session.packages[pkgId] = {
      id: pkgId,
      name: "ChicagoFire",
      outputDir,
      extractDir,
      status: "queued",
      itemIds: items.map((item) => item.id),
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    for (const item of items) {
      session.items[item.id] = item;
    }

    const internal = manager as any;
    vi.spyOn(internal, "persistSoon").mockImplementation(() => undefined);
    vi.spyOn(internal, "persistNow").mockImplementation(() => undefined);
    vi.spyOn(internal, "emitState").mockImplementation(() => undefined);
    return { manager, internal, session, pkgId, outputDir, extractDir, mkvDir, files };
  }

  it("blocks CFS07 downloads immediately after restart at 58 GB and 70 GB free while 60 GB CFS04 waits for extraction, and resumes once CFS04 is extracted and deleted", async () => {
    const { internal, session, pkgId, files } = setupSeasonBacklog();
    internal.session.running = true;

    const expectedExtractionFloor = 64 * gib;
    expect(internal.getExtractionDiskFloorBytes(session.packages[pkgId].outputDir)).toBe(expectedExtractionFloor);
    expect(internal.getEffectiveDownloadDiskHeadroomBytes(session.packages[pkgId].outputDir)).toBe(50 * gib + expectedExtractionFloor);

    let freeBytes = 58 * gib;
    internal.diskReservations = new DiskReservationCoordinator({
      retryDelayMs: 10_000,
      statVolume: async (targetPath) => ({
        path: targetPath,
        volumeKey,
        freeBytes,
        totalBytes: 480 * gib
      })
    });
    const unrestrictSpy = vi.spyOn(internal.debridService, "unrestrictLink");

    const activeUnknownSize = {
      itemId: "s07p1",
      packageId: pkgId,
      abortController: new AbortController(),
      abortReason: "",
      phase: "validating",
      phaseStartedAt: Date.now(),
      phaseDeadlineAt: 0,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0,
      unrestrictRetries: 0
    };
    await internal.processItem(activeUnknownSize);

    expect(unrestrictSpy).not.toHaveBeenCalled();
    expect(session.items.s07p1.statusInfo).toEqual(expect.objectContaining({ phase: "waiting_disk_space" }));
    expect(internal.findNextQueuedItem()).toBeNull();

    freeBytes = 70 * gib;
    vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(70));
    internal.lastDiskReserveProbeAt = 0;
    internal.probeDownloadDiskHeadroom();
    await vi.waitFor(() => expect(internal.diskReserveProbeInFlight).toBe(false));
    expect(internal.findNextQueuedItem()).toBeNull();

    session.items.s04p1.fullStatus = "Entpackt - Done (120.0s)";
    session.items.s04p2.fullStatus = "Entpackt - Done (120.0s)";
    freeBytes = 118 * gib;
    vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(118));
    await internal.syncCleanupExtractedOuterArchive(pkgId, session.packages[pkgId], files.s04p1);
    await vi.waitFor(() => expect(internal.diskReserveProbeInFlight).toBe(false));

    expect(fs.existsSync(files.s04p1)).toBe(false);
    expect(fs.existsSync(files.s04p2)).toBe(false);
    expect(internal.getExtractionDiskFloorBytes(session.packages[pkgId].outputDir)).toBe(0);
    expect(internal.getEffectiveDownloadDiskHeadroomBytes(session.packages[pkgId].outputDir)).toBe(50 * gib);
    expect(internal.findNextQueuedItem()).toEqual({ packageId: pkgId, itemId: "s07p2" });
  });

  it("allows downloads at full speed when free space is comfortably above reserve plus extraction need", async () => {
    const { internal, session, pkgId } = setupSeasonBacklog();
    internal.session.running = true;

    let freeBytes = 180 * gib;
    internal.diskReservations = new DiskReservationCoordinator({
      retryDelayMs: 10_000,
      statVolume: async (targetPath) => ({
        path: targetPath,
        volumeKey,
        freeBytes,
        totalBytes: 480 * gib
      })
    });
    const unrestrictSpy = vi.spyOn(internal.debridService, "unrestrictLink").mockRejectedValue(new Error("aborted:test"));

    const active = {
      itemId: "s07p2",
      packageId: pkgId,
      abortController: new AbortController(),
      abortReason: "test",
      phase: "validating",
      phaseStartedAt: Date.now(),
      phaseDeadlineAt: 0,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0,
      unrestrictRetries: 0
    };
    await internal.processItem(active);

    expect(unrestrictSpy).toHaveBeenCalledTimes(1);
    expect(internal.downloadDiskBlockedUntil).toBe(0);
  });

  it("keeps extraction headroom active during hybrid extraction even above 64 GB and transitions to remaining ready archive floor after first archive finishes", async () => {
    const { internal, session, pkgId, outputDir, files } = setupSeasonBacklog();
    const s03PartSize = 32 * gib;
    const s03p1Path = path.join(outputDir, "108BD-CFS03.part01.rar");
    const s03p2Path = path.join(outputDir, "108BD-CFS03.part02.rar");
    fs.writeFileSync(s03p1Path, Buffer.alloc(1024, 2));
    fs.writeFileSync(s03p2Path, Buffer.alloc(1024, 2));
    const now = Date.now();
    for (const [id, name, targetPath] of [
      ["s03p1", "108BD-CFS03.part01.rar", s03p1Path],
      ["s03p2", "108BD-CFS03.part02.rar", s03p2Path]
    ] as const) {
      session.packages[pkgId].itemIds.push(id);
      session.items[id] = {
        id,
        packageId: pkgId,
        url: `https://ddownload.com/abc/${name}`,
        provider: "ddownload",
        status: "completed",
        retries: 0,
        speedBps: 0,
        downloadedBytes: s03PartSize,
        totalBytes: s03PartSize,
        progressPercent: 100,
        fileName: name,
        targetPath,
        resumable: true,
        attempts: 1,
        lastError: "",
        fullStatus: "Entpacken - Ausstehend",
        createdAt: now,
        updatedAt: now
      };
    }

    vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(70));
    internal.waitForCompletedArchiveFilesToSettle = async () => {};
    internal.computeMinOuterArchiveRequiredBytes = async () => 64 * gib;
    let floorDuringExtract = 0;
    let headroomDuringExtract = 0;
    vi.spyOn(extractor, "extractPackageArchives").mockImplementation(async (options) => {
      floorDuringExtract = internal.extractionDiskNeededBytesByPackage.get(pkgId) || 0;
      headroomDuringExtract = internal.getEffectiveDownloadDiskHeadroomBytes(outputDir);
      options.onProgress?.({
        current: 1,
        total: 2,
        percent: 50,
        archiveName: "108BD-CFS04.part01.rar",
        archivePath: files.s04p1,
        archivePercent: 100,
        phase: "extracting",
        archiveDone: true,
        archiveSuccess: true
      } as never);
      await options.onOuterArchiveExtracted?.(files.s04p1);
      return { extracted: 1, failed: 0, lastError: "" };
    });

    const items = session.packages[pkgId].itemIds.map((id: string) => session.items[id]);
    await internal.runHybridExtraction(pkgId, session.packages[pkgId], items);

    expect(floorDuringExtract).toBe(64 * gib);
    expect(headroomDuringExtract).toBe(114 * gib);
    expect(fs.existsSync(files.s04p1)).toBe(false);
    expect(fs.existsSync(s03p1Path)).toBe(true);
    expect(internal.extractionDiskNeededBytesByPackage.get(pkgId)).toBe(68 * gib);
    expect(internal.getEffectiveDownloadDiskHeadroomBytes(outputDir)).toBe(118 * gib);
  });

  it("flushes chunked batch MKVs to mkvLibraryDir immediately despite production stabilize window, keeps live progress, and only deletes outer RARs on onOuterArchiveExtracted", async () => {
    const { manager, internal, session, pkgId, extractDir, mkvDir, files } = setupSeasonBacklog();
    manager.setFileStabilizeMinAgeMsForTests(2000);
    internal.waitForCompletedArchiveFilesToSettle = async () => {};
    internal.downloadDiskBlockedUntil = Date.now() + 60_000;
    vi.spyOn(fs.promises, "statfs").mockResolvedValue(freeSpace(120));

    let rarIntactAfterBatch1 = false;
    let mkvMovedAfterBatch1 = false;
    let liveItemStatusAtBatch1 = "";
    let livePkgLabelAtBatch1 = "";
    const notifySpy = vi.spyOn(internal, "notifyScheduler");

    vi.spyOn(extractor, "extractPackageArchives").mockImplementation(async (options) => {
      options.onProgress?.({
        current: 0,
        total: 1,
        percent: 50,
        archiveName: "108BD-CFS04.part01.rar",
        archivePath: files.s04p1,
        archivePercent: 50,
        phase: "extracting"
      } as never);

      const ep1 = path.join(extractDir, "Chicago.Fire.S04E01.mkv");
      fs.writeFileSync(ep1, Buffer.alloc(1024, 5));
      await recordVerifiedExtractionOutput(extractDir, ep1);
      await options.onNestedArchiveExtracted?.(ep1);

      rarIntactAfterBatch1 = fs.existsSync(files.s04p1) && fs.existsSync(files.s04p2);
      mkvMovedAfterBatch1 = fs.existsSync(path.join(mkvDir, "Chicago.Fire.S04E01.mkv"));
      liveItemStatusAtBatch1 = session.items.s04p1.fullStatus;
      livePkgLabelAtBatch1 = session.packages[pkgId].postProcessLabel || "";

      const ep2 = path.join(extractDir, "Chicago.Fire.S04E02.mkv");
      fs.writeFileSync(ep2, Buffer.alloc(1024, 6));
      await recordVerifiedExtractionOutput(extractDir, ep2);
      await options.onNestedArchiveExtracted?.(ep2);

      options.onProgress?.({
        current: 1,
        total: 1,
        percent: 100,
        archiveName: "108BD-CFS04.part01.rar",
        archivePath: files.s04p1,
        archivePercent: 100,
        phase: "extracting",
        archiveDone: true,
        archiveSuccess: true
      } as never);
      await options.onOuterArchiveExtracted?.(files.s04p1);
      return { extracted: 1, failed: 0, lastError: "" };
    });

    const items = session.packages[pkgId].itemIds.map((id: string) => session.items[id]);
    await internal.runHybridExtraction(pkgId, session.packages[pkgId], items);
    await vi.waitFor(() => expect(internal.diskReserveProbeInFlight).toBe(false));

    expect(rarIntactAfterBatch1).toBe(true);
    expect(mkvMovedAfterBatch1).toBe(true);
    expect(liveItemStatusAtBatch1).toContain("Entpacken 50%");
    expect(liveItemStatusAtBatch1).not.toBe("Warte auf Speicherplatz");
    expect(livePkgLabelAtBatch1).toBe("Entpacken - 46% (0/2)");
    expect(fs.existsSync(path.join(mkvDir, "Chicago.Fire.S04E02.mkv"))).toBe(true);
    expect(fs.existsSync(files.s04p1)).toBe(false);
    expect(fs.existsSync(files.s04p2)).toBe(false);
    expect(notifySpy).toHaveBeenCalled();
    expect(internal.downloadDiskBlockedUntil).toBe(0);
  });

  it("wires onNestedArchiveExtracted in full extraction to flush fresh batch MKVs immediately", async () => {
    const { manager, internal, session, pkgId, extractDir, mkvDir, files } = setupSeasonBacklog({ allDone: true });
    manager.setFileStabilizeMinAgeMsForTests(2000);
    internal.waitForCompletedArchiveFilesToSettle = async () => {};
    internal.diskReservations = new DiskReservationCoordinator({
      safetyBytes: 0,
      statVolume: async (targetPath) => ({ path: targetPath, volumeKey, freeBytes: 200 * gib, totalBytes: 480 * gib })
    });
    vi.spyOn(internal, "runDeferredPostExtraction").mockResolvedValue(undefined);

    let receivedNestedCallback = false;
    let movedDuringBatch = false;
    vi.spyOn(extractor, "extractPackageArchives").mockImplementation(async (options) => {
      receivedNestedCallback = typeof options.onNestedArchiveExtracted === "function";
      const ep1 = path.join(extractDir, "Chicago.Fire.S04E01.mkv");
      fs.writeFileSync(ep1, Buffer.alloc(1024, 9));
      await recordVerifiedExtractionOutput(extractDir, ep1);
      await options.onNestedArchiveExtracted?.(ep1);
      movedDuringBatch = fs.existsSync(path.join(mkvDir, "Chicago.Fire.S04E01.mkv"));
      options.onProgress?.({
        current: 1,
        total: 1,
        percent: 100,
        archiveName: "108BD-CFS04.part01.rar",
        archivePath: files.s04p1,
        archivePercent: 100,
        phase: "extracting",
        archiveDone: true,
        archiveSuccess: true
      } as never);
      await options.onOuterArchiveExtracted?.(files.s04p1);
      return { extracted: 1, failed: 0, lastError: "" };
    });

    await internal.handlePackagePostProcessing(pkgId);

    expect(receivedNestedCallback).toBe(true);
    expect(movedDuringBatch).toBe(true);
    expect(fs.existsSync(files.s04p1)).toBe(false);
    expect(fs.existsSync(files.s04p2)).toBe(false);
  });

  it("does not raise extraction floor for incomplete packages when hybridExtract is disabled or when archive failed with CRC", () => {
    const { internal: nonHybrid, session: nonHybridSession, pkgId: nonHybridPkg } = setupSeasonBacklog({ hybridExtract: false });
    expect(nonHybrid.getExtractionDiskFloorBytes(nonHybridSession.packages[nonHybridPkg].outputDir)).toBe(0);
    expect(nonHybrid.getEffectiveDownloadDiskHeadroomBytes(nonHybridSession.packages[nonHybridPkg].outputDir)).toBe(50 * gib);

    const { internal: crcFailed, session: crcSession, pkgId: crcPkg } = setupSeasonBacklog({ hybridExtract: true });
    crcSession.items.s04p1.fullStatus = "Entpack-Fehler [108BD-CFS04.part01.rar]: Checksum/CRC-Fehler im Archiv";
    expect(crcFailed.getExtractionDiskFloorBytes(crcSession.packages[crcPkg].outputDir)).toBe(0);
  });
});
