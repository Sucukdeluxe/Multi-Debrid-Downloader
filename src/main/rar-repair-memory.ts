import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger";

const REMEMBERED_SETS_LIMIT = 500;
const FILE_VERSION = 1;

let filePath = "";
let loading: Promise<void> | null = null;
let writing: Promise<void> = Promise.resolve();
let writeQueued = false;
let failedSets = new Map<string, string>();

function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export interface RarSet {
  key: string;
  folder: string;
}

export async function describeRarSet(volumes: readonly string[]): Promise<RarSet | null> {
  if (volumes.length === 0) return null;
  try {
    const parts = await Promise.all(volumes.map(async (volume) => {
      const { size, mtimeMs } = await fs.stat(volume);
      return `${folderKey(volume)}|${size}|${mtimeMs}`;
    }));
    return {
      key: crypto.createHash("sha256").update(parts.sort().join("\n")).digest("hex"),
      folder: folderKey(path.dirname(volumes[0]))
    };
  } catch {
    return null;
  }
}

function keepNewest(): void {
  for (const oldest of failedSets.keys()) {
    if (failedSets.size <= REMEMBERED_SETS_LIMIT) return;
    failedSets.delete(oldest);
  }
}

async function readFailedSets(source: string): Promise<void> {
  try {
    const stored = JSON.parse(await fs.readFile(source, "utf8")) as { version?: number; failed?: unknown };
    if (stored.version !== FILE_VERSION || !Array.isArray(stored.failed) || source !== filePath) return;
    const known = failedSets;
    failedSets = new Map(stored.failed
      .filter((entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string"));
    for (const [key, folder] of known) failedSets.set(key, folder);
    keepNewest();
  } catch {
  }
}

function loadFailedSets(): Promise<void> {
  return loading ??= filePath ? readFailedSets(filePath) : Promise.resolve();
}

function saveFailedSets(): Promise<void> {
  if (!filePath || writeQueued) return writing;
  writeQueued = true;
  writing = writing.then(async () => {
    writeQueued = false;
    const target = filePath;
    if (!target) return;
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(temporary, JSON.stringify({ version: FILE_VERSION, failed: [...failedSets] }), "utf8");
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      logger.warn(`Liste fehlgeschlagener RAR-Wiederherstellungen konnte nicht gespeichert werden: ${String(error)}`);
    }
  });
  return writing;
}

export function configureRarRepairMemory(file: string): void {
  if (file === filePath) return;
  if (filePath) failedSets = new Map();
  filePath = file;
  loading = null;
}

export function resetRarRepairMemoryForTests(): void {
  filePath = "";
  loading = null;
  failedSets = new Map();
}

export async function hasFailedRepair(volumes: readonly string[]): Promise<boolean> {
  await loadFailedSets();
  const set = await describeRarSet(volumes);
  return set !== null && failedSets.has(set.key);
}

export async function rememberFailedRepair(volumes: readonly string[], repaired: RarSet | null): Promise<boolean> {
  await loadFailedSets();
  if (!repaired || (await describeRarSet(volumes))?.key !== repaired.key) return false;
  failedSets.delete(repaired.key);
  failedSets.set(repaired.key, repaired.folder);
  keepNewest();
  await saveFailedSets();
  return true;
}

export async function forgetFailedRepairs(folders: readonly string[]): Promise<number> {
  await loadFailedSets();
  const roots = folders.filter(Boolean).map(folderKey);
  let forgotten = 0;
  for (const [key, folder] of failedSets) {
    if (!roots.some((root) => folder === root || folder.startsWith(root + path.sep))) continue;
    failedSets.delete(key);
    forgotten += 1;
  }
  if (forgotten > 0) await saveFailedSets();
  return forgotten;
}
