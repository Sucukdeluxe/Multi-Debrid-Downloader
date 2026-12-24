import path from "node:path";
import type { ItemStatusInfo, PackageActivity } from "../shared/status-model";
import type { DownloadItem } from "../shared/types";
import type { ExtractArchiveFailureInfo } from "./extractor";
import { ITEM_STATUS } from "./item-status";
import { RarRepairScope, type RarRepair, type ReserveRepairSpace } from "./rar-repair";

const AUTOMATIC_ARCHIVE_REDOWNLOADS = 1;

export interface PackageRepairsOptions {
  signal: AbortSignal;
  reserveSpace: ReserveRepairSpace;
  itemsOf: (repair: RarRepair) => DownloadItem[];
  onChange: (repair: RarRepair) => void;
}

export function canDownloadArchiveAgain(archiveItems: readonly DownloadItem[], failure: ExtractArchiveFailureInfo): boolean {
  return failure.suggestRedownload
    && (failure.category === "crc_error" || failure.category === "wrong_password")
    && archiveItems.length > 0
    && archiveItems.every((item) => (Number(item.archiveRecoveryRedownloads) || 0) < AUTOMATIC_ARCHIVE_REDOWNLOADS);
}

export class PackageRepairs {
  holdsSlot = true;
  private waiting = false;
  private current: RarRepairScope;
  private settledBeforeRound: RarRepair[] = [];
  private counts = { completed: 0, total: 0 };

  constructor(private readonly options: PackageRepairsOptions) {
    this.current = this.openScope();
  }

  get scope(): RarRepairScope {
    return this.current;
  }

  get open(): boolean {
    return this.current.all.length > 0;
  }

  get idle(): boolean {
    return this.waiting;
  }

  get hasRepairedCopy(): boolean {
    return this.current.all.some(({ state }) => state === "repaired");
  }

  heldItems(): Map<string, DownloadItem> {
    return new Map(this.current.all.flatMap((repair) => this.options.itemsOf(repair)).map((item) => [item.id, item]));
  }

  itemStatuses(changed: readonly RarRepair[] = this.current.all): Map<DownloadItem, ItemStatusInfo> {
    const unfinished = this.current.unfinished.map((repair) => ({ repair, items: this.options.itemsOf(repair) }));
    unfinished.sort((left, right) => Number(right.repair.state === "repairing") - Number(left.repair.state === "repairing"));
    const statuses = new Map<DownloadItem, ItemStatusInfo>();
    for (const item of changed.flatMap((repair) => this.options.itemsOf(repair))) {
      const leading = unfinished.find(({ items }) => items.includes(item))?.repair;
      statuses.set(item, leading ? {
        phase: leading.state === "repairing" ? "extract_repair" : "extract_repair_wait",
        name: path.basename(leading.archivePath),
        since: leading.since
      } : ITEM_STATUS.extractQueued);
    }
    return statuses;
  }

  unfinishedNested(): Array<{ name: string; items: DownloadItem[] }> {
    return this.current.unfinished.filter(({ request }) => request.nested)
      .map((repair) => ({ name: path.basename(repair.archivePath), items: this.options.itemsOf(repair) }));
  }

  isWaitingFor(archivePath: string): boolean {
    return this.current.ofOuterArchive(archivePath).some(({ settled }) => !settled);
  }

  isOpenFor(archive: string): boolean {
    const name = path.basename(archive).toLowerCase();
    return this.current.all.some(({ archivePath, request }) => !request.nested && path.basename(archivePath).toLowerCase() === name);
  }

  noteProgress({ completed, total }: Pick<PackageActivity, "completed" | "total">): void {
    if (completed !== undefined && total) this.counts = { completed, total };
  }

  activity(): PackageActivity | undefined {
    const { all, unfinished } = this.current;
    if (unfinished.length === 0) return undefined;
    const active = unfinished.filter(({ state }) => state === "repairing").length;
    return {
      phase: active > 0 ? "repair" : "repair_wait",
      completed: this.counts.completed,
      active,
      total: Math.max(this.counts.total, this.counts.completed + new Set(all.map(({ outerPath }) => outerPath)).size),
      names: unfinished.map(({ archivePath }) => path.basename(archivePath))
    };
  }

  beginRound(): void {
    this.settledBeforeRound = this.current.settled;
  }

  async endRound(): Promise<void> {
    for (const repair of this.settledBeforeRound.splice(0)) await this.current.finish(repair);
  }

  async waitForNext(): Promise<void> {
    this.waiting = true;
    try {
      await this.current.nextSettled();
    } finally {
      this.waiting = false;
    }
  }

  async reset(): Promise<void> {
    const ended = this.current;
    this.current = this.openScope();
    await ended.close();
  }

  close(): Promise<void> {
    return this.current.close();
  }

  private openScope(): RarRepairScope {
    const scope = new RarRepairScope({ signal: this.options.signal, reserveSpace: this.options.reserveSpace });
    scope.subscribe(this.options.onChange);
    return scope;
  }
}
