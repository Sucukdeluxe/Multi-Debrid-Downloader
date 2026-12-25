import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openWorkerDownload, shutdownDownloadWorkers } from "../src/main/download-worker-host";
import { noteHeldFileWrite, resetHeldFileWrites, shouldWriteThrough } from "../src/main/held-file-writes";
import { openSingleProxyWorkerDownload, shutdownProxyDownloadWorker } from "../src/main/proxy-download-host";
import { createContent, KIB, LoopbackDownloads, MIB, sha256, sha256File, streamOptions } from "./support/loopback-downloads";

const WRITE_THROUGH = process.platform === "win32" ? 0x04000000 : fs.constants.O_DSYNC;
const loopback = new LoopbackDownloads();
const workers: Worker[] = [];

beforeEach(() => resetHeldFileWrites());
afterEach(async () => {
  resetHeldFileWrites();
  for (const worker of workers.splice(0)) await worker.terminate();
  await shutdownProxyDownloadWorker();
  await shutdownDownloadWorkers();
  await loopback.cleanup();
});

interface Observed {
  flags: number[];
  progress: Array<{ diskBusy: boolean; writesHeld: boolean }>;
}

async function runStreamWorker(holdMs: number, patch: Record<string, unknown>): Promise<Observed> {
  const directory = await loopback.createDirectory();
  const content = createContent(12 * MIB, 5);
  const url = await loopback.createFileServer(content, { bytesPerSecond: 12 * MIB, chunkBytes: 256 * KIB });
  const target = path.join(directory, "file.bin");
  const hook = path.join(directory, "hook.cjs");
  fs.writeFileSync(hook, `
    const fs = require("node:fs");
    const { parentPort } = require("node:worker_threads");
    const { open, write } = fs;
    let held = false;
    fs.open = (file, flags, ...rest) => {
      if (String(file).endsWith("file.bin")) parentPort.postMessage({ type: "opened", flags });
      return open(file, flags, ...rest);
    };
    fs.write = (...values) => {
      const wait = held ? 0 : ${holdMs};
      held = true;
      setTimeout(() => write(...values), wait);
    };
  `);
  const worker = new Worker(path.resolve(__dirname, "../resources/download-stream-worker.cjs"), { execArgv: ["--require", hook] });
  workers.push(worker);
  const observed: Observed = { flags: [], progress: [] };
  await new Promise<void>((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", (message) => {
      if (message.type === "opened" && typeof message.flags === "number") observed.flags.push(message.flags);
      if (message.type === "progress") observed.progress.push(message);
      if (message.type === "headers") worker.postMessage({ type: "stream", id: 1, ...streamOptions(target, content.length, { diskBusyStatusThresholdMs: 1_500 }), ...patch });
      if (message.type === "done") resolve();
      if (message.type === "error" || message.type === "connect-error") reject(new Error(message.message));
    });
    worker.postMessage({ type: "connect", id: 1, url, headers: {}, connectTimeoutMs: 5_000 });
  });
  expect(await sha256File(target)).toBe(sha256(content));
  return observed;
}

describe("downloads while Windows holds back file writes", () => {
  it("reports a write that was held back, long before the disk counts as busy", async () => {
    const [held, normal] = await Promise.all([runStreamWorker(700, {}), runStreamWorker(0, {})]);
    expect(held.progress.some((entry) => entry.writesHeld)).toBe(true);
    expect(held.progress.some((entry) => entry.diskBusy)).toBe(false);
    expect(normal.progress.length).toBeGreaterThan(0);
    expect(normal.progress.some((entry) => entry.writesHeld)).toBe(false);
  });

  it("opens the file for direct writes only when asked to", async () => {
    const [through, cached] = await Promise.all([runStreamWorker(0, { writeThrough: true }), runStreamWorker(0, {})]);
    expect(through.flags.at(-1)! & WRITE_THROUGH).toBe(WRITE_THROUGH);
    expect(cached.flags.at(-1)! & WRITE_THROUGH).toBe(0);
  });

  it("starts with normal writes and remembers a held one for the next files", () => {
    expect(shouldWriteThrough()).toBe(false);
    noteHeldFileWrite();
    expect(shouldWriteThrough()).toBe(true);
  });

  it.each([false, true])("stores new, preallocated and resumed files completely (direct writes: %s)", async (direct) => {
    if (direct) noteHeldFileWrite();
    const content = createContent(9 * MIB + 321, 7);
    const url = await loopback.createFileServer(content);
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 2);
    const resumeAt = 3 * MIB + 17;
    const jobs = (["direct", "proxy"] as const).flatMap((kind) => (["plain", "preallocated", "resumed"] as const).map((variant) => ({ kind, variant, target: path.join(directory, `${kind}-${variant}.bin`) })));
    await Promise.all(jobs.map(async ({ kind, variant, target }) => {
      const resumed = variant === "resumed";
      fs.writeFileSync(target, resumed ? content.subarray(0, resumeAt) : Buffer.alloc(content.length + 999, 1));
      const headers: Record<string, string> = resumed ? { Range: `bytes=${resumeAt}-` } : {};
      const handle = kind === "direct"
        ? await openWorkerDownload({ url, headers, connectTimeoutMs: 5_000 })
        : await openSingleProxyWorkerDownload({ url, headers, proxyListPath, proxyIndex: 1, downloadId: target, connectTimeoutMs: 5_000 });
      await handle.streamToFile(streamOptions(target, content.length, {
        writeMode: resumed ? "a" : "w",
        existingBytes: resumed ? resumeAt : 0,
        preAllocateBytes: variant === "preallocated" ? content.length : 0
      }));
      expect(await sha256File(target), `${kind} ${variant}`).toBe(sha256(content));
    }));
  });
});
