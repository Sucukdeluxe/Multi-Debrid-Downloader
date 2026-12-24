import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveItemStatus } from "../shared/status-format";
import { isArchiveDeletableStatus } from "../shared/status-model";
import type { DownloadItem } from "../shared/types";
import { leaveRoomForOtherWork } from "./event-loop-turns";
import { collectArchiveCleanupTargets } from "./extractor";

export type ArchiveDirectoryCache = Map<string, string[]>;

export interface ExtractedArchiveTargetRequest {
  packageId: string;
  outputDir: string;
  items: readonly DownloadItem[];
  foreignTargetKeys: ReadonlySet<string>;
  completedOperationIds: ReadonlySet<string>;
  directoryCache: ArchiveDirectoryCache;
  resolveItemPath: (item: DownloadItem) => string;
  resolveReadItems: (archiveName: string, items: DownloadItem[]) => DownloadItem[];
  findArchiveCandidates: (directory: string) => Promise<string[]>;
}

const ARCHIVE_SOURCE_RE = /\.(?:rar|r\d{2,3}|zip(?:\.\d+)?|z\d{1,3}|7z(?:\.\d+)?|\d{3}|tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i;
const ARCHIVE_COMPANION_RE = /\.(?:sfv|nfo|nzb|md5|sha1|sha256|crc|srr|rev)$/i;

function archivePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isArchiveCompanionFile(filePath: string): boolean {
  return ARCHIVE_COMPANION_RE.test(filePath);
}

function archiveSetEntryName(fileName: string): string {
  return fileName.replace(/\.r\d{2,3}$/i, ".rar").replace(/\.z\d{1,3}$/i, ".zip");
}

function isFinishedDownload(item: DownloadItem): boolean {
  return item.status === "completed" || item.status === "failed" || item.status === "cancelled";
}

export function isItemArchiveExtracted(item: DownloadItem): boolean {
  return item.status === "completed" && isArchiveDeletableStatus(resolveItemStatus(item));
}

export function archiveOperationIdentity(archivePath: string): string {
  return path.resolve(archivePath).replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("de-DE");
}

export function archiveOperationId(packageId: string, archiveIdentity: string): string {
  return `${packageId}.${createHash("sha256").update(archiveIdentity).digest("hex").slice(0, 24)}`;
}

export async function listArchiveDirectory(directory: string, cache?: ArchiveDirectoryCache): Promise<string[]> {
  const cacheKey = archivePathKey(directory);
  const cached = cache?.get(cacheKey);
  if (cached) return cached;
  const fileNames = await fs.promises.readdir(directory, { withFileTypes: true })
    .then((entries) => entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
    .catch(() => [] as string[]);
  cache?.set(cacheKey, fileNames);
  return fileNames;
}

export async function collectExtractedArchiveTargets(request: ExtractedArchiveTargetRequest): Promise<Set<string>> {
  const targets = new Set<string>();
  const visitedKeys = new Set<string>();
  const itemsByKey = new Map<string, DownloadItem[]>();
  const itemNamesByDirectory = new Map<string, string[]>();
  const items = [...request.items];
  for (const item of items) {
    const itemPath = request.resolveItemPath(item);
    if (!itemPath) continue;
    const key = archivePathKey(itemPath);
    const entries = itemsByKey.get(key);
    if (entries) entries.push(item);
    else itemsByKey.set(key, [item]);
    const directory = path.dirname(itemPath);
    const names = itemNamesByDirectory.get(directory);
    if (names) names.push(path.basename(itemPath));
    else itemNamesByDirectory.set(directory, [path.basename(itemPath)]);
  }

  const addProvenSet = (setPaths: Set<string>): void => {
    const isBlocked = [...setPaths].some((target) => {
      if (isArchiveCompanionFile(target)) return false;
      const key = archivePathKey(target);
      return request.foreignTargetKeys.has(key)
        || (itemsByKey.get(key) || []).some((item) => !isItemArchiveExtracted(item));
    });
    if (isBlocked) return;
    for (const target of setPaths) {
      const key = archivePathKey(target);
      if (isArchiveCompanionFile(target)
        && (request.foreignTargetKeys.has(key) || (itemsByKey.get(key) || []).some((item) => !isFinishedDownload(item)))) {
        continue;
      }
      targets.add(target);
    }
  };

  const knownNamesByDirectory = new Map<string, string[]>();
  const listKnownNames = async (directory: string): Promise<string[]> => {
    const known = knownNamesByDirectory.get(directory)
      ?? [...new Set([...await listArchiveDirectory(directory, request.directoryCache), ...(itemNamesByDirectory.get(directory) || [])])];
    knownNamesByDirectory.set(directory, known);
    return known;
  };

  const extractedSets: Array<Set<string>> = [];
  for (const item of items) {
    const itemPath = request.resolveItemPath(item);
    if (!itemPath || !ARCHIVE_SOURCE_RE.test(itemPath) || visitedKeys.has(archivePathKey(itemPath)) || !isItemArchiveExtracted(item)) {
      continue;
    }
    const directory = path.dirname(itemPath);
    const entryName = archiveSetEntryName(path.basename(itemPath));
    const setPaths = new Set([itemPath, ...collectArchiveCleanupTargets(path.join(directory, entryName), await listKnownNames(directory))]);
    for (const member of request.resolveReadItems(entryName, items)) {
      const memberPath = request.resolveItemPath(member);
      if (memberPath) setPaths.add(memberPath);
    }
    for (const target of setPaths) visitedKeys.add(archivePathKey(target));
    extractedSets.push(setPaths);
    await leaveRoomForOtherWork(extractedSets.length);
  }

  if (request.completedOperationIds.size > 0) {
    for (const candidate of await request.findArchiveCandidates(request.outputDir)) {
      if (visitedKeys.has(archivePathKey(candidate))) continue;
      if (!request.completedOperationIds.has(archiveOperationId(request.packageId, archiveOperationIdentity(candidate)))) continue;
      const fileNames = await listArchiveDirectory(path.dirname(candidate), request.directoryCache);
      extractedSets.push(new Set(collectArchiveCleanupTargets(candidate, fileNames)));
      await leaveRoomForOtherWork(extractedSets.length);
    }
  }
  for (const setPaths of extractedSets) addProvenSet(setPaths);
  return targets;
}
