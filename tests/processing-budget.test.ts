import { afterEach, expect, it } from "vitest";
import { getProcessingBudget, setProcessingBudget, withProcessingBudget } from "../src/main/processing-budget";

afterEach(() => setProcessingBudget({ downloadWrites: 8, remux: 1 }));

it("bounds video work to one slot by default and preserves every result", async () => {
  let active = 0;
  let peak = 0;
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => withProcessingBudget("remux", undefined, async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return index;
  })));
  expect(peak).toBe(1);
  expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(getProcessingBudget().remux.active).toBe(0);
});

it("wakes queued work immediately when the live budget increases", async () => {
  setProcessingBudget({ remux: 1 });
  let finish!: () => void;
  let secondStarted = false;
  const first = withProcessingBudget("remux", undefined, () => new Promise<void>(resolve => { finish = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 0));
  const second = withProcessingBudget("remux", undefined, async () => { secondStarted = true; });
  await new Promise(resolve => setTimeout(resolve, 0));
  setProcessingBudget({ remux: 2 });
  await new Promise(resolve => setTimeout(resolve, 0));
  const startedBeforeRelease = secondStarted;
  finish();
  await Promise.all([first, second]);
  expect(startedBeforeRelease).toBe(true);
});

it("releases failed work and removes aborted waiters without losing capacity", async () => {
  setProcessingBudget({ remux: 1 });
  let finish!: () => void;
  const first = withProcessingBudget("remux", undefined, () => new Promise<void>(resolve => { finish = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 0));
  const controller = new AbortController();
  let ran = false;
  const waiting = withProcessingBudget("remux", controller.signal, async () => { ran = true; });
  const rejected = expect(waiting).rejects.toThrow("aborted");
  controller.abort();
  await rejected;
  finish();
  await first;
  await expect(withProcessingBudget("remux", undefined, async () => { throw new Error("I/O failure"); })).rejects.toThrow("I/O failure");
  expect(ran).toBe(false);
  expect(getProcessingBudget().remux).toMatchObject({ active: 0, waiting: 0, limit: 1 });
  await expect(withProcessingBudget("remux", undefined, async () => "complete")).resolves.toBe("complete");
});

it("validates the entire patch before changing any budget", () => {
  expect(() => setProcessingBudget({ downloadWrites: 2, remux: 0 })).toThrow("Ungültiges");
  expect(getProcessingBudget().downloadWrites.limit).toBe(8);
  expect(getProcessingBudget().remux.limit).toBe(1);
});
