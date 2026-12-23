import fs from "node:fs";
import path from "node:path";
import type { DownloadItem } from "../shared/types";
import { extractionActivityLabel, type ExtractProgressUpdate } from "./extractor";

export interface TrackedArchiveState {
  key: string;
  archiveName: string;
  percent: number;
  done: boolean;
  success: boolean;
  isNested: boolean;
  nestedCurrent?: number;
  nestedTotal?: number;
  nestedItemPercent?: number;
  displayArchiveName: string;
  activityLabel?: string;
  passwordAttempt?: number;
  passwordTotal?: number;
  passwordFound?: boolean;
  elapsedMs?: number;
  updatedAt: number;
}

export interface TrackerUpdateResult {
  itemLabel: string;
  packageLabel: string;
  overallPercent: number;
  activeCount: number;
  completedCount: number;
  totalCount: number;
}

function clampPercent(value: unknown): number {
  const n = Math.floor(Number(value ?? 0));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function formatArchiveItemLabel(state: TrackedArchiveState): string {
  const name = state.displayArchiveName;
  const tag = name ? ` · ${name}` : "";
  const elapsed = state.elapsedMs && state.elapsedMs >= 1000
    ? ` · ${Math.floor(state.elapsedMs / 1000)}s`
    : "";
  if (state.passwordFound && !state.done) {
    return `Passwort gefunden${tag}`;
  }
  if (state.isNested) {
    const step = state.nestedTotal && state.nestedTotal > 0
      ? ` (${Math.max(1, Math.min(state.nestedTotal, Number(state.nestedCurrent ?? 1)))}/${state.nestedTotal}${Number.isFinite(state.nestedItemPercent) ? ` · ${Math.max(0, Math.min(99, Math.floor(Number(state.nestedItemPercent))))}%` : ""})`
      : "";
    return `Entpacken ${state.percent}%${step}${tag}${elapsed}`;
  }
  if (state.activityLabel) {
    return `${state.activityLabel}${tag}${elapsed}`;
  }
  if (state.passwordAttempt && state.passwordTotal && state.passwordTotal > 1 && state.percent === 0) {
    const pwPct = Math.round((state.passwordAttempt / state.passwordTotal) * 100);
    return `Passwort knacken: ${pwPct}% (${state.passwordAttempt}/${state.passwordTotal})${tag}`;
  }
  if (state.percent >= 99) {
    return `Finalisieren${tag}${elapsed}`;
  }
  return `Entpacken ${state.percent}%${tag}${elapsed}`;
}

export class ExtractionStatusTracker {
  private readonly states = new Map<string, TrackedArchiveState>();
  private readonly initialTotal: number;
  private maxOverallPercent = 0;

  constructor(totalOuterArchives: number) {
    this.initialTotal = Math.max(1, Math.floor(totalOuterArchives) || 1);
  }

  public update(
    resolveKey: string,
    progress: ExtractProgressUpdate,
    now: number
  ): TrackerUpdateResult {
    const isNested = Boolean(progress.archiveName && progress.archiveName.startsWith("nested:"));
    const displayArchiveName = isNested
      ? progress.archiveName.replace(/^nested:\s*/i, "")
      : progress.archiveName || "";
    const done = progress.archiveDone === true;
    const success = progress.archiveSuccess !== false;
    const rawPct = clampPercent(progress.archivePercent);
    const prev = this.states.get(resolveKey);

    let percent: number;
    if (done) {
      percent = 100;
    } else if (isNested) {
      percent = prev && prev.isNested ? Math.max(prev.percent, Math.min(99, rawPct)) : Math.min(99, rawPct);
    } else {
      percent = prev && !prev.isNested ? Math.max(prev.percent, Math.min(99, rawPct)) : Math.min(99, rawPct);
    }

    const nextState: TrackedArchiveState = {
      key: resolveKey,
      archiveName: progress.archiveName || resolveKey,
      percent,
      done,
      success,
      isNested,
      nestedCurrent: progress.nestedCurrent,
      nestedTotal: progress.nestedTotal,
      nestedItemPercent: progress.nestedItemPercent,
      displayArchiveName,
      activityLabel: done ? undefined : extractionActivityLabel(progress),
      passwordAttempt: progress.passwordAttempt,
      passwordTotal: progress.passwordTotal,
      passwordFound: !done && progress.passwordFound === true,
      elapsedMs: progress.elapsedMs,
      updatedAt: now
    };
    this.states.set(resolveKey, nextState);

    const totalCount = Math.max(this.initialTotal, Number(progress.total || 0), this.states.size);
    let completedCount = 0;
    let activeProgressSum = 0;
    const activeStates: TrackedArchiveState[] = [];
    for (const entry of this.states.values()) {
      if (entry.done) {
        completedCount += 1;
      } else {
        activeStates.push(entry);
        activeProgressSum += entry.percent / 100;
      }
    }

    const computedOverall = Math.max(
      0,
      Math.min(
        completedCount >= totalCount ? 100 : 99,
        Math.floor(((completedCount + activeProgressSum) / Math.max(1, totalCount)) * 100)
      )
    );
    this.maxOverallPercent = Math.max(this.maxOverallPercent, computedOverall);
    const overallPercent = this.maxOverallPercent;
    const itemLabel = formatArchiveItemLabel(nextState);

    let packageLabel: string;
    if (activeStates.length === 1) {
      const onlyActive = activeStates[0];
      if (onlyActive.isNested && onlyActive.nestedTotal && onlyActive.nestedTotal > 0) {
        const cur = Math.max(1, Math.min(onlyActive.nestedTotal, Number(onlyActive.nestedCurrent ?? 1)));
        const itemPctTag = Number.isFinite(onlyActive.nestedItemPercent)
          ? ` · ${Math.max(0, Math.min(99, Math.floor(Number(onlyActive.nestedItemPercent))))}%`
          : "";
        packageLabel = `Entpacken ${onlyActive.percent}% (${cur}/${onlyActive.nestedTotal}${itemPctTag})${onlyActive.displayArchiveName ? ` · ${onlyActive.displayArchiveName}` : ""}`;
      } else if (onlyActive.passwordFound) {
        packageLabel = `Passwort gefunden${onlyActive.displayArchiveName ? ` · ${onlyActive.displayArchiveName}` : ""}`;
      } else if (onlyActive.activityLabel && !/^Entpacken\s+\d+%/i.test(onlyActive.activityLabel)) {
        const countTag = totalCount > 1 ? ` (${Math.min(totalCount, completedCount + 1)}/${totalCount})` : "";
        packageLabel = `${onlyActive.activityLabel}${countTag}${onlyActive.displayArchiveName ? ` · ${onlyActive.displayArchiveName}` : ""}`;
      } else if (onlyActive.percent >= 99) {
        packageLabel = `Finalisieren (${Math.min(totalCount, completedCount + 1)}/${totalCount})${onlyActive.displayArchiveName ? ` · ${onlyActive.displayArchiveName}` : ""}`;
      } else {
        const displayPct = totalCount > 1 ? overallPercent : onlyActive.percent;
        packageLabel = `Entpacken ${displayPct}% (${Math.min(totalCount, completedCount + 1)}/${totalCount})${onlyActive.displayArchiveName ? ` · ${onlyActive.displayArchiveName}` : ""}`;
      }
    } else if (activeStates.length > 1) {
      const displayIdx = Math.min(totalCount, completedCount + activeStates.length);
      packageLabel = `Entpacken ${overallPercent}% (${displayIdx}/${totalCount})`;
    } else if (completedCount < totalCount) {
      packageLabel = `Entpacken ${overallPercent}% (${completedCount}/${totalCount})`;
    } else {
      packageLabel = `Entpacken 100% (${totalCount}/${totalCount})`;
    }

    return {
      itemLabel,
      packageLabel,
      overallPercent,
      activeCount: activeStates.length,
      completedCount,
      totalCount
    };
  }

  public markKeyDone(resolveKey: string): void {
    const existing = this.states.get(resolveKey);
    if (existing) {
      existing.done = true;
      existing.success = true;
      existing.percent = 100;
      existing.passwordFound = false;
    }
  }

  public removeKey(resolveKey: string): void {
    this.states.delete(resolveKey);
  }
}

const ARCHIVE_EXTENSION_RE = /\.(?:rar|r\d{2,3}|zip|z\d{2,3}|7z|\d{3})$/i;
const STALE_IN_PROGRESS_EXTRACT_RE = /^(?:Entpacken\s+\d+%|Entpacken\s*-\s*\d+%|Passwort\s+(?:prüfen|knacken|gefunden)|Finalisieren|Alternativen Entpacker|Archivintegrität|Archiv reparieren|Entpackversuch|Entpackte Dateien verschieben)/i;
const TRACKED_EXTRACT_STATUS_RE = /^(?:Entpacken\b|Passwort\s+(?:prüfen|knacken|gefunden)|Finalisieren|Alternativen Entpacker|Archivintegrität|Archiv reparieren|Entpackversuch|Entpackte Dateien verschieben|Warte auf (?:Speicherplatz|Festplatte))/i;
const ALREADY_EXTRACTED_RE = /^entpackt\b/i;
const EXTRACT_ERROR_RE = /^entpack(?:en\s*-\s*error|-fehler\b)/i;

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

function collectTrackedArchiveGroups(items: readonly DownloadItem[]): Map<string, DownloadItem[]> {
  const groups = new Map<string, DownloadItem[]>();
  for (const item of items) {
    if (item.status !== "completed") continue;
    const status = String(item.fullStatus || "").trim();
    if (!status || ALREADY_EXTRACTED_RE.test(status) || EXTRACT_ERROR_RE.test(status)) continue;
    if (!TRACKED_EXTRACT_STATUS_RE.test(status)) continue;
    const base = path.basename(item.targetPath || item.fileName || "");
    if (!base || !ARCHIVE_EXTENSION_RE.test(base)) continue;
    const stem = normalizeStem(stripArchiveSuffix(base));
    if (!stem) continue;
    const group = groups.get(stem) || [];
    group.push(item);
    groups.set(stem, group);
  }
  return groups;
}

function isStillTrackedExtractionItem(item: DownloadItem): boolean {
  if (item.status !== "completed") return false;
  const status = String(item.fullStatus || "").trim();
  if (!status || ALREADY_EXTRACTED_RE.test(status) || EXTRACT_ERROR_RE.test(status)) return false;
  return TRACKED_EXTRACT_STATUS_RE.test(status);
}

export interface ReconcileStaleExtractionResult {
  markedDoneIds: string[];
  resetToPendingIds: string[];
}

export function reconcileStaleExtractionItemsSync(
  items: readonly DownloadItem[],
  outputDir: string | undefined,
  extractDir: string | undefined,
  options?: { hasActiveExtraction?: boolean; now?: number }
): ReconcileStaleExtractionResult {
  const markedDoneIds: string[] = [];
  const resetToPendingIds: string[] = [];
  if (options?.hasActiveExtraction || items.length === 0) {
    return { markedDoneIds, resetToPendingIds };
  }

  const groups = collectTrackedArchiveGroups(items);
  if (groups.size === 0) {
    return { markedDoneIds, resetToPendingIds };
  }

  let outputDirExists = false;
  let outputFileSet: Set<string> | null = null;
  if (outputDir) {
    try {
      outputFileSet = new Set(fs.readdirSync(outputDir).map((name) => name.toLowerCase()));
      outputDirExists = true;
    } catch {
      outputFileSet = new Set();
    }
  }

  let extractDirExists = false;
  let extractSubdirsByStem: Map<string, string[]> | null = null;
  if (extractDir) {
    extractSubdirsByStem = new Map();
    try {
      for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".mdd-extract-")) continue;
        const stem = normalizeStem(entry.name);
        if (!stem) continue;
        const list = extractSubdirsByStem.get(stem) || [];
        list.push(path.join(extractDir, entry.name));
        extractSubdirsByStem.set(stem, list);
      }
      extractDirExists = true;
    } catch {
    }
  }

  const nestedPendingByStem = new Map<string, boolean>();
  const hasPendingNestedForStem = (stem: string): boolean => {
    if (!extractSubdirsByStem || !stem) return false;
    const cached = nestedPendingByStem.get(stem);
    if (cached !== undefined) return cached;
    const dirs = extractSubdirsByStem.get(stem);
    const result = Boolean(dirs && dirs.some((dir) => dirHasPendingArchiveSync(dir)));
    nestedPendingByStem.set(stem, result);
    return result;
  };

  const now = options?.now ?? Date.now();
  for (const [stem, groupItems] of groups.entries()) {
    const hasAnySourceOnDisk = groupItems.some((item) => {
      const base = path.basename(item.targetPath || item.fileName || "").toLowerCase();
      if (outputFileSet && base && outputFileSet.has(base)) return true;
      if (item.targetPath) {
        try {
          return fs.existsSync(item.targetPath);
        } catch {
          return false;
        }
      }
      return false;
    });

    const hasPendingNested = hasPendingNestedForStem(stem);

    if (!hasAnySourceOnDisk && !hasPendingNested) {
      if (outputDirExists || extractDirExists) {
        for (const item of groupItems) {
          item.fullStatus = "Entpackt - Done";
          item.lastError = "";
          item.updatedAt = now;
          markedDoneIds.push(item.id);
        }
      }
      continue;
    }

    for (const item of groupItems) {
      const status = String(item.fullStatus || "").trim();
      if (STALE_IN_PROGRESS_EXTRACT_RE.test(status)) {
        item.fullStatus = "Entpacken - Ausstehend";
        item.updatedAt = now;
        resetToPendingIds.push(item.id);
      }
    }
  }

  return { markedDoneIds, resetToPendingIds };
}

export async function reconcileStaleExtractionItemsAsync(
  items: readonly DownloadItem[],
  outputDir: string | undefined,
  extractDir: string | undefined,
  options?: { hasActiveExtraction?: boolean; now?: number }
): Promise<ReconcileStaleExtractionResult> {
  const markedDoneIds: string[] = [];
  const resetToPendingIds: string[] = [];
  if (options?.hasActiveExtraction || items.length === 0) {
    return { markedDoneIds, resetToPendingIds };
  }

  const groups = collectTrackedArchiveGroups(items);
  if (groups.size === 0) {
    return { markedDoneIds, resetToPendingIds };
  }

  let outputDirExists = false;
  let outputFileSet: Set<string> | null = null;
  if (outputDir) {
    try {
      const names = await fs.promises.readdir(outputDir);
      outputFileSet = new Set(names.map((name) => name.toLowerCase()));
      outputDirExists = true;
    } catch {
      outputFileSet = new Set();
    }
  }

  let extractDirExists = false;
  let extractSubdirsByStem: Map<string, string[]> | null = null;
  if (extractDir) {
    extractSubdirsByStem = new Map();
    try {
      const entries = await fs.promises.readdir(extractDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".mdd-extract-")) continue;
        const stem = normalizeStem(entry.name);
        if (!stem) continue;
        const list = extractSubdirsByStem.get(stem) || [];
        list.push(path.join(extractDir, entry.name));
        extractSubdirsByStem.set(stem, list);
      }
      extractDirExists = true;
    } catch {
    }
  }

  const nestedPendingByStem = new Map<string, boolean>();
  const hasPendingNestedForStem = async (stem: string): Promise<boolean> => {
    if (!extractSubdirsByStem || !stem) return false;
    const cached = nestedPendingByStem.get(stem);
    if (cached !== undefined) return cached;
    const dirs = extractSubdirsByStem.get(stem);
    let result = false;
    if (dirs) {
      for (const dir of dirs) {
        if (await dirHasPendingArchiveAsync(dir)) {
          result = true;
          break;
        }
      }
    }
    nestedPendingByStem.set(stem, result);
    return result;
  };

  const now = options?.now ?? Date.now();
  for (const [stem, groupItems] of groups.entries()) {
    let hasAnySourceOnDisk = false;
    for (const item of groupItems) {
      const base = path.basename(item.targetPath || item.fileName || "").toLowerCase();
      if (outputFileSet && base && outputFileSet.has(base)) {
        hasAnySourceOnDisk = true;
        break;
      }
      if (item.targetPath) {
        const exists = await fs.promises.access(item.targetPath).then(() => true, () => false);
        if (exists) {
          hasAnySourceOnDisk = true;
          break;
        }
      }
    }

    const hasPendingNested = await hasPendingNestedForStem(stem);

    if (!hasAnySourceOnDisk && !hasPendingNested) {
      if (outputDirExists || extractDirExists) {
        for (const item of groupItems) {
          if (!isStillTrackedExtractionItem(item)) continue;
          item.fullStatus = "Entpackt - Done";
          item.lastError = "";
          item.updatedAt = now;
          markedDoneIds.push(item.id);
        }
      }
      continue;
    }

    for (const item of groupItems) {
      if (!isStillTrackedExtractionItem(item)) continue;
      const status = String(item.fullStatus || "").trim();
      if (STALE_IN_PROGRESS_EXTRACT_RE.test(status)) {
        item.fullStatus = "Entpacken - Ausstehend";
        item.updatedAt = now;
        resetToPendingIds.push(item.id);
      }
    }
  }

  return { markedDoneIds, resetToPendingIds };
}
