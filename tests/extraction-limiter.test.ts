import { describe, expect, it } from "vitest";
import { ExtractionLimiter } from "../src/main/extraction-limiter";

describe("global extraction admission", () => {
  it("shares four slots across four packages without multiplying the limit", async () => {
    const limiter = new ExtractionLimiter();
    let active = 0;
    let peak = 0;
    let completed = 0;
    await Promise.all(Array.from({ length: 16 }, async () => {
      const release = await limiter.acquire(4);
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      completed++;
      release();
      release();
    }));
    expect(peak).toBe(4);
    expect(completed).toBe(16);
    expect(limiter.snapshot()).toMatchObject({ active: 0, waiting: 0, limit: 4 });
  });

  it("removes cancelled waiters and releases capacity after failure", async () => {
    const limiter = new ExtractionLimiter();
    const release = await limiter.acquire(1);
    const controller = new AbortController();
    const cancelled = limiter.acquire(1, controller.signal);
    const rejected = expect(cancelled).rejects.toThrow("aborted:extract");
    controller.abort();
    await rejected;
    release();
    const next = await limiter.acquire(1);
    try { throw new Error("extract failed"); } catch {} finally { next(); }
    expect(limiter.snapshot()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("notifies onChange when a waiting task aborts while all slots remain full", async () => {
    const limiter = new ExtractionLimiter();
    const release = await limiter.acquire(1);
    const controllers = Array.from({ length: 4 }, () => new AbortController());
    const waiters = controllers.map(controller => limiter.acquire(1, controller.signal));
    const events: Array<{ active: number; waiting: number; limit: number }> = [];
    const unsubscribe = limiter.onChange(snapshot => events.push(snapshot));
    try {
      controllers[0].abort();
      await expect(waiters[0]).rejects.toThrow("aborted:extract");
      expect(events).toEqual([{ active: 1, waiting: 3, limit: 1 }]);
    } finally {
      unsubscribe();
      for (const controller of controllers.slice(1)) controller.abort();
      await Promise.allSettled(waiters.slice(1));
      release();
    }
  });
});
