import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { ParsedHashEntry } from "../shared/types";
import { MAX_MANIFEST_FILE_BYTES } from "./constants";

const manifestCache = new Map<string, { at: number; entries: Map<string, ParsedHashEntry> }>();
const MANIFEST_CACHE_TTL_MS = 15000;

export async function filesHaveEqualContent(
  firstPath: string,
  secondPath: string,
  shouldAbort?: () => boolean
): Promise<boolean> {
  if (shouldAbort?.()) return false;
  const first = await fs.promises.open(firstPath, "r");
  try {
    const second = await fs.promises.open(secondPath, "r");
    try {
      const [firstBefore, secondBefore] = await Promise.all([first.stat(), second.stat()]);
      if (!firstBefore.isFile() || !secondBefore.isFile() || firstBefore.size !== secondBefore.size) return false;
      const firstBuffer = Buffer.allocUnsafe(1024 * 1024);
      const secondBuffer = Buffer.allocUnsafe(firstBuffer.length);
      for (let offset = 0; offset < firstBefore.size;) {
        if (shouldAbort?.()) return false;
        const length = Math.min(firstBuffer.length, firstBefore.size - offset);
        const [firstRead, secondRead] = await Promise.all([
          first.read(firstBuffer, 0, length, offset),
          second.read(secondBuffer, 0, length, offset)
        ]);
        if (firstRead.bytesRead !== length || secondRead.bytesRead !== length) return false;
        if (!firstBuffer.subarray(0, length).equals(secondBuffer.subarray(0, length))) return false;
        offset += length;
      }
      const [firstAfter, secondAfter] = await Promise.all([fs.promises.stat(firstPath), fs.promises.stat(secondPath)]);
      return !shouldAbort?.()
        && firstBefore.ino === firstAfter.ino && firstBefore.dev === firstAfter.dev
        && secondBefore.ino === secondAfter.ino && secondBefore.dev === secondAfter.dev
        && firstBefore.size === firstAfter.size && firstBefore.mtimeMs === firstAfter.mtimeMs && firstBefore.ctimeMs === firstAfter.ctimeMs
        && secondBefore.size === secondAfter.size && secondBefore.mtimeMs === secondAfter.mtimeMs && secondBefore.ctimeMs === secondAfter.ctimeMs;
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
}

function normalizeManifestKey(value: string): string {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim()
    .toLowerCase();
}

export function parseHashLine(line: string): ParsedHashEntry | null {
  const text = String(line || "").trim();
  if (!text || text.startsWith(";")) {
    return null;
  }
  const md = text.match(/^([0-9a-fA-F]{32}|[0-9a-fA-F]{40})\s+\*?(.+)$/);
  if (md) {
    const digest = md[1].toLowerCase();
    return {
      fileName: md[2].trim(),
      algorithm: digest.length === 32 ? "md5" : "sha1",
      digest
    };
  }
  const sfv = text.match(/^(.+?)\s+([0-9A-Fa-f]{8})$/);
  if (sfv) {
    return {
      fileName: sfv[1].trim(),
      algorithm: "crc32",
      digest: sfv[2].toLowerCase()
    };
  }
  return null;
}

export function readHashManifest(packageDir: string): Map<string, ParsedHashEntry> {
  const cacheKey = path.resolve(packageDir);
  const cached = manifestCache.get(cacheKey);
  if (cached && Date.now() - cached.at <= MANIFEST_CACHE_TTL_MS) {
    return new Map(cached.entries);
  }

  const map = new Map<string, ParsedHashEntry>();
  const patterns: Array<[string, "crc32" | "md5" | "sha1"]> = [
    [".sfv", "crc32"],
    [".md5", "md5"],
    [".sha1", "sha1"]
  ];

  if (!fs.existsSync(packageDir)) {
    return map;
  }

  const manifestFiles = fs.readdirSync(packageDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile()) {
        return false;
      }
      const ext = path.extname(entry.name).toLowerCase();
      return patterns.some(([pattern]) => pattern === ext);
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

  for (const entry of manifestFiles) {
    if (!entry.isFile()) {
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    const hit = patterns.find(([pattern]) => pattern === ext);
    if (!hit) {
      continue;
    }
    const filePath = path.join(packageDir, entry.name);
    let lines: string[];
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_MANIFEST_FILE_BYTES) {
        continue;
      }
      lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    for (const line of lines) {
      const parsed = parseHashLine(line);
      if (!parsed) {
        continue;
      }
      const key = normalizeManifestKey(parsed.fileName);
      if (map.has(key)) {
        continue;
      }
      map.set(key, parsed);
    }
  }
  manifestCache.set(cacheKey, { at: Date.now(), entries: new Map(map) });
  return map;
}

export async function readHashManifestAsync(packageDir: string): Promise<Map<string, ParsedHashEntry>> {
  const cacheKey = path.resolve(packageDir);
  const cached = manifestCache.get(cacheKey);
  if (cached && Date.now() - cached.at <= MANIFEST_CACHE_TTL_MS) {
    return new Map(cached.entries);
  }
  const map = new Map<string, ParsedHashEntry>();
  const extensions = new Set([".sfv", ".md5", ".sha1"]);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(packageDir, { withFileTypes: true });
  } catch {
    return map;
  }
  const manifestFiles = entries
    .filter((entry) => entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  for (const entry of manifestFiles) {
    const filePath = path.join(packageDir, entry.name);
    let lines: string[];
    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.size > MAX_MANIFEST_FILE_BYTES) {
        continue;
      }
      lines = (await fs.promises.readFile(filePath, "utf8")).split(/\r?\n/);
    } catch {
      continue;
    }
    for (const line of lines) {
      const parsed = parseHashLine(line);
      if (!parsed) {
        continue;
      }
      const key = normalizeManifestKey(parsed.fileName);
      if (!map.has(key)) {
        map.set(key, parsed);
      }
    }
  }
  manifestCache.set(cacheKey, { at: Date.now(), entries: new Map(map) });
  return map;
}


const nativeCrc32 = typeof zlib.crc32 === "function" ? zlib.crc32 : null;
let fallbackCrcTable: Int32Array | null = null;

export function crc32Buffer(data: Buffer, seed = 0): number {
  if (nativeCrc32) {
    return nativeCrc32(data, seed >>> 0);
  }
  if (!fallbackCrcTable) {
    fallbackCrcTable = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      fallbackCrcTable[i] = c;
    }
  }
  let crc = seed ^ -1;
  for (let i = 0; i < data.length; i++) {
    crc = (crc >>> 8) ^ fallbackCrcTable[(crc ^ data[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

async function hashFile(filePath: string, algorithm: "crc32" | "md5" | "sha1"): Promise<string> {
  if (algorithm === "crc32") {
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    let crc = 0;
    for await (const chunk of stream) {
      crc = crc32Buffer(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), crc);
      await new Promise(r => setImmediate(r));
    }
    return (crc >>> 0).toString(16).padStart(8, "0").toLowerCase();
  }

  const hash = crypto.createHash(algorithm);
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  return await new Promise<string>((resolve, reject) => {
    stream.on("data", (chunk: string | Buffer) => hash.update(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
}

export async function validateFileAgainstManifest(
  filePath: string,
  packageDir: string
): Promise<{ ok: boolean; checked: boolean; message: string }> {
  const manifest = await readHashManifestAsync(packageDir);
  if (manifest.size === 0) {
    return { ok: true, checked: false, message: "Kein Hash verfügbar" };
  }
  const keyByBaseName = normalizeManifestKey(path.basename(filePath));
  const keyByRelativePath = normalizeManifestKey(path.relative(packageDir, filePath));
  const entry = manifest.get(keyByRelativePath) || manifest.get(keyByBaseName);
  if (!entry) {
    return { ok: true, checked: false, message: "Kein Hash für Datei" };
  }

  const actual = await hashFile(filePath, entry.algorithm);
  if (actual === entry.digest.toLowerCase()) {
    return { ok: true, checked: true, message: `${entry.algorithm.toUpperCase()} ok` };
  }
  return { ok: false, checked: true, message: `${entry.algorithm.toUpperCase()} mismatch` };
}
