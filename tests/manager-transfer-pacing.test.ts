import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sharedDiskWritePacer } from "../src/main/disk-write-pacer";
import { getActiveDiskExtractionCount, getProcessingBudget, setProcessingBudget, beginBackgroundDiskWork } from "../src/main/processing-budget";
import type { AppSettings, BandwidthScheduleEntry } from "../src/shared/types";
import { createManagerFixture, disposeFixtures, waitUntil } from "./support/manager-fixture";

const host = vi.hoisted(() => ({
  segmented: null as null | ((options: any) => Promise<any>),
  mainWriters: 0,
  mainWritersSeen: 0,
  directories: [] as Array<{ downloadDirs: string[]; extractDirs: string[] }>
}));

vi.mock("../src/main/proxy-download-host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/main/proxy-download-host")>();
  return {
    ...original,
    downloadWithProxySegmentsInWorker: (options: any) => host.segmented ? host.segmented(options) : original.downloadWithProxySegmentsInWorker(options),
    beginMainProcessDiskWrites: () => {
      const end = original.beginMainProcessDiskWrites();
      host.mainWriters += 1;
      host.mainWritersSeen += 1;
      return () => {
        host.mainWriters -= 1;
        end();
      };
    },
    setDiskPacingDirectories: (directories: { downloadDirs: string[]; extractDirs: string[] }) => {
      host.directories.push(directories);
      original.setDiskPacingDirectories(directories);
    }
  };
});

const URL_PREFIX = "https://download.example.test";

afterEach(async () => {
  sharedDiskWritePacer.setLimitBps(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await disposeFixtures();
  host.segmented = null;
  host.mainWritersSeen = 0;
  host.directories.length = 0;
});

function rule(patch: Partial<BandwidthScheduleEntry> = {}): BandwidthScheduleEntry {
  return { id: "nacht", startHour: 22, endHour: 6, speedLimitKbps: 1_000, enabled: true, ...patch };
}

function setHour(hour: number): void {
  vi.spyOn(Date.prototype, "getHours").mockReturnValue(hour);
}

function createFixture(settings: Partial<AppSettings> = {}, fileSize = 1024) {
  const fixture = createManagerFixture({
    packages: [{ id: "paket", items: [{ id: "teil", fileName: "teil.bin", totalBytes: fileSize }] }],
    settings: { maxParallel: 1, ...settings }
  });
  fixture.internal.debridService.unrestrictLink = async () => ({
    fileName: "teil.bin",
    directUrl: `${URL_PREFIX}/teil.bin`,
    fileSize,
    retriesUsed: 0,
    provider: "alldebrid",
    providerLabel: "AllDebrid"
  });
  const apply = (patch: Partial<AppSettings>): void => fixture.manager.setSettings({ ...fixture.manager.getSettings(), ...patch });
  return { ...fixture, apply };
}

function trackDirectTransfer(internal: any): number[] {
  const sent: number[] = [];
  internal.transferSpeeds.beginDirect({ setSpeedLimit: (bytesPerSecond: number) => { sent.push(bytesPerSecond); } });
  return sent;
}

describe("limit changes in the manager", () => {
  it("sends a changed limit to a streaming download inside the settings call", () => {
    setHour(12);
    const { internal, apply } = createFixture({ bandwidthSchedules: [rule()] });
    const sent = trackDirectTransfer(internal);
    expect(internal.getEffectiveSpeedLimitKbps()).toBe(0);
    apply({ speedLimitEnabled: true, speedLimitKbps: 5_000 });
    expect(sent).toEqual([5_000_000]);
    apply({ speedLimitKbps: 1_000 });
    apply({ maxParallel: 3 });
    expect(sent).toEqual([5_000_000, 1_000_000]);
    apply({ speedLimitEnabled: false });
    expect(sent).toEqual([5_000_000, 1_000_000, 0]);
  });

  it("does not end downloads that are waiting for the limit when settings change", async () => {
    const { internal, apply } = createFixture({ speedLimitEnabled: true, speedLimitKbps: 100 });
    await internal.applySpeedLimit(20_000, 0, Date.now());
    const waiting = internal.applySpeedLimit(20_000, 0, Date.now());
    apply({ speedLimitKbps: 5_000 });
    await expect(waiting).resolves.toBeUndefined();
  });

  it.each(["paused", "reconnecting"])("follows the start and end of a time rule while %s", async (state) => {
    setHour(21);
    const { manager, internal, session } = createFixture({ bandwidthSchedules: [rule()] });
    internal.debridService.unrestrictLink = () => new Promise(() => {});
    const sent = trackDirectTransfer(internal);
    await manager.start();
    if (state === "paused") manager.togglePause();
    else session.reconnectUntil = Date.now() + 30_000;
    const emit = vi.spyOn(internal, "emitState");
    setHour(22);
    await waitUntil(() => sent.length === 1, 2_000);
    expect(sent).toEqual([1_000_000]);
    expect(emit).toHaveBeenCalled();
    setHour(6);
    await waitUntil(() => sent.length === 2, 2_000);
    expect(sent).toEqual([1_000_000, 0]);
  });

  it("starts with the fresh limit although an older value is still cached", async () => {
    setHour(21);
    const { manager, internal } = createFixture({ bandwidthSchedules: [rule()] });
    internal.debridService.unrestrictLink = () => new Promise(() => {});
    expect(internal.getEffectiveSpeedLimitKbps()).toBe(0);
    const sent = trackDirectTransfer(internal);
    internal.ensureScheduler = async () => {};
    setHour(22);
    await manager.start();
    expect(sent).toEqual([1_000_000]);
  });
});

describe("effective limit in the snapshot", () => {
  it("names the source and the rule in full and delta snapshots", () => {
    setHour(12);
    const { manager, internal, apply } = createFixture({ speedLimitEnabled: true, speedLimitKbps: 5_000, bandwidthSchedules: [rule()] });
    expect(manager.getSnapshot().effectiveSpeedLimit).toEqual({ kbps: 5_000, source: "manual" });
    internal.getSnapshotForEmit(true);
    setHour(23);
    apply({ speedLimitEnabled: false });
    const delta = internal.getSnapshotForEmit();
    expect(delta.payloadKind).toBe("delta");
    expect(delta.effectiveSpeedLimit).toEqual({ kbps: 1_000, source: "schedule", ruleId: "nacht" });
    apply({ bandwidthSchedules: [] });
    expect(manager.getSnapshot().effectiveSpeedLimit).toEqual({ kbps: 0, source: "off" });
  });
});

describe("stall watchdog and slowed down downloads", () => {
  function runWatchdog(patch: Record<string, unknown>, settings: Partial<AppSettings> = {}): boolean {
    const now = Date.now();
    const { internal, session, item } = createFixture(settings);
    session.running = true;
    item("teil").status = "downloading";
    const active = {
      itemId: "teil",
      packageId: "paket",
      abortController: new AbortController(),
      abortReason: "none",
      phaseStartedAt: now - 300_000,
      lastProgressAt: now - 90_000,
      ...patch
    };
    internal.syncSpeedLimits();
    internal.activeTasks.set("teil", active);
    internal.lastGlobalProgressAt = now - 90_000;
    internal.runGlobalStallWatchdog(now);
    internal.activeTasks.clear();
    session.running = false;
    return active.abortController.signal.aborted;
  }

  it("restarts a download without traffic", () => {
    expect(runWatchdog({})).toBe(true);
    expect(runWatchdog({}, { speedLimitEnabled: true, speedLimitKbps: 5_000 })).toBe(true);
  });

  it("keeps downloads that wait for the disk pacer, for their share of the limit or for the next chunk of a tiny limit", () => {
    expect(runWatchdog({ diskPaced: true })).toBe(false);
    expect(runWatchdog({ blockedOnThrottleUntil: Date.now() + 5_000 })).toBe(false);
    expect(runWatchdog({}, { speedLimitEnabled: true, speedLimitKbps: 1 })).toBe(false);
    expect(runWatchdog({ lastProgressAt: Date.now() - 200_000 }, { speedLimitEnabled: true, speedLimitKbps: 1 })).toBe(true);
  });
});

describe("segmented downloads", () => {
  it("start without a frozen limit, count traffic as progress and keep pacing apart from a busy disk", async () => {
    setHour(12);
    let resolveOptions!: (options: any) => void;
    const started = new Promise<any>((resolve) => { resolveOptions = resolve; });
    let finish!: (result: any) => void;
    host.segmented = (options) => {
      resolveOptions(options);
      return new Promise((resolve) => { finish = resolve; });
    };
    const { manager, internal, item, root } = createFixture({ proxyDownloadEnabled: true, proxyListPath: "proxies.txt", bandwidthSchedules: [rule()] });
    await manager.start();
    const options = await started;
    const active = internal.activeTasks.get("teil");
    expect(options).not.toHaveProperty("speedLimitBps");
    expect(options.isSpeedLimited()).toBe(false);
    setHour(23);
    internal.syncSpeedLimits();
    expect(options.isSpeedLimited()).toBe(true);

    active.lastProgressAt = 1;
    options.onTrafficBytes(0);
    expect(active.lastProgressAt).toBe(1);
    options.onTrafficBytes(4_096);
    expect(active.lastProgressAt).toBeGreaterThan(Date.now() - 1_000);
    expect(item("teil").statusInfo?.phase).toBe("downloading");

    options.onDiskPacing(true);
    expect(active).toMatchObject({ diskPaced: true, blockedOnDiskWrite: false });
    options.onProgress(512, 512, 1024);
    expect(item("teil").statusInfo?.phase).toBe("downloading");
    fs.mkdirSync(path.dirname(options.targetPath), { recursive: true });
    fs.writeFileSync(options.targetPath, Buffer.alloc(1024, 7));
    expect(options.targetPath.startsWith(root)).toBe(true);
    options.onProgress(512, 1024, 1024);
    finish({ status: "completed", totalBytes: 1024, connections: 4 });
    await waitUntil(() => active.diskPaced === false, 2_000);
    await waitUntil(() => item("teil").status === "completed", 5_000);
  });
});

describe("disk writes of the main process", () => {
  function startDownload(size: number) {
    const payload = Buffer.alloc(size);
    for (let index = 0; index < size; index += 1) payload[index] = (index * 31 + (index >> 8)) & 0xff;
    let position = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = payload.subarray(position, position + 64 * 1024);
        position += chunk.length;
        if (chunk.length > 0) controller.enqueue(chunk);
        else controller.close();
      }
    }), {
      headers: { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" }
    })));
    const fixture = createFixture({}, size);
    const targetPath = path.join(fixture.root, "ziel.bin");
    const item = fixture.item("teil");
    item.status = "downloading";
    item.targetPath = targetPath;
    fixture.session.running = true;
    const active: any = { itemId: "teil", packageId: "paket", abortController: new AbortController(), abortReason: "none", resumable: true, nonResumableCounted: false };
    fixture.internal.activeTasks.set("teil", active);
    const result = fixture.internal.downloadToFile(active, `${URL_PREFIX}/teil.bin`, targetPath, size);
    result.catch(() => {});
    const close = (): void => {
      fixture.internal.activeTasks.clear();
      fixture.session.running = false;
    };
    return { ...fixture, payload, targetPath, active, result, close, item };
  }

  it("pay for every written byte without being shown as a busy disk", async () => {
    sharedDiskWritePacer.setLimitBps(2 * 1024 * 1024);
    const paidBefore = sharedDiskWritePacer.getStats().paidBytes;
    const run = startDownload(3 * 1024 * 1024);
    const startedAt = Date.now();
    const phases = new Set<string | undefined>();
    let blockedWhileWaiting = false;
    const watch = setInterval(() => {
      phases.add(run.item.statusInfo?.phase);
      if (sharedDiskWritePacer.getStats().waiting > 0 && run.active.blockedOnDiskWrite) blockedWhileWaiting = true;
    }, 10);
    await waitUntil(() => host.mainWriters === 1);
    await run.result;
    clearInterval(watch);
    run.close();
    expect(Date.now() - startedAt).toBeGreaterThan(900);
    expect(sharedDiskWritePacer.getStats().paidBytes - paidBefore).toBe(run.payload.length);
    expect(blockedWhileWaiting).toBe(false);
    expect(phases.has("waiting_disk_io")).toBe(false);
    expect(run.active.diskPaced).toBe(false);
    expect(host.mainWriters).toBe(0);
    expect(fs.readFileSync(run.targetPath).equals(run.payload)).toBe(true);
  });

  it("report the reason that was set when the wait is aborted and keep what was already received", async () => {
    sharedDiskWritePacer.setLimitBps(256 * 1024);
    const run = startDownload(4 * 1024 * 1024);
    await waitUntil(() => sharedDiskWritePacer.getStats().waiting > 0);
    run.active.abortReason = "reconnect";
    run.active.abortController.abort("reconnect");
    await expect(run.result).rejects.toThrow("aborted:reconnect");
    run.close();
    expect(sharedDiskWritePacer.getStats().waiting).toBe(0);
    expect(host.mainWriters).toBe(0);
    const received = run.item.downloadedBytes;
    expect(received).toBeGreaterThan(0);
    expect(fs.readFileSync(run.targetPath).subarray(0, received).equals(run.payload.subarray(0, received))).toBe(true);
  });
});

describe("disk accounting", () => {
  it("tells the pacer about the folders of the settings and of differing packages", () => {
    const { apply, manager, outputDir, extractDir, root } = createFixture();
    expect(host.directories.at(-1)).toEqual({
      downloadDirs: [outputDir, path.join(outputDir, "paket")],
      extractDirs: [extractDir, path.join(extractDir, "paket")]
    });
    const otherOutput = path.join(root, "anders");
    apply({ outputDir: otherOutput, extractDir: "" });
    expect(host.directories.at(-1)).toEqual({
      downloadDirs: [otherOutput, path.join(outputDir, "paket")],
      extractDirs: [path.join(otherOutput, "_entpackt"), path.join(extractDir, "paket")]
    });
    const calls = host.directories.length;
    manager.addPackages([{ name: "neu", links: ["https://hoster.example/neu.bin"] }]);
    expect(host.directories.length).toBe(calls + 1);
    expect(host.directories.at(-1)!.downloadDirs).toContain(path.join(otherOutput, "neu"));
  });

  it("counts a copy to another drive as disk work until it ends", async () => {
    const { internal, file, root } = createFixture();
    const source = file("quelle.mkv", "video");
    const target = path.join(root, "ziel.mkv");
    vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("cross-device"), { code: "EXDEV" }));
    const copyFile = fs.promises.copyFile.bind(fs.promises);
    const activeDuringCopy: number[] = [];
    vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (from, to) => {
      activeDuringCopy.push(getActiveDiskExtractionCount());
      await copyFile(from, to);
    }).mockRejectedValueOnce(new Error("disk full"));
    await internal.renamePathWithExdevFallbackRaw(source, target);
    expect(activeDuringCopy).toEqual([1]);
    expect(getActiveDiskExtractionCount()).toBe(0);
    expect(fs.existsSync(source)).toBe(false);
    await expect(internal.renamePathWithExdevFallbackRaw(target, source)).rejects.toThrow("disk full");
    expect(getActiveDiskExtractionCount()).toBe(0);
    expect(fs.existsSync(target)).toBe(true);
  });

  it("reports the configured write limit next to the reduced one", () => {
    const previous = getProcessingBudget().downloadWrites.baseLimit;
    setProcessingBudget({ downloadWrites: 6 });
    const release = beginBackgroundDiskWork();
    try {
      expect(getProcessingBudget().downloadWrites).toMatchObject({ limit: 2, baseLimit: 6 });
    } finally {
      release();
      setProcessingBudget({ downloadWrites: previous });
    }
  });
});
