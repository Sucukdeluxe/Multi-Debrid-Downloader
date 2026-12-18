import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { appendDiagnosticLog, finishDiagnosticLog, flushDiagnosticLogWrites } from "./diagnostic-log-writer";

const ITEM_LOG_FLUSH_INTERVAL_MS = 1000;
const ITEM_LOG_RETENTION_DAYS = 30;

type ItemLogLevel = "INFO" | "WARN" | "ERROR";

export interface ItemLogMeta {
  itemId: string;
  packageId: string;
  packageName: string;
  fileName: string;
  targetPath: string;
}

let itemLogsDir: string | null = null;
const knownLogPaths = new Map<string, string>();
const normalizedItemIds = new Map<string, string>();
const pendingLinesByItem = new Map<string, string[]>();
const initializedThisProcess = new Set<string>();
let flushTimer: NodeJS.Timeout | null = null;

function itemLogTimestamp(date = new Date()): string {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = String(date.getFullYear());
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${day}.${month}.${year} - ${hour}:${minute}:${second}`;
}

function normalizeItemId(itemId: string): string {
  const trimmed = String(itemId || "").trim();
  if (!trimmed) return "";
  const cached = normalizedItemIds.get(trimmed);
  if (cached) return cached;
  if (!trimmed) {
    return "";
  }
  const safePrefix = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
  const hash = crypto.createHash("sha1").update(trimmed).digest("hex").slice(0, 12);
  const normalized = `${safePrefix || "item"}_${hash}`;
  normalizedItemIds.set(trimmed, normalized);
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
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && sanitizeFieldValue(value) !== "")
    .map(([key, value]) => `${key}=${sanitizeFieldValue(value)}`);
  return parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
}

function getItemLogFilePathFromNormalized(normalized: string): string | null {
  if (!normalized || !itemLogsDir) {
    return null;
  }
  const existing = knownLogPaths.get(normalized);
  if (existing) {
    return existing;
  }
  const logPath = path.join(itemLogsDir, `item_${normalized}.txt`);
  knownLogPaths.set(normalized, logPath);
  return logPath;
}

function getItemLogFilePath(itemId: string): string | null {
  return getItemLogFilePathFromNormalized(normalizeItemId(itemId));
}

function flushPending(asynchronous = false): void {
  const entries = [...pendingLinesByItem.entries()];
  pendingLinesByItem.clear();
  for (const [itemId, lines] of entries) {
    if (lines.length === 0) {
      continue;
    }
    const logPath = getItemLogFilePathFromNormalized(itemId);
    if (!logPath) {
      continue;
    }
    const chunk = lines.join("");
    try {
      if (asynchronous) void appendDiagnosticLog(logPath, chunk);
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
  }, ITEM_LOG_FLUSH_INTERVAL_MS);
}

async function cleanupOldItemLogs(dir: string): Promise<void> {
  try {
    const files = await fs.promises.readdir(dir);
    const cutoff = Date.now() - ITEM_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const file of files) {
      if (!file.startsWith("item_") || !file.endsWith(".txt")) {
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

function appendLine(itemId: string, line: string): void {
  const normalized = normalizeItemId(itemId);
  if (!normalized) {
    return;
  }
  const lines = pendingLinesByItem.get(normalized) || [];
  lines.push(line);
  pendingLinesByItem.set(normalized, lines);
  scheduleFlush();
}

export function initItemLogs(baseDir: string): void {
  itemLogsDir = path.join(baseDir, "item-logs");
  try {
    fs.mkdirSync(itemLogsDir, { recursive: true });
  } catch {
    itemLogsDir = null;
    return;
  }
  void cleanupOldItemLogs(itemLogsDir);
}

export function ensureItemLog(meta: ItemLogMeta): string | null {
  const normalizedItemId = normalizeItemId(meta.itemId);
  const logPath = getItemLogFilePath(meta.itemId);
  if (!logPath) {
    return null;
  }
  if (initializedThisProcess.has(normalizedItemId)) return logPath;
  initializedThisProcess.add(normalizedItemId);
  const startedAt = itemLogTimestamp();
  void appendDiagnosticLog(logPath,
    `=== Item-Log Start: ${startedAt} | itemId=${sanitizeFieldValue(String(meta.itemId || ""))} | logKey=${normalizedItemId} | fileName=${sanitizeFieldValue(meta.fileName)} ===\n`
    + `${itemLogTimestamp()} [INFO] Item-Kontext initialisiert${formatFields({
      packageId: meta.packageId,
      packageName: meta.packageName,
      fileName: meta.fileName,
      targetPath: meta.targetPath
    })}\n`);
  return logPath;
}

export function logItemEvent(
  itemId: string,
  level: ItemLogLevel,
  message: string,
  fields?: Record<string, unknown>
): void {
  const logPath = getItemLogFilePath(itemId);
  if (!logPath) {
    return;
  }
  const line = `${itemLogTimestamp()} [${level}] ${message}${formatFields(fields)}\n`;
  appendLine(itemId, line);
}

export function getItemLogPath(itemId: string): string | null {
  const logPath = getItemLogFilePath(itemId);
  if (!logPath) {
    return null;
  }
  return initializedThisProcess.has(normalizeItemId(itemId)) || fs.existsSync(logPath) ? logPath : null;
}

export function flushItemLogs(filePath?: string): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  flushPending(true);
  const paths = filePath ? [filePath] : [...knownLogPaths.values()];
  return Promise.all(paths.map(logPath => flushDiagnosticLogWrites(logPath))).then(() => undefined);
}

export function shutdownItemLogs(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushPending();
  for (const itemId of knownLogPaths.keys()) {
    const logPath = getItemLogFilePathFromNormalized(itemId);
    if (!logPath) {
      continue;
    }
    try {
      void finishDiagnosticLog(logPath, `=== Item-Log Ende: ${itemLogTimestamp()} ===\n`);
    } catch {
    }
  }
  pendingLinesByItem.clear();
  knownLogPaths.clear();
  normalizedItemIds.clear();
  initializedThisProcess.clear();
  itemLogsDir = null;
  return flushDiagnosticLogWrites();
}
