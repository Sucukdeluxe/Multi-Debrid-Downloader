import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DiskLatencyMeter,
  DiskLatencyProbe,
  DiskWritePacer,
  PacedShareWindow,
  resolveDefaultExtractWriteCapBps,
  resolveExtractWriteCapOverrideBps
} from "../src/main/disk-write-pacer";
import { CoarseClock } from "./support/coarse-clock";

type PacerLike = Pick<DiskWritePacer, "getLimitBps" | "getChunkSizeBytes" | "setLimitBps" | "consume" | "getStats">;

const MIB = 1024 * 1024;

function createFromWorkerSource<T>(factory: string): T {
  const source = fs.readFileSync(path.resolve(__dirname, "../resources/download-stream-worker.cjs"), "utf8");
  const start = source.indexOf("const MIN_PACED_CHUNK_BYTES");
  const end = source.indexOf("const workerDiskWritePacer = createDiskWritePacer();");
  if (start < 0 || end <= start) throw new Error("Pacer source not found in download-stream-worker.cjs");
  const build = new Function("performance", `${source.slice(start, end)}\nreturn ${factory}();`) as (clock: typeof performance) => T;
  return build(performance);
}

const implementations: Array<[string, () => PacerLike]> = [
  ["TypeScript class", () => new DiskWritePacer()],
  ["download-stream-worker copy", () => createFromWorkerSource<PacerLike>("createDiskWritePacer")]
];

type WindowLike = Pick<PacedShareWindow, "begin" | "end" | "isPaced">;

const windowImplementations: Array<[string, () => WindowLike]> = [
  ["TypeScript class", () => new PacedShareWindow()],
  ["download-stream-worker copy", () => createFromWorkerSource<WindowLike>("createPacedShareWindow")]
];

describe.each(windowImplementations)("share of the time spent waiting for the pacer: %s", (_name, create) => {
  let clock: CoarseClock;

  beforeEach(() => {
    clock = new CoarseClock(1);
    clock.install();
  });

  afterEach(() => {
    clock.uninstall();
  });

  function run(window: WindowLike, waitMs: number, freeMs: number, durationMs: number): boolean[] {
    const states: boolean[] = [];
    for (let elapsedMs = 0; elapsedMs < durationMs; elapsedMs += waitMs + freeMs) {
      window.begin();
      clock.nowMs += waitMs;
      if (freeMs > 0) window.end();
      states.push(window.isPaced());
      clock.nowMs += freeMs;
      states.push(window.isPaced());
    }
    return states;
  }

  function changes(states: boolean[]): number {
    return states.filter((state, index) => index > 0 && state !== states[index - 1]).length;
  }

  it("changes once and stays while most of the time is spent waiting", () => {
    const states = run(create(), 140, 60, 6_000);
    expect(states[0]).toBe(false);
    expect(states.at(-1)).toBe(true);
    expect(changes(states)).toBe(1);
  });

  it("does not switch back and forth around the threshold", () => {
    const window = create();
    run(window, 160, 40, 2_000);
    expect(window.isPaced()).toBe(true);
    const states = [run(window, 90, 110, 2_000), run(window, 105, 95, 2_000), run(window, 80, 120, 2_000)].flat();
    expect(new Set(states)).toEqual(new Set([true]));
    expect(run(window, 20, 180, 3_000).at(-1)).toBe(false);
  });

  it("ignores short waits and counts one long wait that has not ended", () => {
    const window = create();
    expect(new Set(run(window, 20, 180, 4_000))).toEqual(new Set([false]));
    window.begin();
    clock.nowMs += 2_500;
    expect(window.isPaced()).toBe(true);
    window.end();
    clock.nowMs += 1_100;
    expect(window.isPaced()).toBe(false);
  });
});

describe.each(implementations)("disk write pacer: %s", (_name, create) => {
  let clock: CoarseClock;

  beforeEach(() => {
    clock = new CoarseClock(15.625);
    clock.install();
  });

  afterEach(() => {
    clock.uninstall();
  });

  async function measureRate(pacer: PacerLike, blockBytes: number, seconds: number): Promise<number> {
    let writtenBytes = 0;
    let running = true;
    const writer = async (): Promise<void> => {
      while (running) {
        await pacer.consume(blockBytes);
        if (running) writtenBytes += blockBytes;
      }
    };
    void writer();
    void writer();
    await clock.advance(seconds * 1_000);
    running = false;
    pacer.setLimitBps(0);
    await clock.flush();
    return writtenBytes / seconds;
  }

  it.each([2, 37.5, 150, 300, 600])("keeps %s MiB/s with a 15.6 ms system timer", async (capMibps) => {
    const pacer = create();
    pacer.setLimitBps(capMibps * MIB);
    const blockBytes = pacer.getChunkSizeBytes(4 * MIB);
    const rate = await measureRate(pacer, blockBytes, 10);
    expect(rate).toBeGreaterThanOrEqual(capMibps * MIB * 0.95);
    expect(rate).toBeLessThanOrEqual(capMibps * MIB * 1.02);
  });

  it("never passes more than the rate plus one burst in any window", async () => {
    const pacer = create();
    const capBps = 150 * MIB;
    pacer.setLimitBps(capBps);
    const passes: Array<{ at: number; bytes: number }> = [];
    let running = true;
    void (async () => {
      while (running) {
        await pacer.consume(4 * MIB);
        passes.push({ at: clock.nowMs, bytes: 4 * MIB });
      }
    })();
    await clock.advance(3_000);
    running = false;
    pacer.setLimitBps(0);
    for (const first of passes) {
      const windowBytes = passes
        .filter((pass) => pass.at >= first.at && pass.at < first.at + 250)
        .reduce((sum, pass) => sum + pass.bytes, 0);
      expect(windowBytes).toBeLessThanOrEqual(capBps * 0.25 + capBps * 0.05 + 4 * MIB);
    }
  });

  it("serves waiting writers in arrival order", async () => {
    const pacer = create();
    pacer.setLimitBps(MIB);
    const order: number[] = [];
    const waits = [1, 2, 3, 4].map((id) => pacer.consume(256 * 1024).then(() => order.push(id)));
    expect(pacer.getStats().waiting).toBe(4);
    await clock.advance(2_000);
    await Promise.all(waits);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(pacer.getStats()).toMatchObject({ waiting: 0, paidBytes: MIB });
    expect(pacer.getStats().waitedMs).toBeGreaterThanOrEqual(950);
  });

  it("removes an aborted writer from the queue and lets the others continue", async () => {
    const pacer = create();
    pacer.setLimitBps(MIB);
    const controller = new AbortController();
    let reason = "first";
    const head = pacer.consume(512 * 1024);
    const aborted = pacer.consume(64 * MIB, controller.signal, () => `aborted:${reason}`);
    const last = pacer.consume(256 * 1024);
    const rejected = expect(aborted).rejects.toThrow("aborted:user_cancel");
    reason = "user_cancel";
    controller.abort();
    await rejected;
    expect(pacer.getStats().waiting).toBe(2);
    await clock.advance(1_000);
    await Promise.all([head, last]);
    await expect(pacer.consume(1, controller.signal, "aborted:late")).rejects.toThrow("aborted:late");
    expect(clock.pendingTimers()).toBe(0);
  });

  it("applies a new rate to writers that already wait", async () => {
    const pacer = create();
    pacer.setLimitBps(MIB);
    const startedAt = clock.nowMs;
    let finishedAt = 0;
    void pacer.consume(10 * MIB).then(() => { finishedAt = clock.nowMs; });
    await clock.advance(1_000);
    expect(finishedAt).toBe(0);
    pacer.setLimitBps(18 * MIB);
    await clock.advance(1_000);
    expect(finishedAt - startedAt).toBeGreaterThan(1_350);
    expect(finishedAt - startedAt).toBeLessThan(1_650);
  });

  it("releases every waiting writer at once when the rate becomes zero", async () => {
    const pacer = create();
    pacer.setLimitBps(64 * 1024);
    const waits = [pacer.consume(8 * MIB), pacer.consume(8 * MIB)];
    pacer.setLimitBps(0);
    await Promise.all(waits);
    await pacer.consume(64 * MIB);
    expect(pacer.getLimitBps()).toBe(0);
    expect(pacer.getStats().waiting).toBe(0);
    expect(clock.pendingTimers()).toBe(0);
  });

  it("keeps full write buffers at real rates and smaller blocks only at very low rates", () => {
    const pacer = create();
    expect(pacer.getChunkSizeBytes(4 * MIB)).toBe(4 * MIB);
    pacer.setLimitBps(150 * MIB);
    expect(pacer.getChunkSizeBytes(4 * MIB)).toBe(4 * MIB);
    pacer.setLimitBps(32 * MIB);
    expect(pacer.getChunkSizeBytes(4 * MIB)).toBe(4 * MIB);
    pacer.setLimitBps(2 * MIB);
    expect(pacer.getChunkSizeBytes(4 * MIB)).toBe(256 * 1024);
    pacer.setLimitBps(1_000);
    expect(pacer.getChunkSizeBytes(4 * MIB)).toBe(32 * 1024);
    expect(pacer.getChunkSizeBytes(1_000)).toBe(1_000);
  });
});

describe("write cap from the environment", () => {
  it.each([
    [undefined, null, 150 * MIB],
    ["", null, 150 * MIB],
    ["abc", null, 150 * MIB],
    ["0", 0, 0],
    ["-5", 0, 0],
    ["140", 140 * MIB, 140 * MIB],
    [" 0.5 ", 512 * 1024, 512 * 1024],
    ["0.001", 32 * 1024, 32 * 1024]
  ])("reads %s", (raw, override, effective) => {
    const env = raw === undefined ? {} : { MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS: raw };
    expect(resolveExtractWriteCapOverrideBps(env)).toBe(override);
    expect(resolveDefaultExtractWriteCapBps(env)).toBe(effective);
  });
});

describe("disk latency probe", () => {
  it("measures a small write-through write without changing the file and only while pacing is on", async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-latency-probe-"));
    try {
      const filePath = path.join(directory, "file.bin");
      const content = Buffer.alloc(64 * 1024);
      for (let index = 0; index < content.length; index += 1) content[index] = (index * 13) % 251;
      await fs.promises.writeFile(filePath, content);
      const meter = new DiskLatencyMeter(60_000);
      let paced = false;
      const probe = new DiskLatencyProbe(filePath, meter, () => paced);
      probe.afterWrite(content, 0);
      expect(meter.getStats().samples).toBe(0);
      paced = true;
      probe.afterWrite(content, 0);
      probe.afterWrite(content, 0);
      await probe.close();
      expect(meter.getStats().samples).toBe(1);
      expect(meter.getStats().totalMs).toBeGreaterThan(0);
      expect((await fs.promises.readFile(filePath)).equals(content)).toBe(true);
      const missing = new DiskLatencyMeter(0);
      const missingProbe = new DiskLatencyProbe(path.join(directory, "missing", "file.bin"), missing, () => true);
      missingProbe.afterWrite(content, 0);
      await missingProbe.close();
      expect(missing.getStats().samples).toBe(0);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });
});
