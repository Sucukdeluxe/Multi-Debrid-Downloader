import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shutdownDownloadWorkers } from "../src/main/download-worker-host";
import { getProxyDownloadWorkerPid, shutdownProxyDownloadWorker } from "../src/main/proxy-download-host";
import type { AppSettings, BandwidthScheduleEntry } from "../src/shared/types";
import { createContent, delay, KIB, LoopbackDownloads, sha256, sha256File } from "./support/loopback-downloads";
import { createManagerFixture, disposeFixtures, waitUntil, type ManagerFixture } from "./support/manager-fixture";

const MEGABYTE = 1_000_000;
const loopback = new LoopbackDownloads();

interface TrafficEvent {
  at: number;
  bytes: number;
  itemId: string;
}

interface Run extends ManagerFixture {
  itemIds: string[];
  expectedHash: string;
  rates: (durationMs: number) => Promise<number[]>;
  total: (durationMs: number) => Promise<number>;
  received: (durationMs: number) => Promise<number>;
  apply: (patch: Partial<AppSettings>) => void;
  progress: (index: number) => number;
}

async function startRun(options: {
  items: number;
  megabytes: number;
  serverBytesPerSecond?: number;
  proxies?: number;
  settings?: Partial<AppSettings>;
}): Promise<Run> {
  const content = createContent(options.megabytes * MEGABYTE);
  const url = await loopback.createFileServer(content, options.serverBytesPerSecond
    ? { bytesPerSecond: options.serverBytesPerSecond, chunkBytes: 256 * KIB }
    : {});
  const directory = await loopback.createDirectory();
  const itemIds = Array.from({ length: options.items }, (_, index) => `item-${index + 1}`);
  const fixture = createManagerFixture({
    packages: [{ id: "paket", items: itemIds.map((id) => ({ id, fileName: `${id}.bin`, totalBytes: content.length })) }],
    settings: {
      maxParallel: options.items,
      speedLimitEnabled: false,
      ...(options.proxies ? {
        proxyDownloadEnabled: true,
        proxyListPath: await loopback.createProxyList(directory, options.proxies),
        proxyConnectionsPerDownload: options.proxies - 1,
        proxyApiProxyIndex: 1
      } : {}),
      ...options.settings
    }
  });
  const { internal, manager } = fixture;
  internal.debridService.unrestrictLink = async (link: string) => ({
    fileName: `${path.basename(link)}.bin`,
    directUrl: url,
    fileSize: content.length,
    retriesUsed: 0,
    provider: "alldebrid",
    providerLabel: "AllDebrid"
  });
  const events: TrafficEvent[] = [];
  const recordSpeed = internal.recordSpeed.bind(internal);
  internal.recordSpeed = (bytes: number, packageId: string, itemId: string): void => {
    events.push({ at: performance.now(), bytes, itemId });
    recordSpeed(bytes, packageId, itemId);
  };
  const rates = async (durationMs: number): Promise<number[]> => {
    const from = performance.now();
    await delay(durationMs);
    return itemIds.map((itemId) => {
      const seen = events.filter((event) => event.itemId === itemId && event.at >= from);
      if (seen.length < 2) return 0;
      const bytes = seen.slice(1).reduce((sum, event) => sum + event.bytes, 0);
      return (bytes * 1_000) / (seen[seen.length - 1].at - seen[0].at);
    });
  };
  return {
    ...fixture,
    itemIds,
    expectedHash: sha256(content),
    rates,
    total: async (durationMs) => (await rates(durationMs)).reduce((sum, rate) => sum + rate, 0),
    received: async (durationMs) => {
      const from = performance.now();
      await delay(durationMs);
      return events.filter((event) => event.at >= from).reduce((sum, event) => sum + event.bytes, 0);
    },
    apply: (patch) => manager.setSettings({ ...manager.getSettings(), ...patch }),
    progress: (index) => events.filter((event) => event.itemId === itemIds[index]).reduce((sum, event) => sum + event.bytes, 0)
  };
}

function rule(patch: Partial<BandwidthScheduleEntry>): BandwidthScheduleEntry {
  return { id: "nacht", startHour: 22, endHour: 6, speedLimitKbps: 1_000, enabled: true, ...patch };
}

function setHour(hour: number): void {
  vi.spyOn(Date.prototype, "getHours").mockReturnValue(hour);
}

function expectRate(actual: number, expected: number): void {
  expect(actual).toBeGreaterThan(expected * 0.7);
  expect(actual).toBeLessThan(expected * 1.15);
}

async function expectFinished(run: Run): Promise<void> {
  await waitUntil(() => run.itemIds.every((id) => run.item(id).status === "completed"), 25_000);
  for (const id of run.itemIds) expect(await sha256File(run.item(id).targetPath)).toBe(run.expectedHash);
}

beforeEach(() => {
  process.env.MDD_DOWNLOAD_WORKER = "worker";
});

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
  await shutdownProxyDownloadWorker();
  await shutdownDownloadWorkers();
  await loopback.cleanup();
  delete process.env.MDD_DOWNLOAD_WORKER;
});

describe("speed limit of running direct downloads", () => {
  it("follows off, 5 MB/s, 1 MB/s and off within a second and keeps the sum of all downloads at the limit", async () => {
    const run = await startRun({ items: 3, megabytes: 45, serverBytesPerSecond: 6 * MEGABYTE });
    await run.manager.start();
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > 0), 10_000);
    expect(await run.total(1_800)).toBeGreaterThan(9 * MEGABYTE);

    run.apply({ speedLimitEnabled: true, speedLimitKbps: 5_000 });
    await delay(1_000);
    const limited = await run.rates(2_500);
    expectRate(limited.reduce((sum, rate) => sum + rate, 0), 5 * MEGABYTE);
    expect(Math.max(...limited)).toBeLessThan(2.4 * MEGABYTE);

    run.apply({ speedLimitKbps: 1_000 });
    await delay(1_000);
    expectRate(await run.total(2_500), MEGABYTE);

    run.apply({ speedLimitEnabled: false });
    expect(await run.received(1_500)).toBeGreaterThan(8 * MEGABYTE);
    await expectFinished(run);
  }, 60_000);

  it("limits every download on its own, shares the limit after a mode switch and gives it to the remaining one", async () => {
    const run = await startRun({
      items: 2,
      megabytes: 60,
      serverBytesPerSecond: 9 * MEGABYTE,
      settings: { speedLimitEnabled: true, speedLimitMode: "per_download", speedLimitKbps: 3_000 }
    });
    await run.manager.start();
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > 0), 10_000);
    for (const rate of await run.rates(2_500)) expectRate(rate, 3 * MEGABYTE);

    run.apply({ speedLimitMode: "global" });
    await delay(1_000);
    for (const rate of await run.rates(2_500)) expectRate(rate, 1.5 * MEGABYTE);

    run.internal.activeTasks.get("item-2").abortReason = "cancel";
    run.internal.activeTasks.get("item-2").abortController.abort("cancel");
    await waitUntil(() => !run.internal.activeTasks.has("item-2"), 5_000);
    run.item("item-2").status = "cancelled";
    await delay(1_000);
    expectRate((await run.rates(2_500))[0], 3 * MEGABYTE);
  }, 60_000);

  it("starts and ends the limit of a time rule without a settings change", async () => {
    setHour(12);
    const run = await startRun({
      items: 2,
      megabytes: 40,
      serverBytesPerSecond: 6 * MEGABYTE,
      settings: { bandwidthSchedules: [rule({})] }
    });
    await run.manager.start();
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > 0), 10_000);
    expect(await run.total(1_800)).toBeGreaterThan(6 * MEGABYTE);
    expect(run.manager.getSnapshot().effectiveSpeedLimit).toEqual({ kbps: 0, source: "off" });

    setHour(23);
    await delay(1_800);
    expectRate(await run.total(2_500), MEGABYTE);
    expect(run.manager.getSnapshot().effectiveSpeedLimit).toEqual({ kbps: 1_000, source: "schedule", ruleId: "nacht" });

    setHour(6);
    expect(await run.received(3_000)).toBeGreaterThan(8 * MEGABYTE);
    await expectFinished(run);
  }, 60_000);

  it("removes the limit at once although a disabled time rule exists", async () => {
    const run = await startRun({
      items: 1,
      megabytes: 45,
      serverBytesPerSecond: 9 * MEGABYTE,
      settings: { speedLimitEnabled: true, speedLimitKbps: 1_000, bandwidthSchedules: [rule({ enabled: false, startHour: 0, endHour: 0 })] }
    });
    await run.manager.start();
    await waitUntil(() => run.progress(0) > 0, 10_000);
    expectRate(await run.total(2_500), MEGABYTE);
    run.apply({ speedLimitEnabled: false });
    expect(await run.received(1_500)).toBeGreaterThan(6 * MEGABYTE);
    await expectFinished(run);
  }, 60_000);

  it("uses the limit that was changed while the download was still connecting", async () => {
    const run = await startRun({ items: 2, megabytes: 40, serverBytesPerSecond: 9 * MEGABYTE });
    const unrestrict = run.internal.debridService.unrestrictLink;
    run.internal.debridService.unrestrictLink = async (link: string) => {
      const result = await unrestrict(link);
      setTimeout(() => run.apply({ speedLimitEnabled: true, speedLimitKbps: 2_000 }), 0);
      return result;
    };
    await run.manager.start();
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > 0), 10_000);
    await delay(800);
    expectRate(await run.total(2_500), 2 * MEGABYTE);
  }, 60_000);
});

describe("speed limit of running proxy downloads", () => {
  it("follows off, 5 MB/s, 1 MB/s and off within a second for segmented downloads", async () => {
    const run = await startRun({ items: 2, megabytes: 60, serverBytesPerSecond: 4.8 * MEGABYTE, proxies: 9 });
    await run.manager.start();
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > 1024), 15_000);
    expect(run.item("item-1").statusInfo).toMatchObject({ phase: "downloading", connections: 8 });
    expect(await run.total(1_500)).toBeGreaterThan(6.5 * MEGABYTE);

    run.apply({ speedLimitEnabled: true, speedLimitKbps: 5_000 });
    await delay(1_000);
    expectRate(await run.total(2_500), 5 * MEGABYTE);

    run.apply({ speedLimitKbps: 1_000 });
    await delay(1_000);
    expectRate(await run.total(3_000), MEGABYTE);

    run.apply({ speedLimitEnabled: false });
    expect(await run.received(1_800)).toBeGreaterThan(8 * MEGABYTE);
    await expectFinished(run);
  }, 90_000);

  it("limits every segmented download on its own and keeps the limit after a worker crash", async () => {
    const run = await startRun({
      items: 2,
      megabytes: 60,
      proxies: 9,
      settings: { speedLimitEnabled: true, speedLimitMode: "per_download", speedLimitKbps: 2_000 }
    });
    await run.manager.start();
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > 0), 15_000);
    await delay(500);
    for (const rate of await run.rates(3_000)) expectRate(rate, 2 * MEGABYTE);

    const pid = getProxyDownloadWorkerPid();
    process.kill(pid!);
    const before = run.itemIds.map((_, index) => run.progress(index));
    await waitUntil(() => getProxyDownloadWorkerPid() !== pid && getProxyDownloadWorkerPid() !== null, 20_000);
    await waitUntil(() => run.itemIds.every((_, index) => run.progress(index) > before[index] + MEGABYTE), 30_000);
    for (const rate of await run.rates(3_000)) expect(rate).toBeLessThan(2 * MEGABYTE * 1.15);
  }, 90_000);

  it("does not limit a single proxy download a second time", async () => {
    const run = await startRun({
      items: 2,
      megabytes: 40,
      proxies: 3,
      settings: { speedLimitEnabled: true, speedLimitKbps: 4_000, maxParallel: 2 }
    });
    const unrestrict = run.internal.debridService.unrestrictLink;
    run.internal.debridService.unrestrictLink = async (link: string) => ({ ...await unrestrict(link), bypassProxySegments: true });
    await run.manager.start();
    await waitUntil(() => run.itemIds.some((_, index) => run.progress(index) > 0), 15_000);
    await delay(500);
    expectRate(await run.total(3_000), 4 * MEGABYTE);
    run.apply({ speedLimitKbps: 1_000 });
    await delay(1_000);
    expectRate(await run.total(3_000), MEGABYTE);
    run.apply({ speedLimitEnabled: false });
    await expectFinished(run);
    expect(fs.existsSync(run.item("item-1").targetPath)).toBe(true);
  }, 90_000);
});

describe("addresses used by proxy downloads", () => {
  it("loads through the fixed proxy only", async () => {
    const run = await startRun({ items: 2, megabytes: 40, proxies: 6 });
    await run.manager.start();
    await expectFinished(run);
    expect(run.manager.getSettings().proxySingleIp).toBe(true);
    expect(loopback.proxyTunnels[0]).toBeGreaterThan(0);
    expect(loopback.proxyTunnels.slice(1)).toEqual([0, 0, 0, 0, 0]);
  }, 40_000);

  it("spreads over the list when several addresses are allowed", async () => {
    const run = await startRun({ items: 2, megabytes: 40, proxies: 6, settings: { proxySingleIp: false } });
    await run.manager.start();
    await expectFinished(run);
    expect(loopback.proxyTunnels[0]).toBe(0);
    expect(loopback.proxyTunnels.slice(1).filter((tunnels) => tunnels > 0).length).toBeGreaterThan(1);
  }, 40_000);
});
