type Waiter = { grant(): void; signal?: AbortSignal; abort(): void };
type LimiterSnapshot = { active: number; waiting: number; limit: number };

export class ExtractionLimiter {
  constructor(private readonly abortMessage = "aborted:extract", private readonly ceiling = 8) {}
  private active = 0;
  private limit = 1;
  private waiters: Waiter[] = [];
  private readonly listeners = new Set<(snapshot: LimiterSnapshot) => void>();

  snapshot(): LimiterSnapshot {
    return { active: this.active, waiting: this.waiters.length, limit: this.limit };
  }

  onChange(listener: (snapshot: LimiterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const current = this.snapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(current);
      } catch {
      }
    }
  }

  private setLimit(limit: number): boolean {
    const next = Math.max(1, Math.min(this.ceiling, Math.floor(limit) || 1));
    if (next === this.limit) return false;
    this.limit = next;
    return true;
  }

  updateLimit(limit: number): void {
    const changed = this.setLimit(limit);
    if (this.drain() || changed) this.notify();
  }

  acquire(limit?: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Error(this.abortMessage));
    if (limit !== undefined) this.setLimit(limit);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        abort: () => {
          const before = this.waiters.length;
          this.waiters = this.waiters.filter(entry => entry !== waiter);
          const removed = this.waiters.length !== before;
          reject(new Error(this.abortMessage));
          if (this.drain() || removed) this.notify();
        },
        grant: () => {
          this.active++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.active--;
            this.drain();
            this.notify();
          });
        }
      };
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.waiters.push(waiter);
      if (this.drain()) this.notify();
    });
  }

  private drain(): boolean {
    let granted = false;
    while (this.active < this.limit && this.waiters.length) {
      const waiter = this.waiters.shift()!;
      waiter.signal?.removeEventListener("abort", waiter.abort);
      waiter.grant();
      granted = true;
    }
    return granted;
  }
}

export const extractionLimiter = new ExtractionLimiter();
