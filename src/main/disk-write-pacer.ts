import fs from "node:fs";
import { performance } from "node:perf_hooks";

export const DEFAULT_EXTRACT_DOWNLOAD_WRITE_CAP_MIBPS = 150;
const MIB = 1024 * 1024;
const MIN_PACED_CHUNK_BYTES = 32 * 1024;
const MAX_PACED_CHUNK_BYTES = 4 * MIB;
const CHUNK_WINDOW_SECONDS = 0.125;
const BURST_WINDOW_SECONDS = 0.05;
const PACED_WINDOW_MS = 1_000;
const PACED_ENTER_SHARE = 0.5;
const PACED_LEAVE_SHARE = 0.25;
const PROBE_BLOCK_BYTES = 4096;
const DEFAULT_PROBE_INTERVAL_MS = 500;
const WINDOWS_WRITE_THROUGH_FLAG = 0x04000000;

export function resolveExtractWriteCapOverrideBps(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.MDD_EXTRACT_DOWNLOAD_WRITE_CAP_MBPS;
  if (raw === undefined || String(raw).trim() === "") return null;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed)) return null;
  if (parsed <= 0) return 0;
  return Math.max(MIN_PACED_CHUNK_BYTES, Math.floor(parsed * MIB));
}

export function resolveDefaultExtractWriteCapBps(env: NodeJS.ProcessEnv = process.env): number {
  return resolveExtractWriteCapOverrideBps(env) ?? DEFAULT_EXTRACT_DOWNLOAD_WRITE_CAP_MIBPS * MIB;
}

export interface DiskWritePacerStats {
  paidBytes: number;
  waitedMs: number;
  waiting: number;
}

interface PacerWaiter {
  remaining: number;
  resolve: () => void;
  cleanup: () => void;
}

export class DiskWritePacer {
  private rateBps = 0;
  private maxBurstBytes = MIN_PACED_CHUNK_BYTES;
  private tokens = 0;
  private lastRefillMs = performance.now();
  private readonly queue: PacerWaiter[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paidBytes = 0;
  private waitedMs = 0;
  private waitingSinceMs = 0;

  public getLimitBps(): number {
    return this.rateBps;
  }

  public getChunkSizeBytes(defaultMaxBytes: number): number {
    const ceiling = Math.max(1, Math.floor(defaultMaxBytes));
    if (this.rateBps <= 0) return ceiling;
    const paced = Math.max(
      MIN_PACED_CHUNK_BYTES,
      Math.min(MAX_PACED_CHUNK_BYTES, Math.floor(this.rateBps * CHUNK_WINDOW_SECONDS))
    );
    return Math.min(ceiling, paced);
  }

  public getStats(): DiskWritePacerStats {
    const ongoingMs = this.queue.length > 0 ? performance.now() - this.waitingSinceMs : 0;
    return { paidBytes: this.paidBytes, waitedMs: this.waitedMs + ongoingMs, waiting: this.queue.length };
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
      this.maxBurstBytes = Math.max(
        this.getChunkSizeBytes(MAX_PACED_CHUNK_BYTES),
        Math.ceil(next * BURST_WINDOW_SECONDS)
      );
      this.tokens = Math.min(this.tokens, this.maxBurstBytes);
    }
    this.clearTimer();
    this.drain();
  }

  public consume(
    bytes: number,
    signal?: AbortSignal,
    abortMessage: string | (() => string) = "aborted:proxy_download"
  ): Promise<void> {
    const createAbortError = (): Error => new Error(typeof abortMessage === "function" ? abortMessage() : abortMessage);
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (this.rateBps <= 0 || !(bytes > 0)) {
      return Promise.resolve();
    }
    const requested = Math.floor(bytes);
    if (this.queue.length === 0) {
      this.refill(performance.now());
      if (requested <= this.maxBurstBytes && this.tokens >= requested) {
        this.tokens -= requested;
        this.paidBytes += requested;
        return Promise.resolve();
      }
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: PacerWaiter = {
        remaining: requested,
        resolve,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        }
      };
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        waiter.cleanup();
        this.settleWaitingTime();
        reject(createAbortError());
        this.drain();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (this.queue.length === 0) this.waitingSinceMs = performance.now();
      this.queue.push(waiter);
      this.drain();
    });
  }

  private settleWaitingTime(): void {
    if (this.queue.length === 0) {
      this.waitedMs += Math.max(0, performance.now() - this.waitingSinceMs);
    }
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

  private releaseHead(): void {
    const head = this.queue.shift()!;
    this.settleWaitingTime();
    head.cleanup();
    head.resolve();
  }

  private drain(): void {
    while (this.queue.length > 0) {
      if (this.rateBps <= 0) {
        this.releaseHead();
        continue;
      }
      this.refill(performance.now());
      const head = this.queue[0];
      const needed = Math.min(head.remaining, this.maxBurstBytes);
      if (this.tokens >= needed) {
        this.tokens -= needed;
        this.paidBytes += needed;
        head.remaining -= needed;
        if (head.remaining <= 0) this.releaseHead();
        continue;
      }
      const deficit = needed - this.tokens;
      this.scheduleDrain(Math.max(1, Math.ceil((deficit * 1000) / this.rateBps)));
      return;
    }
    this.clearTimer();
  }
}

export class PacedShareWindow {
  private waitingSinceMs = 0;
  private waitedMs = 0;
  private windowStartedAt = performance.now();
  private paced = false;

  public begin(): void {
    this.waitingSinceMs = performance.now();
  }

  public end(): void {
    if (this.waitingSinceMs > 0) this.waitedMs += performance.now() - this.waitingSinceMs;
    this.waitingSinceMs = 0;
  }

  public isPaced(): boolean {
    const now = performance.now();
    const elapsedMs = now - this.windowStartedAt;
    if (elapsedMs < PACED_WINDOW_MS) return this.paced;
    if (this.waitingSinceMs > 0) {
      this.waitedMs += now - this.waitingSinceMs;
      this.waitingSinceMs = now;
    }
    this.paced = this.waitedMs / elapsedMs >= (this.paced ? PACED_LEAVE_SHARE : PACED_ENTER_SHARE);
    this.waitedMs = 0;
    this.windowStartedAt = now;
    return this.paced;
  }
}

export interface DiskLatencyStats {
  samples: number;
  totalMs: number;
}

export class DiskLatencyMeter {
  private samples = 0;
  private totalMs = 0;
  private lastProbeAt = 0;
  private probing = false;

  public constructor(private readonly intervalMs = DEFAULT_PROBE_INTERVAL_MS) {}

  public tryBeginProbe(now = performance.now()): boolean {
    if (this.probing || (this.lastProbeAt > 0 && now - this.lastProbeAt < this.intervalMs)) return false;
    this.lastProbeAt = now;
    this.probing = true;
    return true;
  }

  public finishProbe(latencyMs: number | null): void {
    this.probing = false;
    if (latencyMs === null || !(latencyMs >= 0)) return;
    this.samples += 1;
    this.totalMs += latencyMs;
  }

  public getStats(): DiskLatencyStats {
    return { samples: this.samples, totalMs: this.totalMs };
  }
}

export class DiskLatencyProbe {
  private handle: Promise<fs.promises.FileHandle | null> | null = null;
  private pending: Promise<void> | null = null;
  private closed = false;

  public constructor(
    private readonly filePath: string,
    private readonly meter: DiskLatencyMeter,
    private readonly isPaced: () => boolean
  ) {}

  public afterWrite(block: Buffer, position: number): void {
    if (this.closed || this.pending || block.length < PROBE_BLOCK_BYTES || !this.isPaced() || !this.meter.tryBeginProbe()) return;
    const sample = Buffer.from(block.subarray(block.length - PROBE_BLOCK_BYTES));
    this.pending = this.run(sample, position + block.length - PROBE_BLOCK_BYTES).finally(() => {
      this.pending = null;
    });
  }

  public async settle(): Promise<void> {
    await this.pending;
  }

  public async close(): Promise<void> {
    this.closed = true;
    await this.settle();
    const handle = await this.handle;
    this.handle = null;
    await handle?.close().catch(() => {});
  }

  private async run(sample: Buffer, position: number): Promise<void> {
    let latencyMs: number | null = null;
    try {
      this.handle ??= fs.promises.open(this.filePath, fs.constants.O_RDWR | writeThroughFlag()).catch(() => null);
      const handle = await this.handle;
      if (handle) {
        const startedAt = performance.now();
        await handle.write(sample, 0, sample.length, position);
        latencyMs = performance.now() - startedAt;
      }
    } catch {
      latencyMs = null;
    } finally {
      this.meter.finishProbe(latencyMs);
    }
  }
}

export function writeThroughFlag(): number {
  if (process.platform === "win32") return WINDOWS_WRITE_THROUGH_FLAG;
  return fs.constants.O_DSYNC ?? 0;
}

export const sharedDiskWritePacer = new DiskWritePacer();
export const sharedDiskLatencyMeter = new DiskLatencyMeter();
