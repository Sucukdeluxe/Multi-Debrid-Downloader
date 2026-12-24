import path from "node:path";
import type { ItemStatusInfo } from "../shared/status-model";
import type { DownloadItem } from "../shared/types";
import { resolveItemStatus } from "../shared/status-format";
import type { ExtractProgressUpdate } from "./extractor";

const NESTED_PREFIX = /^nested:\s*/i;
const NAME_SEPARATOR = ", ";

export interface NestedParent {
  key: string;
  items: DownloadItem[];
}

export interface NestedVerdict {
  archiveName?: string;
  items: DownloadItem[];
  failedNames: string[];
  startedAt?: number;
}

export interface NestedRepair {
  name: string;
  items: readonly DownloadItem[];
}

export interface NestedOutcomeSource {
  items: readonly DownloadItem[];
  unfinishedRepairs(): readonly NestedRepair[];
  itemsOf(archiveName: string): DownloadItem[];
  parentOf(archivePath: string | undefined): NestedParent | null;
  hasLeftovers(): Promise<boolean>;
}

interface ParentDirectory {
  items: DownloadItem[];
  names: Set<string>;
  startedAt: number;
}

interface ArchiveFailure {
  archiveName?: string;
  items: DownloadItem[];
  names: string[];
}

function nameKey(name: string): string {
  return path.basename(name).toLowerCase();
}

export function nestedFailureStatus(names: readonly string[], retryable = false): ItemStatusInfo {
  return {
    phase: "extract_error",
    reason: "nested_archive",
    ...(names.length > 0 ? { name: names.join(NAME_SEPARATOR) } : {}),
    ...(retryable ? { retryable: true } : {})
  };
}

export function nestedFailureNames(item: DownloadItem): string[] | undefined {
  const status = resolveItemStatus(item);
  if (status.phase !== "extract_error" || status.reason !== "nested_archive") return undefined;
  return (status.name ?? "").split(NAME_SEPARATOR).filter(Boolean);
}

export function isNestedProgress(progress: ExtractProgressUpdate): boolean {
  return NESTED_PREFIX.test(progress.archiveName || "");
}

export class NestedOutcomes {
  private readonly startedArchives = new Set<string>();
  private readonly heldArchives = new Map<string, ExtractProgressUpdate>();
  private readonly attemptedNames = new Set<string>();
  private readonly parentDirectories = new Map<string, ParentDirectory>();
  private readonly ownedNames = new Set<string>();
  private readonly failures = new Map<string, ArchiveFailure>();
  private readonly earlierFailures: ArchiveFailure[] = [];
  private forward: (progress: ExtractProgressUpdate) => void = () => {};
  private closed = false;

  constructor(private readonly source: NestedOutcomeSource) {
    const byNames = new Map<string, ArchiveFailure>();
    for (const item of source.items) {
      const names = nestedFailureNames(item);
      if (!names) continue;
      const key = names.join(NAME_SEPARATOR);
      const failure = byNames.get(key) ?? { items: [], names };
      failure.items.push(item);
      byNames.set(key, failure);
    }
    this.earlierFailures = [...byNames.values()];
  }

  public listen(forward: (progress: ExtractProgressUpdate) => void): (progress: ExtractProgressUpdate) => void {
    this.forward = forward;
    return (progress) => this.handle(progress);
  }

  private handle(progress: ExtractProgressUpdate): void {
    if (progress.phase !== "extracting" || !progress.archiveName) {
      this.forward(progress);
      return;
    }
    if (progress.nestedPassDone === true) {
      this.releaseHeldArchives(progress.nestedFailedNames ?? []);
      this.forward(progress);
      return;
    }
    if (isNestedProgress(progress)) {
      const name = progress.archiveName.replace(NESTED_PREFIX, "");
      this.attemptedNames.add(nameKey(name));
      if (!progress.parentArchiveName) this.noteParent(name, progress.archivePath);
      this.forward(progress);
      return;
    }
    const key = nameKey(progress.archiveName);
    if (progress.archiveDone !== true) {
      this.startedArchives.add(key);
      this.forward(progress);
      return;
    }
    if (this.isResumedArchive(key, progress)) {
      this.holdArchive(key, progress);
      return;
    }
    this.finishArchive(key, progress);
  }

  public noteAttempt(archivePath: string): void {
    this.attemptedNames.add(nameKey(archivePath));
    this.noteParent(path.basename(archivePath), archivePath);
  }

  public takeParentVerdicts(failedNames: readonly string[]): NestedVerdict[] {
    const failed = new Set(failedNames.map(nameKey));
    const parents = [...this.parentDirectories.values()];
    this.parentDirectories.clear();
    const verdicts = parents.map(({ items, names, startedAt }) => ({
      items: items.filter((item) => !this.isDecided(item)),
      failedNames: [...names].filter((name) => failed.has(nameKey(name))),
      startedAt
    })).filter(({ items }) => items.length > 0);
    for (const { items, failedNames: names } of verdicts) {
      if (names.length > 0) this.failures.set(`items:${items.map((item) => item.id).join("|")}`, { items, names });
    }
    return verdicts;
  }

  public finish(failedNames: readonly string[] = []): NestedVerdict[] {
    this.releaseHeldArchives(failedNames);
    this.closed = true;
    const verdicts = this.takeParentVerdicts(failedNames);
    const failed = new Set([...failedNames, ...this.source.unfinishedRepairs().map(({ name }) => name)].map(nameKey));
    for (const [key, failure] of this.failures) {
      if (failure.names.some((name) => failed.has(nameKey(name)))) continue;
      this.failures.delete(key);
      verdicts.push({ archiveName: failure.archiveName, items: failure.items, failedNames: [] });
    }
    for (const { items, names } of this.earlierFailures) {
      const open = items.filter((item) => !this.isDecided(item) && nestedFailureNames(item) !== undefined);
      const unpacked = names.length > 0 && names.every((name) => this.attemptedNames.has(nameKey(name)) && !failed.has(nameKey(name)));
      if (open.length > 0 && unpacked) verdicts.push({ items: open, failedNames: [] });
    }
    return verdicts;
  }

  public close(): void {
    this.closed = true;
  }

  private isResumedArchive(key: string, progress: ExtractProgressUpdate): boolean {
    return progress.archiveSuccess === true && progress.elapsedMs === 0 && !progress.nestedFailed && !this.startedArchives.has(key);
  }

  private holdArchive(key: string, progress: ExtractProgressUpdate): void {
    const isFirst = this.heldArchives.size === 0;
    this.heldArchives.set(key, progress);
    this.forward({ ...progress, archiveDone: undefined, archiveSuccess: undefined, archivePercent: 99, activity: "scanning" });
    if (!isFirst) return;
    void this.source.hasLeftovers().catch(() => true).then((leftovers) => {
      if (!leftovers && !this.closed) this.releaseHeldArchives([]);
    });
  }

  private releaseHeldArchives(failedNames: readonly string[]): void {
    const repairs = this.source.unfinishedRepairs();
    const released: Array<{ key: string; progress: ExtractProgressUpdate }> = [];
    for (const [key, progress] of [...this.heldArchives]) {
      const items = this.source.itemsOf(progress.archiveName);
      if (repairs.some((repair) => this.mayRepairFor(repair, items))) {
        this.forward({ ...progress, archiveDone: undefined, archiveSuccess: undefined, archivePercent: 99, activity: "repair_wait" });
        continue;
      }
      const names = failedNames.filter((name) => this.mayBelongTo(name, items));
      released.push({ key, progress: names.length > 0 ? { ...progress, nestedFailed: names.length, nestedFailedNames: names } : progress });
      this.heldArchives.delete(key);
    }
    for (const { key, progress } of released) this.finishArchive(key, progress);
  }

  private mayRepairFor(repair: NestedRepair, items: readonly DownloadItem[]): boolean {
    return repair.items.length > 0 ? repair.items.some((item) => items.includes(item)) : this.mayBelongTo(repair.name, items);
  }

  private mayBelongTo(name: string, items: readonly DownloadItem[]): boolean {
    const key = nameKey(name);
    const itemIds = new Set(items.map((item) => item.id));
    const owns = (owned: readonly DownloadItem[]): boolean => owned.some((item) => itemIds.has(item.id));
    const owners = [
      ...[...this.parentDirectories.values()].filter(({ names }) => [...names].some((entry) => nameKey(entry) === key)).map((parent) => parent.items),
      ...[...this.failures.values(), ...this.earlierFailures].filter(({ names }) => names.some((entry) => nameKey(entry) === key)).map((failure) => failure.items)
    ];
    if (owners.length > 0) return owners.some(owns);
    return !this.ownedNames.has(key);
  }

  private finishArchive(key: string, progress: ExtractProgressUpdate): void {
    if (progress.archiveSuccess === true && progress.nestedFailed) {
      const names = progress.nestedFailedNames ?? [];
      this.failures.set(key, { archiveName: progress.archiveName, items: this.source.itemsOf(progress.archiveName), names });
      for (const name of names) this.ownedNames.add(nameKey(name));
    } else {
      this.failures.delete(key);
    }
    this.forward(progress);
  }

  private noteParent(name: string, archivePath: string | undefined): void {
    const parent = this.source.parentOf(archivePath);
    if (!parent) return;
    const known = this.parentDirectories.get(parent.key);
    if (known) known.names.add(name);
    else this.parentDirectories.set(parent.key, { items: parent.items, names: new Set([name]), startedAt: Date.now() });
  }

  private isDecided(item: DownloadItem): boolean {
    return [...this.failures.values()].some(({ items }) => items.includes(item));
  }
}
