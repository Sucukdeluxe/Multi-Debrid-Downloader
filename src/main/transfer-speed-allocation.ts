import type { AppSettings, BandwidthScheduleEntry, EffectiveSpeedLimit } from "../shared/types";

const LARGEST_CHUNK_BYTES = 64 * 1024;

const NO_SPEED_LIMIT: EffectiveSpeedLimit = Object.freeze({ kbps: 0, source: "off" });

type SpeedLimitSettings = Pick<AppSettings, "speedLimitEnabled" | "speedLimitKbps" | "bandwidthSchedules">;

export interface DirectTransfer {
  setSpeedLimit(bytesPerSecond: number): void;
}

export interface ProxyTransferLimits {
  globalBps: number;
  perDownloadBps: number;
}

function findActiveRule(rules: BandwidthScheduleEntry[], hour: number): BandwidthScheduleEntry | undefined {
  let allDayRule: BandwidthScheduleEntry | undefined;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.startHour === rule.endHour) {
      allDayRule ??= rule;
      continue;
    }
    const inRange = rule.startHour > rule.endHour
      ? hour >= rule.startHour || hour < rule.endHour
      : hour >= rule.startHour && hour < rule.endHour;
    if (inRange) return rule;
  }
  return allDayRule;
}

export function resolveEffectiveSpeedLimit(settings: SpeedLimitSettings, hour: number): EffectiveSpeedLimit {
  const rule = findActiveRule(settings.bandwidthSchedules, hour);
  if (rule) return { kbps: Math.max(0, rule.speedLimitKbps), source: "schedule", ruleId: rule.id };
  if (settings.speedLimitEnabled && settings.speedLimitKbps > 0) return { kbps: settings.speedLimitKbps, source: "manual" };
  return NO_SPEED_LIMIT;
}

export function isSameSpeedLimit(left: EffectiveSpeedLimit, right: EffectiveSpeedLimit): boolean {
  return left.kbps === right.kbps && left.source === right.source && left.ruleId === right.ruleId;
}

export class TransferSpeedAllocation {
  private limitBps = 0;
  private perDownload = false;
  private proxyTransfers = 0;
  private readonly directTransfers = new Map<DirectTransfer, number>();

  public constructor(private readonly applyProxyLimits: (limits: ProxyTransferLimits) => void) {}

  public setLimit(bytesPerSecond: number, perDownload: boolean): void {
    this.limitBps = Math.max(0, Math.floor(bytesPerSecond) || 0);
    this.perDownload = perDownload;
    this.distribute();
  }

  public beginDirect(transfer: DirectTransfer): number {
    this.directTransfers.set(transfer, 0);
    const share = this.getShareBps();
    this.directTransfers.set(transfer, share);
    this.distribute();
    return share;
  }

  public endDirect(transfer: DirectTransfer): void {
    if (this.directTransfers.delete(transfer)) this.distribute();
  }

  public beginProxy(): () => void {
    this.proxyTransfers += 1;
    this.distribute();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.proxyTransfers -= 1;
      this.distribute();
    };
  }

  public getLongestProgressGapMs(): number {
    return this.limitBps > 0 ? Math.ceil((2 * LARGEST_CHUNK_BYTES * 1_000) / this.getShareBps()) : 0;
  }

  private getShareBps(): number {
    if (this.limitBps <= 0) return 0;
    if (this.perDownload) return this.limitBps;
    return Math.max(1, Math.floor(this.limitBps / Math.max(1, this.directTransfers.size + this.proxyTransfers)));
  }

  private getProxyLimits(): ProxyTransferLimits {
    if (this.perDownload) return { globalBps: 0, perDownloadBps: this.limitBps };
    if (this.proxyTransfers === 0 || this.directTransfers.size === 0) return { globalBps: this.limitBps, perDownloadBps: 0 };
    return { globalBps: this.getShareBps() * this.proxyTransfers, perDownloadBps: 0 };
  }

  private distribute(): void {
    const share = this.getShareBps();
    for (const [transfer, sentShare] of this.directTransfers) {
      if (sentShare === share) continue;
      this.directTransfers.set(transfer, share);
      transfer.setSpeedLimit(share);
    }
    this.applyProxyLimits(this.getProxyLimits());
  }
}
