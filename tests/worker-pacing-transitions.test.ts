import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkerDownload, shutdownDownloadWorkers, type WorkerStreamProgress } from "../src/main/download-worker-host";
import { extractionLimiter } from "../src/main/extraction-limiter";
import {
  downloadWithProxySegmentsInWorker,
  getDiskPacingPerformance,
  getProxyWorkerDiskPacingState,
  getProxyWorkerTransferSnapshot,
  openSingleProxyWorkerDownload,
  setProxyWorkerDiskPacing,
  shutdownProxyDownloadWorker
} from "../src/main/proxy-download-host";
import { createContent, delay, LoopbackDownloads, MIB, sha256, sha256File, streamOptions } from "./support/loopback-downloads";

const loopback = new LoopbackDownloads();

afterEach(async () => {
  delete process.env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS;
  setProxyWorkerDiskPacing({ activeExtractions: 0 });
  await shutdownProxyDownloadWorker();
  await shutdownDownloadWorkers();
  await loopback.cleanup();
});

function slowDiskPrefix(delayMs: number): string {
  return `{ const slowFs = require("node:fs"); const write = slowFs.write; slowFs.write = (...values) => { setTimeout(() => write(...values), ${delayMs}); }; }\n`;
}

async function withPatchedDirectWorker(directory: string, patch: (source: string) => string, run: () => Promise<void>): Promise<void> {
  const source = await fs.promises.readFile(path.resolve(__dirname, "../resources/download-stream-worker.cjs"), "utf8");
  await fs.promises.writeFile(path.join(directory, "download-stream-worker.cjs"), patch(source), "utf8");
  const runtime = process as NodeJS.Process & { resourcesPath?: string };
  const previousPath = runtime.resourcesPath;
  runtime.resourcesPath = directory;
  try {
    await run();
  } finally {
    runtime.resourcesPath = previousPath;
  }
}

describe("start and end of the write pacing", () => {
  it("keeps the file intact when the pacing starts while an unpaced block is still being written", async () => {
    const content = createContent(6 * MIB, 41);
    const url = await loopback.createFileServer(content, { bytesPerSecond: 6 * MIB });
    const directory = await loopback.createDirectory();
    await withPatchedDirectWorker(directory, (source) => slowDiskPrefix(150) + source, async () => {
      const targetPath = path.join(directory, "transition.bin");
      const handle = await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 });
      let started = false;
      await handle.streamToFile(streamOptions(targetPath, content.length, {
        onProgress: () => {
          if (started) return;
          started = true;
          setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 2_000 * MIB });
        }
      }));
      expect(started).toBe(true);
      expect(await sha256File(targetPath)).toBe(sha256(content));
    });
  }, 30_000);

  it.each([true, false])("keeps direct downloads intact with a probe after every block while the pacing toggles (preallocated: %s)", async (preallocated) => {
    const content = createContent(16 * MIB + 321, 44);
    const url = await loopback.createFileServer(content, { bytesPerSecond: 12 * MIB });
    const directory = await loopback.createDirectory();
    const interval = "const LATENCY_PROBE_INTERVAL_MS = 1000;";
    const patch = (source: string): string => {
      expect(source.split(interval)).toHaveLength(2);
      return slowDiskPrefix(25) + source.replace(interval, "const LATENCY_PROBE_INTERVAL_MS = -1;");
    };
    await withPatchedDirectWorker(directory, patch, async () => {
      const targets = ["one.bin", "two.bin", "three.bin"].map((name) => path.join(directory, name));
      let running = true;
      const downloads = Promise.all(targets.map(async (targetPath) => {
        const handle = await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 });
        await handle.streamToFile(streamOptions(targetPath, content.length, preallocated ? {} : { preAllocateBytes: 0 }));
      })).finally(() => { running = false; });
      downloads.catch(() => {});
      for (let step = 0; running && step < 600; step += 1) {
        setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: step % 2 === 0 ? 600 * MIB : 0 });
        await delay(15 + (step % 5) * 9);
      }
      await downloads;
      const expected = sha256(content);
      for (const targetPath of targets) expect(await sha256File(targetPath)).toBe(expected);
    });
  }, 40_000);

  it("paces a new direct worker after the previous one crashed", async () => {
    const content = createContent(24 * MIB, 45);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const limitBranch = "} else if (msg.type === \"limit\") {";
    const patch = (source: string): string => {
      expect(source.split(limitBranch)).toHaveLength(2);
      return source.replace(limitBranch, `${limitBranch}\n    if (msg.speedLimitBps === 1234) throw new Error("simulated_worker_crash");`);
    };
    await withPatchedDirectWorker(directory, patch, async () => {
      setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 3 * MIB });
      const crashing = await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 });
      const crashed = crashing.streamToFile(streamOptions(path.join(directory, "crashed.bin"), content.length));
      const rejected = expect(crashed).rejects.toThrow("simulated_worker_crash");
      await delay(200);
      crashing.setSpeedLimit(1234);
      await rejected;
      expect(getDiskPacingPerformance().writers).toEqual([]);
      const targetPath = path.join(directory, "second.bin");
      const second = await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 });
      let diskBytes = 0;
      const result = second.streamToFile(streamOptions(targetPath, content.length, { onProgress: (progress) => { diskBytes = progress.diskWritten; } }));
      result.catch(() => {});
      await delay(1_000);
      const before = diskBytes;
      const startedAt = performance.now();
      await delay(2_000);
      const rate = ((diskBytes - before) * 1_000) / (performance.now() - startedAt);
      expect(rate).toBeGreaterThan(3 * MIB * 0.6);
      expect(rate).toBeLessThan(3 * MIB * 1.4);
      expect(getDiskPacingPerformance().writers).toHaveLength(1);
      setProxyWorkerDiskPacing({ activeExtractions: 0 });
      await result;
      expect(await sha256File(targetPath)).toBe(sha256(content));
    });
  }, 30_000);

  it.each(["direct", "single"] as const)("reports a steady pacing state for a %s download", async (kind) => {
    const content = createContent(48 * MIB, 43);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 1);
    const controller = new AbortController();
    const states: WorkerStreamProgress[] = [];
    setProxyWorkerDiskPacing({ activeExtractions: 1, maxWriteBps: 4 * MIB });
    const handle = kind === "direct"
      ? await openWorkerDownload({ url, headers: {}, connectTimeoutMs: 5_000 })
      : await openSingleProxyWorkerDownload({ url, headers: {}, proxyListPath, proxyIndex: 1, connectTimeoutMs: 5_000 });
    const result = handle.streamToFile(streamOptions(path.join(directory, "steady.bin"), content.length, {
      signal: controller.signal,
      writeBufferSize: 160 * 1024,
      onProgress: (progress) => { states.push(progress); }
    }));
    result.catch(() => {});
    await delay(4_000);
    controller.abort("test_end");
    await Promise.allSettled([result]);
    const paced = states.map((state) => Boolean(state.diskPaced));
    expect(paced[0]).toBe(false);
    expect(paced.at(-1)).toBe(true);
    expect(paced.filter((state, index) => index > 0 && state !== paced[index - 1])).toHaveLength(1);
    expect(states.some((state) => state.diskBusy)).toBe(false);
  }, 20_000);

  it("keeps the proxy worker paced during the short release delay after an extraction", async () => {
    process.env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS = "4";
    const content = createContent(64 * MIB, 42);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 5);
    const controller = new AbortController();
    const releaseExtraction = await extractionLimiter.acquire(1);
    let diskBytes = 0;
    const result = downloadWithProxySegmentsInWorker({
      directUrl: url,
      targetPath: path.join(directory, "release.bin"),
      proxyListPath,
      connections: 4,
      minSegmentBytes: MIB,
      progressIntervalMs: 100,
      signal: controller.signal,
      onProgress: (_delta, downloaded) => { diskBytes = downloaded; }
    });
    result.catch(() => {});
    await expect.poll(() => diskBytes, { timeout: 8_000 }).toBeGreaterThan(MIB);
    releaseExtraction();
    await delay(200);
    const before = diskBytes;
    const startedAt = performance.now();
    await delay(900);
    const rate = ((diskBytes - before) * 1_000) / (performance.now() - startedAt);
    expect(getProxyWorkerDiskPacingState()).toMatchObject({ activeExtractions: 0, maxWriteBps: 4 * MIB });
    expect(getProxyWorkerTransferSnapshot().diskPacing).toEqual({ activeExtractions: 0, maxWriteBps: 4 * MIB });
    expect(rate).toBeLessThan(4 * MIB * 1.6);
    await expect.poll(() => getProxyWorkerTransferSnapshot().diskPacing.maxWriteBps, { timeout: 3_000 }).toBe(0);
    await result;
  }, 30_000);
});
