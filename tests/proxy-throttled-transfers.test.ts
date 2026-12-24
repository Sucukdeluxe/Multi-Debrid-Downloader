import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sharedDiskWritePacer } from "../src/main/disk-write-pacer";
import { getProcessingBudget } from "../src/main/processing-budget";
import { downloadWithProxySegments, getProxyTransferSnapshot, SharedProxyCoordinator, type ProxyEndpoint } from "../src/main/proxy-segmented-download";
import { createContent, delay, KIB, LoopbackDownloads, MIB } from "./support/loopback-downloads";

const loopback = new LoopbackDownloads();

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sharedDiskWritePacer.setLimitBps(0);
  await loopback.cleanup();
});

function createProxies(count: number): ProxyEndpoint[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    url: `http://127.0.0.1:${20_000 + index}/`,
    authorization: "",
    username: "",
    password: "",
    hostname: "127.0.0.1",
    port: 20_000 + index
  }));
}

async function leaseAll(coordinator: SharedProxyCoordinator, proxies: ProxyEndpoint[]) {
  const signal = new AbortController().signal;
  const leases = [];
  for (let index = 0; index < proxies.length; index += 1) {
    leases.push((await coordinator.acquire("pool", "group", proxies, new Set(), signal))!);
  }
  return leases;
}

describe("proxy rating of throttled transfers", () => {
  it.each([
    [true, 0, 5],
    [false, 1, 6]
  ])("throttled=%s leads to %s cooldowns and %s rated proxies", async (throttled, cooling, measured) => {
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(6);
    const leases = await leaseAll(coordinator, createProxies(6));
    leases.slice(0, 5).forEach((lease) => lease.release({ succeeded: true, transferredBytes: 16 * MIB, durationMs: 1_000 }));
    leases[5].release({ succeeded: true, transferredBytes: 8 * MIB, durationMs: 60_000, throttled });
    expect(coordinator.snapshot()).toMatchObject({ coolingProxies: cooling, measuredProxies: measured, leaseSuccesses: 6 });
  });

  it("keeps the earlier rating and still recovers the connection limit after 429 answers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(32);
    coordinator.registerGroup("group", "https://cdn.test/file");
    coordinator.reportOriginStatus(429, "https://cdn.test/file");
    const reduced = coordinator.snapshot().effectiveConnections;
    expect(reduced).toBeLessThan(32);
    await vi.advanceTimersByTimeAsync(5_000);
    for (let round = 0; round < 5; round += 1) {
      const [lease] = await leaseAll(coordinator, createProxies(1));
      lease.release({ succeeded: true, transferredBytes: MIB, durationMs: 20_000, throttled: true });
    }
    expect(coordinator.snapshot().effectiveConnections).toBeGreaterThan(reduced);
    expect(coordinator.snapshot().measuredProxies).toBe(0);
  });

  it("does not rate a download whose time was spent in throttle waits and rates the next free one", async () => {
    const content = createContent(4 * MIB, 21);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 3);
    const measuredBefore = getProxyTransferSnapshot().measuredProxies;
    const run = (name: string, throttle?: (bytes: number) => Promise<void>) => downloadWithProxySegments({
      directUrl: url,
      targetPath: path.join(directory, name),
      proxyListPath,
      connections: 2,
      minSegmentBytes: MIB,
      signal: new AbortController().signal,
      ...(throttle ? { throttle, isSpeedLimited: () => true, getLimitedBatchBytes: () => 256 * KIB } : {})
    });
    expect((await run("throttled.bin", () => delay(60))).status).toBe("completed");
    expect(getProxyTransferSnapshot()).toMatchObject({ measuredProxies: measuredBefore, coolingProxies: 0 });
    expect((await run("free.bin")).status).toBe("completed");
    expect(getProxyTransferSnapshot().measuredProxies).toBeGreaterThan(measuredBefore);
    expect((await fs.promises.readFile(path.join(directory, "throttled.bin"))).equals(content)).toBe(true);
  }, 20_000);
});

describe("really slow proxies after a throttle wait", () => {
  it("still cools a proxy down when it stalls on its own after the wait", async () => {
    const content = createContent(8 * MIB, 24);
    let slowAnswers = 0;
    const url = await loopback.createRangeServer(content, (response, body) => {
      if (body.length <= MIB || slowAnswers > 0) return false;
      slowAnswers += 1;
      response.write(body.subarray(0, 2 * MIB + 64 * KIB));
      return true;
    });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    const before = getProxyTransferSnapshot();
    let firstWait = true;
    const result = await downloadWithProxySegments({
      directUrl: url,
      targetPath: path.join(directory, "stalled.bin"),
      proxyListPath,
      connections: 2,
      minSegmentBytes: 4 * MIB,
      slowSegmentGraceMs: 400,
      slowSegmentMinBps: 16 * MIB,
      slowSegmentMinRemainingBytes: 64 * KIB,
      signal: new AbortController().signal,
      isSpeedLimited: () => false,
      throttle: async () => {
        if (!firstWait) return;
        firstWait = false;
        await delay(5_300);
      }
    });
    const after = getProxyTransferSnapshot();
    expect(result).toMatchObject({ status: "completed", stats: { slowSegmentAborts: 1 } });
    expect(after.leaseFailures - before.leaseFailures).toBe(1);
    expect((await fs.promises.readFile(path.join(directory, "stalled.bin"))).equals(content)).toBe(true);
  }, 25_000);
});

describe("reading and writing while limited", () => {
  it("charges small batches while limited and never bytes that arrived before the limit", async () => {
    const content = createContent(8 * MIB, 22);
    const url = await loopback.createFileServer(content, { bytesPerSecond: 8 * MIB, chunkBytes: 16 * KIB });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 3);
    const charged: number[] = [];
    let trafficBytes = 0;
    let limited = false;
    const timer = setTimeout(() => { limited = true; }, 200);
    const result = await downloadWithProxySegments({
      directUrl: url,
      targetPath: path.join(directory, "batches.bin"),
      proxyListPath,
      connections: 2,
      minSegmentBytes: 4 * MIB,
      signal: new AbortController().signal,
      isSpeedLimited: () => limited,
      getLimitedBatchBytes: () => limited ? 64 * KIB : 0,
      onTrafficBytes: (bytes) => { trafficBytes += bytes; },
      throttle: async (bytes) => { if (limited) charged.push(bytes); }
    });
    clearTimeout(timer);
    expect(result.status).toBe("completed");
    expect(trafficBytes).toBe(content.length + 2);
    expect(charged.length).toBeGreaterThan(20);
    expect(Math.max(...charged)).toBeLessThanOrEqual(128 * KIB);
  }, 20_000);

  it("writes full buffers while paced and holds no write slot during the wait", async () => {
    const segmentBytes = 8 * MIB;
    const content = createContent(2 * segmentBytes, 23);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 3);
    const originalOpen = fs.promises.open.bind(fs.promises);
    const writeSizes: number[] = [];
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (args[1] === "wx+") {
        const write = handle.write.bind(handle) as (...values: unknown[]) => Promise<unknown>;
        handle.write = ((...values: unknown[]) => {
          writeSizes.push(Number(values[2]));
          return write(...values);
        }) as typeof handle.write;
      }
      return handle;
    }) as typeof fs.promises.open);
    sharedDiskWritePacer.setLimitBps(40 * MIB);
    let pacing = false;
    let samplesWhilePacing = 0;
    let slotsWhilePacing = 0;
    const sampler = setInterval(() => {
      if (!pacing || sharedDiskWritePacer.getStats().waiting < 2) return;
      samplesWhilePacing += 1;
      slotsWhilePacing += getProcessingBudget().downloadWrites.active + getProcessingBudget().downloadWrites.waiting;
    }, 5);
    const result = await downloadWithProxySegments({
      directUrl: url,
      targetPath: path.join(directory, "paced.bin"),
      proxyListPath,
      connections: 2,
      minSegmentBytes: segmentBytes,
      signal: new AbortController().signal,
      onDiskPacing: (active) => { pacing = active; }
    });
    clearInterval(sampler);
    expect(result.status).toBe("completed");
    expect(pacing).toBe(false);
    expect(writeSizes).toEqual([4 * MIB, 4 * MIB, 4 * MIB, 4 * MIB]);
    expect(samplesWhilePacing).toBeGreaterThan(5);
    expect(slotsWhilePacing).toBe(0);
    expect((await fs.promises.readFile(path.join(directory, "paced.bin"))).equals(content)).toBe(true);
  }, 20_000);
});
