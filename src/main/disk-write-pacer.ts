import { performance } from "node:perf_hooks";

export const DEFAULT_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS = 150;
const MIB = 1024 * 1024;
const MIN_PACED_CHUNK_BYTES = 32 * 1024;
const MAX_PACED_CHUNK_BYTES = MIB;
const MAX_PACED_BURST_BYTES = 4 * MIB;
const BURST_WINDOW_SECONDS = 0.05;

export function resolveDefaultExtractWriteCapBps(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS;
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number(String(raw).trim());
    if (Number.isFinite(parsed)) {
      if (parsed <= 0) return 0;
      return Math.max(MIN_PACED_CHUNK_BYTES, Math.floor(parsed * MIB));
    }
  }
  return DEFAULT_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS * MIB;
}

interface PacerWaiter {
  remaining: number;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export class DiskWritePacer {
  private rateBps = 0;
  private maxBurstBytes = MAX_PACED_CHUNK_BYTES;
  private tokens = 0;
  private lastRefillMs = performance.now();
  private readonly queue: PacerWaiter[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  public getLimitBps(): number {
    return this.rateBps;
  }

  public getChunkSizeBytes(defaultMaxBytes: number): number {
    const ceiling = Math.max(1, Math.floor(defaultMaxBytes));
    if (this.rateBps <= 0) return ceiling;
    const paced = Math.max(
      MIN_PACED_CHUNK_BYTES,
      Math.min(MAX_PACED_CHUNK_BYTES, Math.floor(this.rateBps / 32))
    );
    return Math.min(ceiling, paced);
  }

  public setLimitBps(bytesPerSecond: number): void {
    const next = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? Math.floor(bytesPerSecond) : 0;
    if (next === this.rateBps) return;
    const now = performance.now();
    if (this.rateBps > 0 && next > 0) {
      this.refill(now);
    } else {
      this.tokens = 0;
      this.lastRefillMs = now;
    }
    this.rateBps = next;
    if (next > 0) {
      const chunkBytes = this.getChunkSizeBytes(MAX_PACED_CHUNK_BYTES);
      this.maxBurstBytes = Math.max(
        chunkBytes,
        Math.min(MAX_PACED_BURST_BYTES, Math.ceil(next * BURST_WINDOW_SECONDS))
      );
      this.tokens = Math.min(this.tokens, this.maxBurstBytes);
    } else {
      this.maxBurstBytes = MAX_PACED_CHUNK_BYTES;
      this.tokens = 0;
    }
    this.clearTimer();
    this.drain();
  }

  public consume(bytes: number, signal?: AbortSignal, abortMessage = "aborted:proxy_download"): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error(abortMessage));
    }
    if (this.rateBps <= 0 || bytes <= 0) {
      return Promise.resolve();
    }
    const requested = Math.floor(bytes);
    if (this.queue.length === 0) {
      this.refill(performance.now());
      if (requested <= this.maxBurstBytes && this.tokens >= requested) {
        this.tokens -= requested;
        return Promise.resolve();
      }
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: PacerWaiter = {
        remaining: requested,
        signal,
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        }
      };
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) {
          this.queue.splice(index, 1);
          waiter.cleanup();
          reject(new Error(abortMessage));
          this.drain();
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.drain();
    });
  }

  private refill(now: number): void {
    const elapsedMs = Math.max(0, now - this.lastRefillMs);
    this.lastRefillMs = now;
    if (this.rateBps <= 0 || elapsedMs <= 0) return;
    this.tokens = Math.min(this.maxBurstBytes, this.tokens + (this.rateBps * elapsedMs) / 1000);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleDrain(waitMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.drain();
    }, waitMs);
    this.timer.unref?.();
  }

  private drain(): void {
    while (this.queue.length > 0) {
      if (this.rateBps <= 0) {
        const waiter = this.queue.shift()!;
        waiter.cleanup();
        waiter.resolve();
        continue;
      }
      this.refill(performance.now());
      const head = this.queue[0];
      const needed = Math.min(head.remaining, this.maxBurstBytes);
      if (this.tokens >= needed) {
        this.tokens -= needed;
        head.remaining -= needed;
        if (head.remaining <= 0) {
          this.queue.shift();
          head.cleanup();
          head.resolve();
        }
        continue;
      }
      const deficit = needed - this.tokens;
      const waitMs = Math.max(1, Math.ceil((deficit * 1000) / this.rateBps));
      this.scheduleDrain(waitMs);
      return;
    }
    this.clearTimer();
  }
}

export const sharedDiskWritePacer = new DiskWritePacer();
