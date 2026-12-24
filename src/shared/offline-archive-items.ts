import { isNumberedByApp, volumeCopyNumber, withoutVolumeCopyNumber } from "./archive-copy-number";
import type { DownloadItem } from "./types";

export type ArchiveVolumeFamily = "rar-part" | "rar" | "zip" | "zip-split" | "7z" | "7z-split" | "split" | "tar";

export interface ArchiveVolumeName {
  family: ArchiveVolumeFamily;
  stem: string;
  index: number;
  recovery: boolean;
}

export interface ArchiveVolumeMember<T> {
  value: T;
  name: string;
  volume: ArchiveVolumeName;
  copyNumber: string;
}

export interface ArchiveVolumeGroup<T> {
  family: ArchiveVolumeFamily;
  canonicalStem: string;
  members: ArchiveVolumeMember<T>[];
  recovery: ArchiveVolumeMember<T>[];
  hasNumberedTwin?: boolean;
}

export const PLAIN_ARCHIVE_INDEX = -1;

const VOLUME_PATTERNS: ReadonlyArray<{ family: ArchiveVolumeFamily; pattern: RegExp; index: (digits: string) => number; recovery?: boolean }> = [
  { family: "rar-part", pattern: /^(.+)\.part(\d+)\.rar$/, index: Number },
  { family: "rar-part", pattern: /^(.+)\.part(\d+)\.rev$/, index: Number, recovery: true },
  { family: "rar", pattern: /^(.+)\.rar$/, index: () => 0 },
  { family: "rar", pattern: /^(.+)\.rev$/, index: () => 0, recovery: true },
  { family: "rar", pattern: /^(.+)\.r(\d{2,3})$/, index: (digits) => Number(digits) + 1 },
  { family: "zip-split", pattern: /^(.+)\.zip\.(\d+)$/, index: Number },
  { family: "7z-split", pattern: /^(.+)\.7z\.(\d+)$/, index: Number },
  { family: "zip", pattern: /^(.+)\.zip$/, index: () => 0 },
  { family: "zip", pattern: /^(.+)\.z(\d{2,3})$/, index: Number },
  { family: "7z", pattern: /^(.+)\.7z$/, index: () => 0 },
  { family: "tar", pattern: /^(.+\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz))$/, index: () => 0 },
  { family: "split", pattern: /^(.+)\.(\d{3})$/, index: Number }
];

const ARCHIVE_EXTENSION_RE = /\.(?:rar|rev|r\d{2,3}|zip|z\d{2,3}|7z|\d+|tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/;
const SPLIT_PLAIN_FAMILY: Partial<Record<ArchiveVolumeFamily, ArchiveVolumeFamily>> = { zip: "zip-split", "7z": "7z-split" };
const FIRST_LONE_SPLIT_INDEX_WITHOUT_ARCHIVE = 100;

export function archiveFileName(value: string): string {
  return (String(value || "").replace(/\\/g, "/").split("/").pop() || "").toLowerCase();
}

export function archiveMatchName(value: string): string {
  return withoutVolumeCopyNumber(archiveFileName(value));
}

export function canonicalArchiveStem(stem: string): string {
  return String(stem || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[._\s-]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

export function parseArchiveVolumeName(fileName: string): ArchiveVolumeName | null {
  const name = archiveMatchName(fileName);
  if (!ARCHIVE_EXTENSION_RE.test(name)) return null;
  for (const { family, pattern, index, recovery } of VOLUME_PATTERNS) {
    const match = pattern.exec(name);
    if (match) return { family, stem: match[1], index: index(match[2]), recovery: recovery === true };
  }
  return null;
}

function holdsFirstVolume<T>(group: ArchiveVolumeGroup<T>): boolean {
  const first = group.family === "rar" || group.family === "zip" || group.family === "7z" || group.family === "tar" ? 0 : 1;
  return group.members.some((member) => member.volume.index === first);
}

function joinGroups<T>(groups: ArchiveVolumeGroup<T>[], order: ReadonlyMap<ArchiveVolumeMember<T>, number>): ArchiveVolumeGroup<T>[] {
  if (groups.length < 2) return groups;
  const ranked = [...groups].sort((left, right) => Number(holdsFirstVolume(right)) - Number(holdsFirstVolume(left)));
  const joined: Array<{ group: ArchiveVolumeGroup<T>; indexes: Set<number> }> = [];
  for (const group of ranked) {
    const indexes = new Set(group.members.map((member) => member.volume.index));
    const target = joined.find((entry) => ![...indexes].some((index) => entry.indexes.has(index)));
    if (!target) {
      joined.push({ group, indexes });
      continue;
    }
    target.group.members = [...target.group.members, ...group.members].sort((left, right) => order.get(left)! - order.get(right)!);
    for (const index of indexes) target.indexes.add(index);
  }
  return joined.map((entry) => entry.group);
}

function separateNumberedArchives<T>(group: ArchiveVolumeGroup<T>, isCopyOfPlainName: (value: T) => boolean): ArchiveVolumeGroup<T>[] {
  if (!group.members.some((member) => member.copyNumber)) return [group];
  const archiveNumberOf = (member: ArchiveVolumeMember<T>): string => member.copyNumber && !isCopyOfPlainName(member.value) ? member.copyNumber : "";
  const plainIndexes = new Set(group.members.filter((member) => !archiveNumberOf(member)).map((member) => member.volume.index));
  const numberByIndex = new Map<number, string>();
  const hasRivals = group.members.some((member) => {
    const archiveNumber = archiveNumberOf(member);
    if (!archiveNumber || plainIndexes.has(member.volume.index)) return false;
    const known = numberByIndex.get(member.volume.index);
    if (known === undefined) numberByIndex.set(member.volume.index, archiveNumber);
    return known !== undefined && known !== archiveNumber;
  });
  if (!hasRivals) return [group];
  const membersByNumber = new Map<string, ArchiveVolumeMember<T>[]>();
  for (const member of group.members) {
    const archiveNumber = archiveNumberOf(member);
    const members = membersByNumber.get(archiveNumber);
    if (members) members.push(member);
    else membersByNumber.set(archiveNumber, [member]);
  }
  return [...membersByNumber]
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, members]) => ({ ...group, members, recovery: [], hasNumberedTwin: true }));
}

export function findVolumeGroup<T>(groups: readonly ArchiveVolumeGroup<T>[], archiveName: string): ArchiveVolumeGroup<T> | undefined {
  const fileName = archiveFileName(archiveName);
  const matchName = archiveMatchName(archiveName);
  return groups.find(({ members }) => members.some((member) => archiveFileName(member.name) === fileName))
    ?? groups.find(({ members }) => members.some((member) => archiveMatchName(member.name) === matchName));
}

export function groupArchiveVolumes<T>(
  values: readonly T[],
  nameOf: (value: T) => string,
  isCopyOfPlainName: (value: T) => boolean = () => false
): ArchiveVolumeGroup<T>[] {
  const order = new Map<ArchiveVolumeMember<T>, number>();
  const exact = new Map<string, ArchiveVolumeGroup<T>>();
  const recovery: ArchiveVolumeMember<T>[] = [];
  for (const value of values) {
    const name = nameOf(value);
    const volume = parseArchiveVolumeName(name);
    if (!volume) continue;
    const member = { value, name, volume, copyNumber: volumeCopyNumber(name) };
    order.set(member, order.size);
    if (volume.recovery) {
      recovery.push(member);
      continue;
    }
    const key = `${volume.family}:${volume.stem}`;
    const group = exact.get(key);
    if (group) group.members.push(member);
    else exact.set(key, { family: volume.family, canonicalStem: canonicalArchiveStem(volume.stem) || volume.stem, members: [member], recovery: [] });
  }
  for (const [key, group] of exact) {
    const splitFamily = SPLIT_PLAIN_FAMILY[group.family];
    if (!splitFamily || group.members.some((member) => member.volume.index !== 0)) continue;
    const split = exact.get(`${splitFamily}:${group.members[0].volume.stem}`);
    if (!split) continue;
    split.members = [...split.members, ...group.members.map((member) => ({ ...member, volume: { ...member.volume, index: PLAIN_ARCHIVE_INDEX } }))]
      .sort((left, right) => (order.get(left) ?? order.size) - (order.get(right) ?? order.size));
    exact.delete(key);
  }
  const canonical = new Map<string, ArchiveVolumeGroup<T>[]>();
  for (const group of [...exact.values()].flatMap((entry) => separateNumberedArchives(entry, isCopyOfPlainName))) {
    const key = `${group.family}:${group.canonicalStem}`;
    const bucket = canonical.get(key);
    if (bucket) bucket.push(group);
    else canonical.set(key, [group]);
  }
  const groups = [...canonical.values()]
    .flatMap((bucket) => joinGroups(bucket, order))
    .filter((group) => group.family !== "split" || group.members.length > 1 || group.members[0].volume.index < FIRST_LONE_SPLIT_INDEX_WITHOUT_ARCHIVE);
  for (const member of recovery) {
    const stem = canonicalArchiveStem(member.volume.stem) || member.volume.stem;
    const owner = groups.find((group) => group.family === "rar-part" && group.canonicalStem === stem)
      ?? groups.find((group) => group.family === "rar" && group.canonicalStem === stem);
    owner?.recovery.push(member);
  }
  return groups;
}

export function resolveOfflineArchiveItemsFromList(archiveName: string, items: DownloadItem[]): DownloadItem[] {
  const itemName = (item: DownloadItem): string => archiveFileName(item.targetPath || item.fileName || "");
  const group = findVolumeGroup(groupArchiveVolumes(items, itemName, isNumberedByApp), archiveName);
  if (group) return group.members.map((member) => member.value);
  const entryName = archiveMatchName(archiveName);
  return items.filter((item) => archiveMatchName(itemName(item)) === entryName);
}
