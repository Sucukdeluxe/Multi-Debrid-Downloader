import fs from "node:fs";
import path from "node:path";
import type { DownloadItem } from "../shared/types";
import { itemStatusText, packageActivityText, resolveItemStatus } from "../shared/status-format";
import type { ItemStatusInfo, PackageActivity, PackageActivityPhase, PackageExtractProgress } from "../shared/status-model";
import { planArchiveSets, toArchivePlanItem, type ArchivePlan, type ArchiveSetPlan } from "./archive-set-planner";
import type { ExtractActivity, ExtractProgressUpdate } from "./extractor";
import { isExtractionInterruptible, isExtractionRunning, ITEM_STATUS, setItemStatus } from "./item-status";

export interface TrackerUpdateResult {
  itemStatus: ItemStatusInfo;
  packageActivity: PackageActivity | undefined;
  extractProgress: PackageExtractProgress;
  itemLabel: string;
  packageLabel: string;
  overallPercent: number;
  activeCount: number;
  completedCount: number;
  totalCount: number;
}

export interface PlannedArchive {
  key: string;
  bytes: number;
  done?: boolean;
}

interface TrackedArchiveState {
  outcome: "active" | "done" | "failed";
  percent: number;
  since: number;
  status: ItemStatusInfo;
}

const RESTART_ACTIVITIES = new Set<ExtractActivity>(["opening", "password", "checking", "integrity", "repair_wait", "repairing", "retrying", "audio_tracks"]);

const ACTIVITY_STATUS: Record<ExtractActivity, Pick<ItemStatusInfo, "phase" | "reason">> = {
  extracting: { phase: "extracting" },
  opening: { phase: "extract_preparing", reason: "open_archive" },
  password: { phase: "extract_password" },
  checking: { phase: "extract_switch" },
  integrity: { phase: "extract_check" },
  repair_wait: { phase: "extract_repair_wait" },
  repairing: { phase: "extract_repair" },
  retrying: { phase: "extract_retry" },
  audio_tracks: { phase: "extract_preparing", reason: "audio_tracks" },
  verify_output: { phase: "extract_finalize", reason: "verify_output" },
  publish_wait: { phase: "extract_publish", reason: "publish_wait" },
  publishing: { phase: "extract_publish" },
  cleaning: { phase: "extract_finalize", reason: "delete_sources" },
  scanning: { phase: "extract_finalize", reason: "scan_nested" }
};

const REPAIR_PHASES = new Set<ItemStatusInfo["phase"]>(["extract_repair_wait", "extract_repair"]);

const PACKAGE_PHASES: Partial<Record<ItemStatusInfo["phase"], PackageActivityPhase>> = {
  extracting: "extracting",
  extract_preparing: "preparing",
  extract_password: "password",
  extract_password_ok: "password_ok",
  extract_switch: "switch",
  extract_check: "check",
  extract_repair_wait: "repair_wait",
  extract_repair: "repair",
  extract_retry: "retry",
  extract_publish: "publish",
  extract_finalize: "finalize"
};

function clampPercent(value: unknown, maximum: number): number {
  const percent = Math.floor(Number(value ?? 0));
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(maximum, percent));
}

function buildItemStatus(progress: ExtractProgressUpdate, percent: number, since: number): ItemStatusInfo {
  const nested = /^nested:\s*/i.test(progress.archiveName || "");
  const name = String(progress.archiveName || "").replace(/^nested:\s*/i, "") || undefined;
  const shared = { ...(name ? { name } : {}), since };
  if (progress.passwordFound === true) return { phase: "extract_password_ok", ...shared };
  const activity = progress.activity || (progress.passwordAttempt && percent === 0 ? "password" : "extracting");
  if (activity === "password") {
    return {
      phase: "extract_password",
      ...(progress.passwordAttempt && progress.passwordTotal ? { attempt: progress.passwordAttempt, maxAttempts: progress.passwordTotal } : {}),
      ...shared
    };
  }
  if (activity !== "extracting") return { ...ACTIVITY_STATUS[activity], ...shared };
  return {
    phase: "extracting",
    ...(progress.percentKnown === false && percent === 0 ? {} : { percent }),
    ...(nested && progress.nestedTotal ? {
      current: Math.max(1, Math.min(progress.nestedTotal, Number(progress.nestedCurrent ?? 1))),
      total: progress.nestedTotal,
      ...(Number.isFinite(progress.nestedItemPercent) ? { nestedPercent: clampPercent(progress.nestedItemPercent, 99) } : {})
    } : {}),
    ...shared
  };
}

export class ExtractionStatusTracker {
  private readonly states = new Map<string, TrackedArchiveState>();
  private readonly nestedStates = new Map<string, TrackedArchiveState>();
  private readonly planned = new Map<string, number>();
  private expectedTotal: number;
  private percentFloor = 0;

  constructor(totalOuterArchives: number) {
    this.expectedTotal = Math.max(1, Math.floor(totalOuterArchives) || 1);
  }

  public setPlan(archives: readonly PlannedArchive[], now: number): void {
    const previousKeys = new Set(this.planned.keys());
    const knownSizes = archives.map((archive) => Number(archive.bytes) || 0).filter((bytes) => bytes > 0);
    const averageSize = knownSizes.length > 0 ? knownSizes.reduce((sum, bytes) => sum + bytes, 0) / knownSizes.length : 1;
    let sameArchives = previousKeys.size === archives.length;
    this.planned.clear();
    for (const archive of archives) {
      const bytes = Number(archive.bytes) || 0;
      this.planned.set(archive.key, bytes > 0 ? bytes : averageSize);
      if (!previousKeys.has(archive.key)) sameArchives = false;
      if (archive.done) {
        this.finish(archive.key, now);
      } else if (archive.done === false && this.states.get(archive.key)?.outcome === "done") {
        this.states.delete(archive.key);
        sameArchives = false;
      }
    }
    for (const [key, state] of this.states) {
      if (this.planned.size > 0 && !this.planned.has(key) && state.outcome !== "active") this.states.delete(key);
    }
    if (archives.length > 0) this.expectedTotal = archives.length;
    if (!sameArchives) this.percentFloor = 0;
  }

  public raisePercentFloor(percent: number): void {
    this.percentFloor = Math.max(this.percentFloor, clampPercent(percent, 99));
  }

  public renameKey(previousKey: string, key: string): void {
    if (previousKey === key || this.planned.has(key) || this.states.has(key)) return;
    const bytes = this.planned.get(previousKey);
    const state = this.states.get(previousKey);
    if (bytes !== undefined) this.planned.set(key, bytes);
    if (state) this.states.set(key, state);
    this.planned.delete(previousKey);
    this.states.delete(previousKey);
  }

  public releaseActive(): void {
    for (const [key, state] of this.states) {
      if (state.outcome === "active") this.states.delete(key);
    }
    this.nestedStates.clear();
  }

  public update(key: string, progress: ExtractProgressUpdate, now: number): TrackerUpdateResult {
    const state = this.nextState(this.states.get(key), progress, now);
    this.states.set(key, state);
    return this.summarize(state.status);
  }

  public updateNested(key: string, progress: ExtractProgressUpdate, now: number): TrackerUpdateResult {
    const state = this.nextState(this.nestedStates.get(key), progress, now);
    this.nestedStates.set(key, state);
    return this.summarize(state.status);
  }

  private nextState(previous: TrackedArchiveState | undefined, progress: ExtractProgressUpdate, now: number): TrackedArchiveState {
    const running = previous?.outcome === "active" ? previous : undefined;
    const since = running ? running.since : now - Math.max(0, Number(progress.elapsedMs) || 0);
    const finished = progress.archiveDone === true;
    const succeeded = finished && progress.archiveSuccess !== false && !progress.nestedFailed;
    const restarted = !running || (progress.activity !== undefined && RESTART_ACTIVITIES.has(progress.activity));
    const reported = clampPercent(progress.archivePercent, 99);
    const percent = succeeded ? 100 : finished ? 0 : restarted ? reported : Math.max(running.percent, reported);
    const status = finished ? previous?.status ?? buildItemStatus(progress, percent, since) : buildItemStatus(progress, percent, since);
    return { outcome: succeeded ? "done" : finished ? "failed" : "active", percent, since, status };
  }

  public snapshot(): Pick<TrackerUpdateResult, "packageActivity" | "extractProgress"> {
    const progress = this.progress();
    return { packageActivity: this.packageActivity(progress), extractProgress: progress };
  }

  public clearNested(): void {
    this.nestedStates.clear();
  }

  private finish(key: string, now: number): void {
    const existing = this.states.get(key);
    this.states.set(key, { outcome: "done", percent: 100, since: existing?.since ?? now, status: existing?.status ?? { phase: "extract_finalize" } });
  }

  private totalCount(): number {
    let unplanned = 0;
    for (const key of this.states.keys()) {
      if (!this.planned.has(key)) unplanned += 1;
    }
    return this.planned.size > 0 ? this.planned.size + unplanned : Math.max(this.expectedTotal, this.states.size);
  }

  private progress(): PackageExtractProgress {
    const total = this.totalCount();
    let plannedBytes = 0;
    for (const bytes of this.planned.values()) plannedBytes += bytes;
    const averageBytes = this.planned.size > 0 ? plannedBytes / this.planned.size : 1;
    let totalBytes = plannedBytes;
    let doneBytes = 0;
    let completed = 0;
    let active = 0;
    for (const [key, state] of this.states) {
      const planned = this.planned.get(key);
      const bytes = planned ?? averageBytes;
      if (planned === undefined && this.planned.size > 0) totalBytes += bytes;
      doneBytes += bytes * (state.percent / 100);
      if (state.outcome === "done") completed += 1;
      else if (state.outcome === "active" && state.status.phase !== "extract_repair_wait") active += 1;
    }
    if (this.planned.size === 0) totalBytes = total;
    const computed = Math.max(0, Math.min(completed >= total ? 100 : 99, Math.floor((doneBytes / Math.max(1, totalBytes)) * 100)));
    this.percentFloor = Math.max(this.percentFloor, computed);
    return { percent: this.percentFloor, completed, active, total };
  }

  private packageActivity(progress: PackageExtractProgress): PackageActivity | undefined {
    const states = [...this.states.values()];
    const active = states.filter((state) => state.outcome === "active");
    const counts = { completed: progress.completed, active: progress.active, total: progress.total };
    if (active.length === 0) {
      const nested = [...this.nestedStates.values()].filter((state) => state.outcome === "active");
      if (nested.length > 0) return this.nestedActivity(nested);
      const ended = states.filter((state) => state.outcome !== "active").length;
      return ended > 0 && ended >= progress.total ? { phase: "finalize", ...counts } : undefined;
    }
    const leading = active.find((state) => state.status.phase === "extracting")
      ?? active.find((state) => !REPAIR_PHASES.has(state.status.phase))
      ?? active.find((state) => state.status.phase === "extract_repair")
      ?? active[0];
    const names = active.map((state) => state.status.name).filter((name): name is string => Boolean(name));
    const phase = PACKAGE_PHASES[leading.status.phase] ?? "extracting";
    const percent = progress.total > 1 ? progress.percent : leading.status.percent;
    return {
      phase,
      ...(phase === "extracting" && percent !== undefined ? { percent } : {}),
      ...counts,
      ...(phase === "password" ? { current: leading.status.attempt, currentTotal: leading.status.maxAttempts } : {}),
      ...(names.length > 0 ? { names } : {})
    };
  }

  private nestedActivity(states: readonly TrackedArchiveState[]): PackageActivity {
    const furthest = states.reduce((best, state) => (state.status.current ?? 0) > (best.status.current ?? 0) ? state : best);
    const names = states.map((state) => state.status.name).filter((name): name is string => Boolean(name));
    return {
      phase: "nested",
      ...(furthest.status.total ? { current: furthest.status.current, currentTotal: furthest.status.total } : {}),
      ...(names.length > 0 ? { names } : {})
    };
  }

  private summarize(itemStatus: ItemStatusInfo): TrackerUpdateResult {
    const extractProgress = this.progress();
    const packageActivity = this.packageActivity(extractProgress);
    return {
      itemStatus,
      packageActivity,
      extractProgress,
      itemLabel: itemStatusText(itemStatus),
      packageLabel: packageActivity ? packageActivityText(packageActivity) : "",
      overallPercent: extractProgress.percent,
      activeCount: extractProgress.active,
      completedCount: extractProgress.completed,
      totalCount: extractProgress.total
    };
  }
}

const ARCHIVE_EXTENSION_RE = /\.(?:rar|r\d{2,3}|zip|z\d{2,3}|7z|\d{3})$/i;

function stripArchiveSuffix(fileName: string): string {
  return path.basename(fileName).replace(/\.(?:part\d+\.rar|r(?:\d{2,3}|ar)|z(?:\d{2,3}|ip)|(?:zip|7z)\.\d{3}|7z|\d{3})$/i, "");
}

function normalizeStem(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");
}

function dirHasPendingArchiveSync(dirPath: string, depth = 0): boolean {
  if (depth > 3) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".mdd-extract-")) continue;
      if (dirHasPendingArchiveSync(path.join(dirPath, entry.name), depth + 1)) {
        return true;
      }
    } else if (entry.isFile() && ARCHIVE_EXTENSION_RE.test(entry.name)) {
      return true;
    }
  }
  return false;
}

async function dirHasPendingArchiveAsync(dirPath: string, depth = 0): Promise<boolean> {
  if (depth > 3) return false;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".mdd-extract-")) continue;
      if (await dirHasPendingArchiveAsync(path.join(dirPath, entry.name), depth + 1)) {
        return true;
      }
    } else if (entry.isFile() && ARCHIVE_EXTENSION_RE.test(entry.name)) {
      return true;
    }
  }
  return false;
}

export function archiveSetStatus(set: ArchiveSetPlan): ItemStatusInfo {
  if (set.state === "missing") return ITEM_STATUS.extractPartMissing;
  if (set.state === "ready" || set.reason === "header_unchecked") return ITEM_STATUS.extractQueued;
  return set.totalKnown ? { phase: "extract_parts", current: set.readyParts, total: set.totalParts } : ITEM_STATUS.extractParts;
}

export function assumedExtractionStatus(durationMs?: number): ItemStatusInfo {
  return {
    phase: "extracted",
    reason: "assumed",
    ...(durationMs !== undefined ? { durationMs: Math.max(0, Math.round(durationMs)) } : {})
  };
}

export function applyAssumedExtraction(item: DownloadItem, now: number, durationMs?: number): void {
  setItemStatus(item, assumedExtractionStatus(durationMs), { now });
}

export function extractionActivity(tracked: Pick<TrackerUpdateResult, "packageActivity" | "extractProgress">): PackageActivity {
  if (tracked.packageActivity) return tracked.packageActivity;
  const { percent, completed, total } = tracked.extractProgress;
  return { phase: "extracting", ...(total > 1 ? { percent } : {}), completed, active: 0, total };
}

export interface ReconcileStaleExtractionResult {
  markedDoneIds: string[];
  resetToPendingIds: string[];
}

export interface ReconcileStaleExtractionOptions {
  hasActiveExtraction?: boolean;
  now?: number;
  planArchives?: () => ArchivePlan;
}

interface TrackedArchiveSet {
  set: ArchiveSetPlan;
  tracked: DownloadItem[];
  complete: boolean;
}

interface ArchiveDiskFacts {
  directoryKnown: boolean;
  sourceItemIds: Set<string>;
  nestedPendingKeys: Set<string>;
}

const STALE_LABEL_PHASES = new Set<ItemStatusInfo["phase"]>(["extract_queued", "extract_parts", "extract_part_missing"]);

function itemDiskName(item: DownloadItem): string {
  return path.basename(item.targetPath || item.fileName || "");
}

function collectTrackedArchiveSets(items: readonly DownloadItem[]): TrackedArchiveSet[] {
  if (!items.some(isExtractionInterruptible)) return [];
  const itemsById = new Map(items.map((item) => [item.id, item]));
  return planArchiveSets(items.map(toArchivePlanItem)).sets.flatMap((set) => {
    const members = set.itemIds.map((id) => itemsById.get(id)!);
    const tracked = members.filter(isExtractionInterruptible);
    if (tracked.length === 0) return [];
    return [{ set, tracked, complete: set.state === "ready" && members.every((item) => item.status === "completed") }];
  });
}

function trackedStems(archive: TrackedArchiveSet): Set<string> {
  return new Set(archive.tracked.map((item) => normalizeStem(stripArchiveSuffix(itemDiskName(item)))).filter(Boolean));
}

function groupExtractSubdirs(extractDir: string, entries: readonly fs.Dirent[]): Map<string, string[]> {
  const subdirs = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".mdd-extract-")) continue;
    const stem = normalizeStem(entry.name);
    if (!stem) continue;
    const list = subdirs.get(stem) || [];
    list.push(path.join(extractDir, entry.name));
    subdirs.set(stem, list);
  }
  return subdirs;
}

function applyReconciliation(items: readonly DownloadItem[], facts: ArchiveDiskFacts, options: ReconcileStaleExtractionOptions): ReconcileStaleExtractionResult {
  const result: ReconcileStaleExtractionResult = { markedDoneIds: [], resetToPendingIds: [] };
  const now = options.now ?? Date.now();
  const labelPlan = options.planArchives?.();
  const plannedIds = new Set<string>();
  for (const { set, tracked, complete } of collectTrackedArchiveSets(items)) {
    for (const item of tracked) plannedIds.add(item.id);
    const inUse = tracked.some((item) => facts.sourceItemIds.has(item.id)) || facts.nestedPendingKeys.has(set.key);
    if (!inUse && !facts.directoryKnown) continue;
    if (!inUse && complete) {
      for (const item of tracked) {
        applyAssumedExtraction(item, now);
        item.lastError = "";
        result.markedDoneIds.push(item.id);
      }
      continue;
    }
    for (const item of tracked) {
      if (!isExtractionRunning(item) && !STALE_LABEL_PHASES.has(resolveItemStatus(item).phase)) continue;
      if (setItemStatus(item, archiveSetStatus(labelPlan?.setByItemId.get(item.id) ?? set), { now })) result.resetToPendingIds.push(item.id);
    }
  }
  for (const item of items) {
    if (plannedIds.has(item.id) || !isExtractionInterruptible(item) || !facts.directoryKnown) continue;
    if (!isExtractionRunning(item) && !STALE_LABEL_PHASES.has(resolveItemStatus(item).phase)) continue;
    if (setItemStatus(item, { phase: "finished", bytes: Math.max(0, Number(item.downloadedBytes || 0)) }, { now })) result.resetToPendingIds.push(item.id);
  }
  return result;
}

export function reconcileStaleExtractionItemsSync(
  items: readonly DownloadItem[],
  outputDir: string | undefined,
  extractDir: string | undefined,
  options: ReconcileStaleExtractionOptions = {}
): ReconcileStaleExtractionResult {
  const archives = options.hasActiveExtraction ? [] : collectTrackedArchiveSets(items);
  if (options.hasActiveExtraction || (archives.length === 0 && !items.some(isExtractionInterruptible))) {
    return { markedDoneIds: [], resetToPendingIds: [] };
  }
  const facts: ArchiveDiskFacts = { directoryKnown: false, sourceItemIds: new Set(), nestedPendingKeys: new Set() };
  let outputNames = new Set<string>();
  if (outputDir) {
    try {
      outputNames = new Set(fs.readdirSync(outputDir).map((name) => name.toLowerCase()));
      facts.directoryKnown = true;
    } catch {
    }
  }
  let subdirsByStem = new Map<string, string[]>();
  if (extractDir) {
    try {
      subdirsByStem = groupExtractSubdirs(extractDir, fs.readdirSync(extractDir, { withFileTypes: true }));
      facts.directoryKnown = true;
    } catch {
    }
  }
  for (const archive of archives) {
    const source = archive.tracked.find((item) => outputNames.has(itemDiskName(item).toLowerCase()) || (item.targetPath && fs.existsSync(item.targetPath)));
    if (source) facts.sourceItemIds.add(source.id);
    const directories = [...trackedStems(archive)].flatMap((stem) => subdirsByStem.get(stem) ?? []);
    if (directories.some((directory) => dirHasPendingArchiveSync(directory))) facts.nestedPendingKeys.add(archive.set.key);
  }
  return applyReconciliation(items, facts, options);
}

export async function reconcileStaleExtractionItemsAsync(
  items: readonly DownloadItem[],
  outputDir: string | undefined,
  extractDir: string | undefined,
  options: ReconcileStaleExtractionOptions = {}
): Promise<ReconcileStaleExtractionResult> {
  const archives = options.hasActiveExtraction ? [] : collectTrackedArchiveSets(items);
  if (options.hasActiveExtraction || (archives.length === 0 && !items.some(isExtractionInterruptible))) {
    return { markedDoneIds: [], resetToPendingIds: [] };
  }
  const facts: ArchiveDiskFacts = { directoryKnown: false, sourceItemIds: new Set(), nestedPendingKeys: new Set() };
  let outputNames = new Set<string>();
  if (outputDir) {
    try {
      outputNames = new Set((await fs.promises.readdir(outputDir)).map((name) => name.toLowerCase()));
      facts.directoryKnown = true;
    } catch {
    }
  }
  let subdirsByStem = new Map<string, string[]>();
  if (extractDir) {
    try {
      subdirsByStem = groupExtractSubdirs(extractDir, await fs.promises.readdir(extractDir, { withFileTypes: true }));
      facts.directoryKnown = true;
    } catch {
    }
  }
  const checkedItems = new Set<DownloadItem>();
  for (const archive of archives) {
    for (const item of archive.tracked) {
      checkedItems.add(item);
      const exists = outputNames.has(itemDiskName(item).toLowerCase())
        || (Boolean(item.targetPath) && await fs.promises.access(item.targetPath).then(() => true, () => false));
      if (!exists) continue;
      facts.sourceItemIds.add(item.id);
      break;
    }
    for (const directory of [...trackedStems(archive)].flatMap((stem) => subdirsByStem.get(stem) ?? [])) {
      if (!await dirHasPendingArchiveAsync(directory)) continue;
      facts.nestedPendingKeys.add(archive.set.key);
      break;
    }
  }
  for (const item of items) {
    if (!checkedItems.has(item) && isExtractionInterruptible(item)) facts.sourceItemIds.add(item.id);
  }
  return applyReconciliation(items, facts, options);
}
