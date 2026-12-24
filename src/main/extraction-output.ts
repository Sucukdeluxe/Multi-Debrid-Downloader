import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ConflictMode } from "../shared/types";
import { filesHaveEqualContent } from "./integrity";
import { rmWithRetry, toWindowsLongPathIfNeeded } from "./fs-retry";

const publicationQueues = new Map<string, Promise<unknown>>();
const provenanceQueues = new Map<string, Promise<unknown>>();
const provenanceFileName = ".rd_verified_extraction.json";
type OutputIdentity = { size: number; mtimeMs: number; ctimeMs: number; ino: number };
type OutputRegistry = Record<string, OutputIdentity>;
interface CachedRegistry {
  mtimeMs: number;
  size: number;
  files: OutputRegistry;
}
const registryCache = new Map<string, CachedRegistry>();
const MAX_REGISTRY_CACHE_ENTRIES = 64;

export function isExtractionStagingDirectoryName(name: string): boolean {
  return /^\.mdd-extract-[a-f0-9]{12}-[a-z0-9]+$/i.test(name);
}

function normalizedPath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function outputKey(root: string, filePath: string): string {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Entpackausgabe liegt außerhalb des Zielordners");
  }
  return normalizedPath(relative);
}

async function outputIdentity(filePath: string): Promise<OutputIdentity> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Ungültige Entpackausgabe");
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino };
}

function setRegistryCacheEntry(key: string, entry: CachedRegistry): void {
  registryCache.delete(key);
  registryCache.set(key, entry);
  if (registryCache.size > MAX_REGISTRY_CACHE_ENTRIES) {
    const oldest = registryCache.keys().next().value;
    if (oldest !== undefined) registryCache.delete(oldest);
  }
}

async function readRegistry(root: string, useCache = false): Promise<OutputRegistry> {
  const filePath = path.join(root, provenanceFileName);
  const cacheKey = normalizedPath(root);
  if (useCache) {
    const cached = registryCache.get(cacheKey);
    if (cached) {
      try {
        const stat = await fs.stat(filePath);
        if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
          return cached.files;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          registryCache.delete(cacheKey);
          return Object.create(null);
        }
      }
      registryCache.delete(cacheKey);
    }
  }
  try {
    const rawText = await fs.readFile(filePath, "utf8");
    const value = JSON.parse(rawText);
    if (value?.version === 1 && value.files && typeof value.files === "object" && !Array.isArray(value.files)) {
      const files: OutputRegistry = Object.assign(Object.create(null), value.files);
      if (useCache) {
        try {
          const stat = await fs.stat(filePath);
          setRegistryCacheEntry(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, files });
        } catch {
        }
      }
      return files;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return Object.create(null);
}

async function updateRegistry(root: string, update: (files: OutputRegistry) => Promise<boolean | void>): Promise<void> {
  const resolvedRoot = await fs.realpath(toWindowsLongPathIfNeeded(root));
  const key = normalizedPath(resolvedRoot);
  const previous = provenanceQueues.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const files = await readRegistry(resolvedRoot);
    const shouldWrite = await update(files);
    const target = path.join(resolvedRoot, provenanceFileName);
    if (Object.keys(files).length === 0) {
      registryCache.delete(key);
      await rmWithRetry(target, { force: true });
      return;
    }
    if (shouldWrite === false) {
      return;
    }
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 1, files }), { flag: "wx" });
      await fs.rename(temporary, target);
      try {
        const stat = await fs.stat(target);
        setRegistryCacheEntry(key, { mtimeMs: stat.mtimeMs, size: stat.size, files });
      } catch {
        registryCache.delete(key);
      }
    } finally {
      await rmWithRetry(temporary, { force: true }).catch(() => {});
    }
  });
  provenanceQueues.set(key, operation);
  try {
    await operation;
  } finally {
    if (provenanceQueues.get(key) === operation) provenanceQueues.delete(key);
  }
}

export async function isVerifiedExtractionOutput(root: string, filePath: string): Promise<boolean> {
  try {
    const key = outputKey(root, filePath);
    const resolvedRoot = await fs.realpath(root);
    const files = await readRegistry(resolvedRoot, true);
    const actual = await outputIdentity(filePath);
    const expected = files[key];
    if (expected) {
      return actual.size === expected.size && actual.mtimeMs === expected.mtimeMs
        && actual.ctimeMs === expected.ctimeMs && actual.ino === expected.ino;
    }
    if (actual.ino > 0) {
      const targetDir = path.dirname(key);
      for (const [oldKey, candidate] of Object.entries(files)) {
        if (path.dirname(oldKey) !== targetDir) continue;
        if (candidate.ino !== actual.ino || candidate.size !== actual.size
          || candidate.mtimeMs !== actual.mtimeMs || actual.ctimeMs < candidate.ctimeMs) {
          continue;
        }
        const oldPath = path.join(resolvedRoot, oldKey);
        if (await statIfExists(oldPath) !== null) continue;
        await updateRegistry(resolvedRoot, async current => {
          const currentCandidate = current[oldKey];
          if (currentCandidate && currentCandidate.ino === actual.ino && currentCandidate.size === actual.size
            && currentCandidate.mtimeMs === actual.mtimeMs && actual.ctimeMs >= currentCandidate.ctimeMs) {
            delete current[oldKey];
            current[key] = actual;
          }
        });
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function recordVerifiedExtractionOutput(root: string, filePath: string): Promise<void> {
  const key = outputKey(root, filePath);
  const identity = await outputIdentity(filePath);
  await updateRegistry(root, async files => { files[key] = identity; });
}

export async function recordVerifiedExtractionOutputs(root: string, filePaths: Iterable<string>): Promise<void> {
  const pathList = Array.isArray(filePaths) ? filePaths : Array.from(filePaths);
  if (pathList.length === 0) return;
  const entries: Array<[string, OutputIdentity]> = [];
  const batchSize = 8;
  for (let i = 0; i < pathList.length; i += batchSize) {
    const slice = pathList.slice(i, i + batchSize);
    const batch = await Promise.all(slice.map(async (filePath): Promise<[string, OutputIdentity]> => [
      outputKey(root, filePath),
      await outputIdentity(filePath)
    ]));
    for (const entry of batch) {
      entries.push(entry);
    }
  }
  await updateRegistry(root, async files => {
    for (const [key, identity] of entries) {
      files[key] = identity;
    }
  });
}

export async function moveVerifiedExtractionOutput(root: string, oldPath: string, newPath: string): Promise<void> {
  const oldKey = outputKey(root, oldPath);
  const newKey = outputKey(root, newPath);
  await updateRegistry(root, async files => {
    if (!files[oldKey]) return;
    const identity = await outputIdentity(newPath);
    delete files[oldKey];
    files[newKey] = identity;
  });
}

export async function forgetVerifiedExtractionOutput(root: string, filePath: string): Promise<void> {
  const key = outputKey(root, filePath);
  await updateRegistry(root, async files => {
    if (!(key in files)) return false;
    delete files[key];
  });
}

export async function forgetVerifiedExtractionOutputs(root: string, filePaths: Iterable<string>): Promise<number> {
  const keys = new Set<string>();
  for (const filePath of filePaths) {
    try {
      keys.add(outputKey(root, filePath));
    } catch {
    }
  }
  if (keys.size === 0) {
    return 0;
  }
  let removed = 0;
  try {
    await updateRegistry(root, async files => {
      for (const key of keys) {
        if (key in files) {
          delete files[key];
          removed += 1;
        }
      }
      return removed > 0;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  return removed;
}

async function hasMatchingRenamedSibling(dirPath: string, candidate: OutputIdentity): Promise<boolean> {
  if (!(candidate.ino > 0)) {
    return false;
  }
  let entries;
  try {
    entries = await fs.readdir(toWindowsLongPathIfNeeded(dirPath), { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.toLowerCase().startsWith(provenanceFileName)) continue;
    try {
      const stat = await fs.lstat(toWindowsLongPathIfNeeded(path.join(dirPath, entry.name)));
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (stat.ino === candidate.ino && stat.size === candidate.size
        && stat.mtimeMs === candidate.mtimeMs && stat.ctimeMs >= candidate.ctimeMs) {
        return true;
      }
    } catch {
    }
  }
  return false;
}

export async function pruneVerifiedExtractionOutputs(root: string): Promise<number> {
  if (!root) {
    return 0;
  }
  let resolvedRoot: string;
  try {
    resolvedRoot = await fs.realpath(toWindowsLongPathIfNeeded(root));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    throw error;
  }
  const registryPath = path.join(resolvedRoot, provenanceFileName);
  if (await statIfExists(registryPath) === null) {
    return 0;
  }
  let pruned = 0;
  await updateRegistry(resolvedRoot, async files => {
    for (const [entryKey, candidate] of Object.entries(files)) {
      const fullPath = path.join(resolvedRoot, entryKey);
      if (await statIfExists(fullPath) !== null) {
        continue;
      }
      if (await hasMatchingRenamedSibling(path.dirname(fullPath), candidate)) {
        continue;
      }
      delete files[entryKey];
      pruned += 1;
    }
    return pruned > 0;
  });
  return pruned;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("aborted:extract");
}

async function statIfExists(filePath: string) {
  try {
    return await fs.lstat(toWindowsLongPathIfNeeded(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function listStagedFiles(root: string, relativeDir = ""): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await fs.readdir(path.join(root, relativeDir), { withFileTypes: true })) {
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.name.toLowerCase().startsWith(provenanceFileName) || isExtractionStagingDirectoryName(entry.name)) {
      throw new Error(`Reservierter Entpackpfad: ${relativePath}`);
    }
    if (entry.isSymbolicLink()) throw new Error(`Unsicherer Entpackpfad: ${relativePath}`);
    if (entry.isDirectory()) {
      result.push(...await listStagedFiles(root, relativePath));
    } else if (entry.isFile()) {
      result.push(relativePath);
    } else {
      throw new Error(`Nicht unterstützte Entpackausgabe: ${relativePath}`);
    }
  }
  return result;
}

async function prepareParent(root: string, relativePath: string, preparedDirs?: Set<string>): Promise<void> {
  const dirName = path.dirname(relativePath);
  if (dirName === ".") return;
  if (preparedDirs?.has(dirName)) return;
  let parent = root;
  let relAcc = "";
  for (const part of dirName.split(path.sep)) {
    if (part === ".") continue;
    relAcc = relAcc ? path.join(relAcc, part) : part;
    parent = path.join(parent, part);
    if (preparedDirs?.has(relAcc)) continue;
    const stat = await statIfExists(parent);
    if (stat) {
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Unsicherer Entpack-Zielordner: ${parent}`);
      }
    } else {
      await fs.mkdir(parent);
    }
    preparedDirs?.add(relAcc);
  }
}

async function publishFiles(
  stagingDir: string,
  targetDir: string,
  files: string[],
  conflictMode: ConflictMode,
  signal?: AbortSignal
): Promise<string[]> {
  checkAbort(signal);
  await fs.mkdir(targetDir, { recursive: true });
  const targetRoot = await fs.realpath(targetDir);
  const preparedDirs = new Set<string>();
  const publishedPaths: string[] = [];
  for (const relativePath of files) {
    checkAbort(signal);
    await prepareParent(targetRoot, relativePath, preparedDirs);
    const sourcePath = path.join(stagingDir, relativePath);
    let destinationPath = path.join(targetRoot, relativePath);
    const existing = await statIfExists(destinationPath);
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink()) {
        throw new Error(`Unsicheres Entpackziel: ${destinationPath}`);
      }
      if (conflictMode === "skip" || conflictMode === "ask") {
        if (await filesHaveEqualContent(sourcePath, destinationPath, () => signal?.aborted === true)) {
          publishedPaths.push(destinationPath);
        } else {
          checkAbort(signal);
          throw new Error(`Vorhandene Entpackausgabe weicht vom geprüften Archiv ab: ${relativePath}. Konfliktmodus „Überspringen“ verhindert das Ersetzen.`);
        }
        continue;
      }
      if (conflictMode === "rename") {
        const parsed = path.parse(destinationPath);
        let index = 1;
        do {
          if (index > 10_000) throw new Error(`Entpack-Rename-Limit erreicht: ${relativePath}`);
          destinationPath = path.join(parsed.dir, `${parsed.name} (${index++})${parsed.ext}`);
        } while (await statIfExists(destinationPath));
      }
    }
    checkAbort(signal);
    await fs.rename(sourcePath, destinationPath);
    publishedPaths.push(destinationPath);
  }
  await recordVerifiedExtractionOutputs(targetRoot, publishedPaths);
  return publishedPaths.map(publishedPath => path.relative(targetRoot, publishedPath));
}

export interface StagedExtractionHooks {
  onPublishWait?: () => void;
  onPublishStart?: (files: string[]) => void;
}

export async function withStagedExtraction(
  targetDir: string,
  conflictMode: ConflictMode,
  extract: (stagingDir: string, reset: () => Promise<void>) => Promise<void>,
  signal?: AbortSignal,
  publishOutput?: (commit: () => Promise<void>) => Promise<void>,
  hooks: StagedExtractionHooks = {}
): Promise<string[]> {
  checkAbort(signal);
  await fs.mkdir(path.resolve(targetDir), { recursive: true });
  const resolvedTarget = await fs.realpath(targetDir);
  const parent = path.dirname(resolvedTarget);
  await fs.mkdir(parent, { recursive: true });
  const targetKey = normalizedPath(resolvedTarget);
  const identity = createHash("sha256").update(targetKey).digest("hex").slice(0, 12);
  const stagingDir = await fs.mkdtemp(path.join(parent, `.mdd-extract-${identity}-`));
  const validateStagingPath = (): void => {
    if (path.dirname(stagingDir) !== parent || !path.basename(stagingDir).startsWith(`.mdd-extract-${identity}-`)) {
      throw new Error("Ungültiger temporärer Entpackpfad");
    }
  };
  const reset = async (): Promise<void> => {
    checkAbort(signal);
    validateStagingPath();
    await fs.rm(stagingDir, { recursive: true, force: true });
    await fs.mkdir(stagingDir);
  };
  try {
    await extract(stagingDir, reset);
    checkAbort(signal);
    const files = await listStagedFiles(stagingDir);
    if (files.length === 0) throw new Error("Keine entpackten Dateien erkannt");
    let publishedFiles: string[] = [];
    hooks.onPublishWait?.();
    const previous = publicationQueues.get(targetKey) ?? Promise.resolve();
    const publication = previous.catch(() => undefined).then(() => {
      const commit = async () => {
        hooks.onPublishStart?.(files);
        publishedFiles = await publishFiles(stagingDir, resolvedTarget, files, conflictMode, signal);
      };
      return publishOutput ? publishOutput(commit) : commit();
    });
    publicationQueues.set(targetKey, publication);
    try {
      await publication;
    } finally {
      if (publicationQueues.get(targetKey) === publication) publicationQueues.delete(targetKey);
    }
    return publishedFiles;
  } finally {
    validateStagingPath();
    await rmWithRetry(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
