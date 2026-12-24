import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtractionLimiter } from "../src/main/extraction-limiter";

type Budget = typeof import("../src/main/processing-budget");
type Limiter = typeof import("../src/main/extraction-limiter");

async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

describe("slot hand-over", () => {
  it("gives a released slot to the next waiter before listeners hear about it", async () => {
    const limiter = new ExtractionLimiter();
    const first = await limiter.acquire(1);
    const second = limiter.acquire(1);
    const seen: number[] = [];
    limiter.onChange(({ active }) => seen.push(active));
    first();
    (await second)();
    expect(seen).toEqual([1, 0]);
  });

  it("keeps the global limit when a caller asks for a slot without naming one", async () => {
    const limiter = new ExtractionLimiter();
    limiter.updateLimit(3);
    const releases = await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
    expect(limiter.snapshot()).toEqual({ active: 3, waiting: 0, limit: 3 });
    for (const release of releases) release();
  });

  it("does not switch write pacing off while a waiting extraction takes over", async () => {
    vi.resetModules();
    const { extractionLimiter } = await import("../src/main/extraction-limiter");
    const budget = await import("../src/main/processing-budget");
    const counts: number[] = [];
    const writeLimits: number[] = [];
    const first = await extractionLimiter.acquire(1);
    budget.onDiskExtractionCountChange(count => counts.push(count));
    budget.onProcessingBudgetChange(limits => writeLimits.push(limits.downloadWrites));
    const second = extractionLimiter.acquire(1);
    first();
    const release = await second;
    expect(counts).toEqual([]);
    expect(writeLimits).toEqual([]);
    release();
    expect(counts).toEqual([0]);
    expect(writeLimits).toEqual([3]);
  });
});

describe("downloads writing signal and the remux limit", () => {
  let budget: Budget;
  let limiter: Limiter;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    limiter = await import("../src/main/extraction-limiter");
    budget = await import("../src/main/processing-budget");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the start at once and the end only after a short quiet time", async () => {
    const changes: boolean[] = [];
    budget.onDownloadsWritingChange(active => changes.push(active));
    budget.setDownloadsWriting(true);
    expect(budget.areDownloadsWriting()).toBe(true);
    budget.setDownloadsWriting(false);
    await vi.advanceTimersByTimeAsync(2_000);
    budget.setDownloadsWriting(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(changes).toEqual([true]);
    budget.setDownloadsWriting(false);
    budget.setDownloadsWriting(false);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(budget.areDownloadsWriting()).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(budget.areDownloadsWriting()).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it("allows two remux jobs only on a quiet disk and wakes the waiting one", async () => {
    expect(budget.getProcessingBudget().remux.limit).toBe(1);
    budget.setDownloadsWriting(true);
    const started: string[] = [];
    const finish: Array<() => void> = [];
    const job = (name: string): Promise<void> => budget.withProcessingBudget("remux", undefined, () => {
      started.push(name);
      return new Promise<void>(resolve => finish.push(resolve));
    });
    const jobs = [job("a"), job("b"), job("c")];
    await flush();
    expect(started).toEqual(["a"]);
    budget.setDownloadsWriting(false);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(budget.getProcessingBudget().remux.limit).toBe(2);
    expect(started).toEqual(["a", "b"]);
    const release = await limiter.extractionLimiter.acquire(1);
    expect(budget.getProcessingBudget().remux.limit).toBe(1);
    finish.shift()!();
    await flush();
    expect(started).toEqual(["a", "b"]);
    release();
    expect(budget.getProcessingBudget().remux.limit).toBe(2);
    await flush();
    expect(started).toEqual(["a", "b", "c"]);
    for (const done of finish) done();
    await Promise.all(jobs);
  });

  it("leaves a limit alone that was set on purpose", async () => {
    budget.setProcessingBudget({ remux: 3 });
    budget.setDownloadsWriting(true);
    expect(budget.getProcessingBudget().remux.limit).toBe(3);
    budget.setProcessingBudget({ remux: 1 });
    budget.setDownloadsWriting(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(budget.getProcessingBudget().remux.limit).toBe(1);
  });

  it("tells budget listeners about a changed remux limit", async () => {
    const seen: number[] = [];
    budget.onProcessingBudgetChange(limits => seen.push(limits.remux));
    budget.setDownloadsWriting(false);
    await vi.advanceTimersByTimeAsync(3_100);
    budget.setDownloadsWriting(true);
    expect(seen).toEqual([2, 1]);
  });
});
