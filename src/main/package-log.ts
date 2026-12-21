import fs from "node:fs";
import { logTimestamp } from "./log-timestamp";
import path from "node:path";
import crypto from "node:crypto";
import { appendDiagnosticLog, finishDiagnosticLog, flushDiagnosticLogWrites } from "./diagnostic-log-writer";

const PACKAGE_LOG_FLUSH_INTERVAL_MS = 1000;
const PACKAGE_LOG_RETENTION_DAYS = 30;
const PACKAGE_LOG_MAX_FILE_BYTES = 8 * 1024 * 1024;
const PACKAGE_LOG_MAX_TRACKED_ENTRIES = 4000;

type PackageLogLevel = "INFO" | "WARN" | "ERROR";

export interface PackageLogMeta {
  packageId: string;
  name: string;
  outputDir: string;
  extractDir: string;
}

let packageLogsDir: string | null = null;
const knownLogPaths = new Map<string, string>();
const normalizedPackageIds = new Map<string, string>();
const pendingLinesByPackage = new Map<string, string[]>();
const initializedThisProcess = new Set<string>();
let flushTimer: NodeJS.Timeout | null = null;

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= PACKAGE_LOG_MAX_TRACKED_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function addBoundedSetEntry<T>(set: Set<T>, value: T): void {
  if (set.has(value)) {
    set.delete(value);
  } else if (set.size >= PACKAGE_LOG_MAX_TRACKED_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

function normalizePackageId(packageId: string): string {
  const trimmed = String(packageId || "").trim();
  if (!trimmed) {
    return "";
  }
  const cached = normalizedPackageIds.get(trimmed);
  if (cached) {
    return cached;
  }
  const safePrefix = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
  const hash = crypto.createHash("sha1").update(trimmed).digest("hex").slice(0, 12);
  const normalized = `${safePrefix || "pkg"}_${hash}`;
  setBoundedMapEntry(normalizedPackageIds, trimmed, normalized);
  return normalized;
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
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) {
      continue;
    }
    const sanitized = sanitizeFieldValue(value);
    if (sanitized !== "") {
      parts.push(`${key}=${sanitized}`);
    }
  }
  return parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
}

function getPackageLogFilePathFromNormalized(normalized: string): string | null {
  if (!normalized || !packageLogsDir) {
    return null;
  }
  const existing = knownLogPaths.get(normalized);
  if (existing) {
    return existing;
  }
  const logPath = path.join(packageLogsDir, `package_${normalized}.txt`);
  setBoundedMapEntry(knownLogPaths, normalized, logPath);
  return logPath;
}

function flushPending(asynchronous = false): void {
  const entries = [...pendingLinesByPackage.entries()];
  pendingLinesByPackage.clear();
  for (const [packageId, lines] of entries) {
    if (lines.length === 0) {
      continue;
    }
    const logPath = getPackageLogFilePathFromNormalized(packageId);
    if (!logPath) {
      continue;
    }
    const chunk = lines.join("");
    try {
      if (asynchronous) void appendDiagnosticLog(logPath, chunk, PACKAGE_LOG_MAX_FILE_BYTES);
      else void finishDiagnosticLog(logPath, chunk);
    } catch {
    }
  }
}

function scheduleFlush(): void {
  if (flushTimer) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushPending(true);
  }, PACKAGE_LOG_FLUSH_INTERVAL_MS);
}

async function cleanupOldPackageLogs(dir: string): Promise<void> {
  try {
    const files = await fs.promises.readdir(dir);
    const cutoff = Date.now() - PACKAGE_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const file of files) {
      if (!file.startsWith("package_") || !/\.txt(?:\.old)?$/.test(file)) {
        continue;
      }
      const filePath = path.join(dir, file);
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.mtimeMs < cutoff) {
          await fs.promises.unlink(filePath);
        }
      } catch {
      }
    }
  } catch {
  }
}

function appendLineFromNormalized(normalized: string, line: string): void {
  if (!normalized) {
    return;
  }
  const lines = pendingLinesByPackage.get(normalized) || [];
  lines.push(line);
  pendingLinesByPackage.set(normalized, lines);
  scheduleFlush();
}

export function initPackageLogs(baseDir: string): void {
  packageLogsDir = path.join(baseDir, "package-logs");
  try {
    fs.mkdirSync(packageLogsDir, { recursive: true });
  } catch {
    packageLogsDir = null;
    return;
  }
  void cleanupOldPackageLogs(packageLogsDir);
}

export function ensurePackageLog(meta: PackageLogMeta): string | null {
  const normalizedPackageId = normalizePackageId(meta.packageId);
  const logPath = getPackageLogFilePathFromNormalized(normalizedPackageId);
  if (!logPath) {
    return null;
  }
  if (initializedThisProcess.has(normalizedPackageId)) return logPath;
  addBoundedSetEntry(initializedThisProcess, normalizedPackageId);
  const startedAt = logTimestamp();
  void appendDiagnosticLog(logPath,
    `=== Paket-Log Start: ${startedAt} | packageId=${sanitizeFieldValue(String(meta.packageId || ""))} | logKey=${normalizedPackageId} | name=${sanitizeFieldValue(meta.name)} ===\n`
    + `${logTimestamp()} [INFO] Paket-Kontext initialisiert${formatFields({
      name: meta.name,
      outputDir: meta.outputDir,
      extractDir: meta.extractDir
    })}\n`);
  return logPath;
}

export function logPackageEvent(
  packageId: string,
  level: PackageLogLevel,
  message: string,
  fields?: Record<string, unknown>
): void {
  const normalized = normalizePackageId(packageId);
  const logPath = getPackageLogFilePathFromNormalized(normalized);
  if (!logPath) {
    return;
  }
  const line = `${logTimestamp()} [${level}] ${message}${formatFields(fields)}\n`;
  appendLineFromNormalized(normalized, line);
}

export function getPackageLogPath(packageId: string): string | null {
  const normalized = normalizePackageId(packageId);
  const logPath = getPackageLogFilePathFromNormalized(normalized);
  if (!logPath) {
    return null;
  }
  return initializedThisProcess.has(normalized) || fs.existsSync(logPath) ? logPath : null;
}

export function flushPackageLogs(filePath?: string): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  flushPending(true);
  const paths = filePath ? [filePath] : [...knownLogPaths.values()];
  return Promise.all(paths.map(logPath => flushDiagnosticLogWrites(logPath))).then(() => undefined);
}

export function shutdownPackageLogs(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushPending();
  for (const packageId of knownLogPaths.keys()) {
    const logPath = getPackageLogFilePathFromNormalized(packageId);
    if (!logPath) {
      continue;
    }
    try {
      void finishDiagnosticLog(logPath, `=== Paket-Log Ende: ${logTimestamp()} ===\n`);
    } catch {
    }
  }
  pendingLinesByPackage.clear();
  knownLogPaths.clear();
  normalizedPackageIds.clear();
  initializedThisProcess.clear();
  packageLogsDir = null;
  return flushDiagnosticLogWrites();
}
