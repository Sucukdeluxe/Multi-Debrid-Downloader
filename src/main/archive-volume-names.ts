import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { volumeCopyNumber, volumeCopyRank, withoutVolumeCopyNumber } from "../shared/archive-copy-number";

export interface RarVolumeAlias {
  sourceName: string;
  aliasName: string;
}

export function canonicalizeArchiveStem(stem: string): string {
  return String(stem || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[._\s-]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

function parseMultipartName(fileName: string): { stem: string; kind: string; index: number } | null {
  const base = path.basename(String(fileName || ""));
  if (!base || base !== fileName) return null;
  const rarPart = base.match(/^(.*)\.part0*(\d+)\.rar$/i);
  if (rarPart) return { stem: rarPart[1], kind: "rar-part", index: Number(rarPart[2]) };
  const rarLegacy = base.match(/^(.*)\.r(\d{2,3})$/i);
  if (rarLegacy) return { stem: rarLegacy[1], kind: "rar-r", index: Number(rarLegacy[2]) };
  const zipSplit = base.match(/^(.*)\.zip\.(\d{3})$/i);
  if (zipSplit) return { stem: zipSplit[1], kind: "zip-split", index: Number(zipSplit[2]) };
  const sevenSplit = base.match(/^(.*)\.7z\.(\d{3})$/i);
  if (sevenSplit) return { stem: sevenSplit[1], kind: "7z-split", index: Number(sevenSplit[2]) };
  const genericSplit = base.match(/^(.*)\.(\d{3})$/i);
  if (genericSplit && !/\.(zip|7z)$/i.test(genericSplit[1])) {
    return { stem: genericSplit[1], kind: "generic-split", index: Number(genericSplit[2]) };
  }
  return null;
}

export function isMultipartSeparatorDriftOnly(currentName: string, incomingName: string): boolean {
  const current = parseMultipartName(path.basename(String(currentName || "")));
  const incoming = parseMultipartName(path.basename(String(incomingName || "")));
  if (!current || !incoming) return false;
  if (current.kind !== incoming.kind || current.index !== incoming.index) return false;
  const currentCanon = canonicalizeArchiveStem(current.stem);
  const incomingCanon = canonicalizeArchiveStem(incoming.stem);
  return currentCanon.length > 0 && currentCanon === incomingCanon;
}

function pickNumberedCopies(names: readonly string[], entryCopyNumber: string): string[] {
  const picked = new Map<string, string>();
  for (const name of names) {
    const key = withoutVolumeCopyNumber(name).toLowerCase();
    const current = picked.get(key);
    if (current === undefined || volumeCopyRank(volumeCopyNumber(name), entryCopyNumber) < volumeCopyRank(volumeCopyNumber(current), entryCopyNumber)) {
      picked.set(key, name);
    }
  }
  return [...picked.values()];
}

export function planRarVolumeAliases(firstName: string, names: string[]): RarVolumeAlias[] {
  const first = withoutVolumeCopyNumber(firstName).match(/^(.*)\.part(0*1)\.rar$/i);
  if (!first || path.basename(firstName) !== firstName) return [];
  const tail = (stem: string): string | undefined => stem.match(/(?:^|[._ -])(s\d{1,3}e\d{1,3}[._ -].*)$/i)?.[1].toLowerCase();
  const firstStem = first[1].toLowerCase();
  const firstCanon = canonicalizeArchiveStem(first[1]);
  const firstTail = tail(first[1]);
  if (!firstCanon && !firstTail) return [];
  const entryCopyNumber = volumeCopyNumber(firstName);
  const copySuffix = entryCopyNumber ? ` (${entryCopyNumber})` : "";
  const candidates = pickNumberedCopies(names, entryCopyNumber).flatMap(name => {
    if (path.basename(name) !== name) return [];
    const match = withoutVolumeCopyNumber(name).match(/^(.*)\.part(\d+)\.rar$/i);
    if (!match) return [];
    const stem = match[1].toLowerCase();
    const canon = canonicalizeArchiveStem(match[1]);
    const exactOrCanonicalMatch = firstCanon.length > 0 && canon === firstCanon;
    const tailPrefixMatch = Boolean(firstTail)
      && tail(match[1]) === firstTail
      && (
        stem === firstStem
        || stem.endsWith(`.${firstStem}`)
        || firstStem.endsWith(`.${stem}`)
        || (firstCanon.length > 0 && (canon.endsWith(`.${firstCanon}`) || firstCanon.endsWith(`.${canon}`)))
      );
    if (!exactOrCanonicalMatch && !tailPrefixMatch) return [];
    return [{ sourceName: name, index: Number(match[2]) }];
  });
  candidates.sort((a, b) => a.index - b.index);
  if (candidates.length < 2 || candidates[0].sourceName.toLowerCase() !== firstName.toLowerCase()) return [];
  if (candidates.some((candidate, index) => candidate.index !== index + 1)) return [];
  const aliases = candidates.map(candidate => ({
    sourceName: candidate.sourceName,
    aliasName: `${first[1]}.part${String(candidate.index).padStart(first[2].length, "0")}${copySuffix}.rar`
  }));
  return aliases.some(alias => alias.sourceName.toLowerCase() !== alias.aliasName.toLowerCase()) ? aliases : [];
}

export async function withRarVolumeAliases<T>(archivePath: string, operation: (archivePath: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!/\.part0*1\.rar$/i.test(withoutVolumeCopyNumber(archivePath))) return operation(archivePath);
  const directory = path.dirname(archivePath);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const aliases = planRarVolumeAliases(path.basename(archivePath), entries.filter(entry => entry.isFile()).map(entry => entry.name));
  if (aliases.length === 0) return operation(archivePath);
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-rar-volumes-"));
  try {
    for (const alias of aliases) {
      if (signal?.aborted) throw new Error("aborted:extract");
      const source = path.join(directory, alias.sourceName);
      const target = path.join(temporary, alias.aliasName);
      if (!(await fs.lstat(source)).isFile()) throw new Error("Archive volume is not a regular file");
      try {
        await fs.link(source, target);
      } catch (error) {
        if (!["EXDEV", "ENOTSUP", "EPERM", "EACCES"].includes(String((error as NodeJS.ErrnoException).code))) throw error;
        await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      }
    }
    if (signal?.aborted) throw new Error("aborted:extract");
    return await operation(path.join(temporary, aliases[0].aliasName));
  } finally {
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
