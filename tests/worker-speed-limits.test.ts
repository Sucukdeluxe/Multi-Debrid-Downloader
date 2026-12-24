import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkerDownload, shutdownDownloadWorkers, type WorkerDownloadHandle, type WorkerStreamProgress } from "../src/main/download-worker-host";
import {
  configureProxyWorker,
  downloadWithProxySegmentsInWorker,
  getProxyDownloadWorkerPid,
  openSingleProxyWorkerDownload,
  setProxyWorkerSpeedLimits,
  shutdownProxyDownloadWorker
} from "../src/main/proxy-download-host";
import { createContent, delay, KIB, LoopbackDownloads, MIB, sha256, sha256File, streamOptions } from "./support/loopback-downloads";

const loopback = new LoopbackDownloads();

afterEach(async () => {
  delete process.env.MDD_PROXY_WORKER;
  setProxyWorkerSpeedLimits({ globalBps: 0, perDownloadBps: 0 });
  await shutdownProxyDownloadWorker();
  await shutdownDownloadWorkers();
  await loopback.cleanup();
});

interface Transfer {
  readonly bytes: number;
  readonly result: Promise<unknown>;
  readonly controller: AbortController;
}

async function measure(transfers: Transfer[], durationMs: number): Promise<number[]> {
  const before = transfers.map((transfer) => transfer.bytes);
  const startedAt = performance.now();
  await delay(durationMs);
  const seconds = (performance.now() - startedAt) / 1_000;
  return transfers.map((transfer, index) => (transfer.bytes - before[index]) / seconds);
}

function startSegmented(directUrl: string, targetPath: string, proxyListPath: string, options: { connections?: number; speedLimitBps?: number } = {}): Transfer {
  const controller = new AbortController();
  const state = { bytes: 0 };
  const result = downloadWithProxySegmentsInWorker({
    directUrl,
    targetPath,
    proxyListPath,
    connections: options.connections ?? 4,
    totalConnectionLimit: 16,
    downloadId: targetPath,
    minSegmentBytes: MIB,
    progressIntervalMs: 100,
    signal: controller.signal,
    ...(options.speedLimitBps ? { speedLimitBps: options.speedLimitBps } : {}),
    onTrafficBytes: (bytes) => { state.bytes += bytes; }
  });
  result.catch(() => {});
  return { get bytes() { return state.bytes; }, result, controller };
}

function startStream(handle: WorkerDownloadHandle, targetPath: string, totalBytes: number, seen: WorkerStreamProgress[] = [], patch = {}): Transfer {
  const controller = new AbortController();
  const state = { bytes: 0 };
  const result = handle.streamToFile(streamOptions(targetPath, totalBytes, {
    signal: controller.signal,
    onProgress: (progress) => {
      state.bytes += progress.deltaBytes;
      seen.push(progress);
    },
    ...patch
  }));
  result.catch(() => {});
  return { get bytes() { return state.bytes; }, result, controller };
}

async function openSingle(url: string, proxyListPath: string, downloadId: string): Promise<WorkerDownloadHandle> {
  return openSingleProxyWorkerDownload({ url, headers: {}, proxyListPath, proxyIndex: 1, downloadId, connectTimeoutMs: 5_000 });
}

describe("speed limits in the download workers", () => {
  it("applies a raised, lowered and removed global limit to running segmented and single downloads at once", async () => {
    const content = createContent(48 * MIB, 1);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    setProxyWorkerSpeedLimits({ globalBps: MIB, perDownloadBps: 0 });
    const segmentedPath = path.join(directory, "segmented.bin");
    const singlePath = path.join(directory, "single.bin");
    const segmented = startSegmented(url, segmentedPath, proxyListPath);
    const single = startStream(await openSingle(url, proxyListPath, "single"), singlePath, content.length);
    await delay(1_200);
    const limited = await measure([segmented, single], 2_000);
    expect(limited[0] + limited[1]).toBeGreaterThan(MIB * 0.75);
    expect(limited[0] + limited[1]).toBeLessThan(MIB * 1.25);
    expect(limited[1] / (limited[0] + limited[1])).toBeGreaterThan(0.3);
    expect(limited[1] / (limited[0] + limited[1])).toBeLessThan(0.7);

    setProxyWorkerSpeedLimits({ globalBps: 6 * MIB, perDownloadBps: 0 });
    await delay(300);
    const raised = await measure([segmented, single], 1_500);
    expect(raised[0] + raised[1]).toBeGreaterThan(6 * MIB * 0.75);
    expect(raised[0] + raised[1]).toBeLessThan(6 * MIB * 1.25);

    setProxyWorkerSpeedLimits({ globalBps: 512 * KIB, perDownloadBps: 0 });
    await delay(1_200);
    const lowered = await measure([segmented, single], 2_000);
    expect(lowered[0] + lowered[1]).toBeGreaterThan(512 * KIB * 0.6);
    expect(lowered[0] + lowered[1]).toBeLessThan(512 * KIB * 1.4);

    const removedAt = performance.now();
    setProxyWorkerSpeedLimits({ globalBps: 0, perDownloadBps: 0 });
    await Promise.all([segmented.result, single.result]);
    expect(performance.now() - removedAt).toBeLessThan(6_000);
    const expected = sha256(content);
    expect(await sha256File(segmentedPath)).toBe(expected);
    expect(await sha256File(singlePath)).toBe(expected);
  }, 40_000);

  it("limits every download on its own and keeps both limits after a worker crash", async () => {
    const content = createContent(32 * MIB, 2);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    configureProxyWorker({ totalConnectionLimit: 16, speedLimitBps: 0, perDownloadSpeedLimitBps: MIB });
    const start = async (suffix: string): Promise<Transfer[]> => [
      startSegmented(url, path.join(directory, `segmented-${suffix}.bin`), proxyListPath),
      startStream(await openSingle(url, proxyListPath, `single-${suffix}`), path.join(directory, `single-${suffix}.bin`), content.length)
    ];
    const first = await start("first");
    await delay(1_200);
    for (const rate of await measure(first, 2_000)) {
      expect(rate).toBeGreaterThan(MIB * 0.7);
      expect(rate).toBeLessThan(MIB * 1.35);
    }
    const crashedPid = getProxyDownloadWorkerPid()!;
    process.kill(crashedPid);
    await Promise.allSettled(first.map((transfer) => transfer.result));
    setProxyWorkerSpeedLimits({ globalBps: MIB, perDownloadBps: 768 * KIB });
    const second = await start("second");
    expect(getProxyDownloadWorkerPid()).not.toBe(crashedPid);
    await delay(1_200);
    const rates = await measure(second, 2_000);
    expect(rates[0] + rates[1]).toBeGreaterThan(MIB * 0.7);
    expect(rates[0] + rates[1]).toBeLessThan(MIB * 1.3);
    second.forEach((transfer) => transfer.controller.abort("test_end"));
    await Promise.allSettled(second.map((transfer) => transfer.result));
  }, 40_000);

  it("counts small single downloads that fit into one read batch against the global limit", async () => {
    const fileBytes = 200 * KIB;
    const content = createContent(fileBytes, 9);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 1);
    setProxyWorkerSpeedLimits({ globalBps: MIB, perDownloadBps: 0 });
    const warmUp = startStream(await openSingle(url, proxyListPath, "warm-up"), path.join(directory, "warm-up.bin"), fileBytes);
    await warmUp.result;
    const files = 12;
    const startedAt = performance.now();
    for (let index = 0; index < files; index += 1) {
      const targetPath = path.join(directory, `small-${index}.bin`);
      const seen: WorkerStreamProgress[] = [];
      await startStream(await openSingle(url, proxyListPath, `small-${index}`), targetPath, fileBytes, seen, { canFinishEarly: index % 2 === 0 }).result;
      expect(await sha256File(targetPath)).toBe(sha256(content));
    }
    const rate = (files * fileBytes * 1_000) / (performance.now() - startedAt);
    expect(rate).toBeLessThan(MIB * 1.25);
    expect(rate).toBeGreaterThan(MIB * 0.5);
  }, 30_000);

  it.each(["cancel", "limit removed"] as const)("ends the wait of a fully received single download at once: %s", async (event) => {
    const fileBytes = 48 * KIB;
    const content = createContent(fileBytes, 10);
    const url = await loopback.createFileServer(content, { chunkBytes: fileBytes });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 1);
    const targetPath = path.join(directory, "waiting.bin");
    setProxyWorkerSpeedLimits({ globalBps: 8 * KIB, perDownloadBps: 0 });
    let settled = false;
    const transfer = startStream(await openSingle(url, proxyListPath, "waiting"), targetPath, fileBytes);
    transfer.result.then(() => { settled = true; }, () => { settled = true; });
    await expect.poll(() => transfer.bytes, { timeout: 5_000 }).toBe(fileBytes);
    await delay(500);
    expect(settled).toBe(false);
    const endedAt = performance.now();
    if (event === "cancel") {
      transfer.controller.abort("test_cancel");
      await expect(transfer.result).rejects.toThrow("aborted");
    } else {
      setProxyWorkerSpeedLimits({ globalBps: 0, perDownloadBps: 0 });
      await transfer.result;
      expect(await sha256File(targetPath)).toBe(sha256(content));
    }
    expect(performance.now() - endedAt).toBeLessThan(1_500);
  }, 20_000);

  it("keeps an explicit limit of one segmented download beside an unlimited one", async () => {
    const content = createContent(24 * MIB, 3);
    const url = await loopback.createFileServer(content, { bytesPerSecond: 4 * MIB });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    const capped = startSegmented(url, path.join(directory, "capped.bin"), proxyListPath, { connections: 2, speedLimitBps: 512 * KIB });
    const free = startSegmented(url, path.join(directory, "free.bin"), proxyListPath, { connections: 2 });
    await delay(800);
    const rates = await measure([capped, free], 1_500);
    expect(rates[0]).toBeLessThan(512 * KIB * 1.5);
    expect(rates[1]).toBeGreaterThan(MIB);
    [capped, free].forEach((transfer) => transfer.controller.abort("test_end"));
    await Promise.allSettled([capped.result, free.result]);
  }, 30_000);

  it.each(["direct", "proxy"] as const)("never reports a throttled %s download as stalled, slow or waiting and releases the pause on a change", async (kind) => {
    const content = createContent(3 * MIB, 4);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const handle = kind === "direct"
      ? await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 })
      : await openSingle(url, await loopback.createProxyList(directory, 2), "slow-single");
    const targetPath = path.join(directory, "slow.bin");
    const seen: WorkerStreamProgress[] = [];
    const transfer = startStream(handle, targetPath, content.length, seen, {
      speedLimitBps: 8 * KIB,
      stallTimeoutMs: 1_000,
      lowThroughputTimeoutMs: 1_000,
      lowThroughputMinBytes: 256 * KIB
    });
    await delay(4_000);
    expect(transfer.bytes).toBeLessThan(256 * KIB);
    expect(seen.length).toBeGreaterThan(10);
    expect(seen.some((progress) => progress.waitingForData || progress.diskBusy)).toBe(false);
    const raisedAt = performance.now();
    handle.setSpeedLimit(20 * MIB);
    await transfer.result;
    expect(performance.now() - raisedAt).toBeLessThan(2_500);
    expect(await sha256File(targetPath)).toBe(sha256(content));
  }, 30_000);

  it("lowers and removes the limit of a running direct download at once and keeps small rates accurate", async () => {
    const content = createContent(24 * MIB, 5);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const targetPath = path.join(directory, "direct.bin");
    const handle = await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 });
    const transfer = startStream(handle, targetPath, content.length, [], { speedLimitBps: 4 * MIB });
    await delay(500);
    const [first] = await measure([transfer], 1_500);
    expect(first).toBeGreaterThan(4 * MIB * 0.8);
    expect(first).toBeLessThan(4 * MIB * 1.2);
    handle.setSpeedLimit(100 * KIB);
    await delay(500);
    const [small] = await measure([transfer], 3_500);
    expect(small).toBeGreaterThan(100 * KIB * 0.6);
    expect(small).toBeLessThan(100 * KIB * 1.4);
    const removedAt = performance.now();
    handle.setSpeedLimit(0);
    await transfer.result;
    expect(performance.now() - removedAt).toBeLessThan(3_000);
    expect(await sha256File(targetPath)).toBe(sha256(content));
  }, 30_000);

  it("shares both limits in inline mode", async () => {
    process.env.MDD_PROXY_WORKER = "inline";
    const content = createContent(4 * MIB, 6);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    setProxyWorkerSpeedLimits({ globalBps: 4 * MIB, perDownloadBps: 3 * MIB });
    const startedAt = performance.now();
    const segmentedPath = path.join(directory, "inline-segmented.bin");
    const singlePath = path.join(directory, "inline-single.bin");
    await Promise.all([
      startSegmented(url, segmentedPath, proxyListPath, { connections: 2 }).result,
      startStream(await openSingle(url, proxyListPath, "inline"), singlePath, content.length).result
    ]);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeGreaterThan(1_700);
    expect(elapsedMs).toBeLessThan(3_500);
    expect(await sha256File(segmentedPath)).toBe(sha256(content));
    expect(await sha256File(singlePath)).toBe(sha256(content));
  }, 30_000);
});
