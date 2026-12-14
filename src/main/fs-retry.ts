import fs from "node:fs";
import path from "node:path";

export const FS_RETRY_DELAYS_MS = [150, 400, 1000] as const;
const FS_RETRYABLE_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toWindowsLongPathIfNeeded(filePath: string): string {
  const raw = String(filePath || "");
  if (!raw) {
    return "";
  }
  const absolute = path.resolve(raw);
  if (process.platform !== "win32") {
    return absolute;
  }
  if (!absolute || absolute.startsWith("\\\\?\\")) {
    return absolute;
  }
  if (absolute.length < 248) {
    return absolute;
  }
  if (absolute.startsWith("\\\\")) {
    return `\\\\?\\UNC\\${absolute.slice(2)}`;
  }
  return `\\\\?\\${absolute}`;
}

async function clearReadOnlyAttribute(fsPath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(fsPath);
    if (!stat.isFile() || (stat.mode & 0o200) !== 0) {
      return false;
    }
    await fs.promises.chmod(fsPath, stat.mode | 0o200);
    return true;
  } catch {
    return false;
  }
}

export interface FsRetryOptions {
  delaysMs?: readonly number[];
  shouldAbort?: () => boolean;
}

export async function retryFsOp<T>(
  op: () => Promise<T>,
  options: FsRetryOptions & { fsPath?: string } = {}
): Promise<T> {
  const delays = options.delaysMs ?? FS_RETRY_DELAYS_MS;
  let clearedReadOnly = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await op();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !FS_RETRYABLE_CODES.has(code) || attempt >= delays.length || options.shouldAbort?.()) {
        throw error;
      }
      if ((code === "EPERM" || code === "EACCES") && options.fsPath && !clearedReadOnly) {
        clearedReadOnly = true;
        if (await clearReadOnlyAttribute(options.fsPath)) {
          continue;
        }
      }
      await delayMs(delays[attempt]);
      if (options.shouldAbort?.()) {
        throw error;
      }
    }
  }
}

export async function rmWithRetry(
  targetPath: string,
  options: fs.RmOptions & FsRetryOptions = {}
): Promise<void> {
  const { delaysMs, shouldAbort, ...rmOptions } = options;
  const fsPath = toWindowsLongPathIfNeeded(targetPath);
  if (!fsPath) {
    return;
  }
  await retryFsOp(() => fs.promises.rm(fsPath, rmOptions), { fsPath, delaysMs, shouldAbort });
}

export async function rmdirWithRetry(
  dirPath: string,
  options: FsRetryOptions = {}
): Promise<void> {
  const fsPath = toWindowsLongPathIfNeeded(dirPath);
  if (!fsPath) {
    return;
  }
  await retryFsOp(() => fs.promises.rmdir(fsPath), { delaysMs: options.delaysMs, shouldAbort: options.shouldAbort });
}

export async function unlinkWithRetry(
  filePath: string,
  options: FsRetryOptions = {}
): Promise<void> {
  const fsPath = toWindowsLongPathIfNeeded(filePath);
  if (!fsPath) {
    return;
  }
  await retryFsOp(() => fs.promises.unlink(fsPath), { fsPath, delaysMs: options.delaysMs, shouldAbort: options.shouldAbort });
}

export async function listBlockingPaths(rootDir: string, limit = 3): Promise<string[]> {
  if (!rootDir || limit <= 0) {
    return [];
  }
  const files: string[] = [];
  const dirs: string[] = [];
  const stack = [rootDir];
  let inspected = 0;
  while (stack.length > 0 && files.length < limit && inspected < 500) {
    inspected += 1;
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
    } catch {
      if (files.length === 0 && dirs.length < limit) {
        const rel = path.relative(rootDir, current) || ".";
        dirs.push(rel);
      }
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full) || entry.name;
      if (entry.isDirectory()) {
        if (dirs.length < limit) {
          dirs.push(rel);
        }
        stack.push(full);
      } else {
        files.push(rel);
        if (files.length >= limit) {
          break;
        }
      }
    }
  }
  if (files.length > 0) {
    return files.slice(0, limit);
  }
  return dirs.slice(0, limit);
}
