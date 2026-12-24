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

  updateLimit(limit: number): void {
    this.limit = Math.max(1, Math.min(this.ceiling, Math.floor(limit) || 1));
    this.drain();
  }

  acquire(limit: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Error(this.abortMessage));
    this.limit = Math.max(1, Math.min(this.ceiling, Math.floor(limit) || 1));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        abort: () => {
          this.waiters = this.waiters.filter(entry => entry !== waiter);
          reject(new Error(this.abortMessage));
          this.drain();
        },
        grant: () => {
          this.active++;
          this.notify();
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.active--;
            this.notify();
            this.drain();
          });
        }
      };
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.waiters.push(waiter);
      this.drain();
    });
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length) {
      const waiter = this.waiters.shift()!;
      waiter.signal?.removeEventListener("abort", waiter.abort);
      waiter.grant();
    }
  }
}

export const extractionLimiter = new ExtractionLimiter();
