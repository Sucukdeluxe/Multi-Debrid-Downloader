import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkerDownload, shutdownDownloadWorkers, type WorkerDownloadHandle, type WorkerStreamProgress } from "../src/main/download-worker-host";
import { sharedDiskWritePacer } from "../src/main/disk-write-pacer";
import { extractionLimiter } from "../src/main/extraction-limiter";
import { setProcessingBudget } from "../src/main/processing-budget";
import {
  beginMainProcessDiskWrites,
  downloadWithProxySegmentsInWorker,
  getDiskPacingPerformance,
  getProxyDownloadWorkerPid,
  getProxyWorkerDiskPacingState,
  getProxyWorkerTransferSnapshot,
  openSingleProxyWorkerDownload,
  setDiskPacingDirectories,
  setProxyWorkerDiskPacing,
  setProxyWorkerSpeedLimits,
  shutdownProxyDownloadWorker
} from "../src/main/proxy-download-host";
import { createContent, delay, KIB, LoopbackDownloads, MIB, sha256, sha256File, streamOptions } from "./support/loopback-downloads";

const loopback = new LoopbackDownloads();

afterEach(async () => {
  delete process.env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS;
  setDiskPacingDirectories({ downloadDirs: [], extractDirs: [] });
  setProxyWorkerDiskPacing({ activeExtractions: 0 });
  setProxyWorkerSpeedLimits({ globalBps: 0, perDownloadBps: 0 });
  setProcessingBudget({ downloadWrites: 3, remux: 1 });
  await shutdownProxyDownloadWorker();
  await shutdownDownloadWorkers();
  await loopback.cleanup();
});

type Kind = "direct" | "single" | "segmented";

interface Transfer {
  readonly diskBytes: number;
  readonly progress: WorkerStreamProgress[];
  readonly diskActivity: boolean[];
  readonly pacing: boolean[];
  readonly controller: AbortController;
  readonly result: Promise<unknown>;
  readonly handle?: WorkerDownloadHandle;
}

async function start(kind: Kind, url: string, targetPath: string, totalBytes: number, proxyListPath: string, patch = {}): Promise<Transfer> {
  const controller = new AbortController();
  const progress: WorkerStreamProgress[] = [];
  const diskActivity: boolean[] = [];
  const pacing: boolean[] = [];
  const state = { diskBytes: 0 };
  let handle: WorkerDownloadHandle | undefined;
  let result: Promise<unknown>;
  if (kind === "segmented") {
    result = downloadWithProxySegmentsInWorker({
      directUrl: url,
      targetPath,
      proxyListPath,
      connections: 4,
      totalConnectionLimit: 16,
      downloadId: targetPath,
      minSegmentBytes: MIB,
      progressIntervalMs: 100,
      signal: controller.signal,
      onDiskActivity: (active) => { diskActivity.push(active); },
      onDiskPacing: (active) => { pacing.push(active); },
      onProgress: (_delta, downloaded) => { state.diskBytes = downloaded; }
    });
  } else {
    handle = kind === "direct"
      ? await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 })
      : await openSingleProxyWorkerDownload({ url, headers: {}, proxyListPath, proxyIndex: 1, downloadId: targetPath, connectTimeoutMs: 5_000 });
    result = handle.streamToFile(streamOptions(targetPath, totalBytes, {
      signal: controller.signal,
      onProgress: (entry) => {
        progress.push(entry);
        state.diskBytes = entry.diskWritten;
      },
      ...patch
    }));
  }
  result.catch(() => {});
  return { get diskBytes() { return state.diskBytes; }, progress, diskActivity, pacing, controller, result, handle };
}

async function diskRate(transfers: Transfer[], durationMs: number): Promise<number> {
  const total = (): number => transfers.reduce((sum, transfer) => sum + transfer.diskBytes, 0);
  const before = total();
  const startedAt = performance.now();
  await delay(durationMs);
  return ((total() - before) * 1_000) / (performance.now() - startedAt);
}

describe("paced download writes", () => {
  it("keeps every byte while the write cap and the speed limit change all the time", async () => {
    const content = createContent(40 * MIB + 777, 11);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 40 * MIB });
    const targets = (["direct", "single", "segmented"] as const).map((kind) => ({ kind, filePath: path.join(directory, `${kind}.bin`) }));
    const transfers = await Promise.all(targets.map(({ kind, filePath }) => start(kind, url, filePath, content.length, proxyListPath)));
    let running = true;
    const finished = Promise.all(transfers.map((transfer) => transfer.result)).finally(() => { running = false; });
    const caps = [40, 0, 3, 90, 12, 0, 25];
    const limits = [0, 30, 4, 60, 15];
    for (let step = 0; running && step < 400; step += 1) {
      const capMib = caps[step % caps.length];
      setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: capMib * MIB });
      const globalBps = limits[step % limits.length] * MIB;
      setProxyWorkerSpeedLimits({ globalBps, perDownloadBps: globalBps / 2 });
      transfers.forEach((transfer) => transfer.handle?.setSpeedLimit(globalBps));
      await delay(15 + (step % 4) * 20);
    }
    setProxyWorkerDiskPacing({ activeExtractions: 0 });
    setProxyWorkerSpeedLimits({ globalBps: 0, perDownloadBps: 0 });
    transfers.forEach((transfer) => transfer.handle?.setSpeedLimit(0));
    await finished;
    const expected = sha256(content);
    for (const { filePath } of targets) expect(await sha256File(filePath)).toBe(expected);
  }, 60_000);

  it("divides one total between direct workers and the proxy worker and gives unused shares to the busy one", async () => {
    const content = createContent(64 * MIB, 12);
    const fastUrl = await loopback.createFileServer(content);
    const slowUrl = await loopback.createFileServer(content, { bytesPerSecond: 256 * KIB, chunkBytes: 16 * KIB });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    const totalBps = 8 * MIB;
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: totalBps });
    const transfers = [
      await start("direct", slowUrl, path.join(directory, "slow.bin"), content.length, proxyListPath),
      await start("direct", fastUrl, path.join(directory, "fast.bin"), content.length, proxyListPath),
      await start("single", slowUrl, path.join(directory, "slow-proxy.bin"), content.length, proxyListPath)
    ];
    await delay(2_000);
    const fastRate = await diskRate([transfers[1]], 2_000);
    expect(fastRate).toBeGreaterThan(totalBps * 0.6);
    const writers = getDiskPacingPerformance().writers;
    expect(writers).toHaveLength(3);
    expect(writers.reduce((sum, writer) => sum + writer.shareBps, 0)).toBeLessThanOrEqual(totalBps);
    const second = await start("segmented", fastUrl, path.join(directory, "segmented.bin"), content.length, proxyListPath);
    transfers.push(second);
    await delay(1_500);
    expect(await diskRate(transfers, 2_500)).toBeLessThan(totalBps * 1.25);
    transfers.forEach((transfer) => transfer.controller.abort("test_end"));
    await Promise.allSettled(transfers.map((transfer) => transfer.result));
    expect(getDiskPacingPerformance().writers).toHaveLength(0);
  }, 40_000);

  it.each(["direct", "single", "segmented"] as const)("reports a %s download that waits for the pacer separately and cancels it at once", async (kind) => {
    const content = createContent(24 * MIB, 13);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    const targetPath = path.join(directory, "waiting.bin");
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 160 * KIB });
    const transfer = await start(kind, url, targetPath, content.length, proxyListPath, { stallTimeoutMs: 1_000, lowThroughputTimeoutMs: 1_000, lowThroughputMinBytes: 4 * MIB });
    await delay(3_200);
    if (kind === "segmented") {
      expect(transfer.pacing).toContain(true);
      expect(getProxyWorkerTransferSnapshot().downloadWrites.waiting).toBe(0);
      expect(transfer.diskActivity.at(-1)).toBe(false);
    } else {
      expect(transfer.progress.some((entry) => entry.diskPaced)).toBe(true);
      expect(transfer.progress.some((entry) => entry.diskBusy || entry.waitingForData)).toBe(false);
    }
    const performanceState = getDiskPacingPerformance();
    expect(performanceState).toMatchObject({ mode: "fixed", capBps: 160 * KIB, activeExtractions: 1 });
    expect(performanceState.waitingWriters).toBeGreaterThan(0);
    const cancelledAt = performance.now();
    transfer.controller.abort("user_cancel");
    const error = await transfer.result.then(() => null, (reason: Error & { written?: number }) => reason);
    expect(String(error)).toContain("aborted");
    expect(performance.now() - cancelledAt).toBeLessThan(1_500);
    if (kind === "segmented") {
      expect((await fs.promises.readdir(directory)).filter((name) => name.includes("waiting.bin"))).toEqual([]);
      return;
    }
    const written = Number(error?.written);
    expect(written).toBeGreaterThan(0);
    const partial = await fs.promises.readFile(targetPath);
    expect(partial.length).toBe(written);
    expect(partial.equals(content.subarray(0, written))).toBe(true);
    setProxyWorkerDiskPacing({ activeExtractions: 0 });
    const resumedHandle = kind === "direct"
      ? await openWorkerDownload({ url, headers: { Range: `bytes=${written}-` }, connectTimeoutMs: 5_000 })
      : await openSingleProxyWorkerDownload({ url, headers: { Range: `bytes=${written}-` }, proxyListPath, proxyIndex: 1, connectTimeoutMs: 5_000 });
    await resumedHandle.streamToFile(streamOptions(targetPath, content.length, { writeMode: "a", existingBytes: written, preAllocateBytes: 0 }));
    expect(await sha256File(targetPath)).toBe(sha256(content));
  }, 40_000);

  it("replays cap and speed limit into a new worker after a crash", async () => {
    const content = createContent(16 * MIB, 14);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 3 * MIB });
    setProxyWorkerSpeedLimits({ globalBps: 200 * MIB, perDownloadBps: 0 });
    const crashed = await start("segmented", url, path.join(directory, "crashed.bin"), content.length, proxyListPath);
    await expect.poll(() => crashed.diskBytes, { timeout: 5_000 }).toBeGreaterThan(0);
    process.kill(getProxyDownloadWorkerPid()!);
    await expect(crashed.result).rejects.toThrow();
    expect(getProxyWorkerTransferSnapshot().diskPacing).toEqual({ activeExtractions: 1, maxWriteBps: 3 * MIB });
    const targetPath = path.join(directory, "second.bin");
    const second = await start("segmented", url, targetPath, content.length, proxyListPath);
    await delay(1_200);
    expect(await diskRate([second], 2_000)).toBeLessThan(3 * MIB * 1.4);
    setProxyWorkerDiskPacing({ activeExtractions: 0 });
    await second.result;
    expect(await sha256File(targetPath)).toBe(sha256(content));
  }, 40_000);

  it.each([
    ["speed limit", 2, 8],
    ["write cap", 8, 2]
  ])("follows the lower value when the %s is lower", async (_name, limitMib, capMib) => {
    const content = createContent(48 * MIB, 15);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: capMib * MIB });
    setProxyWorkerSpeedLimits({ globalBps: limitMib * MIB, perDownloadBps: 0 });
    const transfer = await start("single", url, path.join(directory, "both.bin"), content.length, proxyListPath);
    await delay(1_200);
    const rate = await diskRate([transfer], 2_500);
    expect(rate).toBeGreaterThan(2 * MIB * 0.7);
    expect(rate).toBeLessThan(2 * MIB * 1.35);
    transfer.controller.abort("test_end");
    await Promise.allSettled([transfer.result]);
  }, 30_000);

  it("fails a direct download instead of losing a block when a paced write breaks unexpectedly", async () => {
    const content = createContent(4 * MIB, 17);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const source = await fs.promises.readFile(path.resolve(__dirname, "../resources/download-stream-worker.cjs"), "utf8");
    const call = "await workerDiskWritePacer.consume(slice.length, writeAbort.signal);";
    expect(source.split(call)).toHaveLength(2);
    await fs.promises.writeFile(
      path.join(directory, "download-stream-worker.cjs"),
      source.replace(call, "if (flushedWritten > 0) throw new Error(\"broken_block\");"),
      "utf8"
    );
    const runtime = process as NodeJS.Process & { resourcesPath?: string };
    const previousPath = runtime.resourcesPath;
    runtime.resourcesPath = directory;
    try {
      setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 100 * MIB });
      const targetPath = path.join(directory, "broken.bin");
      const handle = await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 });
      const error = await handle.streamToFile(streamOptions(targetPath, content.length)).then(() => null, (reason: Error & { written?: number }) => reason);
      expect(error?.message).toBe("broken_block");
      const partial = await fs.promises.readFile(targetPath);
      expect(partial.length).toBe(error?.written);
      expect(partial.equals(content.subarray(0, partial.length))).toBe(true);
    } finally {
      runtime.resourcesPath = previousPath;
    }
  }, 20_000);

  it("measures the disk while pacing with the adaptive cap", async () => {
    const content = createContent(64 * MIB, 16);
    const url = await loopback.createFileServer(content, { bytesPerSecond: 4 * MIB });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    const release = await extractionLimiter.acquire(1);
    try {
      const transfers = [
        await start("direct", url, path.join(directory, "direct.bin"), content.length, proxyListPath),
        await start("segmented", url, path.join(directory, "segmented.bin"), content.length, proxyListPath)
      ];
      await expect.poll(() => getDiskPacingPerformance().diskLatencyMs, { timeout: 8_000 }).toBeGreaterThan(0);
      expect(getDiskPacingPerformance()).toMatchObject({
        mode: "adaptive",
        activeExtractions: 1,
        separateVolumes: false,
        downloadWrites: { baseLimit: 3, effectiveLimit: 2 }
      });
      transfers.forEach((transfer) => transfer.controller.abort("test_end"));
      await Promise.allSettled(transfers.map((transfer) => transfer.result));
    } finally {
      release();
    }
  }, 30_000);
});

describe("pacing state", () => {
  it("holds the cap for a moment after an extraction so that the next archive does not toggle it", async () => {
    const releaseFirst = await extractionLimiter.acquire(1);
    expect(getProxyWorkerDiskPacingState()).toMatchObject({ activeExtractions: 1, maxWriteBps: 150 * MIB });
    releaseFirst();
    expect(getDiskPacingPerformance()).toMatchObject({ activeExtractions: 0, capBps: 150 * MIB, releasePending: true });
    await delay(700);
    const releaseSecond = await extractionLimiter.acquire(1);
    expect(getDiskPacingPerformance().releasePending).toBe(false);
    await delay(1_200);
    expect(getProxyWorkerDiskPacingState().maxWriteBps).toBe(150 * MIB);
    releaseSecond();
    await expect.poll(() => getProxyWorkerDiskPacingState().maxWriteBps, { timeout: 3_000 }).toBe(0);
    expect(getDiskPacingPerformance()).toMatchObject({ mode: "off", releasePending: false });
  });

  it("does not pace when extraction and downloads use different drives", async () => {
    const release = await extractionLimiter.acquire(1);
    try {
      setDiskPacingDirectories({ downloadDirs: ["C:\\Downloads"], extractDirs: ["D:\\Entpackt"] });
      expect(getDiskPacingPerformance()).toMatchObject({ separateVolumes: true, capBps: 0 });
      setDiskPacingDirectories({ downloadDirs: ["C:\\Downloads", "D:\\Andere"], extractDirs: ["D:\\Entpackt"] });
      expect(getDiskPacingPerformance()).toMatchObject({ separateVolumes: false, capBps: 150 * MIB });
      setDiskPacingDirectories({ downloadDirs: ["C:\\Downloads"], extractDirs: [] });
      expect(getDiskPacingPerformance().separateVolumes).toBe(false);
    } finally {
      release();
    }
  });

  it("measures the demand of main process writers and gives their unused share away", async () => {
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 2 * MIB });
    const endWrites = beginMainProcessDiskWrites();
    const controller = new AbortController();
    try {
      const wait = expect(sharedDiskWritePacer.consume(64 * MIB, controller.signal, "aborted:test_end")).rejects.toThrow("aborted:test_end");
      await expect.poll(() => getDiskPacingPerformance().writers[0], { timeout: 3_000 }).toMatchObject({ id: "main", waiting: 1, shareBps: 2 * MIB });
      await expect.poll(() => getDiskPacingPerformance().writers[0].usedBps, { timeout: 3_000 }).toBeGreaterThan(MIB);
      controller.abort();
      await wait;
      await expect.poll(() => getDiskPacingPerformance().waitingWriters, { timeout: 2_000 }).toBe(0);
    } finally {
      endWrites();
    }
  });

  it("counts writers of the main process", () => {
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 10 * MIB });
    const endFirst = beginMainProcessDiskWrites();
    const endSecond = beginMainProcessDiskWrites();
    endFirst();
    endFirst();
    expect(getDiskPacingPerformance().writers.map((writer) => writer.id)).toEqual(["main"]);
    endSecond();
    expect(getDiskPacingPerformance().writers).toEqual([]);
  });
});
