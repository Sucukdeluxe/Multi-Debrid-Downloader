import { describe, expect, it } from "vitest";
import { ADAPTIVE_WRITE_CAP, DiskWriteBudget, distributeWriteCap } from "../src/main/disk-write-budget";

const MIB = 1024 * 1024;

function createBudget() {
  const clock = { nowMs: 1_000 };
  const budget = new DiskWriteBudget(() => clock.nowMs);
  const shares = new Map<string, number>();
  const register = (id: string): void => {
    budget.registerWriter(id, (shareBps) => shares.set(id, shareBps));
    budget.setWriterActive(id, true);
  };
  return { budget, clock, shares, register };
}

interface WriterLoad {
  wantedBps: number;
  latencyMs?: number;
}

function simulate(context: ReturnType<typeof createBudget>, loads: Record<string, WriterLoad>, seconds: number): void {
  const totals = simulationTotals.get(context.budget) ?? new Map();
  simulationTotals.set(context.budget, totals);
  for (let step = 0; step < seconds * 4; step += 1) {
    context.clock.nowMs += 250;
    for (const [id, load] of Object.entries(loads)) {
      const total = totals.get(id) ?? { paidBytes: 0, waitedMs: 0, samples: 0, totalMs: 0 };
      const shareBps = context.shares.get(id) || Number.POSITIVE_INFINITY;
      const waits = load.wantedBps > shareBps;
      total.paidBytes += Math.min(load.wantedBps, shareBps) / 4;
      total.waitedMs += waits ? 250 * (1 - shareBps / load.wantedBps) : 0;
      if (load.latencyMs !== undefined) {
        total.samples += 1;
        total.totalMs += load.latencyMs;
      }
      totals.set(id, total);
      context.budget.report(id, {
        paidBytes: total.paidBytes,
        waitedMs: total.waitedMs,
        waiting: waits ? 1 : 0,
        latency: { samples: total.samples, totalMs: total.totalMs }
      });
    }
  }
}

const simulationTotals = new WeakMap<DiskWriteBudget, Map<string, { paidBytes: number; waitedMs: number; samples: number; totalMs: number }>>();

describe("distribution of the write cap", () => {
  it.each([
    [[{ usedBps: 0, hungry: true }]],
    [[{ usedBps: 0, hungry: true }, { usedBps: 0, hungry: false }, { usedBps: 0, hungry: false }, { usedBps: 0, hungry: false }]],
    [[{ usedBps: 90 * MIB, hungry: true }, { usedBps: 10 * MIB, hungry: false }]],
    [[{ usedBps: 200 * MIB, hungry: false }, { usedBps: 200 * MIB, hungry: false }]],
    [Array.from({ length: 40 }, () => ({ usedBps: 0, hungry: false }))]
  ])("never gives out more than the total", (writers) => {
    const shares = distributeWriteCap(150 * MIB, writers);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBeLessThanOrEqual(150 * MIB);
    expect(Math.min(...shares)).toBeGreaterThan(0);
  });

  it("gives a writer that waits nearly the whole cap while the others are idle", () => {
    const shares = distributeWriteCap(150 * MIB, [
      { usedBps: 37 * MIB, hungry: true },
      { usedBps: 0, hungry: false },
      { usedBps: 0, hungry: false },
      { usedBps: 0, hungry: false }
    ]);
    expect(shares[0]).toBeGreaterThan(150 * MIB * 0.8);
  });

  it("splits evenly between waiting writers and by need for a network-limited one", () => {
    const [first, second, limited] = distributeWriteCap(150 * MIB, [
      { usedBps: 60 * MIB, hungry: true },
      { usedBps: 60 * MIB, hungry: true },
      { usedBps: 10 * MIB, hungry: false }
    ]);
    expect(limited).toBeCloseTo(15 * MIB, -3);
    expect(first).toBe(second);
    expect(first).toBeCloseTo(67.5 * MIB, -3);
  });

  it("returns no cap for an unlimited total", () => {
    expect(distributeWriteCap(0, [{ usedBps: 1, hungry: true }])).toEqual([0]);
    expect(distributeWriteCap(1, [])).toEqual([]);
  });
});

describe("disk write budget", () => {
  it("shares one total between all active writers and follows the reported waits", () => {
    const context = createBudget();
    ["direct-1", "direct-2", "proxy"].forEach(context.register);
    expect(context.budget.setCap(150 * MIB)).toBe(150 * MIB);
    const sum = (): number => [...context.shares.values()].reduce((total, share) => total + share, 0);
    expect(sum()).toBeLessThanOrEqual(150 * MIB);
    expect(context.shares.get("proxy")).toBe(50 * MIB);
    simulate(context, {
      "direct-1": { wantedBps: 0 },
      "direct-2": { wantedBps: 10 * MIB },
      proxy: { wantedBps: 400 * MIB }
    }, 4);
    expect(context.shares.get("proxy")).toBeGreaterThan(120 * MIB);
    expect(sum()).toBeLessThanOrEqual(150 * MIB);
    context.budget.setWriterActive("direct-1", false);
    context.budget.setWriterActive("direct-2", false);
    expect(context.shares.get("proxy")).toBe(150 * MIB);
    context.budget.setCap(0);
    expect([...context.shares.values()]).toEqual([0, 0, 0]);
  });

  it("starts at 100 MiB/s, rises by about ten percent per second while the disk is fast and stops at the ceiling", () => {
    const context = createBudget();
    context.register("proxy");
    expect(ADAPTIVE_WRITE_CAP).toMatchObject({
      startBps: 100 * MIB,
      floorBps: 50 * MIB,
      ceilingBps: 200 * MIB,
      highLatencyMs: 25
    });
    expect(context.budget.setCap("adaptive")).toBe(100 * MIB);
    simulate(context, { proxy: { wantedBps: 500 * MIB, latencyMs: 2 } }, 3.5);
    expect(context.budget.getCapBps()).toBeGreaterThan(125 * MIB);
    expect(context.budget.getCapBps()).toBeLessThan(150 * MIB);
    simulate(context, { proxy: { wantedBps: 500 * MIB, latencyMs: 2 } }, 30);
    expect(context.budget.getCapBps()).toBe(ADAPTIVE_WRITE_CAP.ceilingBps);
    expect(context.shares.get("proxy")).toBe(ADAPTIVE_WRITE_CAP.ceilingBps);
  });

  it("does not raise a cap that nobody uses and holds it at medium latency", () => {
    const context = createBudget();
    context.register("proxy");
    context.budget.setCap("adaptive");
    simulate(context, { proxy: { wantedBps: 40 * MIB, latencyMs: 1 } }, 10);
    expect(context.budget.getCapBps()).toBe(100 * MIB);
    simulate(context, { proxy: { wantedBps: 500 * MIB, latencyMs: 18 } }, 10);
    expect(context.budget.getCapBps()).toBe(100 * MIB);
  });

  it("cuts the cap when latency reaches 25 ms, keeps the 50 MiB/s floor and starts the next extraction with the learned value", () => {
    const context = createBudget();
    context.register("proxy");
    context.budget.setCap("adaptive");
    simulate(context, { proxy: { wantedBps: 500 * MIB, latencyMs: 25 } }, 2.5);
    expect(context.budget.getCapBps()).toBeLessThan(100 * MIB);
    simulate(context, { proxy: { wantedBps: 500 * MIB, latencyMs: 120 } }, 20);
    expect(context.budget.getCapBps()).toBe(ADAPTIVE_WRITE_CAP.floorBps);
    context.budget.setCap(0);
    context.clock.nowMs += 30_000;
    expect(context.budget.setCap("adaptive")).toBe(ADAPTIVE_WRITE_CAP.floorBps);
    context.budget.setCap(0);
    context.clock.nowMs += 900_000;
    expect(context.budget.setCap("adaptive")).toBe(100 * MIB);
  });

  it("keeps a fixed cap whatever the latency is and ignores latency samples from before the pacing", () => {
    const context = createBudget();
    context.register("proxy");
    simulate(context, { proxy: { wantedBps: 0, latencyMs: 500 } }, 2);
    context.budget.setCap(100 * MIB);
    simulate(context, { proxy: { wantedBps: 500 * MIB, latencyMs: 500 } }, 5);
    expect(context.budget.getCapBps()).toBe(100 * MIB);
    context.budget.setCap("adaptive");
    expect(context.budget.getSnapshot()).toMatchObject({ mode: "adaptive", capBps: 100 * MIB, diskLatencyMs: null, waitingWriters: 1 });
  });

  it("lets an idle writer grow to its even share within three seconds", () => {
    const context = createBudget();
    ["direct-1", "direct-2"].forEach(context.register);
    context.budget.setCap(150 * MIB);
    simulate(context, { "direct-1": { wantedBps: 400 * MIB }, "direct-2": { wantedBps: 0 } }, 4);
    expect(context.shares.get("direct-1")).toBeGreaterThan(130 * MIB);
    simulate(context, { "direct-1": { wantedBps: 400 * MIB }, "direct-2": { wantedBps: 400 * MIB } }, 3);
    expect(context.shares.get("direct-2")).toBeGreaterThan(65 * MIB);
    expect(context.shares.get("direct-1")! + context.shares.get("direct-2")!).toBeLessThanOrEqual(150 * MIB);
  });

  it("does not treat a small writer with short bursts as one that needs a full share", () => {
    const context = createBudget();
    ["slow", "fast"].forEach(context.register);
    context.budget.setCap(8 * MIB);
    const totals = { slow: { paidBytes: 0, waitedMs: 0 }, fast: { paidBytes: 0, waitedMs: 0 } };
    const fastShares: number[] = [];
    for (let step = 0; step < 48; step += 1) {
      context.clock.nowMs += 250;
      const slowBursts = step % 6 < 3;
      totals.slow.paidBytes += slowBursts ? 0.12 * MIB : 0;
      totals.slow.waitedMs += slowBursts ? 250 : 0;
      totals.fast.paidBytes += context.shares.get("fast")! / 4;
      totals.fast.waitedMs += 200;
      context.budget.report("slow", { ...totals.slow, waiting: 1 });
      context.budget.report("fast", { ...totals.fast, waiting: 1 });
      if (step >= 24) fastShares.push(context.shares.get("fast")!);
    }
    expect(Math.min(...fastShares)).toBeGreaterThan(6.5 * MIB);
  });

  it("survives a restarted writer whose counters begin again", () => {
    const context = createBudget();
    context.register("proxy");
    context.budget.setCap("adaptive");
    simulate(context, { proxy: { wantedBps: 300 * MIB, latencyMs: 3 } }, 2);
    simulationTotals.get(context.budget)!.clear();
    context.budget.resetWriterStats("proxy");
    simulate(context, { proxy: { wantedBps: 300 * MIB, latencyMs: 3 } }, 1);
    const [writer] = context.budget.getSnapshot().writers;
    expect(writer.usedBps).toBeGreaterThanOrEqual(0);
    expect(writer.usedBps).toBeLessThanOrEqual(200 * MIB);
    expect(context.budget.getSnapshot().diskLatencyMs).toBeCloseTo(3, 0);
  });
});
