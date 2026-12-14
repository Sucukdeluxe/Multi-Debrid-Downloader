import fs from "node:fs";
import path from "node:path";
import { appendDiagnosticLog, finishDiagnosticLog, hasPendingDiagnosticLogWrites } from "./diagnostic-log-writer";
import { logTimestamp } from "./log-timestamp";

type DesktopRenameLevel = "INFO" | "WARN" | "ERROR";

const LEGACY_FOLDER_NAME = "Downloader-Log";
const DESKTOP_RENAME_LOG_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DESKTOP_RENAME_LOG_MAX_FILES = 10;
const DESKTOP_RENAME_LOG_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const RENAME_SESSION_FILE_RE = /^rename-session_.*\.txt(?:\.old)?$/i;

export interface DesktopRenameLogLimits {
  maxFileBytes?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
}

let logDir: string | null = null;
let logFilePath: string | null = null;
let sessionHeader = "";
let activeMaxFileBytes = DESKTOP_RENAME_LOG_MAX_FILE_BYTES;

function fileTimestamp(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_`
    + `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function sanitizeFieldValue(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value.replace(/\r?\n/g, "\\n");
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value).replace(/\r?\n/g, "\\n");
  } catch {
    return String(value);
  }
}

function formatFields(fields?: Record<string, unknown>): string {
  if (!fields) {
    return "";
  }
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && sanitizeFieldValue(value) !== "")
    .map(([key, value]) => `${key}=${sanitizeFieldValue(value)}`);
  return parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
}

function isSameFilePath(left: string, right: string): boolean {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  return process.platform === "win32"
    ? leftResolved.toLowerCase() === rightResolved.toLowerCase()
    : leftResolved === rightResolved;
}

function pruneOldRenameSessionLogs(
  directory: string,
  currentFilePath: string,
  maxFiles: number,
  maxTotalBytes: number
): void {
  try {
    const entries = fs.readdirSync(directory);
    let currentSize = 0;
    try {
      currentSize = fs.statSync(currentFilePath).size;
    } catch {
      currentSize = 0;
    }
    const candidates: Array<{ filePath: string; name: string; mtimeMs: number; size: number }> = [];
    for (const name of entries) {
      if (!RENAME_SESSION_FILE_RE.test(name)) {
        continue;
      }
      const candidatePath = path.join(directory, name);
      if (isSameFilePath(candidatePath, currentFilePath)) {
        continue;
      }
      try {
        const stat = fs.statSync(candidatePath);
        if (!stat.isFile()) {
          continue;
        }
        candidates.push({ filePath: candidatePath, name, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
      }
    }
    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
    let keptFiles = 1;
    let keptBytes = currentSize;
    for (const candidate of candidates) {
      if (keptFiles + 1 <= maxFiles && keptBytes + candidate.size <= maxTotalBytes) {
        keptFiles += 1;
        keptBytes += candidate.size;
      } else {
        try {
          fs.rmSync(candidate.filePath, { force: true });
        } catch {
        }
      }
    }
  } catch {
  }
}

function initializeRenameLog(directory: string | null | undefined, limits?: DesktopRenameLogLimits): void {
  try {
    const base = String(directory || "").trim();
    if (!base) {
      logDir = null;
      logFilePath = null;
      activeMaxFileBytes = DESKTOP_RENAME_LOG_MAX_FILE_BYTES;
      return;
    }
    const maxFileBytes = limits?.maxFileBytes && limits.maxFileBytes > 0
      ? limits.maxFileBytes
      : DESKTOP_RENAME_LOG_MAX_FILE_BYTES;
    const maxFiles = limits?.maxFiles && limits.maxFiles > 0
      ? limits.maxFiles
      : DESKTOP_RENAME_LOG_MAX_FILES;
    const maxTotalBytes = limits?.maxTotalBytes && limits.maxTotalBytes > 0
      ? limits.maxTotalBytes
      : DESKTOP_RENAME_LOG_MAX_TOTAL_BYTES;
    activeMaxFileBytes = maxFileBytes;
    logDir = path.resolve(base);
    logFilePath = path.join(logDir, `rename-session_${fileTimestamp()}.txt`);
    sessionHeader = `=== Rename-Session gestartet: ${logTimestamp()} ===\n`
      + "Diese Datei protokolliert JEDEN Umbenenn-/Verschiebevorgang dieser Programm-Sitzung\n"
      + "und verifiziert nach jedem Vorgang, ob die Datei wirklich unter dem Zielnamen auf der\n"
      + "Platte liegt (und die Quelle verschwunden ist). [INFO]=ok, [ERROR]=Verifikation gescheitert.\n\n";
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(logFilePath, sessionHeader, "utf8");
    pruneOldRenameSessionLogs(logDir, logFilePath, maxFiles, maxTotalBytes);
  } catch {
    logDir = null;
    logFilePath = null;
  }
}

export function initDesktopRenameLog(desktopDir: string | null | undefined, limits?: DesktopRenameLogLimits): void {
  const base = String(desktopDir || "").trim();
  initializeRenameLog(base ? path.join(base, LEGACY_FOLDER_NAME) : null, limits);
}

export function initDesktopRenameLogAt(directory: string | null | undefined, limits?: DesktopRenameLogLimits): void {
  initializeRenameLog(directory, limits);
}

export function logDesktopRename(level: DesktopRenameLevel, message: string, fields?: Record<string, unknown>): void {
  if (!logFilePath) {
    return;
  }
  void appendDiagnosticLog(logFilePath, `${logTimestamp()} [${level}] ${message}${formatFields(fields)}\n`, activeMaxFileBytes, sessionHeader);
}

export function getDesktopRenameLogPath(): string | null {
  if (!logFilePath) {
    return null;
  }
  try {
    return hasPendingDiagnosticLogWrites(logFilePath) || fs.existsSync(logFilePath) ? logFilePath : null;
  } catch {
    return null;
  }
}

export function shutdownDesktopRenameLog(): void {
  if (logFilePath) {
    void finishDiagnosticLog(logFilePath, `=== Rename-Session beendet: ${logTimestamp()} ===\n`);
  }
  logDir = null;
  logFilePath = null;
}

export interface RenameVerification {
  ok: boolean;
  level: "INFO" | "WARN" | "ERROR";
  targetExists: boolean;
  onDiskName: string | null;
  nameMatches: boolean;
  sourceGone: boolean;
  targetSize: number | null;
  reason: string;
}

function toLongPath(filePath: string): string {
  const absolute = path.resolve(String(filePath || ""));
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

function resolveOnDiskName(requested: string, entries: string[] | null): string | null {
  if (entries === null) {
    return null;
  }
  const requestedLower = requested.toLowerCase();
  return entries.find((entry) => entry === requested)
    || entries.find((entry) => entry.toLowerCase() === requestedLower)
    || requested;
}

function buildVerification(
  sourcePath: string,
  targetPath: string,
  facts: { targetExists: boolean; targetSize: number | null; dirEntries: string[] | null; sourceExists: boolean }
): RenameVerification {
  const requested = path.basename(targetPath);
  const dirReadFailed = facts.targetExists && facts.dirEntries === null;
  const onDiskName = facts.targetExists ? resolveOnDiskName(requested, facts.dirEntries) : null;

  const samePath = path.resolve(sourcePath).toLowerCase() === path.resolve(targetPath).toLowerCase();
  const sourceGone = samePath ? true : !facts.sourceExists;
  const nameMatches = facts.targetExists && !dirReadFailed && onDiskName === requested;

  const problems: string[] = [];
  let level: "INFO" | "WARN" | "ERROR" = "INFO";
  if (!facts.targetExists) {
    problems.push("Zieldatei nach Rename NICHT gefunden");
    level = "ERROR";
  } else if (!dirReadFailed && !nameMatches) {
    problems.push(`On-Disk-Name weicht ab (ist "${onDiskName}", erwartet "${requested}")`);
    level = "ERROR";
  }
  if (!samePath && facts.targetExists && !sourceGone) {
    problems.push("Quelldatei existiert noch (moeglicher halb-fertiger Verschiebevorgang)");
    level = "ERROR";
  }
  if (level === "INFO" && dirReadFailed) {
    problems.push("Zielverzeichnis nicht lesbar — Schreibweise nicht verifiziert");
    level = "WARN";
  }

  return {
    ok: level === "INFO",
    level,
    targetExists: facts.targetExists,
    onDiskName,
    nameMatches,
    sourceGone,
    targetSize: facts.targetSize,
    reason: problems.join("; ")
  };
}

export function verifyRename(sourcePath: string, targetPath: string): RenameVerification {
  const longTarget = toLongPath(targetPath);
  let targetExists = false;
  let targetSize: number | null = null;
  try {
    const stat = fs.statSync(longTarget);
    targetExists = true;
    targetSize = stat.size;
  } catch {
    targetExists = false;
  }
  let dirEntries: string[] | null = null;
  if (targetExists) {
    try {
      dirEntries = fs.readdirSync(path.dirname(longTarget));
    } catch {
      dirEntries = null;
    }
  }
  let sourceExists = false;
  try {
    fs.statSync(toLongPath(sourcePath));
    sourceExists = true;
  } catch {
    sourceExists = false;
  }
  return buildVerification(sourcePath, targetPath, { targetExists, targetSize, dirEntries, sourceExists });
}

export async function verifyRenameAsync(sourcePath: string, targetPath: string): Promise<RenameVerification> {
  const longTarget = toLongPath(targetPath);
  let targetExists = false;
  let targetSize: number | null = null;
  try {
    const stat = await fs.promises.stat(longTarget);
    targetExists = true;
    targetSize = stat.size;
  } catch {
    targetExists = false;
  }
  let dirEntries: string[] | null = null;
  if (targetExists) {
    try {
      dirEntries = await fs.promises.readdir(path.dirname(longTarget));
    } catch {
      dirEntries = null;
    }
  }
  let sourceExists = false;
  try {
    await fs.promises.stat(toLongPath(sourcePath));
    sourceExists = true;
  } catch {
    sourceExists = false;
  }
  return buildVerification(sourcePath, targetPath, { targetExists, targetSize, dirEntries, sourceExists });
}
