import type { DownloadItem } from "../shared/types";
import { isNumberedByApp } from "../shared/archive-copy-number";
import { archivePlanStatus, createArchiveVolumeFinder, type ArchiveVolumeIds } from "./archive-set-planner";

export interface ArchiveItems {
  items: DownloadItem[];
  unread: DownloadItem[];
}

interface IndexedItem {
  targetPath: string;
  fileName: string;
  status: DownloadItem["status"];
}

interface ItemIndex {
  indexed: IndexedItem[];
  find: (archiveName: string) => ArchiveVolumeIds;
}

interface FileNameIndex {
  indexed: string[];
  find: (archiveName: string) => ArchiveVolumeIds;
}

const itemIndexes = new WeakMap<readonly DownloadItem[], ItemIndex>();
const fileNameIndexes = new WeakMap<readonly string[], FileNameIndex>();

function isUnchanged(indexed: readonly IndexedItem[], items: readonly DownloadItem[]): boolean {
  if (indexed.length !== items.length) return false;
  for (let position = 0; position < items.length; position += 1) {
    const item = items[position];
    const known = indexed[position];
    if (known.targetPath !== item.targetPath || known.fileName !== item.fileName || known.status !== item.status) return false;
  }
  return true;
}

function itemIndex(items: readonly DownloadItem[]): ItemIndex {
  const known = itemIndexes.get(items);
  if (known && isUnchanged(known.indexed, items)) return known;
  const index: ItemIndex = {
    indexed: items.map(({ targetPath, fileName, status }) => ({ targetPath, fileName, status })),
    find: createArchiveVolumeFinder(items.map((item, position) => ({
      id: String(position),
      name: item.targetPath || item.fileName || "",
      status: archivePlanStatus(item),
      numberedByApp: isNumberedByApp(item)
    })))
  };
  itemIndexes.set(items, index);
  return index;
}

export function findArchiveItems(archiveName: string, items: readonly DownloadItem[]): ArchiveItems {
  const { ids, unreadIds } = itemIndex(items).find(archiveName);
  const pick = (positions: readonly string[]): DownloadItem[] => positions.map(Number).sort((left, right) => left - right).map((position) => items[position]);
  return { items: pick(ids), unread: pick(unreadIds) };
}

export function countArchiveVolumes(archiveName: string, fileNames: readonly string[]): number {
  let index = fileNameIndexes.get(fileNames);
  if (!index || index.indexed.length !== fileNames.length || index.indexed.some((name, position) => name !== fileNames[position])) {
    index = {
      indexed: [...fileNames],
      find: createArchiveVolumeFinder(fileNames.map((name) => ({ id: name, name, status: "ready" })))
    };
    fileNameIndexes.set(fileNames, index);
  }
  const { ids, unreadIds } = index.find(archiveName);
  return Math.max(1, ids.length - unreadIds.length);
}
