import path from "node:path";
import type { PackageActivity, PackageExtractProgress } from "../shared/status-model";
import type { DownloadItem } from "../shared/types";
import type { ArchiveSetPlan } from "./archive-set-planner";
import { ExtractionStatusTracker, type PlannedArchive, type TrackerUpdateResult } from "./extraction-status-tracker";
import type { ExtractProgressUpdate } from "./extractor";
import { hasExtractedStatus, isStoppedItem, needsExtraction } from "./item-status";

export interface PackageArchiveState {
  sets: readonly ArchiveSetPlan[];
  items: readonly DownloadItem[];
  extractedArchives: Readonly<Record<string, number>>;
  cleanedItemCount: number;
}

interface KnownArchive {
  itemIds: readonly string[];
  bytes: number;
  done: boolean;
}

function isSkippedItem(item: DownloadItem): boolean {
  return item.status === "cancelled" && !isStoppedItem(item);
}

function estimateArchiveBytes(members: readonly DownloadItem[], totalParts: number): number {
  const sizes = members.map((item) => Number(item.totalBytes || item.downloadedBytes) || 0).filter((bytes) => bytes > 0);
  if (sizes.length === 0) return 0;
  const known = sizes.reduce((sum, bytes) => sum + bytes, 0);
  return Math.round(known / sizes.length * Math.max(sizes.length, members.length, totalParts));
}

export class PackageExtractionProgress {
  private readonly tracker = new ExtractionStatusTracker(1);
  private archives = new Map<string, KnownArchive>();
  private keyByFileName = new Map<string, string>();
  private plannedSets: readonly ArchiveSetPlan[] | undefined;
  private persisted: PackageExtractProgress | undefined;

  constructor(persisted?: PackageExtractProgress) {
    this.persisted = persisted;
  }

  public plan(state: PackageArchiveState, now: number): Record<string, number> {
    const itemsById = new Map(state.items.map((item) => [item.id, item]));
    const archives = new Map<string, KnownArchive>();
    const isKnownPlan = this.plannedSets === state.sets;
    const keyByFileName = isKnownPlan ? this.keyByFileName : new Map<string, string>();
    const recorded = new Map(Object.entries(state.extractedArchives));
    for (const set of state.sets) {
      const members = set.itemIds.map((id) => itemsById.get(id)).filter((item): item is DownloadItem => item !== undefined);
      if (members.length === 0 || members.every(isSkippedItem)) continue;
      for (const item of isKnownPlan ? [] : members) {
        for (const name of [item.targetPath, item.fileName]) {
          if (name) keyByFileName.set(path.basename(name).toLowerCase(), set.key);
        }
      }
      const loaded = members.filter((item) => item.status === "completed");
      const previousKey = this.findPreviousKey(set.key, set.itemIds, state.sets);
      if (previousKey) {
        this.tracker.renameKey(previousKey, set.key);
        const bytes = recorded.get(previousKey);
        if (bytes !== undefined && !recorded.has(set.key)) recorded.set(set.key, bytes);
        recorded.delete(previousKey);
      }
      const everythingExtracted = members.every((item) => isSkippedItem(item) || (item.status === "completed" && hasExtractedStatus(item)));
      archives.set(set.key, {
        itemIds: set.itemIds,
        bytes: Math.max(recorded.get(set.key) ?? 0, estimateArchiveBytes(members, set.totalKnown ? set.totalParts : 0)),
        done: (everythingExtracted && loaded.length > 0) || (recorded.has(set.key) && !loaded.some(needsExtraction))
      });
    }
    for (const [key, bytes] of recorded) {
      if (!archives.has(key) && state.cleanedItemCount > 0) archives.set(key, { itemIds: [], bytes, done: true });
    }
    this.archives = archives;
    this.keyByFileName = keyByFileName;
    this.plannedSets = state.sets;
    const planned: PlannedArchive[] = [...archives].map(([key, { bytes, done }]) => ({ key, bytes, done }));
    this.tracker.setPlan(planned, now);
    if (this.persisted && planned.length > 0) {
      if (this.persisted.total === planned.length) this.tracker.raisePercentFloor(this.persisted.percent);
      this.persisted = undefined;
    }
    return Object.fromEntries(planned.filter(({ done }) => done).map(({ key, bytes }) => [key, bytes]));
  }

  public update(archiveName: string, progress: ExtractProgressUpdate, now: number): TrackerUpdateResult {
    return this.tracker.update(this.keyOf(archiveName) ?? `file:${archiveName.toLowerCase()}`, progress, now);
  }

  public updateNested(key: string, progress: ExtractProgressUpdate, now: number): TrackerUpdateResult {
    return this.tracker.updateNested(key, progress, now);
  }

  public clearNested(): void {
    this.tracker.clearNested();
  }

  public releaseActive(): void {
    this.tracker.releaseActive();
  }

  public keyOf(archiveName: string): string | undefined {
    return this.keyByFileName.get(path.basename(archiveName).toLowerCase());
  }

  public extractProgress(): PackageExtractProgress {
    if (this.archives.size === 0) return { percent: 0, completed: 0, active: 0, total: 0 };
    return this.tracker.snapshot().extractProgress;
  }

  public packageActivity(): PackageActivity | undefined {
    return this.tracker.snapshot().packageActivity;
  }

  private findPreviousKey(key: string, itemIds: readonly string[], sets: readonly ArchiveSetPlan[]): string | undefined {
    if (this.archives.has(key)) return undefined;
    const ids = new Set(itemIds);
    for (const [previousKey, archive] of this.archives) {
      if (archive.itemIds.some((id) => ids.has(id)) && !sets.some((set) => set.key === previousKey)) return previousKey;
    }
    return undefined;
  }
}
