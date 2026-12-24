import path from "node:path";
import { isNumberedByApp, volumeCopyNumber, volumeCopyRank } from "../shared/archive-copy-number";
import type { DownloadItem } from "../shared/types";
import { planRarVolumeAliases } from "./archive-volume-names";
import { isStoppedItem } from "./item-status";
import { looksLikeOpaqueFilename } from "./utils";
import {
  archiveFileName,
  archiveMatchName,
  findVolumeGroup,
  groupArchiveVolumes,
  parseArchiveVolumeName,
  PLAIN_ARCHIVE_INDEX,
  type ArchiveVolumeFamily,
  type ArchiveVolumeGroup,
  type ArchiveVolumeMember
} from "../shared/offline-archive-items";

export type ArchivePlanItemStatus = "ready" | "open" | "gone";
export type ArchiveSetState = "ready" | "waiting" | "missing" | "unknown";
export type ArchiveSetReason = "open_part" | "gone_part" | "gap" | "unresolved_names" | "header_unchecked";

export interface ArchivePlanItem {
  id: string;
  name: string;
  status: ArchivePlanItemStatus;
  bytes?: number;
  unclaimed?: boolean;
  numberedByApp?: boolean;
  occupiesName?: boolean;
}

export interface ArchivePlanOptions {
  multiVolumeArchives?: ReadonlyMap<string, boolean>;
}

export interface ArchiveSetPlan {
  key: string;
  kind: ArchiveVolumeFamily;
  entryId: string;
  entryName: string;
  itemIds: string[];
  unreadIds: string[];
  sharedVolumes: string[][];
  hasNumberedTwin: boolean;
  recoveryIds: string[];
  companionIds: string[];
  readyParts: number;
  totalParts: number;
  totalKnown: boolean;
  state: ArchiveSetState;
  reason?: ArchiveSetReason;
  bytes: number;
}

export interface ArchivePlan {
  sets: ArchiveSetPlan[];
  setByItemId: Map<string, ArchiveSetPlan>;
}

const COMPANION_NAME_RE = /^(.+)\.(?:sfv|nfo|nzb|md5|sha1|sha256|crc|txt|srr|par2)$/;
const PLAIN_FILE_NAME_RE = /\.(?:sfv|nfo|nzb|md5|sha1|sha256|crc|txt|url|lnk|srr|srs|par2|torrent|json|xml|csv|log|mkv|mp4|avi|mov|wmv|m4v|ts|m2ts|mts|webm|flv|mpg|mpeg|m2v|vob|ifo|bup|divx|ogm|rmvb|iso|img|cue|mdf|mds|nrg|srt|sub|idx|ass|ssa|sup|mp3|flac|mka|mks|m4a|aac|ac3|eac3|dts|ogg|opus|wav|wma|m3u|m3u8|jpe?g|png|gif|bmp|webp|tiff?|pdf|epub|mobi|azw3?|cbz|cbr|docx?|exe|msi|apk|dmg|pkg|tar|gz|bz2|xz)$/;
const EPISODE_TAIL_RE = /(?:^|[._ -])(s\d{1,3}e\d{1,3}[._ -].*)$/;

export function archivePlanStatus(item: DownloadItem): ArchivePlanItemStatus {
  if (item.status === "completed") return "ready";
  return item.status === "failed" || (item.status === "cancelled" && !isStoppedItem(item)) ? "gone" : "open";
}

export function archivePlanName(item: DownloadItem): string {
  const targetName = path.basename(item.targetPath || "");
  return targetName && (item.status === "completed" || !item.fileName || !isUnresolvedArchiveName(targetName)) ? targetName : item.fileName || "";
}

export function toArchivePlanItem(item: DownloadItem): ArchivePlanItem {
  return {
    id: item.id,
    name: archivePlanName(item),
    status: archivePlanStatus(item),
    bytes: Number(item.status === "completed" ? item.downloadedBytes || item.totalBytes : item.totalBytes) || 0,
    ...(isNumberedByApp(item) ? { numberedByApp: true } : {})
  };
}

export function isUnresolvedArchiveName(name: string): boolean {
  const base = archiveMatchName(name);
  if (!base || looksLikeOpaqueFilename(base)) return true;
  return !PLAIN_FILE_NAME_RE.test(base) && parseArchiveVolumeName(base) === null;
}

function joinTitlePrefixedVolumes(groups: ArchiveVolumeGroup<ArchivePlanItem>[]): ArchiveVolumeGroup<ArchivePlanItem>[] {
  const byTail = new Map<string, ArchiveVolumeGroup<ArchivePlanItem>[]>();
  for (const group of groups) {
    if (group.family !== "rar-part") continue;
    const tail = EPISODE_TAIL_RE.exec(group.members[0].volume.stem)?.[1];
    if (!tail) continue;
    const bucket = byTail.get(tail);
    if (bucket) bucket.push(group);
    else byTail.set(tail, [group]);
  }
  const absorbed = new Set<ArchiveVolumeGroup<ArchivePlanItem>>();
  for (const bucket of byTail.values()) {
    if (bucket.length < 2) continue;
    const names = bucket.flatMap((group) => group.members.map((member) => archiveFileName(member.name)));
    for (const group of bucket) {
      const first = group.members.find((member) => member.volume.index === 1);
      if (!first || absorbed.has(group)) continue;
      const aliases = new Set(planRarVolumeAliases(archiveFileName(first.name), names).map((alias) => alias.sourceName));
      if (aliases.size === 0) continue;
      const linkedIndexes = (members: readonly ArchiveVolumeMember<ArchivePlanItem>[]): Set<number> =>
        new Set(members.filter((member) => aliases.has(archiveFileName(member.name))).map((member) => member.volume.index));
      for (const other of bucket) {
        if (other === group || absorbed.has(other)) continue;
        const linked = linkedIndexes(other.members);
        if (!other.members.every((member) => linked.has(member.volume.index))) continue;
        group.members.push(...other.members);
        group.recovery.push(...other.recovery);
        absorbed.add(other);
      }
    }
  }
  return absorbed.size > 0 ? groups.filter((group) => !absorbed.has(group)) : groups;
}

function groupPackageVolumes(items: readonly ArchivePlanItem[]): ArchiveVolumeGroup<ArchivePlanItem>[] {
  return joinTitlePrefixedVolumes(groupArchiveVolumes(items, (item) => item.name, (item) => item.numberedByApp === true));
}

function volumesByIndex(members: readonly ArchiveVolumeMember<ArchivePlanItem>[]): Map<number, ArchiveVolumeMember<ArchivePlanItem>[]> {
  const slots = new Map<number, ArchiveVolumeMember<ArchivePlanItem>[]>();
  for (const member of members) {
    const slot = slots.get(member.volume.index);
    if (slot) slot.push(member);
    else slots.set(member.volume.index, [member]);
  }
  return slots;
}

function volumeToRead(slot: readonly ArchiveVolumeMember<ArchivePlanItem>[], entryCopyNumber: string): ArchiveVolumeMember<ArchivePlanItem> {
  const isUsable = ({ value }: ArchiveVolumeMember<ArchivePlanItem>): boolean => value.status !== "gone" || value.occupiesName === true;
  const usable = slot.some(isUsable) ? slot.filter(isUsable) : slot;
  return usable.reduce((best, member) => {
    const difference = volumeCopyRank(member.copyNumber, entryCopyNumber) - volumeCopyRank(best.copyNumber, entryCopyNumber);
    return difference < 0 || (difference === 0 && member.value.status === "ready" && best.value.status !== "ready") ? member : best;
  });
}

function entryToRead(slot: readonly ArchiveVolumeMember<ArchivePlanItem>[]): ArchiveVolumeMember<ArchivePlanItem> {
  const claimed = slot.filter(({ value }) => value.unclaimed !== true);
  return volumeToRead(claimed.some(({ value }) => value.status === "ready") ? claimed : slot, "");
}

function selectVolumesToRead(
  slots: ReadonlyMap<number, ArchiveVolumeMember<ArchivePlanItem>[]>,
  first: number
): { entry?: ArchiveVolumeMember<ArchivePlanItem>; volumes: Map<number, ArchiveVolumeMember<ArchivePlanItem>> } {
  const firstSlot = slots.get(first);
  const entry = firstSlot ? entryToRead(firstSlot) : undefined;
  return { entry, volumes: new Map([...slots].map(([index, slot]) => [index, volumeToRead(slot, entry?.copyNumber ?? "")])) };
}

export interface ArchiveVolumeIds {
  ids: string[];
  unreadIds: string[];
}

export function createArchiveVolumeFinder(items: readonly ArchivePlanItem[]): (archiveName: string) => ArchiveVolumeIds {
  const groups = groupPackageVolumes(items);
  const groupByFileName = new Map<string, ArchiveVolumeGroup<ArchivePlanItem>>();
  const groupByMatchName = new Map<string, ArchiveVolumeGroup<ArchivePlanItem>>();
  for (const group of groups) {
    for (const member of group.members) {
      const fileName = archiveFileName(member.name);
      const matchName = archiveMatchName(member.name);
      if (!groupByFileName.has(fileName)) groupByFileName.set(fileName, group);
      if (!groupByMatchName.has(matchName)) groupByMatchName.set(matchName, group);
    }
  }
  const known = new Map<string, ArchiveVolumeIds>();
  const find = (fileName: string): ArchiveVolumeIds => {
    const archive = parseArchiveVolumeName(fileName);
    if (!archive) return { ids: [], unreadIds: [] };
    const probe: ArchivePlanItem = { id: "", name: fileName, status: "gone" };
    const group = groupByFileName.get(fileName) ?? groupByMatchName.get(archiveMatchName(fileName))
      ?? findVolumeGroup(groupPackageVolumes([...items, probe]), fileName);
    if (!group) return { ids: [], unreadIds: [] };
    const members = group.members.filter((member) => member.value !== probe && (group.family === "rar-part" || member.volume.stem === archive.stem));
    const slots = volumesByIndex(members);
    const first = firstVolumeIndex(group.family);
    const copyNumber = archive.index === first ? volumeCopyNumber(fileName) : selectVolumesToRead(slots, first).entry?.copyNumber ?? "";
    const isOwned = groupByFileName.has(fileName);
    const unread = members.filter((member) =>
      member.copyNumber !== (isOwned ? volumeToRead(slots.get(member.volume.index)!, copyNumber).copyNumber : copyNumber));
    return { ids: members.map((member) => member.value.id), unreadIds: unread.map((member) => member.value.id) };
  };
  return (archiveName) => {
    const fileName = archiveFileName(archiveName);
    const result = known.get(fileName) ?? find(fileName);
    known.set(fileName, result);
    return result;
  };
}

function readyBytes({ value }: ArchiveVolumeMember<ArchivePlanItem>): number {
  return value.status === "ready" ? Math.max(0, Number(value.bytes) || 0) : 0;
}

function lastPartProvesCompleteness(volumes: ReadonlyMap<number, ArchiveVolumeMember<ArchivePlanItem>>, order: readonly number[]): boolean {
  if (order.length < 2) return false;
  const sizes = order.map((index) => readyBytes(volumes.get(index)!));
  const last = sizes[sizes.length - 1];
  const full = sizes[0];
  return last > 0 && last < full && sizes.slice(0, -1).every((size) => size === full);
}

interface PackagePlanContext {
  openNameUnresolved: boolean;
  loadedNameUnresolved: boolean;
  looseOpenVolumes: ReadonlyArray<{ group: ArchiveVolumeGroup<ArchivePlanItem>; index: number }>;
  options: ArchivePlanOptions;
}

function firstVolumeIndex(family: ArchiveVolumeFamily): number {
  return family === "rar-part" || family === "zip-split" || family === "7z-split" || family === "split" ? 1 : 0;
}

function findUnreachableFiles(groups: readonly ArchiveVolumeGroup<ArchivePlanItem>[]): Set<ArchivePlanItem> {
  const unreachable = new Set<ArchivePlanItem>();
  for (const group of groups) {
    const claimed = group.members.filter((member) => !member.value.unclaimed);
    if (claimed.length === 0 || claimed.length === group.members.length) continue;
    const indexes = new Set(group.members.filter((member) => member.value.status !== "gone").map((member) => member.volume.index));
    let last = claimed.reduce((highest, member) => Math.max(highest, member.volume.index), firstVolumeIndex(group.family) - 1);
    while (indexes.has(last + 1)) last += 1;
    for (const member of group.members) {
      if (member.value.unclaimed && member.volume.index > last) unreachable.add(member.value);
    }
  }
  return unreachable;
}

function groupReachableVolumes(items: readonly ArchivePlanItem[]): ArchiveVolumeGroup<ArchivePlanItem>[] {
  const groups = groupPackageVolumes(items);
  const unreachable = findUnreachableFiles(groups);
  return unreachable.size > 0 ? groupPackageVolumes(items.filter((item) => !unreachable.has(item))) : groups;
}

function findLooseOpenVolumes(groups: readonly ArchiveVolumeGroup<ArchivePlanItem>[]): PackagePlanContext["looseOpenVolumes"] {
  return groups.flatMap((group) => {
    if (!group.members.some((member) => member.value.status === "open")) return [];
    const index = group.members.reduce((lowest, member) => member.volume.index === PLAIN_ARCHIVE_INDEX ? lowest : Math.min(lowest, member.volume.index), Number.POSITIVE_INFINITY);
    return index > firstVolumeIndex(group.family) && Number.isFinite(index) ? [{ group, index }] : [];
  });
}

function planSet(group: ArchiveVolumeGroup<ArchivePlanItem>, key: string, context: PackagePlanContext): ArchiveSetPlan {
  const slots = volumesByIndex(group.members);
  const indexes = [...slots.keys()].filter((index) => index !== PLAIN_ARCHIVE_INDEX).sort((left, right) => left - right);
  const first = firstVolumeIndex(group.family);
  const { entry, volumes } = selectVolumesToRead(slots, first);
  const last = Math.max(first, indexes[indexes.length - 1] ?? first);
  const mayGrow = context.openNameUnresolved || context.looseOpenVolumes.some((loose) =>
    loose.group !== group && loose.group.family === group.family && loose.index <= last + 1 && !slots.has(loose.index));
  let known = 0;
  for (let index = first; index <= last; index += 1) known += slots.has(index) ? 1 : 0;
  const hasGap = known < last - first + 1;
  const numbered = first === 1 || last > 0;
  const slotKeys = [...slots.keys()];
  const notReady = slotKeys.filter((index) => volumes.get(index)!.value.status !== "ready");
  const hasGonePart = notReady.some((index) => volumes.get(index)!.value.status === "gone");
  const extras = slotKeys.filter((index) => index < first).length;
  const completionOrder = group.family === "zip" && last > 0 ? [...indexes.filter((index) => index !== 0), 0] : indexes;

  let state: ArchiveSetState = "ready";
  let reason: ArchiveSetReason | undefined;
  if (hasGonePart) {
    state = "missing";
    reason = "gone_part";
  } else if (hasGap && !mayGrow && !context.loadedNameUnresolved) {
    state = "missing";
    reason = "gap";
  } else if (notReady.length > 0) {
    state = "waiting";
    reason = "open_part";
  } else if (hasGap) {
    state = "unknown";
    reason = "unresolved_names";
  } else if (mayGrow && numbered && !lastPartProvesCompleteness(volumes, completionOrder)) {
    state = "unknown";
    reason = "unresolved_names";
  } else if (mayGrow && (group.family === "rar" || group.family === "zip") && !numbered) {
    const multiVolume = context.options.multiVolumeArchives?.get(archiveMatchName(entry!.name));
    if (multiVolume !== false) {
      state = "unknown";
      reason = multiVolume ? "unresolved_names" : "header_unchecked";
    }
  }

  return {
    key,
    kind: group.family,
    entryId: entry?.value.id ?? "",
    entryName: entry?.name ?? "",
    itemIds: group.members.map((member) => member.value.id),
    unreadIds: group.members.filter((member) => volumes.get(member.volume.index)!.copyNumber !== member.copyNumber).map((member) => member.value.id),
    sharedVolumes: [...slots.values()].filter((slot) => slot.length > 1).map((slot) => slot.map((member) => member.value.id)),
    hasNumberedTwin: group.hasNumberedTwin === true,
    recoveryIds: group.recovery.map((member) => member.value.id),
    companionIds: [],
    readyParts: slotKeys.length - notReady.length,
    totalParts: last - first + 1 + extras,
    totalKnown: !mayGrow || state === "ready",
    state,
    ...(reason ? { reason } : {}),
    bytes: [...volumes.values()].reduce((sum, member) => sum + readyBytes(member), 0)
  };
}

export function planArchiveSets(items: readonly ArchivePlanItem[], options: ArchivePlanOptions = {}): ArchivePlan {
  const hasOpenItem = items.some((item) => item.status === "open");
  const groups = groupReachableVolumes(items);
  const context: PackagePlanContext = {
    openNameUnresolved: items.some((item) => item.status === "open" && isUnresolvedArchiveName(item.name)),
    loadedNameUnresolved: hasOpenItem && items.some((item) => item.status === "ready" && isUnresolvedArchiveName(item.name)),
    looseOpenVolumes: hasOpenItem ? findLooseOpenVolumes(groups) : [],
    options
  };
  const usedKeys = new Set<string>();
  const sets: ArchiveSetPlan[] = [];
  const setByItemId = new Map<string, ArchiveSetPlan>();
  const setsByStem = new Map<string, ArchiveSetPlan>();
  for (const group of groups) {
    const groupKey = `${group.family}:${group.canonicalStem}`;
    const { volume, copyNumber } = group.members[0];
    let key = groupKey;
    if (usedKeys.has(key)) key = `${groupKey}:${volume.stem}`;
    if (usedKeys.has(key)) key = `${groupKey}:${volume.stem} (${copyNumber})`;
    usedKeys.add(key);
    const set = planSet(group, key, context);
    sets.push(set);
    for (const id of set.itemIds) setByItemId.set(id, set);
    for (const member of group.members) {
      if (!setsByStem.has(member.volume.stem)) setsByStem.set(member.volume.stem, set);
    }
  }
  if (setsByStem.size > 0) {
    for (const item of items) {
      const stem = COMPANION_NAME_RE.exec(archiveMatchName(item.name))?.[1];
      if (stem) setsByStem.get(stem)?.companionIds.push(item.id);
    }
  }
  return { sets, setByItemId };
}
