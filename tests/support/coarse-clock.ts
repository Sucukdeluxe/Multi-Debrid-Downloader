import { performance } from "node:perf_hooks";
import { vi } from "vitest";

interface ScheduledTimer {
  at: number;
  run: () => void;
  unref: () => void;
}

export class CoarseClock {
  public nowMs = 1_000;
  private readonly timers = new Set<ScheduledTimer>();

  public constructor(private readonly gridMs = 1) {}

  public install(): void {
    vi.spyOn(performance, "now").mockImplementation(() => this.nowMs);
    vi.stubGlobal("setTimeout", (run: () => void, delayMs = 0) => {
      const due = this.nowMs + Math.max(1, delayMs);
      const timer: ScheduledTimer = { at: Math.ceil(due / this.gridMs) * this.gridMs, run, unref: () => {} };
      this.timers.add(timer);
      return timer;
    });
    vi.stubGlobal("clearTimeout", (timer: ScheduledTimer) => {
      this.timers.delete(timer);
    });
  }

  public uninstall(): void {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }

  public pendingTimers(): number {
    return this.timers.size;
  }

  public async flush(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  public async advance(durationMs: number): Promise<void> {
    const until = this.nowMs + durationMs;
    await this.flush();
    for (;;) {
      const next = [...this.timers].filter((timer) => timer.at <= until).sort((left, right) => left.at - right.at)[0];
      if (!next) break;
      this.timers.delete(next);
      this.nowMs = Math.max(this.nowMs, next.at);
      next.run();
      await this.flush();
    }
    this.nowMs = until;
    await this.flush();
  }
}
