import { performance } from "node:perf_hooks";

const IDLE_CREDIT_MS = 100;
const IMMEDIATE_SLACK_MS = 2;
const BATCH_WINDOW_SECONDS = 0.25;
const MIN_LIMITED_BATCH_BYTES = 16 * 1024;
export const MAX_LIMITED_BATCH_BYTES = 256 * 1024;

export interface TransferSpeedLimitValues {
  globalBps: number;
  perDownloadBps: number;
}

interface PendingTransfer {
  flow: string;
  costBytes: number;
  startTag: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

export function normalizeBytesPerSecond(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.max(1, Math.floor(numeric)) : 0;
}

export function limitedBatchBytes(limitBps: number, connections = 1): number {
  const perConnection = Math.floor((limitBps * BATCH_WINDOW_SECONDS) / Math.max(1, connections));
  return Math.max(MIN_LIMITED_BATCH_BYTES, Math.min(MAX_LIMITED_BATCH_BYTES, perConnection));
}

export class FairRateLimiter {
  private limitBps = 0;
  private paidUntilMs = 0;
  private virtualTime = 0;
  private readonly flowTags = new Map<string, number>();
  private readonly waiting: PendingTransfer[] = [];
  private current: PendingTransfer | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  public getLimit(): number {
    return this.limitBps;
  }

  public getWaitingCount(): number {
    return this.waiting.length + (this.current ? 1 : 0);
  }

  public setLimit(bytesPerSecond: number): void {
    const next = normalizeBytesPerSecond(bytesPerSecond);
    const previous = this.limitBps;
    if (next === previous) return;
    const now = performance.now();
    this.limitBps = next;
    this.clearTimer();
    if (next <= 0) {
      this.paidUntilMs = 0;
      this.releaseAll();
      return;
    }
    if (previous <= 0) {
      this.paidUntilMs = now;
      return;
    }
    if (next > previous) {
      if (this.paidUntilMs > now) {
        this.paidUntilMs = now + ((this.paidUntilMs - now) * previous) / next;
      }
    } else {
      for (const transfer of this.waiting) {
        transfer.costBytes = (transfer.costBytes * next) / previous;
      }
    }
    this.pump();
  }

  public reserve(flow: string, bytes: number): Promise<void> | null {
    if (this.limitBps <= 0 || !(bytes > 0)) return null;
    const startTag = Math.max(this.virtualTime, this.flowTags.get(flow) ?? 0);
    this.flowTags.set(flow, startTag + bytes);
    if (!this.current && this.waiting.length === 0) {
      this.beginService(startTag, bytes);
      if (this.remainingMs() <= IMMEDIATE_SLACK_MS) return null;
      return new Promise<void>((resolve, reject) => {
        this.current = { flow, costBytes: bytes, startTag, resolve, reject };
        this.scheduleCompletion();
      });
    }
    return new Promise<void>((resolve, reject) => {
      this.waiting.push({ flow, costBytes: bytes, startTag, resolve, reject });
    });
  }

  public cancelFlow(flow: string, error: Error): void {
    this.flowTags.delete(flow);
    for (let index = this.waiting.length - 1; index >= 0; index -= 1) {
      if (this.waiting[index].flow !== flow) continue;
      const [cancelled] = this.waiting.splice(index, 1);
      cancelled.reject(error);
    }
    if (this.current?.flow === flow) {
      const cancelled = this.current;
      this.current = null;
      cancelled.reject(error);
      this.pump();
    }
  }

  private remainingMs(): number {
    return this.paidUntilMs - performance.now();
  }

  private beginService(startTag: number, costBytes: number): void {
    this.virtualTime = Math.max(this.virtualTime, startTag);
    this.paidUntilMs = Math.max(this.paidUntilMs, performance.now() - IDLE_CREDIT_MS) + (costBytes * 1000) / this.limitBps;
  }

  private takeNext(): PendingTransfer | null {
    if (this.waiting.length === 0) return null;
    let bestIndex = 0;
    for (let index = 1; index < this.waiting.length; index += 1) {
      if (this.waiting[index].startTag < this.waiting[bestIndex].startTag) bestIndex = index;
    }
    return this.waiting.splice(bestIndex, 1)[0];
  }

  private pump(): void {
    this.clearTimer();
    for (;;) {
      if (!this.current) {
        const next = this.takeNext();
        if (!next) return;
        this.beginService(next.startTag, next.costBytes);
        this.current = next;
      }
      if (this.remainingMs() > IMMEDIATE_SLACK_MS) {
        this.scheduleCompletion();
        return;
      }
      const finished = this.current;
      this.current = null;
      finished.resolve();
    }
  }

  private scheduleCompletion(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, Math.max(1, Math.ceil(this.remainingMs())));
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private releaseAll(): void {
    const released = this.current ? [this.current, ...this.waiting] : [...this.waiting];
    this.current = null;
    this.waiting.length = 0;
    for (const transfer of released) transfer.resolve();
  }
}

export class TransferSpeedSession {
  private readonly own = new FairRateLimiter();
  private capBps = 0;
  private closedError: Error | null = null;

  public constructor(
    private readonly limits: TransferSpeedLimits,
    private readonly shared: FairRateLimiter,
    private readonly flow: string,
    public readonly downloadId: string
  ) {}

  public setCap(bytesPerSecond: number): void {
    this.capBps = normalizeBytesPerSecond(bytesPerSecond);
    this.refresh();
  }

  public refresh(): void {
    const perDownloadBps = this.limits.getPerDownloadBps();
    this.own.setLimit(this.capBps > 0 && perDownloadBps > 0
      ? Math.min(this.capBps, perDownloadBps)
      : this.capBps || perDownloadBps);
  }

  public isLimited(): boolean {
    return this.shared.getLimit() > 0 || this.own.getLimit() > 0;
  }

  public getShareBps(): number {
    const sharedBps = this.shared.getLimit() / this.limits.getSessionCount();
    const ownBps = this.own.getLimit();
    return sharedBps > 0 && ownBps > 0 ? Math.min(sharedBps, ownBps) : sharedBps || ownBps;
  }

  public reserve(bytes: number): Promise<void> | null {
    if (this.closedError) return Promise.reject(this.closedError);
    const shared = this.shared.reserve(this.flow, bytes);
    const own = this.own.reserve(this.flow, bytes);
    if (shared && own) return Promise.all([shared, own]).then(() => undefined);
    return shared ?? own;
  }

  public close(reason = "aborted:proxy_download"): void {
    if (this.closedError) return;
    this.closedError = new Error(reason);
    this.limits.forget(this);
    this.shared.cancelFlow(this.flow, this.closedError);
    this.own.cancelFlow(this.flow, this.closedError);
  }
}

export class TransferSpeedLimits {
  private readonly shared = new FairRateLimiter();
  private readonly sessions = new Set<TransferSpeedSession>();
  private perDownloadBps = 0;
  private nextFlow = 0;

  public setLimits(values: TransferSpeedLimitValues): void {
    this.perDownloadBps = normalizeBytesPerSecond(values.perDownloadBps);
    for (const session of this.sessions) session.refresh();
    this.shared.setLimit(values.globalBps);
  }

  public open(downloadId: string, capBps = 0): TransferSpeedSession {
    this.nextFlow += 1;
    const session = new TransferSpeedSession(this, this.shared, `flow-${this.nextFlow}`, downloadId);
    this.sessions.add(session);
    session.setCap(capBps);
    return session;
  }

  public forget(session: TransferSpeedSession): void {
    this.sessions.delete(session);
  }

  public getPerDownloadBps(): number {
    return this.perDownloadBps;
  }

  public getSessionCount(): number {
    return Math.max(1, this.sessions.size);
  }
}
