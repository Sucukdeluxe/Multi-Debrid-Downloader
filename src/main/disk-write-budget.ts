import { performance } from "node:perf_hooks";
import type { DiskLatencyStats, DiskWritePacerStats } from "./disk-write-pacer";

const MIB = 1024 * 1024;
const REBALANCE_INTERVAL_MS = 500;
const ADAPT_INTERVAL_MS = 1_000;
const HUNGRY_WAIT_SHARE = 0.15;
const HUNGRY_USED_SHARE = 0.7;
const DEMAND_SMOOTHING = 0.4;
const IDLE_SHARE = 0.05;
const DEMAND_HEADROOM = 1.5;
const HUNGRY_GROWTH = 3;
const SHARE_RAISE_THRESHOLD = 0.05;
const LEARNED_CAP_LIFETIME_MS = 600_000;

export const ADAPTIVE_WRITE_CAP = {
  startBps: 150 * MIB,
  floorBps: 120 * MIB,
  ceilingBps: 300 * MIB,
  raisePerSecond: 1.1,
  cutFactor: 0.9,
  lowLatencyMs: 10,
  highLatencyMs: 40
} as const;

export interface WriteCapDemand {
  usedBps: number;
  hungry: boolean;
  shareBps?: number;
}

export interface DiskWriterStats extends DiskWritePacerStats {
  latency?: DiskLatencyStats;
}

export interface DiskWriterSnapshot {
  id: string;
  shareBps: number;
  usedBps: number;
  waiting: number;
  waitedMs: number;
}

export function distributeWriteCap(totalBps: number, writers: readonly WriteCapDemand[]): number[] {
  if (writers.length === 0) return [];
  if (totalBps <= 0) return writers.map(() => 0);
  const shares = new Array<number>(writers.length).fill(0);
  const minimum = Math.min(totalBps / writers.length, totalBps * IDLE_SHARE);
  const wanted = writers.map((writer) => {
    if (!writer.hungry) return Math.max(minimum, writer.usedBps * DEMAND_HEADROOM);
    return writer.shareBps ? Math.max(minimum, writer.shareBps * HUNGRY_GROWTH) : Number.POSITIVE_INFINITY;
  });
  const order = wanted.map((_, index) => index).sort((left, right) => wanted[left] - wanted[right] || left - right);
  let remaining = totalBps;
  order.forEach((writerIndex, position) => {
    const share = Math.min(wanted[writerIndex], remaining / (order.length - position));
    shares[writerIndex] = share;
    remaining -= share;
  });
  const spare = remaining / writers.length;
  return shares.map((share) => Math.max(1, Math.floor(share + spare)));
}

export class AdaptiveWriteCap {
  private capBps: number = ADAPTIVE_WRITE_CAP.startBps;
  private latencyMs: number | null = null;
  private lastStepAt = 0;
  private lastActiveAt = 0;
  private freshSample = false;

  public begin(now: number): void {
    const keepLearned = this.lastActiveAt > 0 && now - this.lastActiveAt < LEARNED_CAP_LIFETIME_MS;
    this.capBps = keepLearned ? Math.min(this.capBps, ADAPTIVE_WRITE_CAP.startBps) : ADAPTIVE_WRITE_CAP.startBps;
    this.latencyMs = null;
    this.freshSample = false;
    this.lastStepAt = now;
    this.lastActiveAt = now;
  }

  public observe(averageLatencyMs: number): void {
    this.latencyMs = this.latencyMs === null ? averageLatencyMs : this.latencyMs * 0.5 + averageLatencyMs * 0.5;
    this.freshSample = true;
  }

  public step(now: number, capIsUsed: boolean): number {
    this.lastActiveAt = now;
    const elapsedMs = now - this.lastStepAt;
    if (elapsedMs < ADAPT_INTERVAL_MS || !this.freshSample || this.latencyMs === null) return this.capBps;
    this.lastStepAt = now;
    this.freshSample = false;
    if (this.latencyMs >= ADAPTIVE_WRITE_CAP.highLatencyMs) {
      this.capBps = Math.max(ADAPTIVE_WRITE_CAP.floorBps, Math.floor(this.capBps * ADAPTIVE_WRITE_CAP.cutFactor));
    } else if (this.latencyMs <= ADAPTIVE_WRITE_CAP.lowLatencyMs && capIsUsed) {
      this.capBps = Math.min(ADAPTIVE_WRITE_CAP.ceilingBps, Math.floor(this.capBps * ADAPTIVE_WRITE_CAP.raisePerSecond));
    }
    return this.capBps;
  }

  public getCapBps(): number {
    return this.capBps;
  }

  public getLatencyMs(): number | null {
    return this.latencyMs;
  }
}

interface RegisteredWriter {
  id: string;
  apply: (shareBps: number) => void;
  active: boolean;
  shareBps: number;
  measured: boolean;
  usedBps: number;
  waitShare: number;
  usedShare: number;
  hungry: boolean;
  waiting: number;
  waitedMs: number;
  windowStartedAt: number;
  windowPaidBytes: number;
  windowWaitedMs: number;
  lastStats: DiskWriterStats | null;
  latencySamples: number;
  latencyTotalMs: number;
}

export type DiskWriteBudgetMode = "off" | "fixed" | "adaptive";

export class DiskWriteBudget {
  private readonly writers = new Map<string, RegisteredWriter>();
  private readonly adaptive = new AdaptiveWriteCap();
  private mode: DiskWriteBudgetMode = "off";
  private totalBps = 0;
  private lastRebalanceAt = 0;

  public constructor(private readonly now: () => number = () => performance.now()) {}

  public registerWriter(id: string, apply: (shareBps: number) => void): void {
    this.writers.set(id, {
      id,
      apply,
      active: false,
      shareBps: 0,
      measured: false,
      usedBps: 0,
      waitShare: 0,
      usedShare: 0,
      hungry: true,
      waiting: 0,
      waitedMs: 0,
      windowStartedAt: 0,
      windowPaidBytes: 0,
      windowWaitedMs: 0,
      lastStats: null,
      latencySamples: 0,
      latencyTotalMs: 0
    });
    this.rebalance();
  }

  public unregisterWriter(id: string): void {
    if (this.writers.delete(id)) this.rebalance();
  }

  public setWriterActive(id: string, active: boolean): void {
    const writer = this.writers.get(id);
    if (!writer || writer.active === active) return;
    writer.active = active;
    writer.measured = false;
    writer.hungry = true;
    writer.usedBps = 0;
    writer.waiting = 0;
    writer.windowStartedAt = 0;
    this.rebalance();
  }

  public resetWriterStats(id: string): void {
    const writer = this.writers.get(id);
    if (!writer) return;
    writer.lastStats = null;
    writer.measured = false;
    writer.hungry = true;
    writer.usedBps = 0;
    writer.waiting = 0;
    writer.windowStartedAt = 0;
    writer.latencySamples = 0;
    writer.latencyTotalMs = 0;
  }

  public setCap(capBps: number | "adaptive"): number {
    const nextMode: DiskWriteBudgetMode = capBps === "adaptive" ? "adaptive" : capBps > 0 ? "fixed" : "off";
    if (nextMode === "adaptive" && this.mode !== "adaptive") this.adaptive.begin(this.now());
    this.mode = nextMode;
    this.totalBps = capBps === "adaptive" ? this.adaptive.getCapBps() : Math.max(0, Math.floor(capBps));
    this.rebalance();
    return this.totalBps;
  }

  public getCapBps(): number {
    return this.totalBps;
  }

  public report(id: string, stats: DiskWriterStats): void {
    const writer = this.writers.get(id);
    if (!writer) return;
    const now = this.now();
    const restarted = writer.lastStats !== null && stats.paidBytes < writer.lastStats.paidBytes;
    const latency = stats.latency;
    if (latency) {
      const freshSamples = restarted ? latency.samples : latency.samples - writer.latencySamples;
      if (freshSamples > 0) {
        const freshMs = restarted ? latency.totalMs : latency.totalMs - writer.latencyTotalMs;
        if (this.mode === "adaptive" && writer.lastStats !== null) this.adaptive.observe(freshMs / freshSamples);
      }
      writer.latencySamples = latency.samples;
      writer.latencyTotalMs = latency.totalMs;
    }
    writer.lastStats = stats;
    writer.waiting = stats.waiting;
    writer.waitedMs = stats.waitedMs;
    if (writer.windowStartedAt === 0 || restarted) {
      writer.windowStartedAt = now;
      writer.windowPaidBytes = stats.paidBytes;
      writer.windowWaitedMs = stats.waitedMs;
    }
    if (this.mode === "off" || now - this.lastRebalanceAt < REBALANCE_INTERVAL_MS) return;
    this.lastRebalanceAt = now;
    this.closeWindows(now);
    if (this.mode === "adaptive") {
      const capIsUsed = [...this.writers.values()].some((entry) => entry.active && entry.measured && entry.hungry);
      this.totalBps = this.adaptive.step(now, capIsUsed);
    }
    this.rebalance();
  }

  public getSnapshot() {
    const latencyMs = this.mode === "adaptive" ? this.adaptive.getLatencyMs() : null;
    const writers: DiskWriterSnapshot[] = [...this.writers.values()]
      .filter((writer) => writer.active)
      .map((writer) => ({
        id: writer.id,
        shareBps: writer.shareBps,
        usedBps: Math.round(writer.usedBps),
        waiting: writer.waiting,
        waitedMs: Math.round(writer.waitedMs)
      }));
    return {
      mode: this.mode,
      capBps: this.totalBps,
      diskLatencyMs: latencyMs === null ? null : Math.round(latencyMs * 10) / 10,
      waitingWriters: writers.reduce((sum, writer) => sum + writer.waiting, 0),
      writers
    };
  }

  private closeWindows(now: number): void {
    for (const writer of this.writers.values()) {
      if (!writer.active || !writer.lastStats || writer.windowStartedAt === 0) continue;
      const elapsedMs = now - writer.windowStartedAt;
      if (elapsedMs < REBALANCE_INTERVAL_MS * 0.8) continue;
      const usedBps = Math.max(0, writer.lastStats.paidBytes - writer.windowPaidBytes) * 1000 / elapsedMs;
      const waitShare = Math.max(0, writer.lastStats.waitedMs - writer.windowWaitedMs) / elapsedMs;
      const usedShare = writer.shareBps > 0 ? Math.min(1, usedBps / writer.shareBps) : 0;
      const weight = writer.measured ? DEMAND_SMOOTHING : 1;
      writer.usedBps += (usedBps - writer.usedBps) * weight;
      writer.waitShare += (waitShare - writer.waitShare) * weight;
      writer.usedShare += (usedShare - writer.usedShare) * weight;
      writer.hungry = writer.waitShare >= HUNGRY_WAIT_SHARE && writer.usedShare >= HUNGRY_USED_SHARE;
      writer.measured = true;
      writer.windowStartedAt = now;
      writer.windowPaidBytes = writer.lastStats.paidBytes;
      writer.windowWaitedMs = writer.lastStats.waitedMs;
    }
  }

  private rebalance(): void {
    const active = [...this.writers.values()].filter((writer) => writer.active);
    const shares = distributeWriteCap(this.totalBps, active.map((writer) => ({
      usedBps: writer.usedBps,
      hungry: writer.hungry,
      shareBps: writer.measured ? writer.shareBps : 0
    })));
    const changes: Array<{ writer: RegisteredWriter; shareBps: number }> = [];
    active.forEach((writer, index) => changes.push({ writer, shareBps: active.length === 1 ? this.totalBps : shares[index] }));
    for (const writer of this.writers.values()) {
      if (!writer.active) changes.push({ writer, shareBps: this.totalBps });
    }
    const relevant = changes.filter(({ writer, shareBps }) => this.isRelevantChange(writer, shareBps, active.length));
    relevant.sort((left, right) => (left.shareBps - left.writer.shareBps) - (right.shareBps - right.writer.shareBps));
    for (const { writer, shareBps } of relevant) {
      writer.shareBps = shareBps;
      writer.apply(shareBps);
    }
  }

  private isRelevantChange(writer: RegisteredWriter, shareBps: number, activeCount: number): boolean {
    if (writer.shareBps === shareBps) return false;
    if (!writer.active || activeCount < 2 || shareBps < writer.shareBps || writer.shareBps === 0) return true;
    return shareBps - writer.shareBps >= writer.shareBps * SHARE_RAISE_THRESHOLD;
  }
}

export const diskWriteBudget = new DiskWriteBudget();
