import fs from "node:fs";
import path from "node:path";
import { ARCHIVE_TEMP_EXTENSIONS, LINK_ARTIFACT_EXTENSIONS, MAX_LINK_ARTIFACT_BYTES, RAR_SPLIT_RE, SAMPLE_DIR_NAMES, SAMPLE_TOKEN_RE, SAMPLE_VIDEO_EXTENSIONS } from "./constants";
import { forgetVerifiedExtractionOutputs, isExtractionStagingDirectoryName } from "./extraction-output";
import { rmdirWithRetry, rmWithRetry, toWindowsLongPathIfNeeded } from "./fs-retry";

async function yieldToLoop(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export function isArchiveOrTempFile(filePath: string): boolean {
  const lowerName = path.basename(filePath).toLowerCase();
  const ext = path.extname(lowerName);
  if (ARCHIVE_TEMP_EXTENSIONS.has(ext)) {
    return true;
  }
  if (lowerName.includes(".part") && lowerName.endsWith(".rar")) {
    return true;
  }
  return RAR_SPLIT_RE.test(lowerName);
}

export function cleanupCancelledPackageArtifacts(packageDir: string): number {
  if (!fs.existsSync(packageDir)) {
    return 0;
  }
  let removed = 0;
  const stack = [packageDir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (isExtractionStagingDirectoryName(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(full);
      } else if (entry.isFile() && isArchiveOrTempFile(full)) {
        try {
          fs.rmSync(full, { force: true });
          removed += 1;
        } catch {
        }
      }
    }
  }
  return removed;
}

export async function cleanupCancelledPackageArtifactsAsync(
  packageDir: string,
  options: { shouldAbort?: () => boolean } = {}
): Promise<number> {
  try {
    await fs.promises.access(toWindowsLongPathIfNeeded(packageDir), fs.constants.F_OK);
  } catch {
    return 0;
  }

  let removed = 0;
  let touched = 0;
  const stack = [packageDir];
  while (stack.length > 0) {
    if (options.shouldAbort?.()) {
      return removed;
    }
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (isExtractionStagingDirectoryName(entry.name)) continue;
      if (options.shouldAbort?.()) {
        return removed;
      }
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(full);
      } else if (entry.isFile() && isArchiveOrTempFile(full)) {
        try {
          await rmWithRetry(full, { force: true, shouldAbort: options.shouldAbort });
          removed += 1;
        } catch {
        }
      }

      touched += 1;
      if (touched % 80 === 0) {
        await yieldToLoop();
      }
    }
  }
  return removed;
}

export async function removeDownloadLinkArtifacts(
  extractDir: string,
  options: { shouldAbort?: () => boolean; shouldRemoveFile?: (filePath: string) => boolean | Promise<boolean> } = {}
): Promise<number> {
  try {
    await fs.promises.access(toWindowsLongPathIfNeeded(extractDir));
  } catch {
    return 0;
  }
  let removed = 0;
  let touched = 0;
  const removedPaths: string[] = [];
  const stack = [extractDir];
  while (stack.length > 0) {
    if (options.shouldAbort?.()) {
      break;
    }
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try { entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (isExtractionStagingDirectoryName(entry.name)) continue;
      if (options.shouldAbort?.()) {
        break;
      }
      touched += 1;
      if (touched % 80 === 0) {
        await yieldToLoop();
      }
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      const name = entry.name.toLowerCase();
      let shouldDelete = LINK_ARTIFACT_EXTENSIONS.has(ext);
      if (!shouldDelete && [".txt", ".html", ".htm", ".nfo"].includes(ext)) {
        if (/[._\- ](links?|downloads?|urls?|dlc)([._\- ]|$)/i.test(name)) {
          try {
            const fullFs = toWindowsLongPathIfNeeded(full);
            const stat = await fs.promises.stat(fullFs);
            if (stat.size <= MAX_LINK_ARTIFACT_BYTES) {
              const text = await fs.promises.readFile(fullFs, "utf8");
              shouldDelete = /https?:\/\//i.test(text);
            }
          } catch {
            shouldDelete = false;
          }
        }
      }

      if (shouldDelete) {
        if (options.shouldRemoveFile && !(await options.shouldRemoveFile(full))) {
          continue;
        }
        try {
          await rmWithRetry(full, { force: true, shouldAbort: options.shouldAbort });
          removed += 1;
          removedPaths.push(full);
        } catch {
        }
      }
    }
  }
  if (removedPaths.length > 0) {
    await forgetVerifiedExtractionOutputs(extractDir, removedPaths).catch(() => {});
  }
  return removed;
}

export async function removeSampleArtifacts(
  extractDir: string,
  options: { shouldAbort?: () => boolean; shouldRemoveFile?: (filePath: string) => boolean | Promise<boolean> } = {}
): Promise<{ files: number; dirs: number }> {
  try {
    await fs.promises.access(toWindowsLongPathIfNeeded(extractDir));
  } catch {
    return { files: 0, dirs: 0 };
  }

  let removedFiles = 0;
  let removedDirs = 0;
  const removedPaths: string[] = [];
  const sampleDirs: string[] = [];
  const stack = [extractDir];

  const collectTreeRecursive = async (rootDir: string): Promise<{ files: string[]; dirs: string[] }> => {
    const files: string[] = [];
    const subDirs: string[] = [rootDir];
    const dirs = [rootDir];
    while (dirs.length > 0) {
      const current = dirs.pop() as string;
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (isExtractionStagingDirectoryName(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          dirs.push(full);
          subDirs.push(full);
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
    }
    return { files, dirs: subDirs };
  };

  let touched = 0;
  while (stack.length > 0) {
    if (options.shouldAbort?.()) {
      break;
    }
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try { entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (isExtractionStagingDirectoryName(entry.name)) continue;
      if (options.shouldAbort?.()) {
        break;
      }
      touched += 1;
      if (touched % 80 === 0) {
        await yieldToLoop();
      }
      const full = path.join(current, entry.name);
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const base = entry.name.toLowerCase();
        if (SAMPLE_DIR_NAMES.has(base)) {
          sampleDirs.push(full);
          continue;
        }
        if (entry.isDirectory()) {
          stack.push(full);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      const stem = path.parse(entry.name).name.toLowerCase();
      const ext = path.extname(entry.name).toLowerCase();
      const isSampleVideo = SAMPLE_VIDEO_EXTENSIONS.has(ext) && SAMPLE_TOKEN_RE.test(stem);

      if (isSampleVideo) {
        if (options.shouldRemoveFile && !(await options.shouldRemoveFile(full))) {
          continue;
        }
        try {
          await rmWithRetry(full, { force: true, shouldAbort: options.shouldAbort });
          removedFiles += 1;
          removedPaths.push(full);
        } catch {
        }
      }
    }
  }

  sampleDirs.sort((a, b) => b.length - a.length);
  for (const dir of sampleDirs) {
    if (options.shouldAbort?.()) {
      break;
    }
    try {
      const stat = await fs.promises.lstat(toWindowsLongPathIfNeeded(dir));
      if (stat.isSymbolicLink()) {
        if (options.shouldRemoveFile) {
          continue;
        }
        await rmWithRetry(dir, { force: true, shouldAbort: options.shouldAbort });
        removedDirs += 1;
        continue;
      }
      const { files: filesInDir, dirs: treeDirs } = await collectTreeRecursive(dir);
      if (options.shouldRemoveFile) {
        for (const filePath of filesInDir) {
          if (options.shouldAbort?.()) {
            break;
          }
          if (!(await options.shouldRemoveFile(filePath))) {
            continue;
          }
          try {
            await rmWithRetry(filePath, { force: true, shouldAbort: options.shouldAbort });
            removedFiles += 1;
            removedPaths.push(filePath);
          } catch {
          }
        }
        treeDirs.sort((a, b) => b.length - a.length);
        for (const subDir of treeDirs) {
          if (options.shouldAbort?.()) {
            break;
          }
          try {
            const remaining = await fs.promises.readdir(toWindowsLongPathIfNeeded(subDir));
            if (remaining.length === 0) {
              await rmdirWithRetry(subDir, { shouldAbort: options.shouldAbort });
              if (subDir === dir) {
                removedDirs += 1;
              }
            }
          } catch {
          }
        }
        continue;
      }
      await rmWithRetry(dir, { recursive: true, force: true, shouldAbort: options.shouldAbort });
      removedFiles += filesInDir.length;
      removedDirs += 1;
      for (const filePath of filesInDir) {
        removedPaths.push(filePath);
      }
    } catch {
    }
  }

  if (removedPaths.length > 0) {
    await forgetVerifiedExtractionOutputs(extractDir, removedPaths).catch(() => {});
  }
  return { files: removedFiles, dirs: removedDirs };
}
