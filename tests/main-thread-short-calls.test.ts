import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMainThreadStall } from "../src/main/main-thread-stall";
import { RuntimePerformance, type ShortOperations } from "../src/main/runtime-performance";

const sample = { at: 10_000, elapsedMs: 5_000, timerDelayMs: 3_100, maxDelayMs: 3_200, cpuPercent: 80 };

function busyFor(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}

const running: RuntimePerformance[] = [];

function createMonitor(intervalMs: number) {
  const windows: ShortOperations[] = [];
  const monitor = new RuntimePerformance();
  running.push(monitor);
  monitor.start((_sample, short) => windows.push(short), intervalMs);
  return { monitor, windows };
}

afterEach(() => {
  for (const monitor of running.splice(0)) monitor.stop();
});

describe("many short synchronous calls", () => {
  it("are summed up by name for the window that was blocked", async () => {
    const { monitor, windows } = createMonitor(100);
    for (let index = 0; index < 220; index += 1) monitor.measureSync("io.fs.existsSync", () => busyFor(5));
    for (let index = 0; index < 5; index += 1) monitor.measureSync("io.fs.statSync", () => busyFor(4));

    await vi.waitFor(() => expect(windows).toHaveLength(1), { timeout: 3_000 });

    const [exists, stat] = windows[0].operations.filter((entry) => !entry.operation.startsWith("gc."));
    expect(exists).toMatchObject({ operation: "io.fs.existsSync", count: 220 });
    expect(exists.totalMs).toBeGreaterThanOrEqual(1_095);
    expect(stat).toMatchObject({ operation: "io.fs.statSync", count: 5 });
    expect(windows[0].coveredMs).toBeGreaterThanOrEqual(1_110);
  });

  it("start from zero in the next window", async () => {
    const { monitor, windows } = createMonitor(100);
    monitor.measureSync("io.fs.existsSync", () => busyFor(20));
    await new Promise((resolve) => setTimeout(resolve, 260));
    for (let index = 0; index < 30; index += 1) monitor.measureSync("io.fs.lstatSync", () => busyFor(40));
    await vi.waitFor(() => expect(windows).toHaveLength(1), { timeout: 3_000 });
    expect(windows[0].operations.map((entry) => entry.operation)).not.toContain("io.fs.existsSync");
    expect(windows[0].operations).toContainEqual(expect.objectContaining({ operation: "io.fs.lstatSync", count: 30 }));
  });

  it("cover time only once when they are nested and leave long calls to their own list", async () => {
    const { monitor, windows } = createMonitor(100);
    monitor.measureSync("settings.write", () => {
      for (let index = 0; index < 40; index += 1) monitor.measureSync("io.fs.writeSync", () => busyFor(5));
    });
    for (let index = 0; index < 30; index += 1) {
      monitor.measureSync("log.write", () => monitor.measureSync("io.fs.appendFileSync", () => busyFor(30)));
    }
    await vi.waitFor(() => expect(windows).toHaveLength(1), { timeout: 3_000 });

    const names = windows[0].operations.map((entry) => entry.operation);
    expect(names).not.toContain("settings.write");
    expect(names).toEqual(expect.arrayContaining(["log.write", "io.fs.appendFileSync", "io.fs.writeSync"]));
    expect(windows[0].coveredMs).toBeGreaterThanOrEqual(895);
    expect(windows[0].coveredMs).toBeLessThan(1_100);
  });

  it("are counted correctly after a call that threw", async () => {
    const { monitor, windows } = createMonitor(100);
    expect(() => monitor.measureSync("io.fs.openSync", () => {
      busyFor(10);
      throw new Error("ENOENT");
    })).toThrow("ENOENT");
    for (let index = 0; index < 25; index += 1) monitor.measureSync("io.fs.readSync", () => busyFor(45));
    await vi.waitFor(() => expect(windows).toHaveLength(1), { timeout: 3_000 });
    expect(windows[0].coveredMs).toBeGreaterThanOrEqual(1_130);
  });
});

describe("the log line about a blocked main thread", () => {
  it("names the short calls with sum and count", () => {
    const line = formatMainThreadStall(
      sample,
      [{ operation: "io.fs.readdirSync", startedAt: 6_000, durationMs: 900 }],
      {
        coveredMs: 2_100,
        operations: [
          { operation: "io.fs.existsSync", count: 2_300, totalMs: 1_640.4 },
          { operation: "io.fs.statSync", count: 910, totalMs: 460 },
          { operation: "io.fs.closeSync", count: 12, totalMs: 1.2 }
        ]
      }
    );

    expect(line).toBe("Hauptthread verzögert: maxDelayMs=3200, timerDelayMs=3100, cpuPercent=80, "
      + "blockierend=io.fs.readdirSync 900 ms (1x), "
      + "kurzeAufrufe=io.fs.existsSync 1640 ms (2300x); io.fs.statSync 460 ms (910x), nichtZugeordnetMs=200");
  });

  it("stays as short as before when only negligible calls ran", () => {
    const line = formatMainThreadStall(sample, [], { coveredMs: 3, operations: [{ operation: "io.fs.statSync", count: 4, totalMs: 3 }] });
    expect(line).toContain("blockierend=keine erfasste Operation, nichtZugeordnetMs=3197");
  });
});
