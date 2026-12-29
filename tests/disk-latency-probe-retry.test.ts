import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiskLatencyProbe, sharedDiskWritePacer } from "../src/main/disk-write-pacer";
import { downloadWithProxySegments } from "../src/main/proxy-segmented-download";
import { createContent, delay, KIB, LoopbackDownloads, MIB } from "./support/loopback-downloads";

const loopback = new LoopbackDownloads();

afterEach(async () => {
  vi.restoreAllMocks();
  sharedDiskWritePacer.setLimitBps(0);
  await loopback.cleanup();
});

describe("latency probe and reloaded segments", () => {
  it("never puts rejected data back over a segment that was loaded again", async () => {
    const content = createContent(MIB, 51);
    let badAnswerSent = false;
    const url = await loopback.createRangeServer(content, (response, body) => {
      if (badAnswerSent || body.length <= 8 * KIB) return false;
      badAnswerSent = true;
      const corrupted = Buffer.from(body);
      corrupted.fill(0, corrupted.length - 8 * KIB);
      response.end(corrupted);
      return true;
    });
    const directory = await loopback.createDirectory();
    const proxyListPath = await loopback.createProxyList(directory, 4);
    const originalOpen = fs.promises.open.bind(fs.promises);
    let delayedProbes = 0;
    vi.spyOn(fs.promises, "open").mockImplementation((async (...values: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...values);
      if (typeof values[1] === "number") {
        const write = handle.write.bind(handle) as (...parts: unknown[]) => Promise<unknown>;
        handle.write = (async (...parts: unknown[]) => {
          delayedProbes += 1;
          await delay(400);
          return write(...parts);
        }) as typeof handle.write;
      }
      return handle;
    }) as typeof fs.promises.open);
    const afterWrite = DiskLatencyProbe.prototype.afterWrite;
    vi.spyOn(DiskLatencyProbe.prototype, "afterWrite").mockImplementation(function (this: DiskLatencyProbe, block, position) {
      if (block.subarray(block.length - 4 * KIB).every((value) => value === 0)) afterWrite.call(this, block, position);
    });
    sharedDiskWritePacer.setLimitBps(500 * MIB);
    const retries: string[] = [];
    const targetPath = path.join(directory, "reloaded.bin");
    const result = await downloadWithProxySegments({
      directUrl: url,
      targetPath,
      proxyListPath,
      connections: 2,
      minSegmentBytes: 256 * KIB,
      signal: new AbortController().signal,
      onValidationRetry: (event) => retries.push(event.reason)
    });
    expect(result).toMatchObject({ status: "completed" });
    expect(retries).toEqual(["zero_run_mismatch"]);
    expect(delayedProbes).toBe(1);
    expect((await fs.promises.readFile(targetPath)).equals(content)).toBe(true);
  }, 20_000);
});
