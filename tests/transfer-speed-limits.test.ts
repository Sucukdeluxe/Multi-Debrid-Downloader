import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FairRateLimiter, limitedBatchBytes, TransferSpeedLimits, type TransferSpeedSession } from "../src/main/transfer-speed-limits";
import { CoarseClock } from "./support/coarse-clock";

const KIB = 1024;
const MIB = 1024 * KIB;

let clock: CoarseClock;

beforeEach(() => {
  clock = new CoarseClock(1);
  clock.install();
});

afterEach(() => {
  clock.uninstall();
});

function runTransfer(session: TransferSpeedSession, batchBytes: number, connections = 1) {
  const state = { bytes: 0, running: true };
  for (let index = 0; index < connections; index += 1) {
    void (async () => {
      while (state.running) {
        await session.reserve(batchBytes);
        if (!session.isLimited()) await new Promise<void>((resolve) => setTimeout(resolve, 1));
        state.bytes += batchBytes;
      }
    })().catch(() => {});
  }
  return state;
}

describe("shared transfer speed limits", () => {
  it("keeps the sum of all downloads at the global limit and shares it evenly", async () => {
    const limits = new TransferSpeedLimits();
    limits.setLimits({ globalBps: 4 * MIB, perDownloadBps: 0 });
    const big = runTransfer(limits.open("segmented"), 64 * KIB, 32);
    const firstSingle = runTransfer(limits.open("single-1"), 64 * KIB);
    const secondSingle = runTransfer(limits.open("single-2"), 64 * KIB);
    await clock.advance(6_000);
    const total = big.bytes + firstSingle.bytes + secondSingle.bytes;
    expect(total).toBeLessThanOrEqual(4 * MIB * 6 * 1.03 + 34 * 64 * KIB);
    expect(total).toBeGreaterThanOrEqual(4 * MIB * 6 * 0.95);
    for (const single of [firstSingle, secondSingle]) {
      expect(single.bytes / total).toBeGreaterThan(0.25);
      expect(single.bytes / total).toBeLessThan(0.42);
    }
  });

  it("applies the per-download limit to every session and combines it with the global limit", async () => {
    const limits = new TransferSpeedLimits();
    limits.setLimits({ globalBps: 0, perDownloadBps: 512 * KIB });
    const first = runTransfer(limits.open("first"), 32 * KIB, 8);
    const second = runTransfer(limits.open("second"), 32 * KIB);
    await clock.advance(4_000);
    expect(first.bytes).toBeGreaterThan(512 * KIB * 4 * 0.9);
    expect(first.bytes).toBeLessThan(512 * KIB * 4 * 1.2);
    expect(second.bytes).toBeGreaterThan(512 * KIB * 4 * 0.9);
    expect(second.bytes).toBeLessThan(512 * KIB * 4 * 1.2);
    limits.setLimits({ globalBps: 512 * KIB, perDownloadBps: 512 * KIB });
    const before = first.bytes + second.bytes;
    await clock.advance(4_000);
    const combined = first.bytes + second.bytes - before;
    expect(combined).toBeGreaterThan(512 * KIB * 4 * 0.85);
    expect(combined).toBeLessThan(512 * KIB * 4 * 1.25);
  });

  it("keeps an explicit session cap and lets the lowest value win", () => {
    const limits = new TransferSpeedLimits();
    const session = limits.open("capped", 300 * KIB);
    expect(session.isLimited()).toBe(true);
    expect(session.getShareBps()).toBe(300 * KIB);
    limits.setLimits({ globalBps: 0, perDownloadBps: 200 * KIB });
    expect(session.getShareBps()).toBe(200 * KIB);
    session.setCap(100 * KIB);
    expect(session.getShareBps()).toBe(100 * KIB);
    session.setCap(0);
    limits.setLimits({ globalBps: 0, perDownloadBps: 0 });
    expect(session.isLimited()).toBe(false);
    expect(session.reserve(64 * MIB)).toBeNull();
  });

  it("shortens a running wait when the limit is raised and ends it when the limit is removed", async () => {
    const limits = new TransferSpeedLimits();
    limits.setLimits({ globalBps: 100 * KIB, perDownloadBps: 0 });
    const session = limits.open("download");
    const startedAt = clock.nowMs;
    let firstDoneAt = 0;
    let secondDoneAt = 0;
    void session.reserve(1000 * KIB)!.then(() => { firstDoneAt = clock.nowMs; });
    void session.reserve(1000 * KIB)!.then(() => { secondDoneAt = clock.nowMs; });
    await clock.advance(1_000);
    expect(firstDoneAt).toBe(0);
    limits.setLimits({ globalBps: 1000 * KIB, perDownloadBps: 0 });
    await clock.advance(1_000);
    expect(firstDoneAt - startedAt).toBeGreaterThanOrEqual(1_850);
    expect(firstDoneAt - startedAt).toBeLessThanOrEqual(1_950);
    expect(secondDoneAt).toBe(0);
    limits.setLimits({ globalBps: 0, perDownloadBps: 0 });
    await clock.flush();
    expect(secondDoneAt).toBe(clock.nowMs);
    expect(clock.pendingTimers()).toBe(0);
  });

  it("uses a lower limit at once without holding data that was received at the old speed", async () => {
    const limits = new TransferSpeedLimits();
    limits.setLimits({ globalBps: 10 * MIB, perDownloadBps: 0 });
    const session = limits.open("download");
    let released = 0;
    const waits = Array.from({ length: 32 }, () => session.reserve(256 * KIB)?.then(() => { released += 1; }));
    expect(waits.filter(Boolean).length).toBeGreaterThan(20);
    limits.setLimits({ globalBps: 100 * KIB, perDownloadBps: 0 });
    await clock.advance(900);
    expect(released + waits.filter((wait) => !wait).length).toBe(32);
    const startedAt = clock.nowMs;
    let doneAt = 0;
    void session.reserve(100 * KIB)!.then(() => { doneAt = clock.nowMs; });
    await clock.advance(1_500);
    expect(doneAt - startedAt).toBeGreaterThanOrEqual(880);
    expect(doneAt - startedAt).toBeLessThanOrEqual(1_010);
  });

  it("waits the full computed time for very small shares", async () => {
    const limits = new TransferSpeedLimits();
    limits.setLimits({ globalBps: 16 * KIB, perDownloadBps: 0 });
    const transfer = runTransfer(limits.open("slow"), 64 * KIB);
    await clock.advance(60_000);
    expect(transfer.bytes).toBeGreaterThanOrEqual(14 * 64 * KIB);
    expect(transfer.bytes).toBeLessThanOrEqual(15 * 64 * KIB);
  });

  it("rejects a waiting reservation when the session closes and keeps serving the others", async () => {
    const limits = new TransferSpeedLimits();
    limits.setLimits({ globalBps: 100 * KIB, perDownloadBps: 80 * KIB });
    const closing = limits.open("closing");
    const staying = limits.open("staying");
    const rejected = expect(closing.reserve(MIB)!).rejects.toThrow("aborted:proxy_download");
    let done = false;
    void staying.reserve(64 * KIB)!.then(() => { done = true; });
    closing.close();
    await rejected;
    await expect(closing.reserve(1)!).rejects.toThrow("aborted:proxy_download");
    await clock.advance(12_000);
    expect(done).toBe(true);
  });

  it("queues nothing while unlimited", () => {
    const limiter = new FairRateLimiter();
    expect(limiter.reserve("a", 1_000_000)).toBeNull();
    expect(limiter.getWaitingCount()).toBe(0);
    limiter.setLimit(Number.NaN);
    expect(limiter.getLimit()).toBe(0);
  });

  it("keeps read batches small while limited", () => {
    expect(limitedBatchBytes(100 * KIB, 32)).toBe(16 * KIB);
    expect(limitedBatchBytes(4 * MIB, 32)).toBe(32 * KIB);
    expect(limitedBatchBytes(500 * MIB, 32)).toBe(256 * KIB);
    expect(limitedBatchBytes(200 * KIB)).toBe(50 * KIB);
  });
});
