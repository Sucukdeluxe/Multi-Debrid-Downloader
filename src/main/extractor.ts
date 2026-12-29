import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnHosted, execFileHosted, type HostedChildProcess, type HostedExecOptions } from "./process-host";
import AdmZip from "adm-zip";
import { CleanupMode, ConflictMode } from "../shared/types";
import { withoutVolumeCopyNumber } from "../shared/archive-copy-number";
import { logger } from "./logger";
import { extractionLimiter } from "./extraction-limiter";
import { ExtractionRunSlots, runningExtractorCount, type ExtractionSlot } from "./extraction-slots";
import { getDownloadsWritingState } from "./processing-budget";
import { isDiskSpaceErrorText } from "./disk-space-error";
export { toolOsPriority as extractOsPriority } from "./tool-priority";
import { changeRunningToolCpuPriority, normalizeToolCpuPriority, toolCpuBudgetPercent } from "./tool-priority";
import { removeDownloadLinkArtifacts, removeSampleArtifacts } from "./cleanup";
import { isExtractionStagingDirectoryName, isVerifiedExtractionOutput, withStagedExtraction, type StagedExtractionHooks } from "./extraction-output";
import { recordArchivePasswordAttempt } from "./archive-password-diagnostics";
import { planRarVolumeAliases, withRarVolumeAliases } from "./archive-volume-names";
import { excludeIntactVolumes, hasRarRecoveryRecord } from "./rar-recovery";
import { isSystemError, RAR_VOLUME_NAME_RE, RarRepairScope, type RarRepair, type ReserveRepairSpace } from "./rar-repair";
import { describeRarSet, hasFailedRepair } from "./rar-repair-memory";
import { checkRarVolumeCrc } from "./rar-volume-integrity";
import { crc32Buffer } from "./integrity";
import { describeSkippedAudioCleanup, extractVideoWithSingleAudioTrack, StreamedAudioSkipCache, type AudioCleanupDuringExtraction } from "./streamed-audio-cleanup";
import { ArchiveProgress, createProgressParser, mapBatchPercent, NestedProgressGroup, type ArchiveProgressState, type NestedArchive } from "./extraction-progress";
import { rmdirWithRetry, rmWithRetry, toWindowsLongPathIfNeeded } from "./fs-retry";

import crypto from "node:crypto";

const DEFAULT_ARCHIVE_PASSWORDS = ["", "serienfans.org", "serienjunkies.org"];
const NO_EXTRACTOR_MESSAGE = "Kein nativer Entpacker gefunden (7-Zip/WinRAR). Bitte 7-Zip oder WinRAR installieren.";
const NO_JVM_EXTRACTOR_MESSAGE = "7-Zip-JBinding Runtime nicht gefunden. Bitte resources/extractor-jvm prüfen.";
const JVM_EXTRACTOR_MAIN_CLASS = "com.sucukdeluxe.extractor.JBindExtractorMain";
const JVM_EXTRACTOR_CLASSES_SUBDIR = "classes";
const JVM_EXTRACTOR_LIB_SUBDIR = "lib";
const JVM_EXTRACTOR_REQUIRED_LIBS = [
  "sevenzipjbinding.jar",
  "sevenzipjbinding-all-platforms.jar",
  "zip4j.jar"
];

let resolvedExtractorCommand: string | null = null;
const workingExtractorCommands = new Set<string>();
let resolveFailureReason = "";
let resolveFailureAt = 0;
let externalExtractorSupportsPerfFlags = true;
let sevenZipSupportsProgressSwitch = true;
let resolveExtractorCommandInFlight: Promise<string> | null = null;

const EXTRACTOR_RETRY_AFTER_MS = 30_000;
const DEFAULT_ZIP_ENTRY_MEMORY_LIMIT_MB = 256;
const MAX_EXTRACT_OUTPUT_BUFFER = 48 * 1024;
const SEVEN_ZIP_MAX_RUNNING_PERCENT = 98;
const CRC_FAILURE_RE = /\bcrc\s*(?:failed|error)\b|checksum error|pr(?:ü|ue|\uFFFD)fsummenfehler/i;
const MISSING_VOLUME_RE = /cannot find volume|missing volume|next volume is required|kann das volumen/i;
const ENCRYPTED_OR_PASSWORD_ERROR_RE = /encrypt|verschl(?:ü|ue|\uFFFD)sselt|password|passwort/i;
const EXTRACT_PROGRESS_FILE = ".rd_extract_progress.json";
const EXTRACT_BASE_TIMEOUT_MS = 6 * 60 * 1000;
const EXTRACT_PER_GIB_TIMEOUT_MS = 4 * 60 * 1000;
const EXTRACT_MAX_TIMEOUT_MS = 120 * 60 * 1000;
const ARCHIVE_SORT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const DISK_SPACE_SAFETY_FACTOR = 1.1;
const DISK_SPACE_MAX_OVERHEAD_BYTES = 4 * 1024 * 1024 * 1024;
const RAR_CHUNK_MAX_BATCH_BYTES = 12 * 1024 * 1024 * 1024;
const RAR_CHUNK_FREE_SPACE_RATIO = 0.35;
const RAR_CHUNK_LIST_TIMEOUT_MS = 60_000;
const RAR_CHUNK_LIST_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const CHUNK_COMPANION_EXT_RE = /\.(?:sfv|nfo|nzb|md5|sha1|sha256|crc|srr)$/i;
const NESTED_EXTRACT_BLACKLIST_RE = /\.(iso|img|bin|dmg|vhd|vhdx|vmdk|wim)$/i;
const AUXILIARY_ARCHIVE_DIR_RE = /^(?:subs?(?:[._\-\s](?:ger|de|eng|forced|german|english))?|(?:ger|german|eng|english)[._\-\s]subs?|subtitles?|subpacks?|vobsubs?|proofs?|samples?)$/i;
const AUXILIARY_ARCHIVE_NAME_RE = /(?:^|[._\-\s])(?:subs?(?:[._\-\s](?:ger|de|eng|forced|german|english))?|(?:ger|german|eng|english)[._\-\s]subs?|subtitles?|subpacks?|vobsubs?|proofs?|samples?)(?:\.part\d+)?\.(?:rar|zip(?:\.\d+)?|7z(?:\.\d+)?|r\d{2,3}|s\d{2,3}|z\d{1,3})$/i;
const PACKAGE_PASSWORD_CACHE_LIMIT = 256;
const packageLearnedPasswords = new Map<string, string>();
const EXTRACTOR_PROBE_TIMEOUT_MS = 8_000;
const MIN_CORES_FOR_TWO_EXTRACT_THREADS = 4;
const ADDED_ARCHIVE_SETTLE_AGE_MS = 1_500;
const ADDED_ARCHIVE_SETTLE_POLL_MS = 250;
const ADDED_ARCHIVE_SETTLE_LIMIT_MS = 5_000;
let currentExtractCpuPriority = normalizeToolCpuPriority();

export interface NestedArchivesOfOuter {
  pending: boolean;
  failedNames: string[];
}

export interface ExtractOptions {
  packageDir: string;
  targetDir: string;
  cleanupMode: CleanupMode;
  conflictMode: ConflictMode;
  removeLinks: boolean;
  removeSamples: boolean;
  passwordList?: string;
  signal?: AbortSignal;
  onProgress?: (update: ExtractProgressUpdate) => void;
  onlyArchives?: Set<string>;
  overwriteArchives?: Set<string>;
  skipPostCleanup?: boolean;
  packageId?: string;
  hybridMode?: boolean;
  maxParallel?: number;
  extractCpuPriority?: string;
  onArchiveFailure?: (failure: ExtractArchiveFailureInfo) => boolean | void | Promise<boolean | void>;
  onLog?: (level: "INFO" | "WARN" | "ERROR", message: string) => void;
  publishOutput?: (commit: () => Promise<void>) => Promise<void>;
  outputSubdir?: string;
  extractNested?: boolean;
  onNestedArchiveExtracted?: (archivePath: string) => Promise<void> | void;
  onOuterArchiveExtracted?: (archivePath: string, nested?: NestedArchivesOfOuter) => Promise<void> | void;
  drainNestedOnly?: boolean;
  audioCleanup?: AudioCleanupDuringExtraction;
  archiveSource?: ArchiveSource;
  canDownloadAgain?: (failure: ExtractArchiveFailureInfo) => boolean | Promise<boolean>;
  repairs?: RarRepairScope;
  reserveRepairSpace?: ReserveRepairSpace;
  repairedArchives?: Set<string>;
}

export interface ArchiveSource {
  take(): string | null | Promise<string | null>;
  subscribe(listener: () => void): () => void;
}

export type ExtractActivity =
  | "extracting"
  | "opening"
  | "password"
  | "checking"
  | "integrity"
  | "repair_wait"
  | "repairing"
  | "retrying"
  | "audio_tracks"
  | "verify_output"
  | "publish_wait"
  | "publishing"
  | "cleaning"
  | "scanning";

export interface ExtractProgressUpdate {
  current: number;
  total: number;
  percent: number;
  archiveName: string;
  archivePath?: string;
  parentArchiveName?: string;
  nestedCurrent?: number;
  nestedTotal?: number;
  nestedItemPercent?: number;
  nestedPassDone?: boolean;
  nestedFailed?: number;
  nestedFailedNames?: string[];
  archivePercent?: number;
  elapsedMs?: number;
  phase: "extracting" | "done" | "preparing";
  passwordAttempt?: number;
  passwordTotal?: number;
  passwordFound?: boolean;
  percentKnown?: boolean;
  activity?: ExtractActivity;
  archiveDone?: boolean;
  archiveSuccess?: boolean;
  archiveSkipped?: boolean;
}

export interface ExtractArchiveFailureInfo {
  archiveName: string;
  errorText: string;
  category: ExtractErrorCategory;
  suggestRedownload: boolean;
  jvmFailureReason?: string;
  intactVolumes?: string[];
  repairFailed?: boolean;
}

export type ArchiveSignature = "rar" | "7z" | "zip" | "gzip" | "bzip2" | "xz" | null;

const ARCHIVE_SIGNATURES: { prefix: string; type: ArchiveSignature }[] = [
  { prefix: "526172211a07", type: "rar" },
  { prefix: "377abcaf271c", type: "7z" },
  { prefix: "504b0304", type: "zip" },
  { prefix: "1f8b08", type: "gzip" },
  { prefix: "425a68", type: "bzip2" },
  { prefix: "fd377a585a00", type: "xz" },
];

export type ExtractErrorCategory =
  | "crc_error"
  | "wrong_password"
  | "missing_parts"
  | "unsupported_format"
  | "disk_full"
  | "timeout"
  | "aborted"
  | "no_extractor"
  | "unknown";

export class ExtractionError extends Error {
  constructor(message: string, public readonly category: ExtractErrorCategory) {
    super(message);
    this.name = "ExtractionError";
  }
}

type ExtractionErrorWithHints = Error & {
  confirmedArchiveDamage?: boolean;
  highProgressCorrupt?: boolean;
  intactVolumes?: string[];
  suggestRedownload?: boolean;
  jvmFailureReason?: string;
  legacyBestPercent?: number;
  legacyExtractor?: string;
};

type ExtractBackendMode = "auto" | "jvm" | "legacy";

type JvmExtractorLayout = {
  javaCommand: string;
  classPath: string;
  rootDir: string;
};

type JvmExtractResult = {
  ok: boolean;
  missingCommand: boolean;
  missingRuntime: boolean;
  aborted: boolean;
  timedOut: boolean;
  errorText: string;
  usedPassword: string;
  backend: string;
};

type ExtractSpawnResult = {
  ok: boolean;
  missingCommand: boolean;
  aborted: boolean;
  timedOut: boolean;
  errorText: string;
  exitCode?: number | null;
};

type PasswordAttemptOutcome = "success" | "wrong_password" | "crc_error" | "error" | "aborted" | "timeout";
type PasswordDiagnosticContext = { packageId?: string };
type PasswordAttemptDetails = PasswordDiagnosticContext & {
  archivePath: string;
  backend: string;
  attempt: number;
  total: number;
  password: string;
};
type ActivePasswordAttempt = PasswordAttemptDetails & { attemptId: string; startedAt: number; finished: boolean };
type JvmParseState = {
  bestPercent: number;
  attemptPercent: number;
  usedPassword: string;
  backend: string;
  reportedError: string;
  diagnostics?: {
    archivePath: string;
    context?: PasswordDiagnosticContext;
    passwords: string[];
    active?: ActivePasswordAttempt;
    seen: Set<number>;
    closed: boolean;
  };
};

function beginPasswordAttempt(details: PasswordAttemptDetails): ActivePasswordAttempt {
  const active = { ...details, attemptId: crypto.randomUUID(), startedAt: Date.now(), finished: false };
  recordArchivePasswordAttempt({ ...details, attemptId: active.attemptId, phase: "started" });
  return active;
}

function finishPasswordAttempt(active: ActivePasswordAttempt | undefined, outcome: PasswordAttemptOutcome, durationMs?: number): void {
  if (!active || active.finished) return;
  active.finished = true;
  const { attemptId, archivePath, packageId, backend, attempt, total, password } = active;
  recordArchivePasswordAttempt({
    attemptId, archivePath, packageId, backend, attempt, total, password, phase: "finished", outcome,
    durationMs: Math.max(0, Number.isFinite(durationMs) ? Number(durationMs) : Date.now() - active.startedAt)
  });
}

function passwordAttemptOutcome(result: Pick<ExtractSpawnResult, "ok" | "aborted" | "timedOut" | "errorText">): PasswordAttemptOutcome {
  if (result.aborted) return "aborted";
  if (result.timedOut) return "timeout";
  if (result.ok) return "success";
  const category = classifyExtractionError(result.errorText);
  return category === "crc_error" || category === "wrong_password" ? category : "error";
}

function createJvmParseState(archivePath: string, passwords: string[], context?: PasswordDiagnosticContext): JvmParseState {
  return {
    bestPercent: 0, attemptPercent: 0, usedPassword: "", backend: "", reportedError: "",
    diagnostics: { archivePath, context, passwords: Array.from(new Set(["", ...passwords])), seen: new Set(), closed: false }
  };
}

function finishJvmPasswordDiagnostics(state: JvmParseState, outcome: PasswordAttemptOutcome): void {
  if (!state.diagnostics) return;
  state.diagnostics.closed = true;
  finishPasswordAttempt(state.diagnostics.active, outcome);
}

type ExtractResumeState = {
  completedArchives: string[];
  outputVerificationVersion?: number;
};

type ExtractorCommandKind = "rar_native" | "seven_zip" | "other";

interface SubstMapping { drive: string; original: string; }

interface ToolProgressListener {
  onPercent?: (percent: number) => void;
  onAttempt?: (attempt: number, total: number) => void;
}

interface ArchiveProgressListener extends ToolProgressListener {
  onActivity: (activity: ExtractActivity) => void;
}

interface DaemonRequest {
  resolve: (result: JvmExtractResult) => void;
  progress: ToolProgressListener;
  signal?: AbortSignal;
  timeoutMs?: number;
  parseState: JvmParseState;
  archiveName: string;
  startedAt: number;
  passwordCount: number;
}

const activeSubstDrives = new Set<string>();
const orphanedSubstDrives = new Set<string>();
const SUBST_COMMAND_TIMEOUT_MS = 5000;
const SUBST_REMOVE_RETRY_DELAYS_MS = [200, 500];
const MAX_SUBST_CREATE_ATTEMPTS = 4;
const SUBST_MIN_TARGET_LENGTH = 160;
const PATH_CREATE_ERROR_RE = /cannot create|cannot open output file|kann .+ nicht erstellen|path too long|verzeichnisname ist zu lang/i;
const STALE_SUBST_TARGET_RE = /\\(?:\.?mdd|rd)-extract-|\\(?:Real|Multi)-Debrid-Downloader/i;
const extractRetryDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const runSubst = (file: string, args: string[], options: HostedExecOptions): Promise<{ stdout: string; stderr: string }> => new Promise((resolve, reject) => {
  execFileHosted(file, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }));
});

function parseSubstOutput(output: string): Map<string, string> {
  const mappings = new Map<string, string>();
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Z]):\\:\s*=>\s*(.+)$/i);
    if (!match) continue;
    mappings.set(match[1].toUpperCase(), match[2].trim());
  }
  return mappings;
}

async function listSubstMappings(): Promise<Map<string, string> | null> {
  if (process.platform !== "win32") return new Map();
  try {
    const result = await runSubst("subst.exe", [], { windowsHide: true, timeout: SUBST_COMMAND_TIMEOUT_MS });
    return parseSubstOutput(String(result.stdout || ""));
  } catch {
    return null;
  }
}

function isSubstTimeoutError(error: unknown): boolean {
  const err = error as { killed?: boolean; signal?: string | null; code?: string | number | null } | null;
  return Boolean(err && (err.killed || err.signal || err.code === "ETIMEDOUT"));
}

function isSubstAlreadyGoneError(error: unknown): boolean {
  const err = error as { message?: string; stdout?: string; stderr?: string } | null;
  const text = `${err?.message || ""} ${err?.stdout || ""} ${err?.stderr || ""}`.toLowerCase();
  return text.includes("invalid parameter") || text.includes("unzul");
}

async function findFreeSubstDrive(excludedDrives?: ReadonlySet<string>): Promise<string | null> {
  if (process.platform !== "win32") return null;
  for (let code = 90; code >= 71; code--) {
    const letter = String.fromCharCode(code);
    if (activeSubstDrives.has(letter) || excludedDrives?.has(letter)) continue;
    activeSubstDrives.add(letter);
    try {
      await fs.promises.access(`${letter}:\\`);
      activeSubstDrives.delete(letter);
    } catch {
      return letter;
    }
  }
  return null;
}

async function createSubstMapping(targetDir: string): Promise<SubstMapping | null> {
  if (process.platform !== "win32" || !path.isAbsolute(targetDir)) return null;
  const existingMappings = await listSubstMappings();
  if (orphanedSubstDrives.size > 0 && existingMappings) {
    for (const orphanDrive of Array.from(orphanedSubstDrives)) {
      if (activeSubstDrives.has(orphanDrive)) continue;
      if (!existingMappings.has(orphanDrive)) {
        orphanedSubstDrives.delete(orphanDrive);
        continue;
      }
      activeSubstDrives.add(orphanDrive);
      try {
        await runSubst("subst.exe", [`${orphanDrive}:`, "/d"], { windowsHide: true, timeout: SUBST_COMMAND_TIMEOUT_MS });
        orphanedSubstDrives.delete(orphanDrive);
        existingMappings.delete(orphanDrive);
        logger.info(`Verwaistes subst ${orphanDrive}: entfernt`);
      } catch {
      } finally {
        activeSubstDrives.delete(orphanDrive);
      }
    }
  }

  const excluded = new Set<string>(existingMappings ? existingMappings.keys() : orphanedSubstDrives);
  let timeoutFailures = 0;
  for (let attempt = 0; attempt < MAX_SUBST_CREATE_ATTEMPTS; attempt++) {
    const drive = await findFreeSubstDrive(excluded);
    if (!drive) return null;
    try {
      await runSubst("subst.exe", [`${drive}:`, targetDir], { windowsHide: true, timeout: SUBST_COMMAND_TIMEOUT_MS });
      orphanedSubstDrives.delete(drive);
      logger.info(`subst ${drive}: -> ${targetDir}`);
      return { drive, original: targetDir };
    } catch (error) {
      activeSubstDrives.delete(drive);
      excluded.add(drive);
      logger.warn(`subst ${drive}: fehlgeschlagen`);
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      if (isSubstTimeoutError(error)) {
        timeoutFailures += 1;
        if (timeoutFailures >= 2) return null;
      }
    }
  }
  return null;
}

interface ExtractTargetPath {
  readonly dir: string;
  shorten(): Promise<boolean>;
  release(): Promise<void>;
}

async function openExtractTargetPath(targetDir: string): Promise<ExtractTargetPath> {
  let mapping: SubstMapping | null = null;
  let mappingTried = false;
  const shorten = async (): Promise<boolean> => {
    if (mappingTried) return false;
    mappingTried = true;
    mapping = await createSubstMapping(targetDir);
    return mapping !== null;
  };
  if (targetDir.length >= SUBST_MIN_TARGET_LENGTH) await shorten();
  return {
    get dir() {
      return mapping ? `${mapping.drive}:\\` : targetDir;
    },
    shorten,
    release: async () => {
      if (mapping) await removeSubstMapping(mapping);
    }
  };
}

async function removeSubstMapping(mapping: SubstMapping): Promise<void> {
  const drive = mapping.drive.toUpperCase();
  let removed = false;
  try {
    for (let attempt = 0; attempt <= SUBST_REMOVE_RETRY_DELAYS_MS.length; attempt++) {
      try {
        await runSubst("subst.exe", [`${drive}:`, "/d"], { windowsHide: true, timeout: SUBST_COMMAND_TIMEOUT_MS });
        orphanedSubstDrives.delete(drive);
        logger.info(`subst ${drive}: entfernt`);
        removed = true;
        return;
      } catch (error) {
        const mappings = await listSubstMappings();
        if (mappings && !mappings.has(drive)) {
          orphanedSubstDrives.delete(drive);
          logger.info(`subst ${drive}: bereits entfernt`);
          removed = true;
          return;
        }
        if (!mappings && isSubstAlreadyGoneError(error)) {
          orphanedSubstDrives.delete(drive);
          logger.info(`subst ${drive}: bereits entfernt`);
          removed = true;
          return;
        }
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          break;
        }
        if (attempt < SUBST_REMOVE_RETRY_DELAYS_MS.length) {
          await extractRetryDelay(SUBST_REMOVE_RETRY_DELAYS_MS[attempt]);
        }
      }
    }
    if (!removed) {
      orphanedSubstDrives.add(drive);
      logger.warn(`subst ${drive}: konnte nicht entfernt werden`);
    }
  } finally {
    activeSubstDrives.delete(mapping.drive);
    activeSubstDrives.delete(drive);
  }
}

export async function cleanupStaleSubstDrives(): Promise<void> {
  if (process.platform !== "win32") return;
  const mappings = await listSubstMappings();
  if (!mappings) return;
  for (const orphanDrive of Array.from(orphanedSubstDrives)) {
    if (!mappings.has(orphanDrive)) {
      orphanedSubstDrives.delete(orphanDrive);
    }
  }
  for (const [drive, target] of mappings) {
    if (activeSubstDrives.has(drive)) continue;
    if (!orphanedSubstDrives.has(drive) && !STALE_SUBST_TARGET_RE.test(target)) continue;
    activeSubstDrives.add(drive);
    try {
      await runSubst("subst.exe", [`${drive}:`, "/d"], { windowsHide: true, timeout: SUBST_COMMAND_TIMEOUT_MS });
      orphanedSubstDrives.delete(drive);
      logger.info(`Stale subst ${drive}: entfernt (${target})`);
    } catch {
      const refreshed = await listSubstMappings();
      if (refreshed && !refreshed.has(drive)) {
        orphanedSubstDrives.delete(drive);
      }
    } finally {
      activeSubstDrives.delete(drive);
    }
  }
}

type RarEncryptionInspection = "unencrypted" | "encrypted" | "no_files" | "invalid";

function readRar5Vint(buf: Buffer, pos: number, limit: number): { value: number; next: number } | undefined {
  let value = 0;
  let offset = pos;
  for (let shift = 0; shift < 53 && offset < limit; shift += 7) {
    const byte = buf[offset++];
    value += (byte & 0x7f) * 2 ** shift;
    if (!Number.isSafeInteger(value)) return undefined;
    if (!(byte & 0x80)) return { value, next: offset };
  }
  return undefined;
}

async function inspectRarArchiveEncryption(filePath: string, signal?: AbortSignal): Promise<RarEncryptionInspection> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    if (signal?.aborted) throw new Error("aborted:extract");
    handle = await fs.promises.open(filePath, "r");
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (fileSize < 14) return "invalid";

    const readAt = async (size: number, position: number): Promise<Buffer | undefined> => {
      if (signal?.aborted) throw new Error("aborted:extract");
      const data = Buffer.alloc(size);
      const { bytesRead } = await handle!.read(data, 0, size, position);
      return bytesRead === size ? data : undefined;
    };

    const magic = await readAt(8, 0);
    if (!magic) return "invalid";

    if (magic.subarray(0, 7).equals(Buffer.from("526172211a0700", "hex"))) {
      let offset = 7;
      let sawFile = false;
      for (let blocks = 0; blocks < 100000 && offset + 7 <= fileSize; blocks++) {
        const base = await readAt(7, offset);
        if (!base) return "invalid";
        const expectedCrc = base.readUInt16LE(0);
        const type = base[2];
        const flags = base.readUInt16LE(3);
        const size = base.readUInt16LE(5);
        if (size < 7 || offset + size > fileSize) return "invalid";
        const header = await readAt(size, offset);
        if (!header || (crc32Buffer(header.subarray(2)) & 0xffff) !== expectedCrc) return "invalid";
        if (offset === 7) {
          if (type !== 0x73 || size < 13) return "invalid";
          if ((flags & 0x0080) !== 0) return "encrypted";
        } else if (type === 0x73 && (flags & 0x0080) !== 0) {
          return "encrypted";
        }
        if (type === 0x74) {
          if ((flags & 0x0004) !== 0) return "encrypted";
          if ((flags & 0x00e0) !== 0x00e0) sawFile = true;
        }
        if (type === 0x7b) {
          return sawFile ? "unencrypted" : "no_files";
        }
        const hasData = (flags & 0x8000) !== 0 || type === 0x74;
        if (hasData && size < 11) return "invalid";
        let dataSize = hasData ? header.readUInt32LE(7) : 0;
        if ((type === 0x74 || type === 0x7a) && (flags & 0x0100) !== 0) {
          if (size < 40) return "invalid";
          dataSize += header.readUInt32LE(32) * 0x100000000;
        }
        const next = offset + size + dataSize;
        if (!Number.isSafeInteger(next) || next > fileSize) return "invalid";
        offset = next;
      }
      return offset === fileSize && sawFile ? "unencrypted" : "invalid";
    }

    if (magic.equals(Buffer.from("526172211a070100", "hex"))) {
      let offset = 8;
      let sawFile = false;
      for (let blocks = 0; blocks < 100000 && offset + 7 <= fileSize; blocks++) {
        const prefixLen = Math.min(16, fileSize - offset);
        const prefix = await readAt(prefixLen, offset);
        if (!prefix) return "invalid";
        const expectedCrc = prefix.readUInt32LE(0);
        const headSizeVint = readRar5Vint(prefix, 4, prefix.length);
        if (!headSizeVint || headSizeVint.value <= 0 || headSizeVint.value > 2 * 1024 * 1024) return "invalid";
        const totalHeaderSize = headSizeVint.next + headSizeVint.value;
        if (offset + totalHeaderSize > fileSize) return "invalid";
        const header = await readAt(totalHeaderSize, offset);
        if (!header || (crc32Buffer(header.subarray(4, totalHeaderSize)) >>> 0) !== expectedCrc) return "invalid";

        let pos = headSizeVint.next;
        const end = totalHeaderSize;
        const typeVint = readRar5Vint(header, pos, end);
        if (!typeVint) return "invalid";
        const type = typeVint.value;
        pos = typeVint.next;

        const flagsVint = readRar5Vint(header, pos, end);
        if (!flagsVint) return "invalid";
        const flags = flagsVint.value;
        pos = flagsVint.next;

        if (offset === 8) {
          if (type === 4) return "encrypted";
          if (type !== 1) return "invalid";
        }
        if (type === 4) return "encrypted";

        let extraSize = 0;
        if ((flags & 0x0001) !== 0) {
          const extraVint = readRar5Vint(header, pos, end);
          if (!extraVint) return "invalid";
          extraSize = extraVint.value;
          pos = extraVint.next;
        }

        let dataSize = 0;
        if ((flags & 0x0002) !== 0) {
          const dataVint = readRar5Vint(header, pos, end);
          if (!dataVint) return "invalid";
          dataSize = dataVint.value;
          pos = dataVint.next;
        }

        if (type === 2 || type === 3) {
          if (type === 2) {
            const fileFlagsVint = readRar5Vint(header, pos, end);
            if (!fileFlagsVint) return "invalid";
            if ((fileFlagsVint.value & 0x0001) === 0) sawFile = true;
          }
          if (extraSize > 0) {
            const extraStart = end - extraSize;
            if (extraStart < pos) return "invalid";
            let epos = extraStart;
            while (epos < end) {
              const recSizeVint = readRar5Vint(header, epos, end);
              if (!recSizeVint || recSizeVint.value <= 0) return "invalid";
              const recEnd = recSizeVint.next + recSizeVint.value;
              if (recEnd > end) return "invalid";
              const recTypeVint = readRar5Vint(header, recSizeVint.next, recEnd);
              if (!recTypeVint) return "invalid";
              if (recTypeVint.value === 1) return "encrypted";
              epos = recEnd;
            }
            if (epos !== end) return "invalid";
          }
        }

        if (type === 5) {
          return sawFile ? "unencrypted" : "no_files";
        }
        const next = offset + totalHeaderSize + dataSize;
        if (!Number.isSafeInteger(next) || next > fileSize) return "invalid";
        offset = next;
      }
      return offset === fileSize && sawFile ? "unencrypted" : "invalid";
    }

    return "invalid";
  } catch (error) {
    if (signal?.aborted) throw error;
    return "invalid";
  } finally {
    await handle?.close();
  }
}

async function fileExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isUnencryptedRarArchive(archivePath: string, signal?: AbortSignal): Promise<boolean> {
  if (!isRarArchivePath(archivePath)) return false;
  const primary = await inspectRarArchiveEncryption(archivePath, signal);
  if (primary !== "unencrypted") return false;
  const primaryKey = pathSetKey(archivePath);
  const companions = (await collectArchiveCleanupTargetsAsync(archivePath)).filter(
    (file) => /\.(rar|r\d{2,3})$/i.test(file) && pathSetKey(file) !== primaryKey
  );
  for (const volume of companions) {
    const status = await inspectRarArchiveEncryption(volume, signal);
    if (status === "encrypted") return false;
  }
  return true;
}

export async function detectArchiveSignature(filePath: string): Promise<ArchiveSignature> {
  let fd: fs.promises.FileHandle | null = null;
  try {
    fd = await fs.promises.open(filePath, "r");
    const buf = Buffer.alloc(8);
    const { bytesRead } = await fd.read(buf, 0, 8, 0);
    if (bytesRead < 3) return null;
    const hex = buf.subarray(0, bytesRead).toString("hex");
    for (const sig of ARCHIVE_SIGNATURES) {
      if (hex.startsWith(sig.prefix)) return sig.type;
    }
    return null;
  } catch {
    return null;
  } finally {
    await fd?.close();
  }
}

export function pathSetKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function archiveNameKey(fileName: string): string {
  return process.platform === "win32" ? String(fileName || "").toLowerCase() : String(fileName || "");
}

function hasDuplicateSuffixBeforeExtension(fileName: string): boolean {
  return withoutVolumeCopyNumber(fileName) !== String(fileName || "");
}

function archiveDetectionName(fileName: string): string {
  return withoutVolumeCopyNumber(path.basename(String(fileName || "")));
}

function archiveCandidateIdentity(filePath: string, existingPaths: ReadonlySet<string>): string {
  const unnumberedPath = pathSetKey(path.join(path.dirname(filePath), archiveDetectionName(filePath)));
  return existingPaths.has(unnumberedPath) ? unnumberedPath : pathSetKey(filePath);
}

function prefersArchiveCandidate(nextCandidate: string, currentCandidate: string): boolean {
  const nextName = path.basename(nextCandidate);
  const currentName = path.basename(currentCandidate);
  const nextHasDuplicateSuffix = hasDuplicateSuffixBeforeExtension(nextName);
  const currentHasDuplicateSuffix = hasDuplicateSuffixBeforeExtension(currentName);
  if (nextHasDuplicateSuffix !== currentHasDuplicateSuffix) {
    return !nextHasDuplicateSuffix;
  }
  return ARCHIVE_SORT_COLLATOR.compare(nextName, currentName) < 0;
}

function archiveSortKey(filePath: string): string {
  const fileName = archiveDetectionName(filePath).toLowerCase();
  return fileName
    .replace(/\.part0*1\.rar$/i, "")
    .replace(/\.zip\.\d{3}$/i, "")
    .replace(/\.7z\.\d{3}$/i, "")
    .replace(/\.\d{3}$/i, "")
    .replace(/\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i, "")
    .replace(/\.rar$/i, "")
    .replace(/\.zip$/i, "")
    .replace(/\.7z$/i, "")
    .replace(/[._\-\s]+$/g, "");
}

function archiveTypeRank(filePath: string): number {
  const fileName = archiveDetectionName(filePath).toLowerCase();
  if (/\.part0*1\.rar$/i.test(fileName)) {
    return 0;
  }
  if (/\.rar$/i.test(fileName)) {
    return 1;
  }
  if (/\.zip(?:\.\d{3})?$/i.test(fileName)) {
    return 2;
  }
  if (/\.7z(?:\.\d{3})?$/i.test(fileName)) {
    return 3;
  }
  if (/\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i.test(fileName)) {
    return 4;
  }
  if (/\.\d{3}$/i.test(fileName)) {
    return 5;
  }
  return 9;
}

export async function findArchiveCandidates(
  packageDir: string,
  { ignored, preferred }: { ignored?: ReadonlySet<string>; preferred?: ReadonlySet<string> } = {}
): Promise<string[]> {
  if (!packageDir) {
    return [];
  }
  try {
    await fs.promises.access(packageDir);
  } catch {
    return [];
  }

  let files: string[] = [];
  try {
    files = (await fs.promises.readdir(packageDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(packageDir, entry.name))
      .filter((filePath) => !ignored?.has(pathSetKey(path.resolve(filePath))));
  } catch {
    return [];
  }

  const fileNamesLower = new Set(files.map((filePath) => archiveDetectionName(filePath).toLowerCase()));
  const multipartRar = files.filter((filePath) => /\.part0*1\.rar$/i.test(archiveDetectionName(filePath)));
  const singleRar = files.filter((filePath) => {
    const fileName = archiveDetectionName(filePath);
    return /\.rar$/i.test(fileName) && !/\.part\d+\.rar$/i.test(fileName);
  });
  const zipSplit = files.filter((filePath) => /\.zip\.001$/i.test(archiveDetectionName(filePath)));
  const zip = files.filter((filePath) => {
    const fileName = archiveDetectionName(filePath);
    if (!/\.zip$/i.test(fileName)) {
      return false;
    }
    return !fileNamesLower.has(`${fileName}.001`.toLowerCase());
  });
  const sevenSplit = files.filter((filePath) => /\.7z\.001$/i.test(archiveDetectionName(filePath)));
  const seven = files.filter((filePath) => {
    const fileName = archiveDetectionName(filePath);
    if (!/\.7z$/i.test(fileName)) {
      return false;
    }
    return !fileNamesLower.has(`${fileName}.001`.toLowerCase());
  });
  const tarCompressed = files.filter((filePath) => /\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i.test(filePath));
  const genericSplit = files.filter((filePath) => {
    const fileName = archiveDetectionName(filePath).toLowerCase();
    if (!/\.001$/.test(fileName)) return false;
    if (/\.zip\.001$/.test(fileName) || /\.7z\.001$/.test(fileName)) return false;
    return true;
  });

  const existingPaths = new Set(files.map(pathSetKey));
  const isPreferred = (filePath: string): boolean => preferred?.has(pathSetKey(path.resolve(filePath))) === true;
  const unique: string[] = [];
  const seen = new Map<string, number>();
  for (const candidate of [...multipartRar, ...singleRar, ...zipSplit, ...zip, ...sevenSplit, ...seven, ...tarCompressed, ...genericSplit]) {
    const key = archiveCandidateIdentity(candidate, existingPaths);
    const existingIndex = seen.get(key);
    if (existingIndex !== undefined) {
      const existing = unique[existingIndex];
      if (isPreferred(candidate) === isPreferred(existing) ? prefersArchiveCandidate(candidate, existing) : isPreferred(candidate)) {
        unique[existingIndex] = candidate;
      }
      continue;
    }
    seen.set(key, unique.length);
    unique.push(candidate);
  }

  unique.sort((left, right) => {
    const keyCmp = ARCHIVE_SORT_COLLATOR.compare(archiveSortKey(left), archiveSortKey(right));
    if (keyCmp !== 0) {
      return keyCmp;
    }
    const rankCmp = archiveTypeRank(left) - archiveTypeRank(right);
    if (rankCmp !== 0) {
      return rankCmp;
    }
    return ARCHIVE_SORT_COLLATOR.compare(path.basename(left), path.basename(right));
  });

  return unique;
}

export function isAuxiliaryArchivePath(filePath: string, rootDir?: string): boolean {
  const fileName = path.basename(filePath);
  if (AUXILIARY_ARCHIVE_NAME_RE.test(fileName)) {
    return true;
  }
  const dirPath = path.dirname(filePath);
  if (!rootDir) {
    return AUXILIARY_ARCHIVE_DIR_RE.test(path.basename(dirPath));
  }
  const relativeDir = path.relative(path.resolve(rootDir), path.resolve(dirPath));
  if (!relativeDir || relativeDir === "." || relativeDir.startsWith("..") || path.isAbsolute(relativeDir)) {
    return false;
  }
  return relativeDir.split(/[\\/]+/).some((segment) => AUXILIARY_ARCHIVE_DIR_RE.test(segment));
}

export async function findNestedArchiveCandidates(rootDir: string, maxDepth = 4): Promise<string[]> {
  if (!rootDir) {
    return [];
  }
  try {
    await fs.promises.access(rootDir);
  } catch {
    return [];
  }
  const visitedDirs: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift() as { dir: string; depth: number };
    visitedDirs.push(current.dir);
    if (current.depth >= maxDepth) {
      continue;
    }
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      if (isExtractionStagingDirectoryName(entry.name) || AUXILIARY_ARCHIVE_DIR_RE.test(entry.name)) {
        continue;
      }
      queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
    }
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dir of visitedDirs) {
    const dirCandidates = await findArchiveCandidates(dir);
    for (const candidate of dirCandidates) {
      if (NESTED_EXTRACT_BLACKLIST_RE.test(candidate) || isAuxiliaryArchivePath(candidate, rootDir)) {
        continue;
      }
      const key = pathSetKey(path.resolve(candidate));
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      candidates.push(candidate);
    }
  }
  return candidates;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function collectArchiveCleanupTargetsAsync(
  sourceArchivePath: string,
  dirFilesCache?: Map<string, string[]>
): Promise<string[]> {
  const dir = path.dirname(sourceArchivePath);
  let directoryFiles = dirFilesCache?.get(dir);
  if (!directoryFiles) {
    try {
      directoryFiles = (await fs.promises.readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return [sourceArchivePath];
    }
    dirFilesCache?.set(dir, directoryFiles);
  }
  return collectArchiveCleanupTargets(sourceArchivePath, directoryFiles);
}

export function collectArchiveCleanupTargets(sourceArchivePath: string, directoryFiles?: string[]): string[] {
  const targets = new Set<string>([sourceArchivePath]);
  const dir = path.dirname(sourceArchivePath);
  const fileName = path.basename(sourceArchivePath);

  let filesInDir: string[] = directoryFiles ?? [];
  if (!directoryFiles) {
    try {
      filesInDir = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return Array.from(targets);
    }
  }

  const addMatching = (pattern: RegExp): void => {
    for (const candidate of filesInDir) {
      if (pattern.test(candidate)) {
        targets.add(path.join(dir, candidate));
      }
    }
  };

  const COMPANION_EXTS_RE = /\.(?:sfv|nfo|nzb|md5|sha1|sha256|crc|srr)$/i;
  const addCompanions = (stemRe: string): void => {
    const stemPattern = new RegExp(`^${stemRe}$`, "i");
    for (const candidate of filesInDir) {
      if (!COMPANION_EXTS_RE.test(candidate)) continue;
      const candidateStem = candidate.replace(/\.[^.]+$/, "");
      if (stemPattern.test(candidateStem)) {
        targets.add(path.join(dir, candidate));
      }
    }
  };

  const numberedRar = fileName.match(/^(.*)\.part\d+( \(\d+\))\.rar$/i);
  if (numberedRar) {
    for (const alias of planRarVolumeAliases(fileName, filesInDir)) {
      targets.add(path.join(dir, alias.sourceName));
    }
    addMatching(new RegExp(`^${escapeRegex(numberedRar[1])}\\.part\\d+${escapeRegex(numberedRar[2])}\\.rar$`, "i"));
    return Array.from(targets);
  }

  const multipartRar = fileName.match(/^(.*)\.part\d+\.rar$/i);
  if (multipartRar) {
    for (const alias of planRarVolumeAliases(fileName, filesInDir)) {
      targets.add(path.join(dir, alias.sourceName));
    }
    const prefix = escapeRegex(multipartRar[1]);
    addMatching(new RegExp(`^${prefix}\\.part\\d+\\.rar$`, "i"));
    addMatching(new RegExp(`^${prefix}\\.part\\d+\\.rev$`, "i"));
    addMatching(new RegExp(`^${prefix}\\.rev$`, "i"));
    addCompanions(prefix);
    return Array.from(targets);
  }

  if (/\.rar$/i.test(fileName)) {
    const stem = escapeRegex(fileName.replace(/\.rar$/i, ""));
    addMatching(new RegExp(`^${stem}\\.rar$`, "i"));
    addMatching(new RegExp(`^${stem}\\.r\\d{2,3}$`, "i"));
    addMatching(new RegExp(`^${stem}\\.rev$`, "i"));
    addCompanions(stem);
    return Array.from(targets);
  }

  if (/\.zip$/i.test(fileName)) {
    const stem = escapeRegex(fileName.replace(/\.zip$/i, ""));
    addMatching(new RegExp(`^${stem}\\.zip$`, "i"));
    addMatching(new RegExp(`^${stem}\\.z\\d{2,3}$`, "i"));
    addCompanions(stem);
    return Array.from(targets);
  }

  const splitZip = fileName.match(/^(.*)\.zip\.\d{3}$/i);
  if (splitZip) {
    const stem = escapeRegex(splitZip[1]);
    addMatching(new RegExp(`^${stem}\\.zip$`, "i"));
    addMatching(new RegExp(`^${stem}\\.zip\\.\\d{3}$`, "i"));
    addCompanions(stem);
    return Array.from(targets);
  }

  if (/\.7z$/i.test(fileName)) {
    const stem = escapeRegex(fileName.replace(/\.7z$/i, ""));
    addMatching(new RegExp(`^${stem}\\.7z$`, "i"));
    addMatching(new RegExp(`^${stem}\\.7z\\.\\d{3}$`, "i"));
    addCompanions(stem);
    return Array.from(targets);
  }

  const splitSeven = fileName.match(/^(.*)\.7z\.\d{3}$/i);
  if (splitSeven) {
    const stem = escapeRegex(splitSeven[1]);
    addMatching(new RegExp(`^${stem}\\.7z$`, "i"));
    addMatching(new RegExp(`^${stem}\\.7z\\.\\d{3}$`, "i"));
    addCompanions(stem);
    return Array.from(targets);
  }

  if (/\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i.test(fileName)) {
    return Array.from(targets);
  }

  const genericSplit = fileName.match(/^(.*)\.(\d{3})$/i);
  if (genericSplit) {
    const stem = escapeRegex(genericSplit[1]);
    addMatching(new RegExp(`^${stem}\\.\\d{3}$`, "i"));
    return Array.from(targets);
  }

  return Array.from(targets);
}

export async function cleanupArchives(
  sourceFiles: string[],
  cleanupMode: CleanupMode,
  options: { shouldAbort?: () => boolean } = {}
): Promise<number> {
  if (cleanupMode === "none") {
    return 0;
  }

  const targets = new Set<string>();
  const dirFilesCache = new Map<string, string[]>();
  for (const sourceFile of sourceFiles) {
    if (options.shouldAbort?.()) {
      return 0;
    }
    const dir = path.dirname(sourceFile);
    let filesInDir = dirFilesCache.get(dir);
    if (!filesInDir) {
      try {
        filesInDir = (await fs.promises.readdir(dir, { withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name);
      } catch {
        filesInDir = [];
      }
      dirFilesCache.set(dir, filesInDir);
    }

    for (const target of collectArchiveCleanupTargets(sourceFile, filesInDir)) {
      targets.add(target);
    }
  }

  let removed = 0;

  const moveToTrashLike = async (filePath: string): Promise<boolean> => {
    try {
      const parsed = path.parse(filePath);
      const trashDir = path.join(parsed.dir, ".rd-trash");
      await fs.promises.mkdir(toWindowsLongPathIfNeeded(trashDir), { recursive: true });
      let index = 0;
      while (index <= 10000) {
        const suffix = index === 0 ? "" : `-${index}`;
        const candidate = path.join(trashDir, `${parsed.base}.${Date.now()}${suffix}`);
        const candidateFs = toWindowsLongPathIfNeeded(candidate);
        const candidateExists = await fs.promises.access(candidateFs).then(() => true, () => false);
        if (!candidateExists) {
          await fs.promises.rename(toWindowsLongPathIfNeeded(filePath), candidateFs);
          return true;
        }
        index += 1;
      }
    } catch {
    }
    return false;
  };

  if (cleanupMode === "delete") {
    const targetList = Array.from(targets);
    const batchSize = 6;
    let nextIndex = 0;
    const workerCount = Math.min(batchSize, targetList.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextIndex < targetList.length) {
        if (options.shouldAbort?.()) {
          return;
        }
        const filePath = targetList[nextIndex];
        nextIndex += 1;
        try {
          const fileExists = await fs.promises.access(toWindowsLongPathIfNeeded(filePath)).then(() => true, () => false);
          if (!fileExists) {
            continue;
          }
          await rmWithRetry(filePath, { force: true, shouldAbort: options.shouldAbort });
          removed += 1;
        } catch {
        }
      }
    }));
    return removed;
  }

  for (const filePath of targets) {
    if (options.shouldAbort?.()) {
      return removed;
    }
    try {
      const fileExists = await fs.promises.access(toWindowsLongPathIfNeeded(filePath)).then(() => true, () => false);
      if (!fileExists) {
        continue;
      }
      if (await moveToTrashLike(filePath)) {
        removed += 1;
      }
    } catch {
    }
  }
  return removed;
}

export async function hasAnyFilesRecursive(rootDir: string, options?: { deadlineMs?: number }): Promise<boolean> {
  const rootExists = await fs.promises.access(toWindowsLongPathIfNeeded(rootDir)).then(() => true, () => false);
  if (!rootExists) {
    return false;
  }
  const deadlineMs = options?.deadlineMs ?? 750;
  const deadline = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Date.now() + deadlineMs : Number.POSITIVE_INFINITY;
  let inspectedDirs = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    inspectedDirs += 1;
    if (inspectedDirs > 8000 || Date.now() > deadline) {
      return hasAnyEntries(rootDir);
    }
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (isExtractionStagingDirectoryName(entry.name) || /^\.rd_verified_extraction\.json(?:\..+\.tmp)?$/i.test(entry.name)) continue;
      if (entry.isFile()) {
        return true;
      }
      if (entry.isDirectory()) {
        stack.push(path.join(current, entry.name));
      }
    }
  }
  return false;
}

async function hasAnyEntries(rootDir: string): Promise<boolean> {
  if (!rootDir) {
    return false;
  }
  const rootFs = toWindowsLongPathIfNeeded(rootDir);
  const rootExists = await fs.promises.access(rootFs).then(() => true, () => false);
  if (!rootExists) {
    return false;
  }
  try {
    return (await fs.promises.readdir(rootFs)).some((name) =>
      !isExtractionStagingDirectoryName(name) && !/^\.rd_verified_extraction\.json(?:\..+\.tmp)?$/i.test(name)
    );
  } catch {
    return false;
  }
}

export async function removeEmptyDirectoryTree(
  rootDir: string,
  options: { keepRoot?: boolean | (() => boolean); shouldAbort?: () => boolean } = {}
): Promise<number> {
  const rootExists = await fs.promises.access(toWindowsLongPathIfNeeded(rootDir)).then(() => true, () => false);
  if (!rootExists) {
    return 0;
  }

  const dirs = [rootDir];
  const stack = [rootDir];
  while (stack.length > 0) {
    if (options.shouldAbort?.()) {
      return 0;
    }
    const current = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !isExtractionStagingDirectoryName(entry.name)) {
        const full = path.join(current, entry.name);
        dirs.push(full);
        stack.push(full);
      }
    }
  }

  const rootResolved = path.resolve(rootDir);
  const rootKey = process.platform === "win32" ? rootResolved.toLowerCase() : rootResolved;
  const shouldKeepRoot = (): boolean => (typeof options.keepRoot === "function" ? options.keepRoot() : Boolean(options.keepRoot));
  dirs.sort((a, b) => b.length - a.length);
  let removed = 0;
  for (const dirPath of dirs) {
    if (options.shouldAbort?.()) {
      return removed;
    }
    const dirResolved = path.resolve(dirPath);
    const isRoot = (process.platform === "win32" ? dirResolved.toLowerCase() : dirResolved) === rootKey;
    try {
      const entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(dirPath));
      if (entries.every((name) => /^\.rd_verified_extraction\.json(?:\..+\.tmp)?$/i.test(name))) {
        for (const name of entries) {
          await rmWithRetry(path.join(dirPath, name), { force: true, shouldAbort: options.shouldAbort });
        }
        if (isRoot && shouldKeepRoot()) {
          continue;
        }
        await rmdirWithRetry(dirPath, {
          shouldAbort: () => Boolean(options.shouldAbort?.() || (isRoot && shouldKeepRoot()))
        });
        removed += 1;
      }
    } catch {
    }
  }
  return removed;
}

function packagePasswordCacheKey(packageDir: string, packageId?: string): string {
  const normalizedPackageId = String(packageId || "").trim();
  if (normalizedPackageId) {
    return `pkg:${normalizedPackageId}`;
  }
  return `dir:${pathSetKey(path.resolve(packageDir))}`;
}

function packagePasswordCacheLabel(packageDir: string, packageId?: string): string {
  const normalizedPackageId = String(packageId || "").trim();
  if (normalizedPackageId) {
    return `packageId=${normalizedPackageId.slice(0, 8)}`;
  }
  return `packageDir=${path.basename(path.resolve(packageDir))}`;
}

function readCachedPackagePassword(cacheKey: string): string {
  const cached = packageLearnedPasswords.get(cacheKey);
  if (!cached) {
    return "";
  }
  packageLearnedPasswords.delete(cacheKey);
  packageLearnedPasswords.set(cacheKey, cached);
  return cached;
}

function writeCachedPackagePassword(cacheKey: string, password: string): void {
  const normalized = String(password || "").trim();
  if (!normalized) {
    return;
  }
  if (packageLearnedPasswords.has(cacheKey)) {
    packageLearnedPasswords.delete(cacheKey);
  }
  packageLearnedPasswords.set(cacheKey, normalized);
  if (packageLearnedPasswords.size > PACKAGE_PASSWORD_CACHE_LIMIT) {
    const oldestKey = packageLearnedPasswords.keys().next().value as string | undefined;
    if (oldestKey) {
      packageLearnedPasswords.delete(oldestKey);
    }
  }
}

function clearCachedPackagePassword(cacheKey: string): void {
  packageLearnedPasswords.delete(cacheKey);
}

export function resetExtractorCachesForPasswordChange(): { learnedCleared: number; daemonRestarted: boolean } {
  const learnedCleared = packageLearnedPasswords.size;
  packageLearnedPasswords.clear();
  let daemonRestarted = false;
  if (daemonProcess && !daemonBusy) {
    shutdownDaemon();
    daemonRestarted = true;
  }
  return { learnedCleared, daemonRestarted };
}

export function archiveFilenamePasswords(archiveName: string): string[] {
  const name = String(archiveName || "");
  if (!name) return [];
  const stem = name
    .replace(/\.part\d+\.rar$/i, "")
    .replace(/\.zip\.\d{3}$/i, "")
    .replace(/\.7z\.\d{3}$/i, "")
    .replace(/\.\d{3}$/i, "")
    .replace(/\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i, "")
    .replace(/\.(rar|zip|7z|tar|gz|bz2|xz)$/i, "");
  if (!stem) return [];
  const candidates = [stem];
  const withSpaces = stem.replace(/[._]/g, " ");
  if (withSpaces !== stem) candidates.push(withSpaces);
  return candidates;
}

function archivePasswords(listInput: string): string[] {
  const custom = String(listInput || "")
    .split(/\r?\n/g)
    .map((part) => part.trim())
    .filter(Boolean);

  const fromEnv = String(process.env.RD_ARCHIVE_PASSWORDS || "")
    .split(/[;,\n]/g)
    .map((part) => part.trim())
    .filter(Boolean);

  return Array.from(new Set(["", ...custom, ...fromEnv, ...DEFAULT_ARCHIVE_PASSWORDS]));
}

function prioritizePassword(passwords: string[], successful: string): string[] {
  const target = String(successful || "");
  if (!target || passwords.length <= 1) {
    return passwords;
  }
  const index = passwords.findIndex((candidate) => candidate === target);
  if (index === 0) {
    return passwords;
  }
  if (index < 0) {
    return [target, ...passwords.filter((candidate) => candidate !== target)];
  }
  const next = [...passwords];
  const [value] = next.splice(index, 1);
  next.unshift(value);
  return next;
}

export function cleanErrorText(text: string): string {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (normalized.length <= 500) {
    return normalized;
  }
  const head = normalized.slice(0, 240).trimEnd();
  const tail = normalized.slice(-240).trimStart();
  const diagnostic = normalized.match(MISSING_VOLUME_RE) || normalized.match(CRC_FAILURE_RE)
    || normalized.match(/wrong password|wrong_password|falsches archiv-passwort|falsches passwort|incorrect password|missing volume|next volume|unexpected end of archive|missing parts|cannot create|disk full|no space left|not enough space|timeout|aborted:extract/i);
  if (diagnostic && !`${head} ${tail}`.toLowerCase().includes(diagnostic[0].toLowerCase())) {
    const start = Math.max(0, (diagnostic.index || 0) - 48);
    const detail = normalized.slice(start, start + 160).trim();
    return `${normalized.slice(0, 150).trimEnd()} ... ${detail} ... ${normalized.slice(-150).trimStart()}`;
  }
  return `${head} ... ${tail}`;
}

function appendLimited(base: string, chunk: string, maxLen = MAX_EXTRACT_OUTPUT_BUFFER): string {
  const next = `${base}${chunk}`;
  if (next.length <= maxLen) {
    return next;
  }
  return next.slice(next.length - maxLen);
}

function appendJvmDiagnosticLine(output: string, line: string): string {
  if (/^\s*RD_(?:PASSWORD|ATTEMPT_START|ATTEMPT_END)(?:\s|$)/.test(line)) return output;
  return appendLimited(output, `${line}\n`);
}

export const HIGH_PROGRESS_CORRUPT_PERCENT = 50;

function isHighProgressCorruptFailure(
  percent: number,
  errorText: string,
  category: ExtractErrorCategory
): boolean {
  if (!Number.isFinite(percent) || percent < HIGH_PROGRESS_CORRUPT_PERCENT) {
    return false;
  }
  if (category === "crc_error") {
    return true;
  }
  return category === "wrong_password" && (CRC_FAILURE_RE.test(errorText) || /corrupt/i.test(errorText));
}

function withExtractionErrorHints(
  error: unknown,
  hints: {
    highProgressCorrupt?: boolean;
    suggestRedownload?: boolean;
    jvmFailureReason?: string;
    legacyBestPercent?: number;
    legacyExtractor?: string;
  }
): Error {
  const base = error instanceof Error ? error : new Error(String(error || "Entpacken fehlgeschlagen"));
  const enhanced = base as ExtractionErrorWithHints;
  if (hints.highProgressCorrupt) {
    enhanced.highProgressCorrupt = true;
  }
  if (hints.suggestRedownload) {
    enhanced.suggestRedownload = true;
  }
  if (hints.jvmFailureReason) {
    enhanced.jvmFailureReason = hints.jvmFailureReason;
  }
  if (Number.isFinite(hints.legacyBestPercent)) {
    enhanced.legacyBestPercent = Math.max(Number(enhanced.legacyBestPercent || 0), Number(hints.legacyBestPercent || 0));
  }
  if (hints.legacyExtractor) {
    enhanced.legacyExtractor = hints.legacyExtractor;
  }
  return enhanced;
}

export function classifyExtractionError(errorText: unknown): ExtractErrorCategory {
  if (errorText instanceof ExtractionError) return errorText.category;
  const text = String(errorText || "").toLowerCase();
  if (text.includes("aborted:extract") || text.includes("extract_aborted")) return "aborted";
  if (text.includes("timeout")) return "timeout";
  if (MISSING_VOLUME_RE.test(text)) return "missing_parts";
  if (CRC_FAILURE_RE.test(text)) return "crc_error";
  if (
    text.includes("wrong password")
    || text.includes("wrong_password")
    || text.includes("falsches passwort")
    || text.includes("falsches archiv-passwort")
    || text.includes("incorrect password")
  ) return "wrong_password";
  if (text.includes("missing volume") || text.includes("next volume") || text.includes("unexpected end of archive") || text.includes("missing parts")) return "missing_parts";
  if (text.includes("nicht gefunden") || text.includes("not found") || text.includes("no extractor")) return "no_extractor";
  if (isUnsupportedArchiveFormatError(text)) return "unsupported_format";
  if (text.includes("speicherplatz") || isDiskSpaceErrorText(text)) return "disk_full";
  if (errorText instanceof Error) {
    const fallbackReason = (errorText as ExtractionErrorWithHints).jvmFailureReason;
    if (fallbackReason) return classifyExtractionError(fallbackReason);
  }
  return "unknown";
}

export function shouldSerialRetryParallelFailures(
  extractedCount: number,
  failedCategories: ExtractErrorCategory[]
): boolean {
  if (failedCategories.length === 0) {
    return false;
  }
  if (extractedCount > 0) {
    return true;
  }
  return failedCategories.every((category) =>
    category === "crc_error"
    || category === "wrong_password"
    || category === "unknown"
  );
}

export function shouldFallbackLegacyRarToJvm(
  archivePath: string,
  configuredMode: ExtractBackendMode,
  backendMode: ExtractBackendMode,
  errorText: string,
  bestPercent = 0,
  platform = process.platform
): boolean {
  if (configuredMode !== "auto" || backendMode !== "legacy") {
    return false;
  }
  if (String(platform || "").toLowerCase() !== "win32") {
    return false;
  }
  if (!isRarArchivePath(archivePath)) {
    return false;
  }

  const category = classifyExtractionError(errorText);
  if (category === "aborted" || category === "timeout" || category === "no_extractor" || category === "missing_parts" || category === "disk_full") {
    return false;
  }

  const text = String(errorText || "").toLowerCase();
  if (text.includes("cannot create")) {
    return false;
  }
  if (isHighProgressCorruptFailure(bestPercent, errorText, category)) {
    return false;
  }

  return bestPercent > 0 || category === "unknown";
}

function isExtractAbortError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("aborted:extract") || text.includes("extract_aborted") || text.includes("noextractor:skipped");
}

function isNoExtractorError(errorText: string): boolean {
  return String(errorText || "").toLowerCase().includes("nicht gefunden");
}

function isUnsupportedArchiveFormatError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("kein rar-archiv")
    || text.includes("not a rar archive")
    || text.includes("is not a rar archive")
    || text.includes("is not archive")
    || text.includes("unsupported");
}

function isUnsupportedExtractorSwitchError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("unknown switch")
    || text.includes("unknown option")
    || text.includes("invalid switch")
    || text.includes("unsupported option")
    || text.includes("unbekannter schalter")
    || text.includes("falscher parameter");
}

function isSevenZipCommandLineError(result: ExtractSpawnResult): boolean {
  return result.exitCode === 7 || /command line error|incorrect command line|too long switch|unknown switch|unsupported switch/i.test(result.errorText);
}

function isJvmRuntimeMissingError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("could not find or load main class")
    || text.includes("classnotfoundexception")
    || text.includes("noclassdeffounderror")
    || text.includes("unsatisfiedlinkerror")
    || text.includes("enoent");
}

export function resolveExtractorBackendMode(
  rawValue?: string | null,
  isVitestEnv = Boolean(process.env.VITEST)
): ExtractBackendMode {
  const defaultMode: ExtractBackendMode = isVitestEnv ? "legacy" : "auto";
  const raw = String(rawValue ?? defaultMode).trim().toLowerCase();
  if (raw === "legacy") {
    return "legacy";
  }
  if (raw === "jvm" || raw === "jbind" || raw === "7zjbinding") {
    return "jvm";
  }
  return "auto";
}

export function resolveExtractorBackendModeForArchive(
  archivePath: string,
  rawValue?: string | null,
  isVitestEnv = Boolean(process.env.VITEST),
  platform = process.platform
): ExtractBackendMode {
  const requestedMode = resolveExtractorBackendMode(rawValue, isVitestEnv);
  if (requestedMode !== "auto") {
    return requestedMode;
  }
  if (String(platform || "").toLowerCase() === "win32" && isRarArchivePath(archivePath)) {
    return "legacy";
  }
  return requestedMode;
}

function extractorBackendMode(): ExtractBackendMode {
  return resolveExtractorBackendMode(process.env.RD_EXTRACT_BACKEND);
}

function extractorBackendModeForArchive(archivePath: string): ExtractBackendMode {
  return resolveExtractorBackendModeForArchive(archivePath, process.env.RD_EXTRACT_BACKEND);
}

function isRarArchivePath(filePath: string): boolean {
  return /\.(?:rar|r\d{2,3})$/i.test(String(filePath || ""));
}

function isArchiveVolumeName(filePath: string): boolean {
  return /\.(?:rar|[rsz]\d{2,3}|zip|7z|\d{3}|tar\.(?:gz|bz2|xz)|tgz|tbz2|txz)$/i.test(archiveDetectionName(filePath));
}

function is7zCommand(command: string): boolean {
  const lower = command.toLowerCase();
  return lower.includes("7z") && !lower.includes("unrar") && !lower.includes("winrar");
}

function isRarNativeCommand(command: string): boolean {
  const base = path.basename(String(command || "")).toLowerCase();
  return base === "unrar.exe"
    || base === "unrar"
    || base === "winrar.exe"
    || base === "rar.exe"
    || base === "rar";
}

function extractorCommandKind(command: string): ExtractorCommandKind {
  if (isRarNativeCommand(command)) {
    return "rar_native";
  }
  if (is7zCommand(command)) {
    return "seven_zip";
  }
  return "other";
}

function isAbsoluteCommand(command: string): boolean {
  return path.isAbsolute(command)
    || command.includes("\\")
    || command.includes("/");
}

function cachedExtractorFitsArchive(command: string, archivePath: string): boolean {
  if (!archivePath) {
    return true;
  }
  const kind = extractorCommandKind(command);
  if (isRarArchivePath(archivePath)) {
    return kind === "rar_native";
  }
  return kind === "seven_zip";
}

export function orderExtractorCandidatesForArchive(
  candidates: string[],
  archivePath: string,
  preferredCommand = ""
): string[] {
  const unique = Array.from(new Set(candidates.filter(Boolean)));
  const preferRarNative = isRarArchivePath(archivePath);
  const rank = (command: string): number => {
    const kind = extractorCommandKind(command);
    if (preferRarNative) {
      if (kind === "rar_native") return 0;
      if (kind === "seven_zip") return 1;
      return 2;
    }
    if (kind === "seven_zip") return 0;
    if (kind === "rar_native") return 1;
    return 2;
  };

  return unique
    .map((command, index) => ({ command, index }))
    .sort((left, right) => {
      const rankDiff = rank(left.command) - rank(right.command);
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const leftPreferred = preferredCommand && left.command === preferredCommand;
      const rightPreferred = preferredCommand && right.command === preferredCommand;
      if (leftPreferred !== rightPreferred) {
        return leftPreferred ? -1 : 1;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.command);
}

function nativeExtractorCandidates(archivePath = ""): string[] {
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA || "";

  const sevenZipInstalled = [
    process.env.RD_7Z_BIN || "",
    path.join(programFiles, "7-Zip", "7z.exe"),
    path.join(programFilesX86, "7-Zip", "7z.exe")
  ];
  if (localAppData) {
    sevenZipInstalled.push(path.join(localAppData, "Programs", "7-Zip", "7z.exe"));
  }

  const winRarInstalled = [
    path.join(programFiles, "WinRAR", "Rar.exe"),
    path.join(programFilesX86, "WinRAR", "Rar.exe"),
    path.join(programFiles, "WinRAR", "UnRAR.exe"),
    path.join(programFilesX86, "WinRAR", "UnRAR.exe")
  ];

  if (localAppData) {
    winRarInstalled.push(path.join(localAppData, "Programs", "WinRAR", "Rar.exe"));
    winRarInstalled.push(path.join(localAppData, "Programs", "WinRAR", "UnRAR.exe"));
  }

  const ordered = resolvedExtractorCommand
    ? [
      resolvedExtractorCommand,
      ...sevenZipInstalled,
      "7z.exe",
      "7z",
      "7za.exe",
      "7za",
      ...winRarInstalled,
      "Rar.exe",
      "rar",
      "UnRAR.exe",
      "unrar"
    ]
    : [
      ...sevenZipInstalled,
      "7z.exe",
      "7z",
      "7za.exe",
      "7za",
      ...winRarInstalled,
      "Rar.exe",
      "rar",
      "UnRAR.exe",
      "unrar"
    ];
  return orderExtractorCandidatesForArchive(ordered, archivePath, resolvedExtractorCommand || "");
}

function extractorProbeArgs(command: string): string[] {
  return isRarNativeCommand(command) ? ["-?"] : ["?"];
}

async function resolveExtractorCommandInternal(archivePath = ""): Promise<string> {
  if (resolvedExtractorCommand && cachedExtractorFitsArchive(resolvedExtractorCommand, archivePath)) {
    return resolvedExtractorCommand;
  }
  if (resolveFailureReason) {
    const age = Date.now() - resolveFailureAt;
    if (age < EXTRACTOR_RETRY_AFTER_MS) {
      throw new Error(resolveFailureReason);
    }
    resolveFailureReason = "";
    resolveFailureAt = 0;
  }

  const candidates = nativeExtractorCandidates(archivePath);
  for (const command of candidates) {
    if (isAbsoluteCommand(command) && !(await fileExistsAsync(command))) {
      continue;
    }
    if (workingExtractorCommands.has(command)) {
      resolvedExtractorCommand = command;
      return command;
    }
    const probeArgs = extractorProbeArgs(command);
    const probe = await runExtractCommand(command, probeArgs, undefined, undefined, EXTRACTOR_PROBE_TIMEOUT_MS);
    if (probe.ok || (!probe.missingCommand && !probe.timedOut)) {
      resolvedExtractorCommand = command;
      workingExtractorCommands.add(command);
      resolveFailureReason = "";
      resolveFailureAt = 0;
      logger.info(`Entpacker erkannt: ${command}`);
      return command;
    }
  }

  resolveFailureReason = NO_EXTRACTOR_MESSAGE;
  resolveFailureAt = Date.now();
  throw new Error(resolveFailureReason);
}

async function resolveExtractorCommand(archivePath = ""): Promise<string> {
  if (resolvedExtractorCommand && cachedExtractorFitsArchive(resolvedExtractorCommand, archivePath)) {
    return resolvedExtractorCommand;
  }
  if (resolveExtractorCommandInFlight) {
    const command = await resolveExtractorCommandInFlight;
    if (cachedExtractorFitsArchive(command, archivePath)) return command;
  }

  const pending = resolveExtractorCommandInternal(archivePath);
  resolveExtractorCommandInFlight = pending;
  try {
    return await pending;
  } finally {
    if (resolveExtractorCommandInFlight === pending) {
      resolveExtractorCommandInFlight = null;
    }
  }
}

async function resolveRarNativeCommand(archivePath = ""): Promise<string | null> {
  if (resolvedExtractorCommand && isRarNativeCommand(resolvedExtractorCommand)) {
    if (!isAbsoluteCommand(resolvedExtractorCommand) || await fileExistsAsync(resolvedExtractorCommand)) {
      return resolvedExtractorCommand;
    }
  }
  const candidates = nativeExtractorCandidates(archivePath).filter((candidate) => isRarNativeCommand(candidate));
  for (const command of candidates) {
    if (isAbsoluteCommand(command) && !(await fileExistsAsync(command))) {
      continue;
    }
    const probe = await runExtractCommand(command, extractorProbeArgs(command), undefined, undefined, EXTRACTOR_PROBE_TIMEOUT_MS);
    if (probe.ok || (!probe.missingCommand && !probe.timedOut)) {
      return command;
    }
  }
  return null;
}

export interface RarListingEntry {
  name: string;
  size: number;
}

export interface RarTechnicalListingResult {
  hasArchiveDetails: boolean;
  isSolid: boolean;
  hasUnsafeLinkEntries: boolean;
  entries: RarListingEntry[];
  totalBytes: number;
}

export interface RarChunkGroup {
  key: string;
  entries: RarListingEntry[];
  totalBytes: number;
}

interface RarChunkedExtractionPlan {
  rarCommand: string;
  groups: RarChunkGroup[];
  totalArchiveBytes: number;
  listingPassword: string;
}

function normalizeRarEntryLookupKey(entryPath: string): string {
  const normalized = String(entryPath || "").replace(/\//g, "\\").replace(/^\\+/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function parseRarTechnicalListing(output: string): RarTechnicalListingResult {
  let hasArchiveDetails = false;
  let isSolid = false;
  let hasUnsafeLinkEntries = false;
  const deduped = new Map<string, RarListingEntry>();

  let currentName = "";
  let currentType = "";
  let currentSize: number | null = null;

  const flushCurrent = (): void => {
    if (!currentName) {
      currentType = "";
      currentSize = null;
      return;
    }
    const normalizedType = currentType.trim().toLowerCase();
    const isFile = normalizedType === "file" || normalizedType === "datei";
    const isDirectory = normalizedType === "directory" || normalizedType === "verzeichnis";
    if (!isFile && !isDirectory && normalizedType) {
      if (normalizedType.includes("link") || normalizedType.includes("junction")) {
        hasUnsafeLinkEntries = true;
      }
    }
    if (isFile) {
      const safeSize = currentSize !== null && Number.isFinite(currentSize) && currentSize >= 0 ? currentSize : 0;
      const key = normalizeRarEntryLookupKey(currentName);
      const existing = deduped.get(key);
      if (existing) {
        if (safeSize > existing.size) {
          existing.size = safeSize;
        }
      } else {
        deduped.set(key, { name: currentName, size: safeSize });
      }
    }
    currentName = "";
    currentType = "";
    currentSize = null;
  };

  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed) {
      flushCurrent();
      continue;
    }
    if (/^(?:Archive|Archiv):\s*/i.test(trimmed)) {
      flushCurrent();
      continue;
    }
    const detailsMatch = trimmed.match(/^Details:\s*(.+)$/i);
    if (detailsMatch) {
      flushCurrent();
      hasArchiveDetails = true;
      if (/\bsolid(?:e)?\b/i.test(detailsMatch[1])) {
        isSolid = true;
      }
      continue;
    }
    const nameMatch = line.match(/^\s*Name:\s*(.+)$/);
    if (nameMatch) {
      flushCurrent();
      currentName = nameMatch[1];
      continue;
    }
    if (!currentName) {
      continue;
    }
    const typeMatch = trimmed.match(/^(?:Type|Art):\s*(.+)$/i);
    if (typeMatch) {
      currentType = typeMatch[1].trim();
      continue;
    }
    const sizeMatch = trimmed.match(/^(?:Size|Gr(?:ö|oe|\uFFFD)?(?:ß|ss|\uFFFD)?e):\s*([\d\s.,]+)/i);
    if (sizeMatch) {
      const digits = sizeMatch[1].replace(/[^\d]/g, "");
      if (digits) {
        const parsed = Number(digits);
        if (Number.isFinite(parsed) && parsed >= 0) {
          currentSize = parsed;
        }
      }
      continue;
    }
    const flagsMatch = trimmed.match(/^Flags:\s*(.+)$/i);
    if (flagsMatch && /\bsolid(?:e)?\b/i.test(flagsMatch[1])) {
      isSolid = true;
    }
  }
  flushCurrent();

  const entries = Array.from(deduped.values());
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  return { hasArchiveDetails, isSolid, hasUnsafeLinkEntries, entries, totalBytes };
}

function splitRarEntryDirAndFile(entryPath: string): { dirKey: string; fileName: string; lowerName: string } {
  const normalized = String(entryPath || "").replace(/\//g, "\\").replace(/^\\+/, "");
  const lastSep = normalized.lastIndexOf("\\");
  const dirKey = (lastSep >= 0 ? normalized.slice(0, lastSep) : "").toLowerCase();
  const fileName = lastSep >= 0 ? normalized.slice(lastSep + 1) : normalized;
  return { dirKey, fileName, lowerName: fileName.toLowerCase() };
}

function logicalArchiveGroupKey(dirKey: string, lowerName: string): string | null {
  const multipartRar = lowerName.match(/^(.*)\.part\d+\.(?:rar|rev)$/);
  if (multipartRar) return `arc:${dirKey}\\${multipartRar[1]}`;
  const rarLegacy = lowerName.match(/^(.*)\.(?:rar|r\d{2,3}|rev)$/);
  if (rarLegacy) return `arc:${dirKey}\\${rarLegacy[1]}`;
  const splitZip = lowerName.match(/^(.*)\.zip(?:\.\d{3})?$/);
  if (splitZip) return `arc:${dirKey}\\${splitZip[1]}.zip`;
  const zipLegacy = lowerName.match(/^(.*)\.z\d{2,3}$/);
  if (zipLegacy) return `arc:${dirKey}\\${zipLegacy[1]}.zip`;
  const splitSeven = lowerName.match(/^(.*)\.7z(?:\.\d{3})?$/);
  if (splitSeven) return `arc:${dirKey}\\${splitSeven[1]}.7z`;
  const genericSplit = lowerName.match(/^(.*)\.\d{3}$/);
  if (genericSplit) return `arc:${dirKey}\\${genericSplit[1]}`;
  return null;
}

export function groupRarEntriesIntoAtomicUnits(entries: RarListingEntry[]): RarChunkGroup[] {
  const groups = new Map<string, RarChunkGroup>();
  const archiveKeys = new Set<string>();
  const pendingCompanions: Array<{ entry: RarListingEntry; dirKey: string; lowerName: string }> = [];

  const addToGroup = (key: string, entry: RarListingEntry): void => {
    const existing = groups.get(key);
    if (existing) {
      existing.entries.push(entry);
      existing.totalBytes += entry.size;
    } else {
      groups.set(key, { key, entries: [entry], totalBytes: entry.size });
    }
  };

  for (const entry of entries) {
    const { dirKey, lowerName } = splitRarEntryDirAndFile(entry.name);
    const arcKey = logicalArchiveGroupKey(dirKey, lowerName);
    if (arcKey) {
      archiveKeys.add(arcKey);
      addToGroup(arcKey, entry);
      continue;
    }
    if (CHUNK_COMPANION_EXT_RE.test(lowerName)) {
      pendingCompanions.push({ entry, dirKey, lowerName });
      continue;
    }
    const fileKey = `file:${dirKey ? `${dirKey}\\` : ""}${lowerName}`;
    addToGroup(fileKey, entry);
  }

  for (const companion of pendingCompanions) {
    const stem = companion.lowerName.replace(/\.[^.]+$/, "");
    const candidateKeys = [
      `arc:${companion.dirKey}\\${stem}`,
      `arc:${companion.dirKey}\\${stem}.zip`,
      `arc:${companion.dirKey}\\${stem}.7z`
    ];
    const matchedKey = candidateKeys.find((candidate) => archiveKeys.has(candidate));
    if (matchedKey) {
      addToGroup(matchedKey, companion.entry);
    } else {
      const fileKey = `file:${companion.dirKey ? `${companion.dirKey}\\` : ""}${companion.lowerName}`;
      addToGroup(fileKey, companion.entry);
    }
  }

  return Array.from(groups.values());
}

export function computeRarChunkBatchBudget(freeBytes: number | null, largestRemainingGroupBytes: number): number {
  const safeGroupBytes = Math.max(0, Math.floor(largestRemainingGroupBytes || 0));
  const largestRemainingNeeded = computeRequiredExtractBytes(safeGroupBytes);
  if (freeBytes === null || !Number.isFinite(freeBytes) || freeBytes <= 0) {
    return Math.max(largestRemainingNeeded, RAR_CHUNK_MAX_BATCH_BYTES);
  }
  return Math.max(largestRemainingNeeded, Math.min(Math.floor(freeBytes * RAR_CHUNK_FREE_SPACE_RATIO), RAR_CHUNK_MAX_BATCH_BYTES));
}

export function sortArchiveCandidatesSmallestFirst(candidates: string[], sizes: ReadonlyMap<string, number>): string[] {
  return candidates
    .map((archivePath, index) => ({
      archivePath,
      index,
      bytes: sizes.get(archivePath) || 0
    }))
    .sort((left, right) => (left.bytes - right.bytes) || (left.index - right.index))
    .map((entry) => entry.archivePath);
}

function runRarListingCommand(
  command: string,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = RAR_CHUNK_LIST_TIMEOUT_MS
): Promise<{ ok: boolean; aborted: boolean; timedOut: boolean; stdout: string; stderr: string; errorText: string }> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, aborted: true, timedOut: false, stdout: "", stderr: "", errorText: "aborted:extract" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrText = "";
    const child = spawnHosted(command, args, { windowsHide: true, cpuPriority: currentExtractCpuPriority });
    let timeoutId: NodeJS.Timeout | null = null;
    let timedOutByWatchdog = false;
    let abortedBySignal = false;

    const finish = (result: { ok: boolean; aborted: boolean; timedOut: boolean; stdout: string; stderr: string; errorText: string }): void => {
      if (settled) return;
      settled = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(result);
    };

    if (timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timedOutByWatchdog = true;
        killProcessTree(child);
        finish({
          ok: false,
          aborted: false,
          timedOut: true,
          stdout: "",
          stderr: stderrText,
          errorText: `RAR-Listing Timeout nach ${Math.ceil(timeoutMs / 1000)}s`
        });
      }, timeoutMs);
    }

    const onAbort = signal
      ? (): void => {
        abortedBySignal = true;
        killProcessTree(child);
        finish({ ok: false, aborted: true, timedOut: false, stdout: "", stderr: "", errorText: "aborted:extract" });
      }
      : null;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ""), "utf8");
      if (stdoutBytes + buf.length <= RAR_CHUNK_LIST_MAX_STDOUT_BYTES) {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
      stderrText = appendLimited(stderrText, text);
    });

    child.on("error", (error) => {
      finish({
        ok: false,
        aborted: false,
        timedOut: false,
        stdout: "",
        stderr: stderrText,
        errorText: cleanErrorText(String(error))
      });
    });

    child.on("close", (code) => {
      if (abortedBySignal) {
        finish({ ok: false, aborted: true, timedOut: false, stdout: "", stderr: "", errorText: "aborted:extract" });
        return;
      }
      if (timedOutByWatchdog) {
        finish({
          ok: false,
          aborted: false,
          timedOut: true,
          stdout: "",
          stderr: stderrText,
          errorText: `RAR-Listing Timeout nach ${Math.ceil(timeoutMs / 1000)}s`
        });
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (stdoutTruncated) {
        finish({
          ok: false,
          aborted: false,
          timedOut: false,
          stdout,
          stderr: stderrText,
          errorText: "RAR-Listing überschritt das Ausgabelimit"
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, aborted: false, timedOut: false, stdout, stderr: stderrText, errorText: "" });
        return;
      }
      const cleaned = cleanErrorText(`${stderrText}\n${stdout.slice(-2048)}`);
      finish({
        ok: false,
        aborted: false,
        timedOut: false,
        stdout,
        stderr: stderrText,
        errorText: cleaned || `Exit Code ${String(code ?? "?")}`
      });
    });
  });
}

async function inspectRarArchiveForChunkedExtraction(
  rarCommand: string,
  archivePath: string,
  passwordCandidates: string[],
  signal?: AbortSignal,
  onLog?: ExtractOptions["onLog"]
): Promise<{ listing: RarTechnicalListingResult; listingPassword: string } | null> {
  const passwords = passwordCandidates.length > 0 ? passwordCandidates : [""];
  return withRarVolumeAliases(archivePath, async (readableArchivePath) => {
    let useUtf8Redirect = true;
    for (const password of passwords) {
      if (signal?.aborted) throw new Error("aborted:extract");
      const passArg = password ? `-p${password}` : "-p-";
      const buildArgs = (withScfr: boolean): string[] => withScfr
        ? ["lt", "-v", "-scfr", passArg, readableArchivePath]
        : ["lt", "-v", passArg, readableArchivePath];
      let res = await runRarListingCommand(rarCommand, buildArgs(useUtf8Redirect), signal);
      if (res.aborted) throw new Error("aborted:extract");
      if (!res.ok && useUtf8Redirect && isUnsupportedExtractorSwitchError(`${res.stderr}\n${res.stdout}\n${res.errorText}`)) {
        useUtf8Redirect = false;
        res = await runRarListingCommand(rarCommand, buildArgs(false), signal);
        if (res.aborted) throw new Error("aborted:extract");
      }
      if (res.ok) {
        const listing = parseRarTechnicalListing(res.stdout);
        if (listing.hasArchiveDetails) {
          return { listing, listingPassword: password };
        }
        onLog?.("WARN", `Chunked-Extraction Listing ohne Archiv-Details: ${path.basename(archivePath)}`);
        return null;
      }
      const category = classifyExtractionError(res.errorText);
      if (res.timedOut || category === "missing_parts") {
        onLog?.("WARN", `Chunked-Extraction Listing abgebrochen (${category}): ${path.basename(archivePath)}`);
        return null;
      }
    }
    return null;
  }, signal);
}

async function planChunkedRarExtraction(
  archivePath: string,
  targetDir: string,
  passwordCandidates: string[],
  resumeCompleted: ReadonlySet<string>,
  archiveResumeKey: string,
  signal?: AbortSignal,
  onLog?: ExtractOptions["onLog"]
): Promise<RarChunkedExtractionPlan | null> {
  const archiveName = path.basename(archivePath);
  const rarCommand = await resolveRarNativeCommand(archivePath);
  if (!rarCommand) {
    logger.info(`Chunked-Extraction nicht verfügbar (kein Rar.exe/UnRAR.exe): ${archiveName}`);
    onLog?.("INFO", `Chunked-Extraction nicht verfügbar (kein Rar.exe/UnRAR.exe): ${archiveName}`);
    return null;
  }

  const inspection = await inspectRarArchiveForChunkedExtraction(rarCommand, archivePath, passwordCandidates, signal, onLog);
  if (!inspection) {
    return null;
  }

  const { listing, listingPassword } = inspection;
  if (listing.isSolid) {
    logger.info(`Chunked-Extraction übersprungen (Solid-Archiv): ${archiveName}`);
    onLog?.("INFO", `Chunked-Extraction übersprungen (Solid-Archiv): ${archiveName}`);
    return null;
  }
  if (listing.hasUnsafeLinkEntries) {
    logger.warn(`Chunked-Extraction übersprungen (Link-Einträge im Archiv): ${archiveName}`);
    onLog?.("WARN", `Chunked-Extraction übersprungen (Link-Einträge im Archiv): ${archiveName}`);
    return null;
  }
  if (listing.entries.some((entry) => /[*?]/.test(entry.name))) {
    logger.warn(`Chunked-Extraction übersprungen (Wildcard-Zeichen im Dateinamen): ${archiveName}`);
    onLog?.("WARN", `Chunked-Extraction übersprungen (Wildcard-Zeichen im Dateinamen): ${archiveName}`);
    return null;
  }

  const groups = groupRarEntriesIntoAtomicUnits(listing.entries);
  if (groups.length < 2) {
    logger.info(`Chunked-Extraction nicht möglich (${groups.length} logische Gruppe(n)): ${archiveName}`);
    onLog?.("INFO", `Chunked-Extraction nicht möglich (${groups.length} logische Gruppe(n)): ${archiveName}`);
    return null;
  }

  const chunkPrefix = `chunk:${archiveResumeKey}:`;
  const remainingGroups = groups.filter((group) => !resumeCompleted.has(archiveNameKey(`${chunkPrefix}${group.key}`)));
  const freeBytes = await getFreeDiskBytes(targetDir);
  if (freeBytes !== null && remainingGroups.length > 0) {
    const maxGroupBytes = Math.max(...remainingGroups.map((group) => group.totalBytes));
    const maxGroupNeeded = computeRequiredExtractBytes(maxGroupBytes);
    if (maxGroupNeeded > freeBytes) {
      logger.info(`Chunked-Extraction nicht möglich (größte Gruppe benötigt ${humanSizeGB(maxGroupNeeded)}, nur ${humanSizeGB(freeBytes)} frei): ${archiveName}`);
      onLog?.("INFO", `Chunked-Extraction nicht möglich (größte Gruppe benötigt ${humanSizeGB(maxGroupNeeded)}, nur ${humanSizeGB(freeBytes)} frei): ${archiveName}`);
      return null;
    }
  }

  return {
    rarCommand,
    groups,
    totalArchiveBytes: listing.totalBytes,
    listingPassword
  };
}

function buildRarChunkExtractArgs(
  archivePath: string,
  listfilePath: string,
  targetDir: string,
  password: string,
  usePerformanceFlags: boolean,
  hybridMode: boolean,
  flatMode: boolean,
  useUtf8Listfile: boolean
): string[] {
  const extractCmd = flatMode ? "e" : "x";
  const pass = password ? `-p${password}` : "-p-";
  const charsetArgs = useUtf8Listfile ? ["-scfl"] : [];
  const perfArgs = usePerformanceFlags && shouldUseExtractorPerformanceFlags()
    ? ["-idc", "-c-", extractorThreadSwitch(hybridMode, currentExtractCpuPriority)]
    : [];
  const targetArg = targetDir.endsWith(path.sep) ? targetDir : `${targetDir}${path.sep}`;
  return [extractCmd, "-o+", pass, "-y", ...charsetArgs, ...perfArgs, archivePath, `@${listfilePath}`, targetArg];
}

async function runRarChunkBatchExtract(
  rarCommand: string,
  archivePath: string,
  entryNames: string[],
  targetDir: string,
  passwordCandidates: string[],
  progress: ToolProgressListener,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  hybridMode: boolean,
  forceFlatMode: boolean,
  flatModeResult: { needed: boolean },
  onLog: ExtractOptions["onLog"] | undefined,
  prepareTarget: () => Promise<void>,
  diagnosticContext?: PasswordDiagnosticContext
): Promise<string> {
  const listfilePath = path.join(os.tmpdir(), `mdd-rar-chunk-${crypto.randomUUID()}.lst`);
  const listContent = entryNames.map((entry) => entry.replace(/\//g, "\\")).join("\r\n") + "\r\n";
  await fs.promises.writeFile(listfilePath, listContent, "utf8");
  let target: ExtractTargetPath | null = null;
  try {
    await fs.promises.mkdir(targetDir, { recursive: true });
    const extractTarget = target = await openExtractTargetPath(targetDir);
    const passwords = passwordCandidates.length > 0 ? passwordCandidates : [""];
    const extractorName = path.basename(rarCommand).replace(/\.exe$/i, "") || rarCommand;
    let usePerformanceFlags = externalExtractorSupportsPerfFlags && shouldUseExtractorPerformanceFlags();
    let useUtf8Listfile = true;
    let flatMode = forceFlatMode;
    let lastError = "";
    let createErrorText = "";
    let createErrorPassword = "";

    const runPass = async (passPasswords: string[], passFlatMode: boolean): Promise<{ ok: true; password: string } | { ok: false }> => {
      let attempt = 0;
      for (const password of passPasswords) {
        if (signal?.aborted) throw new Error("aborted:extract");
        attempt += 1;
        const attemptDetails: PasswordAttemptDetails = {
          ...diagnosticContext,
          archivePath,
          backend: `legacy/${extractorName}/chunk${passFlatMode ? "/flat" : ""}`,
          password,
          attempt,
          total: passPasswords.length
        };
        const runAttempt = async (): Promise<ExtractSpawnResult> => {
          progress.onAttempt?.(attemptDetails.attempt, attemptDetails.total);
          await prepareTarget();
          const args = buildRarChunkExtractArgs(archivePath, listfilePath, extractTarget.dir, password, usePerformanceFlags, hybridMode, passFlatMode, useUtf8Listfile);
          return runExtractCommand(rarCommand, args, progress.onPercent, signal, timeoutMs, attemptDetails);
        };
        let result = await runAttempt();
        if (!result.ok && usePerformanceFlags && isUnsupportedExtractorSwitchError(result.errorText)) {
          usePerformanceFlags = false;
          externalExtractorSupportsPerfFlags = false;
          result = await runAttempt();
        }
        if (!result.ok && useUtf8Listfile && isUnsupportedExtractorSwitchError(result.errorText)) {
          useUtf8Listfile = false;
          result = await runAttempt();
        }
        if (result.ok) {
          if (passFlatMode) flatModeResult.needed = true;
          return { ok: true, password };
        }
        if (result.aborted) throw new Error("aborted:extract");
        lastError = result.errorText || "Chunk-Batch fehlgeschlagen";
        if (result.timedOut || result.missingCommand) {
          break;
        }
        const category = classifyExtractionError(result.errorText);
        if (!passFlatMode && !createErrorText && PATH_CREATE_ERROR_RE.test(result.errorText)) {
          createErrorText = result.errorText;
          createErrorPassword = password;
        }
        if (category === "missing_parts" || category === "disk_full") {
          break;
        }
        if (createErrorText && !ENCRYPTED_OR_PASSWORD_ERROR_RE.test(result.errorText) && category !== "wrong_password") {
          break;
        }
      }
      return { ok: false };
    };

    const primary = await runPass(passwords, flatMode);
    if (primary.ok) {
      return primary.password;
    }
    if (!flatMode && createErrorText) {
      const flatPasswords = createErrorPassword ? prioritizePassword(passwords, createErrorPassword) : passwords;
      if (await extractTarget.shorten()) {
        onLog?.("WARN", `Chunk-Batch Pfadfehler: Wiederholung mit verkürztem Zielpfad: ${path.basename(archivePath)}`);
        const shortAttempt = await runPass(flatPasswords, false);
        if (shortAttempt.ok) {
          return shortAttempt.password;
        }
      }
      onLog?.("WARN", `Chunk-Batch Pfadfehler: Wiederholung mit flachem Modus: ${path.basename(archivePath)}`);
      const flatAttempt = await runPass(flatPasswords, true);
      if (flatAttempt.ok) {
        return flatAttempt.password;
      }
    }
    throw new Error(lastError || "Chunk-Batch fehlgeschlagen");
  } finally {
    await target?.release();
    await fs.promises.rm(listfilePath, { force: true }).catch(() => {});
  }
}

async function findAlternativeExtractor(currentCommand: string, archivePath = ""): Promise<string | null> {
  const candidates = nativeExtractorCandidates(archivePath);
  const currentKind = extractorCommandKind(currentCommand);
  const preferredKinds: ExtractorCommandKind[] = currentKind === "seven_zip"
    ? ["rar_native"]
    : isRarArchivePath(archivePath)
      ? ["rar_native", "seven_zip"]
      : ["seven_zip", "rar_native"];
  for (const kind of preferredKinds) {
    for (const candidate of candidates) {
      if (candidate === currentCommand) continue;
      if (extractorCommandKind(candidate) !== kind) continue;
      if (isAbsoluteCommand(candidate) && !(await fileExistsAsync(candidate))) continue;
      const probe = await runExtractCommand(candidate, extractorProbeArgs(candidate), undefined, undefined, EXTRACTOR_PROBE_TIMEOUT_MS);
      if (probe.ok || (!probe.missingCommand && !probe.timedOut)) {
        return candidate;
      }
    }
  }
  return null;
}

export function jvmMaxHeapArg(totalBytes = os.totalmem()): string {
  const totalGb = totalBytes / (1024 ** 3);
  if (totalGb <= 16.5) {
    return totalGb < 6 ? "-Xmx1g" : "-Xmx2g";
  }
  if (totalGb <= 32.5) {
    return "-Xmx4g";
  }
  const heapGb = Math.max(4, Math.min(Math.floor(totalGb / 4), 8));
  return `-Xmx${heapGb}g`;
}

function shouldUseExtractorPerformanceFlags(): boolean {
  const raw = String(process.env.RD_EXTRACT_PERF_FLAGS || "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

function extractCpuBudgetPercent(priority?: string): number {
  const envValue = Number(process.env.RD_EXTRACT_CPU_BUDGET_PERCENT ?? NaN);
  if (Number.isFinite(envValue) && envValue >= 40 && envValue <= 95) {
    return Math.floor(envValue);
  }
  return toolCpuBudgetPercent(priority);
}

function reservesCoresForDownloads(hybridMode: boolean): boolean {
  const downloads = getDownloadsWritingState();
  return downloads === "unknown" ? hybridMode : downloads === "writing";
}

export function computeExtractorThreadCount(
  cpuCount: number,
  downloadsNeedCores = false,
  priority?: string,
  activeExtractors = 1
): number {
  const cores = Math.max(1, Math.floor(cpuCount) || 1);
  const divisor = Math.max(1, Math.floor(activeExtractors) || 1);
  const envValue = Number(process.env.RD_EXTRACT_THREADS ?? NaN);
  if (Number.isFinite(envValue) && envValue >= 1 && envValue <= 32) {
    return Math.max(1, Math.floor(Math.floor(envValue) / divisor));
  }
  const budgeted = Math.max(1, Math.floor((cores * extractCpuBudgetPercent(priority)) / 100));
  const coresLeftByDownloads = Math.max(1, Math.min(12, cores - Math.min(4, Math.ceil(cores / 2))));
  const totalBudget = downloadsNeedCores
    ? Math.min(coresLeftByDownloads, budgeted)
    : Math.min(16, budgeted);
  const minimum = cores >= MIN_CORES_FOR_TWO_EXTRACT_THREADS ? 2 : 1;
  return Math.max(minimum, Math.floor(totalBudget / divisor));
}

function extractorThreadSwitch(hybridMode = false, priority?: string): string {
  const cpuCount = Math.max(1, os.cpus().length || 1);
  return `-mt${computeExtractorThreadCount(cpuCount, reservesCoresForDownloads(hybridMode), priority, runningExtractorCount())}`;
}

function killProcessTree(child: { pid?: number; kill: () => void }): void {
  const pid = Number(child.pid || 0);
  if (!Number.isFinite(pid) || pid <= 0) {
    try {
      child.kill();
    } catch {
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      const killer = spawnHosted("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
      }
    }
    return;
  }

  try {
    child.kill();
  } catch {
  }
}

function nextArchivePercent(previous: number, incoming: number): number {
  const prev = Math.max(0, Math.min(100, Math.floor(Number(previous) || 0)));
  const next = Math.max(0, Math.min(100, Math.floor(Number(incoming) || 0)));
  return next >= prev ? next : prev;
}

function runExtractCommand(
  command: string,
  args: string[],
  onPercent?: (percent: number) => void,
  signal?: AbortSignal,
  timeoutMs?: number,
  passwordAttempt?: PasswordAttemptDetails
): Promise<ExtractSpawnResult> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, missingCommand: false, aborted: true, timedOut: false, errorText: "aborted:extract" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let diagnosticOutput = "";
    let diagnosticCategory: ExtractErrorCategory = "unknown";
    const child = spawnHosted(command, args, { windowsHide: true, cpuPriority: currentExtractCpuPriority });
    const activePasswordAttempt = passwordAttempt ? beginPasswordAttempt(passwordAttempt) : undefined;
    let timeoutId: NodeJS.Timeout | null = null;
    let timedOutByWatchdog = false;
    let abortedBySignal = false;

    const finish = (result: ExtractSpawnResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      finishPasswordAttempt(activePasswordAttempt, passwordAttemptOutcome(result));
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(result);
    };

    if (timeoutMs && timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timedOutByWatchdog = true;
        killProcessTree(child);
        finish({
          ok: false,
          missingCommand: false,
          aborted: false,
          timedOut: true,
          errorText: `Entpacken Timeout nach ${Math.ceil(timeoutMs / 1000)}s`
        });
      }, timeoutMs);
    }

    const onAbort = signal
      ? (): void => {
        abortedBySignal = true;
        killProcessTree(child);
        finish({ ok: false, missingCommand: false, aborted: true, timedOut: false, errorText: "aborted:extract" });
      }
      : null;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const stdoutCarriesOnlyProgress = args.includes("-bso0");
    const consumeOutput = (chunk: unknown, parsePercent: (chunk: string) => number | null, onlyProgress: boolean): void => {
      const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
      const percent = onPercent && !settled ? parsePercent(text) : null;
      if (percent !== null) onPercent?.(percent);
      if (onlyProgress) return;
      if (text && !/^[\s\b\r\d%.,:/\\-]+$/.test(text)) {
        const diagnosticWindow = output.slice(-256) + text;
        const category = classifyExtractionError(diagnosticWindow);
        if (category !== "unknown" && (!diagnosticOutput || category === "missing_parts" || (category === "crc_error" && diagnosticCategory !== "missing_parts"))) {
          diagnosticOutput = cleanErrorText(diagnosticWindow);
          diagnosticCategory = category;
        }
      }
      output = appendLimited(output, text);
    };
    const parseStdoutPercent = createProgressParser();
    const parseStderrPercent = createProgressParser();
    child.stdout.on("data", (chunk) => consumeOutput(chunk, parseStdoutPercent, stdoutCarriesOnlyProgress));
    child.stderr.on("data", (chunk) => consumeOutput(chunk, parseStderrPercent, false));

    child.on("error", (error) => {
      const text = cleanErrorText(String(error));
      finish({
        ok: false,
        missingCommand: text.toLowerCase().includes("enoent"),
        aborted: false,
        timedOut: false,
        errorText: text
      });
    });

    child.on("close", (code) => {
      if (abortedBySignal) {
        finish({ ok: false, missingCommand: false, aborted: true, timedOut: false, errorText: "aborted:extract" });
        return;
      }
      if (timedOutByWatchdog) {
        finish({
          ok: false,
          missingCommand: false,
          aborted: false,
          timedOut: true,
          errorText: `Entpacken Timeout nach ${Math.ceil((timeoutMs || 0) / 1000)}s`
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, missingCommand: false, aborted: false, timedOut: false, errorText: "" });
        return;
      }
      if (code === 1) {
        const lowered = `${diagnosticOutput}\n${output}`.toLowerCase();
        const warningOnly = !CRC_FAILURE_RE.test(lowered)
          && !MISSING_VOLUME_RE.test(lowered)
          && !lowered.includes("wrong password")
          && !lowered.includes("cannot open")
          && !lowered.includes("fatal error")
          && !lowered.includes("unexpected end of archive")
          && !lowered.includes("error:");
        if (warningOnly) {
          finish({ ok: true, missingCommand: false, aborted: false, timedOut: false, errorText: "" });
          return;
        }
      }
      const cleaned = cleanErrorText(diagnosticOutput ? `${diagnosticOutput}\n${output}` : output);
      finish({
        ok: false,
        missingCommand: false,
        aborted: false,
        timedOut: false,
        errorText: cleaned || `Exit Code ${String(code ?? "?")}`,
        exitCode: code
      });
    });
  });
}

let cachedJvmLayout: JvmExtractorLayout | null | undefined;
let cachedJvmLayoutNullSince = 0;
const JVM_LAYOUT_NULL_TTL_MS = 5 * 60 * 1000;

function resolveJavaCommandCandidates(): string[] {
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA || "";

  const candidates = [
    process.env.RD_JAVA_BIN || "",
    path.join(programFiles, "JDownloader", "jre", "bin", "java.exe"),
    path.join(programFilesX86, "JDownloader", "jre", "bin", "java.exe"),
    localAppData ? path.join(localAppData, "JDownloader", "jre", "bin", "java.exe") : "",
    "java"
  ].filter(Boolean);

  return Array.from(new Set(candidates));
}

function resolveJvmExtractorRootCandidates(): string[] {
  const fromEnv = String(process.env.RD_EXTRACTOR_JVM_DIR || "").trim();
  const electronResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || "";
  const candidates = [
    fromEnv,
    electronResourcesPath ? path.join(electronResourcesPath, "app.asar.unpacked", "resources", "extractor-jvm") : "",
    path.join(process.cwd(), "resources", "extractor-jvm"),
    path.join(process.cwd(), "build", "resources", "extractor-jvm"),
    path.join(__dirname, "..", "..", "..", "resources", "extractor-jvm"),
    electronResourcesPath ? path.join(electronResourcesPath, "extractor-jvm") : ""
  ].filter(Boolean);
  return Array.from(new Set(candidates));
}

async function resolveJvmExtractorLayout(): Promise<JvmExtractorLayout | null> {
  if (cachedJvmLayout !== undefined) {
    if (cachedJvmLayout === null && Date.now() - cachedJvmLayoutNullSince > JVM_LAYOUT_NULL_TTL_MS) {
      cachedJvmLayout = undefined;
    } else {
      return cachedJvmLayout;
    }
  }
  const javaCandidates = resolveJavaCommandCandidates();
  let javaCommand = "";
  for (const candidate of javaCandidates) {
    if (!candidate) {
      continue;
    }
    if (!isAbsoluteCommand(candidate) || await fileExistsAsync(candidate)) {
      javaCommand = candidate;
      break;
    }
  }

  if (!javaCommand) {
    cachedJvmLayout = null;
    cachedJvmLayoutNullSince = Date.now();
    return null;
  }

  for (const rootDir of resolveJvmExtractorRootCandidates()) {
    const classesDir = path.join(rootDir, JVM_EXTRACTOR_CLASSES_SUBDIR);
    if (!(await fileExistsAsync(classesDir))) {
      continue;
    }
    const libs = JVM_EXTRACTOR_REQUIRED_LIBS.map((name) => path.join(rootDir, JVM_EXTRACTOR_LIB_SUBDIR, name));
    const libChecks = await Promise.all(libs.map((filePath) => fileExistsAsync(filePath)));
    if (libChecks.some((exists) => !exists)) {
      continue;
    }
    const classPath = [classesDir, ...libs].join(path.delimiter);
    const layout = { javaCommand, classPath, rootDir };
    cachedJvmLayout = layout;
    return layout;
  }

  cachedJvmLayout = null;
  cachedJvmLayoutNullSince = Date.now();
  return null;
}

function parseJvmLine(
  line: string,
  progress: ToolProgressListener,
  state: JvmParseState
): void {
  const trimmed = String(line || "").trim();
  if (!trimmed) {
    return;
  }

  if (trimmed.startsWith("RD_ATTEMPT_START ")) {
    const match = /^RD_ATTEMPT_START (\d+) (\d+)$/.exec(trimmed);
    const diagnostics = state.diagnostics;
    if (!match || diagnostics?.closed) return;
    const attempt = Number(match[1]);
    const total = Number(match[2]);
    state.attemptPercent = 0;
    progress.onAttempt?.(attempt, total);
    if (!diagnostics) return;
    if (total !== diagnostics.passwords.length || attempt < 1 || attempt > total || diagnostics.seen.has(attempt)) return;
    finishPasswordAttempt(diagnostics.active, "error");
    diagnostics.seen.add(attempt);
    diagnostics.active = beginPasswordAttempt({
      ...diagnostics.context,
      archivePath: diagnostics.archivePath,
      backend: `jvm/${state.backend || "unknown"}`,
      attempt, total, password: diagnostics.passwords[attempt - 1]
    });
    return;
  }

  if (trimmed.startsWith("RD_ATTEMPT_END ")) {
    const match = /^RD_ATTEMPT_END (\d+) (success|wrong_password|crc_error|error|aborted|timeout) (\d+)$/.exec(trimmed);
    const active = state.diagnostics?.active;
    if (!match || state.diagnostics?.closed || !active || active.attempt !== Number(match[1])) return;
    finishPasswordAttempt(active, match[2] as PasswordAttemptOutcome, Number(match[3]));
    return;
  }

  if (trimmed.startsWith("RD_PROGRESS ")) {
    const match = /^RD_PROGRESS\s+(\d{1,3})%/.exec(trimmed);
    if (!match) return;
    const next = nextArchivePercent(state.attemptPercent, Number(match[1]));
    if (next !== state.attemptPercent) {
      state.attemptPercent = next;
      state.bestPercent = Math.max(state.bestPercent, next);
      progress.onPercent?.(next);
    }
    return;
  }

  if (trimmed.startsWith("RD_PASSWORD ")) {
    const encoded = trimmed.slice("RD_PASSWORD ".length).trim();
    try {
      state.usedPassword = Buffer.from(encoded, "base64").toString("utf8");
    } catch {
      state.usedPassword = "";
    }
    return;
  }

  if (trimmed.startsWith("RD_BACKEND ")) {
    state.backend = trimmed.slice("RD_BACKEND ".length).trim();
    return;
  }

  if (trimmed.startsWith("RD_ERROR ")) {
    state.reportedError = trimmed.slice("RD_ERROR ".length).trim();
  }
}

export const JVM_DAEMON_IDLE_SHUTDOWN_MS = 3 * 60 * 1000;

let daemonProcess: HostedChildProcess | null = null;
let daemonReady = false;
let daemonBusy = false;
let daemonCurrentRequest: DaemonRequest | null = null;
let daemonStdoutBuffer = "";
let daemonStderrBuffer = "";
let daemonOutput = "";
let daemonTimeoutId: NodeJS.Timeout | null = null;
let daemonIdleTimer: NodeJS.Timeout | null = null;
let daemonAbortHandler: (() => void) | null = null;
let daemonLayout: JvmExtractorLayout | null = null;

function clearDaemonIdleTimer(): void {
  if (daemonIdleTimer) {
    clearTimeout(daemonIdleTimer);
    daemonIdleTimer = null;
  }
}

function scheduleDaemonIdleShutdown(): void {
  clearDaemonIdleTimer();
  if (!daemonProcess || daemonBusy) return;
  daemonIdleTimer = setTimeout(() => {
    daemonIdleTimer = null;
    if (daemonProcess && !daemonBusy) {
      logger.info("JVM Daemon nach 3 Minuten Leerlauf beendet");
      shutdownDaemon();
    }
  }, JVM_DAEMON_IDLE_SHUTDOWN_MS);
  daemonIdleTimer.unref?.();
}

export function shutdownDaemon(): void {
  clearDaemonIdleTimer();
  if (daemonCurrentRequest) finishJvmPasswordDiagnostics(daemonCurrentRequest.parseState, "aborted");
  if (daemonProcess) {
    try { daemonProcess.stdin?.end(); } catch {  }
    try { killProcessTree(daemonProcess); } catch {  }
    daemonProcess = null;
  }
  daemonReady = false;
  daemonBusy = false;
  daemonCurrentRequest = null;
  daemonStdoutBuffer = "";
  daemonStderrBuffer = "";
  daemonOutput = "";
  if (daemonTimeoutId) { clearTimeout(daemonTimeoutId); daemonTimeoutId = null; }
  if (daemonAbortHandler) { daemonAbortHandler = null; }
  daemonLayout = null;
}

function finishDaemonRequest(result: JvmExtractResult): void {
  const req = daemonCurrentRequest;
  if (!req) return;
  finishJvmPasswordDiagnostics(req.parseState, passwordAttemptOutcome(result));
  daemonCurrentRequest = null;
  daemonBusy = false;
  daemonStdoutBuffer = "";
  daemonStderrBuffer = "";
  daemonOutput = "";
  if (daemonTimeoutId) { clearTimeout(daemonTimeoutId); daemonTimeoutId = null; }
  if (req.signal && daemonAbortHandler) {
    req.signal.removeEventListener("abort", daemonAbortHandler);
    daemonAbortHandler = null;
  }
  if (daemonProcess && daemonReady) {
    scheduleDaemonIdleShutdown();
  }
  req.resolve(result);
}

function flushDaemonParseBuffers(req: DaemonRequest | null): void {
  if (!req) {
    return;
  }
  if (daemonStdoutBuffer.trim()) {
    daemonOutput = appendJvmDiagnosticLine(daemonOutput, daemonStdoutBuffer);
    parseJvmLine(daemonStdoutBuffer, req.progress, req.parseState);
    daemonStdoutBuffer = "";
  }
  if (daemonStderrBuffer.trim()) {
    daemonOutput = appendJvmDiagnosticLine(daemonOutput, daemonStderrBuffer);
    parseJvmLine(daemonStderrBuffer, req.progress, req.parseState);
    daemonStderrBuffer = "";
  }
}

function handleDaemonLine(line: string): void {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;

  if (trimmed === "RD_DAEMON_READY") {
    daemonReady = true;
    scheduleDaemonIdleShutdown();
    logger.info("JVM Daemon bereit (persistent)");
    return;
  }

  if (trimmed.startsWith("RD_REQUEST_DONE ")) {
    const code = parseInt(trimmed.slice("RD_REQUEST_DONE ".length).trim(), 10);
    const req = daemonCurrentRequest;
    if (!req) return;
    const finalize = (): void => {
      if (daemonCurrentRequest !== req) {
        return;
      }
      flushDaemonParseBuffers(req);
      const elapsedMs = Date.now() - req.startedAt;
      logger.info(
        `JVM Daemon Request Ende: archive=${req.archiveName}, code=${code}, ms=${elapsedMs}, pwCandidates=${req.passwordCount}, ` +
        `bestPercent=${req.parseState.bestPercent}, backend=${req.parseState.backend || "unknown"}, usedPassword=${req.parseState.usedPassword ? "yes" : "no"}`
      );

      if (code === 0) {
        finishDaemonRequest({
          ok: true, missingCommand: false, missingRuntime: false,
          aborted: false, timedOut: false, errorText: "",
          usedPassword: req.parseState.usedPassword, backend: req.parseState.backend
        });
        return;
      }

      const message = cleanErrorText(req.parseState.reportedError || daemonOutput) || `Exit Code ${code}`;
      finishDaemonRequest({
        ok: false, missingCommand: false, missingRuntime: isJvmRuntimeMissingError(message),
        aborted: false, timedOut: false, errorText: message,
        usedPassword: req.parseState.usedPassword, backend: req.parseState.backend
      });
    };

    if (code !== 0 && !req.parseState.reportedError) {
      setTimeout(finalize, 40);
      return;
    }

    finalize();
    return;
  }

  if (daemonCurrentRequest) {
    parseJvmLine(trimmed, daemonCurrentRequest.progress, daemonCurrentRequest.parseState);
  }
}

async function startDaemon(layout: JvmExtractorLayout): Promise<boolean> {
  if (daemonProcess && daemonReady) return true;
  if (daemonProcess) return false;
  shutdownDaemon();

  const jvmTmpDir = path.join(os.tmpdir(), `rd-extract-daemon-${crypto.randomUUID()}`);
  await fs.promises.mkdir(jvmTmpDir, { recursive: true });

  const args = [
    "-Dfile.encoding=UTF-8",
    `-Djava.io.tmpdir=${jvmTmpDir}`,
    "-Xms128m",
    jvmMaxHeapArg(),
    "-XX:+UseG1GC",
    "-XX:MaxGCPauseMillis=50",
    "-cp",
    layout.classPath,
    JVM_EXTRACTOR_MAIN_CLASS,
    "--daemon"
  ];

  try {
    const child = spawnHosted(layout.javaCommand, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      cpuPriority: currentExtractCpuPriority
    });
    daemonProcess = child;
    daemonLayout = layout;

    child.stdout!.on("data", (chunk) => {
      if (daemonProcess !== child) return;
      const raw = String(chunk || "");
      daemonStdoutBuffer += raw;
      const lines = daemonStdoutBuffer.split(/\r?\n/);
      daemonStdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        daemonOutput = appendJvmDiagnosticLine(daemonOutput, line);
        handleDaemonLine(line);
      }
    });

    child.stderr!.on("data", (chunk) => {
      if (daemonProcess !== child) return;
      const raw = String(chunk || "");
      daemonStderrBuffer += raw;
      const lines = daemonStderrBuffer.split(/\r?\n/);
      daemonStderrBuffer = lines.pop() || "";
      for (const line of lines) {
        daemonOutput = appendJvmDiagnosticLine(daemonOutput, line);
        if (daemonCurrentRequest) {
          parseJvmLine(line, daemonCurrentRequest.progress, daemonCurrentRequest.parseState);
        }
      }
    });

    child.on("error", () => {
      if (daemonProcess !== child) return;
      if (daemonCurrentRequest) {
        finishDaemonRequest({
          ok: false, missingCommand: true, missingRuntime: true,
          aborted: false, timedOut: false, errorText: "Daemon process error",
          usedPassword: "", backend: ""
        });
      }
      shutdownDaemon();
    });

    child.on("close", () => {
      fs.rm(jvmTmpDir, { recursive: true, force: true }, () => {});
      if (daemonProcess !== child) return;
      clearDaemonIdleTimer();
      if (daemonCurrentRequest) {
        const req = daemonCurrentRequest;
        flushDaemonParseBuffers(req);
        finishDaemonRequest({
          ok: false, missingCommand: false, missingRuntime: false,
          aborted: false, timedOut: false,
          errorText: cleanErrorText(req.parseState.reportedError || daemonOutput) || "Daemon process exited unexpectedly",
          usedPassword: req.parseState.usedPassword, backend: req.parseState.backend
        });
      }
      daemonProcess = null;
      daemonReady = false;
      daemonBusy = false;
      daemonLayout = null;
    });

    logger.info(`JVM Daemon gestartet (PID ${child.pid})`);
    return true;
  } catch (error) {
    logger.warn(`JVM Daemon Start fehlgeschlagen: ${String(error)}`);
    return false;
  }
}

async function isDaemonAvailable(layout: JvmExtractorLayout): Promise<boolean> {
  if (!daemonProcess || !daemonReady) {
    await startDaemon(layout);
  }
  return Boolean(daemonProcess && daemonReady && !daemonBusy);
}

function waitForDaemonReady(maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (signal?.aborted) { resolve(false); return; }
      if (daemonProcess && daemonReady && !daemonBusy) { resolve(true); return; }
      if (!daemonProcess) { resolve(false); return; }
      if (Date.now() - start >= maxWaitMs) { resolve(false); return; }
      setTimeout(check, 50);
    };
    check();
  });
}

function sendDaemonRequest(
  archivePath: string,
  targetDir: string,
  conflictMode: ConflictMode,
  passwordCandidates: string[],
  progress: ToolProgressListener,
  signal?: AbortSignal,
  timeoutMs?: number,
  diagnosticContext?: PasswordDiagnosticContext
): Promise<JvmExtractResult> {
  return new Promise((resolve) => {
    const mode = effectiveConflictMode(conflictMode);
    const parseState = createJvmParseState(archivePath, passwordCandidates, diagnosticContext);
    const archiveName = path.basename(archivePath);

    clearDaemonIdleTimer();
    daemonBusy = true;
    daemonOutput = "";
    daemonCurrentRequest = {
      resolve,
      progress,
      signal,
      timeoutMs,
      parseState,
      archiveName,
      startedAt: Date.now(),
      passwordCount: passwordCandidates.length
    };
    logger.info(`JVM Daemon Request Start: archive=${archiveName}, pwCandidates=${passwordCandidates.length}, timeoutMs=${timeoutMs || 0}, conflict=${mode}`);

    if (timeoutMs && timeoutMs > 0) {
      daemonTimeoutId = setTimeout(() => {
        const req = daemonCurrentRequest;
        if (req) {
          finishDaemonRequest({
            ok: false, missingCommand: false, missingRuntime: false,
            aborted: false, timedOut: true,
            errorText: `Entpacken Timeout nach ${Math.ceil(timeoutMs / 1000)}s`,
            usedPassword: parseState.usedPassword, backend: parseState.backend
          });
        }
        shutdownDaemon();
      }, timeoutMs);
    }

    if (signal) {
      daemonAbortHandler = () => {
        const req = daemonCurrentRequest;
        if (req) {
          finishDaemonRequest({
            ok: false, missingCommand: false, missingRuntime: false,
            aborted: true, timedOut: false, errorText: "aborted:extract",
            usedPassword: parseState.usedPassword, backend: parseState.backend
          });
        }
        shutdownDaemon();
      };
      signal.addEventListener("abort", daemonAbortHandler, { once: true });
    }

    const jsonRequest = JSON.stringify({
      archive: archivePath,
      target: targetDir,
      conflict: mode,
      backend: "auto",
      passwords: passwordCandidates
    });

    try {
      daemonProcess!.stdin!.write(jsonRequest + "\n");
    } catch (error) {
      finishDaemonRequest({
        ok: false, missingCommand: false, missingRuntime: false,
        aborted: false, timedOut: false,
        errorText: `Daemon stdin write failed: ${String(error)}`,
        usedPassword: "", backend: ""
      });
      shutdownDaemon();
    }
  });
}

async function runJvmExtractCommand(
  layout: JvmExtractorLayout,
  archivePath: string,
  targetDir: string,
  conflictMode: ConflictMode,
  passwordCandidates: string[],
  progress: ToolProgressListener,
  signal?: AbortSignal,
  timeoutMs?: number,
  diagnosticContext?: PasswordDiagnosticContext
): Promise<JvmExtractResult> {
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false, missingCommand: false, missingRuntime: false,
      aborted: true, timedOut: false, errorText: "aborted:extract",
      usedPassword: "", backend: ""
    });
  }

  if (await isDaemonAvailable(layout)) {
    changeRunningToolCpuPriority(daemonProcess?.pid, currentExtractCpuPriority);
    logger.info(`JVM Daemon: Sofort verfügbar, sende Request für ${path.basename(archivePath)} (pwCandidates=${passwordCandidates.length})`);
    return sendDaemonRequest(archivePath, targetDir, conflictMode, passwordCandidates, progress, signal, timeoutMs, diagnosticContext);
  }

  if (daemonProcess) {
    const reason = !daemonReady ? "booting" : "busy";
    const waitStartedAt = Date.now();
    logger.info(`JVM Daemon: Warte auf ${reason} Daemon für ${path.basename(archivePath)}...`);
    const ready = await waitForDaemonReady(15_000, signal);
    const waitedMs = Date.now() - waitStartedAt;
    if (ready) {
      changeRunningToolCpuPriority(daemonProcess?.pid, currentExtractCpuPriority);
      logger.info(`JVM Daemon: Bereit nach ${waitedMs}ms - sende Request für ${path.basename(archivePath)}`);
      return sendDaemonRequest(archivePath, targetDir, conflictMode, passwordCandidates, progress, signal, timeoutMs, diagnosticContext);
    }
    logger.warn(`JVM Daemon: Timeout nach ${waitedMs}ms beim Warten - Fallback auf neuen Prozess für ${path.basename(archivePath)}`);
  }

  logger.info(`JVM Spawn: Neuer Prozess für ${path.basename(archivePath)}`);

  const mode = effectiveConflictMode(conflictMode);
  const jvmTmpDir = path.join(os.tmpdir(), `rd-extract-${crypto.randomUUID()}`);
  await fs.promises.mkdir(jvmTmpDir, { recursive: true });
  const args = [
    "-Dfile.encoding=UTF-8",
    `-Djava.io.tmpdir=${jvmTmpDir}`,
    "-Xms128m",
    jvmMaxHeapArg(),
    "-XX:+UseG1GC",
    "-XX:MaxGCPauseMillis=50",
    "-cp",
    layout.classPath,
    JVM_EXTRACTOR_MAIN_CLASS,
    "--archive",
    archivePath,
    "--target",
    targetDir,
    "--conflict",
    mode,
    "--backend",
    "auto"
  ];
  for (const password of passwordCandidates) {
    args.push("--password", password);
  }

  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let timeoutId: NodeJS.Timeout | null = null;
    let timedOutByWatchdog = false;
    let abortedBySignal = false;
    let onAbort: (() => void) | null = null;
    const parseState = createJvmParseState(archivePath, passwordCandidates, diagnosticContext);
    let stdoutBuffer = "";
    let stderrBuffer = "";

    const child = spawnHosted(layout.javaCommand, args, { windowsHide: true, cpuPriority: currentExtractCpuPriority });

    const flushLines = (rawChunk: string, fromStdErr = false): void => {
      if (!rawChunk) {
        return;
      }
      const nextBuffer = `${fromStdErr ? stderrBuffer : stdoutBuffer}${rawChunk}`;
      const lines = nextBuffer.split(/\r?\n/);
      const keep = lines.pop() || "";
      for (const line of lines) {
        output = appendJvmDiagnosticLine(output, line);
        parseJvmLine(line, progress, parseState);
      }
      if (fromStdErr) {
        stderrBuffer = keep;
      } else {
        stdoutBuffer = keep;
      }
    };

    const cleanupTmpDir = (): void => {
      fs.rm(jvmTmpDir, { recursive: true, force: true }, () => {});
    };

    const finish = (result: JvmExtractResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      finishJvmPasswordDiagnostics(parseState, passwordAttemptOutcome(result));
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      cleanupTmpDir();
      resolve(result);
    };

    if (timeoutMs && timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timedOutByWatchdog = true;
        killProcessTree(child);
        finish({
          ok: false, missingCommand: false, missingRuntime: false,
          aborted: false, timedOut: true,
          errorText: `Entpacken Timeout nach ${Math.ceil(timeoutMs / 1000)}s`,
          usedPassword: parseState.usedPassword, backend: parseState.backend
        });
      }, timeoutMs);
    }

    onAbort = signal
      ? (): void => {
        abortedBySignal = true;
        killProcessTree(child);
        finish({
          ok: false, missingCommand: false, missingRuntime: false,
          aborted: true, timedOut: false, errorText: "aborted:extract",
          usedPassword: parseState.usedPassword, backend: parseState.backend
        });
      }
      : null;

    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk) => {
      flushLines(String(chunk || ""), false);
    });
    child.stderr.on("data", (chunk) => {
      flushLines(String(chunk || ""), true);
    });

    child.on("error", (error) => {
      const text = cleanErrorText(String(error));
      finish({
        ok: false, missingCommand: text.toLowerCase().includes("enoent"),
        missingRuntime: true, aborted: false, timedOut: false,
        errorText: text, usedPassword: parseState.usedPassword, backend: parseState.backend
      });
    });

    child.on("close", (code) => {
      output = appendJvmDiagnosticLine(output, stdoutBuffer);
      output = appendJvmDiagnosticLine(output, stderrBuffer);
      parseJvmLine(stdoutBuffer, progress, parseState);
      parseJvmLine(stderrBuffer, progress, parseState);

      if (abortedBySignal) {
        finish({
          ok: false, missingCommand: false, missingRuntime: false,
          aborted: true, timedOut: false, errorText: "aborted:extract",
          usedPassword: parseState.usedPassword, backend: parseState.backend
        });
        return;
      }
      if (timedOutByWatchdog) {
        finish({
          ok: false, missingCommand: false, missingRuntime: false,
          aborted: false, timedOut: true,
          errorText: `Entpacken Timeout nach ${Math.ceil((timeoutMs || 0) / 1000)}s`,
          usedPassword: parseState.usedPassword, backend: parseState.backend
        });
        return;
      }

      const message = cleanErrorText(parseState.reportedError || output) || `Exit Code ${String(code ?? "?")}`;
      if (code === 0) {
        finish({
          ok: true, missingCommand: false, missingRuntime: false,
          aborted: false, timedOut: false, errorText: "",
          usedPassword: parseState.usedPassword, backend: parseState.backend
        });
        return;
      }

      finish({
        ok: false, missingCommand: false,
        missingRuntime: isJvmRuntimeMissingError(message),
        aborted: false, timedOut: false, errorText: message,
        usedPassword: parseState.usedPassword, backend: parseState.backend
      });
    });
  });
}

export function buildExternalExtractArgs(
  command: string,
  archivePath: string,
  targetDir: string,
  conflictMode: ConflictMode,
  password = "",
  usePerformanceFlags = true,
  hybridMode = false,
  flatMode = false,
  useProgressSwitch = sevenZipSupportsProgressSwitch
): string[] {
  const mode = effectiveConflictMode(conflictMode);
  if (isRarNativeCommand(command)) {
    const extractCmd = flatMode ? "e" : "x";
    const overwrite = mode === "overwrite" ? "-o+" : mode === "rename" ? "-or" : "-o-";
    const pass = password ? `-p${password}` : "-p-";
    const perfArgs = usePerformanceFlags && shouldUseExtractorPerformanceFlags()
      ? ["-idc", "-c-", extractorThreadSwitch(hybridMode, currentExtractCpuPriority)]
      : [];
    return [extractCmd, overwrite, pass, "-y", ...perfArgs, archivePath, `${targetDir}${path.sep}`];
  }

  const extractCmd = flatMode ? "e" : "x";
  const overwrite = mode === "overwrite" ? "-aoa" : mode === "rename" ? "-aou" : "-aos";
  const pass = password ? `-p${password}` : "-p";
  const progressArgs = useProgressSwitch && is7zCommand(command) ? ["-bso0", "-bsp1"] : [];
  return [extractCmd, "-y", overwrite, pass, ...progressArgs, archivePath, `-o${targetDir}`];
}

async function runExternalExtractInner(
  command: string,
  archivePath: string,
  target: ExtractTargetPath,
  conflictMode: ConflictMode,
  passwordCandidates: string[],
  progress: ToolProgressListener,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  hybridMode = false,
  forceFlatMode = false,
  flatModeResult?: { needed: boolean },
  onLog?: ExtractOptions["onLog"],
  prepareTarget?: () => Promise<void>,
  diagnosticContext?: PasswordDiagnosticContext,
  checkDamage?: () => Promise<Error | undefined>
): Promise<string> {
  const passwords = passwordCandidates;
  let lastError = "";
  let crcError = "";
  let missingPartsError = "";
  const rememberError = (text: string): void => {
    const category = classifyExtractionError(text);
    if (category === "missing_parts") {
      missingPartsError = text;
      lastError = text;
      return;
    }
    if (missingPartsError) {
      lastError = missingPartsError;
      return;
    }
    if (CRC_FAILURE_RE.test(text)) crcError = text;
    lastError = category === "wrong_password" && crcError ? crcError : text;
  };
  let unencryptedRarCheck: Promise<boolean> | undefined;
  const isProvablyUnencryptedRar = (): Promise<boolean> => unencryptedRarCheck ??= isUnencryptedRarArchive(archivePath, signal);
  const isUnencryptedCrcAttempt = async (errorText: string, category: ExtractErrorCategory): Promise<boolean> => {
    if (category !== "crc_error" || ENCRYPTED_OR_PASSWORD_ERROR_RE.test(errorText)) {
      return false;
    }
    return isProvablyUnencryptedRar();
  };
  const extractorName = path.basename(command).replace(/\.exe$/i, "") || command;
  const attemptDetails = (password: string, attempt: number, total: number, mode = ""): PasswordAttemptDetails => ({
    ...diagnosticContext, archivePath, backend: `legacy/${extractorName}${mode}`, password, attempt, total
  });

  const emptyPasswordCount = passwords.filter((candidate) => candidate === "").length;
  onLog?.("INFO", `Legacy-Extractor Start: archive=${path.basename(archivePath)}, extractor=${extractorName}, passwordCount=${passwords.length}, forceFlatMode=${forceFlatMode}, targetDir=${target.dir}`);
  logger.info(`Legacy-Extractor (${extractorName}): ${path.basename(archivePath)}, passwordCount=${passwords.length}, redacted=true, emptyCandidates=${emptyPasswordCount}${forceFlatMode ? " (flat-mode cached)" : ""}`);

  const isSevenZip = extractorCommandKind(command) === "seven_zip";
  let bestPercent = 0;
  let passwordAttempt = 0;
  let attemptPercent = 0;
  const reportAttemptProgress = (percent: number): void => {
    if (isSevenZip) {
      progress.onPercent?.(Math.min(SEVEN_ZIP_MAX_RUNNING_PERCENT, percent));
      return;
    }
    const next = nextArchivePercent(attemptPercent, percent);
    if (next !== attemptPercent) {
      attemptPercent = next;
      bestPercent = Math.max(bestPercent, next);
      progress.onPercent?.(next);
    }
  };
  let usePerformanceFlags = externalExtractorSupportsPerfFlags && shouldUseExtractorPerformanceFlags();
  let useProgressSwitch = isSevenZip && sevenZipSupportsProgressSwitch;
  const runAttempt = async (password: string, total: number, flat: boolean): Promise<ExtractSpawnResult> => {
    const mode = flat ? "/flat" : "";
    const run = async (backendMode: string): Promise<ExtractSpawnResult> => {
      attemptPercent = 0;
      progress.onAttempt?.(passwordAttempt, total);
      const args = buildExternalExtractArgs(command, archivePath, target.dir, conflictMode, password, usePerformanceFlags, hybridMode, flat, useProgressSwitch);
      await prepareTarget?.();
      return runExtractCommand(command, args, reportAttemptProgress, signal, timeoutMs, attemptDetails(password, passwordAttempt, total, backendMode));
    };
    let result = await run(mode);
    if (!result.ok && useProgressSwitch && isSevenZipCommandLineError(result)) {
      useProgressSwitch = false;
      onLog?.("WARN", `Entpacker ohne Fortschrittsausgabe fortgesetzt: ${path.basename(archivePath)}`);
      logger.warn(`Entpacker ohne Fortschrittsausgabe fortgesetzt: ${path.basename(archivePath)}`);
      result = await run(`${mode}/compat`);
      if (!isSevenZipCommandLineError(result)) sevenZipSupportsProgressSwitch = false;
    }
    if (!result.ok && usePerformanceFlags && isRarNativeCommand(command) && isUnsupportedExtractorSwitchError(result.errorText)) {
      usePerformanceFlags = false;
      externalExtractorSupportsPerfFlags = false;
      onLog?.("WARN", `Entpacker ohne Performance-Flags fortgesetzt: ${path.basename(archivePath)}`);
      logger.warn(`Entpacker ohne Performance-Flags fortgesetzt: ${path.basename(archivePath)}`);
      result = await run(`${mode}/compat`);
    }
    return result;
  };
  const summarizeResultError = (errorText: string): string => cleanErrorText(errorText);
  let createErrorText = "";
  let createErrorPassword = "";
  let highProgressCorruptDetected = false;

  if (forceFlatMode) {
    logger.info(`Flat-Modus direkt (gespeichert vom vorherigen Archiv): ${path.basename(archivePath)}`);
    onLog?.("INFO", `Flat-Modus direkt (gespeichert vom vorherigen Archiv): ${path.basename(archivePath)}`);
    for (const password of passwords) {
      if (signal?.aborted) throw new Error("aborted:extract");
      passwordAttempt += 1;
      onLog?.("INFO", `Flach-Extraktion Versuch ${passwordAttempt}/${passwords.length}: archive=${path.basename(archivePath)}, password=<redacted>`);
      logger.info(`Flach-Extraktion Versuch ${passwordAttempt}/${passwords.length} für ${path.basename(archivePath)} (password=<redacted>)`);
      const result = await runAttempt(password, passwords.length, true);
      logger.info(`Flach-Extraktion Versuch ${passwordAttempt}/${passwords.length}: ok=${result.ok}, bestPercent=${bestPercent}`);
      onLog?.("INFO", `Flach-Extraktion Ergebnis ${passwordAttempt}/${passwords.length}: archive=${path.basename(archivePath)}, ok=${result.ok}, timedOut=${result.timedOut}, missingCommand=${result.missingCommand}, bestPercent=${bestPercent}`);
      if (result.ok) { if (flatModeResult) flatModeResult.needed = true; return password; }
      if (result.aborted) throw new Error("aborted:extract");
      if (result.timedOut || result.missingCommand) {
        rememberError(result.errorText);
        break;
      }
      const attemptCategory = classifyExtractionError(result.errorText);
      const unencryptedCrcFailure = await isUnencryptedCrcAttempt(result.errorText, attemptCategory);
      const highProgressCorrupt = passwordAttempt === passwords.length && isHighProgressCorruptFailure(attemptPercent, result.errorText, attemptCategory);
      if ((passwordAttempt === passwords.length || unencryptedCrcFailure) && ["crc_error", "wrong_password"].includes(attemptCategory)) {
        const damage = await checkDamage?.();
        if (damage) throw damage;
      }
      rememberError(result.errorText);
      if (attemptCategory === "missing_parts") {
        if (passwordAttempt < passwords.length) {
          logger.info(`Fehlende Archivteile erkannt: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
          onLog?.("INFO", `Fehlende Archivteile erkannt: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
        }
        break;
      }
      if (highProgressCorrupt) {
        highProgressCorruptDetected = true;
        break;
      }
      if (unencryptedCrcFailure) {
        if (passwordAttempt < passwords.length) {
          logger.info(`Unverschlüsseltes RAR mit CRC-Fehler: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
          onLog?.("INFO", `Unverschlüsseltes RAR mit CRC-Fehler: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
        }
        break;
      }
    }
    throw withExtractionErrorHints(new Error(lastError || "Entpacken fehlgeschlagen (flat-mode)"), {
      highProgressCorrupt: highProgressCorruptDetected,
      legacyBestPercent: bestPercent,
      legacyExtractor: extractorName
    });
  }

  for (const password of passwords) {
    if (signal?.aborted) {
      throw new Error("aborted:extract");
    }
    passwordAttempt += 1;
    const attemptStartedAt = Date.now();
    onLog?.("INFO", `Legacy-Passwort-Versuch ${passwordAttempt}/${passwords.length}: archive=${path.basename(archivePath)}, password=<redacted>`);
    logger.info(`Legacy-Passwort-Versuch ${passwordAttempt}/${passwords.length} für ${path.basename(archivePath)} (password=<redacted>)`);
    const result = await runAttempt(password, passwords.length, false);

      logger.info(
        `Legacy-Passwort-Versuch Ergebnis: archive=${path.basename(archivePath)}, attempt=${passwordAttempt}/${passwords.length}, ` +
        `ms=${Date.now() - attemptStartedAt}, ok=${result.ok}, timedOut=${result.timedOut}, missingCommand=${result.missingCommand}, bestPercent=${bestPercent}`
      );
      onLog?.("INFO", `Legacy-Passwort-Versuch Ergebnis: archive=${path.basename(archivePath)}, attempt=${passwordAttempt}/${passwords.length}, ms=${Date.now() - attemptStartedAt}, ok=${result.ok}, timedOut=${result.timedOut}, missingCommand=${result.missingCommand}, bestPercent=${bestPercent}`);
      if (!result.ok) {
        const errorSummary = summarizeResultError(result.errorText);
        if (errorSummary) {
          logger.info(`Legacy-Passwort-Versuch Fehlertext: archive=${path.basename(archivePath)}, attempt=${passwordAttempt}/${passwords.length}, extractor=${extractorName}, error=${errorSummary}`);
          onLog?.("INFO", `Legacy-Passwort-Versuch Fehlertext: archive=${path.basename(archivePath)}, attempt=${passwordAttempt}/${passwords.length}, extractor=${extractorName}, error=${errorSummary}`);
        }
      }

    if (result.ok) {
      return password;
    }

    if (result.aborted) {
      throw new Error("aborted:extract");
    }

    if (result.timedOut) {
      rememberError(result.errorText);
      break;
    }

    if (result.missingCommand) {
      resolvedExtractorCommand = null;
      workingExtractorCommands.clear();
      resolveFailureReason = NO_EXTRACTOR_MESSAGE;
      resolveFailureAt = Date.now();
      throw withExtractionErrorHints(new Error(NO_EXTRACTOR_MESSAGE), { legacyBestPercent: bestPercent, legacyExtractor: extractorName });
    }

    const attemptCategory = classifyExtractionError(result.errorText);
    const unencryptedCrcFailure = await isUnencryptedCrcAttempt(result.errorText, attemptCategory);
    const highProgressCorrupt = passwordAttempt === passwords.length && isHighProgressCorruptFailure(attemptPercent, result.errorText, attemptCategory);

    if ((passwordAttempt === passwords.length || unencryptedCrcFailure) && ["crc_error", "wrong_password"].includes(attemptCategory)) {
      const damage = await checkDamage?.();
      if (damage) throw damage;
    }

    if (!createErrorText && PATH_CREATE_ERROR_RE.test(result.errorText)) {
      createErrorText = result.errorText;
      createErrorPassword = password;
      logger.warn(`Entpack-Pfadfehler gemerkt: archive=${path.basename(archivePath)}, attempt=${passwordAttempt}/${passwords.length}, extractor=${extractorName}, password=<redacted>`);
      onLog?.("WARN", `Entpack-Pfadfehler gemerkt: archive=${path.basename(archivePath)}, attempt=${passwordAttempt}/${passwords.length}, extractor=${extractorName}, password=<redacted>`);
    }

    rememberError(result.errorText);

    if (attemptCategory === "missing_parts") {
      if (passwordAttempt < passwords.length) {
        logger.info(`Fehlende Archivteile erkannt: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
        onLog?.("INFO", `Fehlende Archivteile erkannt: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
      }
      break;
    }

    if (highProgressCorrupt) {
      highProgressCorruptDetected = true;
      break;
    }

    if (createErrorText && !ENCRYPTED_OR_PASSWORD_ERROR_RE.test(result.errorText) && attemptCategory !== "wrong_password") {
      if (passwordAttempt < passwords.length) {
        logger.info(`Entpack-Pfadfehler erkannt: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
        onLog?.("INFO", `Entpack-Pfadfehler erkannt: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
      }
      break;
    }

    if (unencryptedCrcFailure) {
      if (passwordAttempt < passwords.length) {
        logger.info(`Unverschlüsseltes RAR mit CRC-Fehler: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
        onLog?.("INFO", `Unverschlüsseltes RAR mit CRC-Fehler: weitere Passwortversuche übersprungen (${passwordAttempt}/${passwords.length}): ${path.basename(archivePath)}`);
      }
      break;
    }
  }

  const pathCreateError = missingPartsError || highProgressCorruptDetected ? "" : (createErrorText || (PATH_CREATE_ERROR_RE.test(lastError) ? lastError : ""));
  if (pathCreateError) {
    const flatPasswords = createErrorPassword
      ? prioritizePassword(passwords, createErrorPassword)
      : passwords;
    if (await target.shorten()) {
      logger.warn(`Entpack-Pfadfehler: Wiederholung mit verkürztem Zielpfad: ${path.basename(archivePath)}`);
      onLog?.("WARN", `Entpack-Pfadfehler: Wiederholung mit verkürztem Zielpfad: ${path.basename(archivePath)}`);
      return runExternalExtractInner(
        command, archivePath, target, conflictMode, flatPasswords, progress, signal, timeoutMs, hybridMode,
        false, flatModeResult, onLog, prepareTarget, diagnosticContext, checkDamage
      );
    }
    logger.warn(`Entpack-Pfadfehler: Wiederholung mit flachem Modus: ${path.basename(archivePath)}`);
    onLog?.("WARN", `Entpack-Pfadfehler: Wiederholung mit flachem Modus: ${path.basename(archivePath)}`);
    bestPercent = 0;
    passwordAttempt = 0;
    lastError = pathCreateError;
    for (const password of flatPasswords) {
      if (signal?.aborted) throw new Error("aborted:extract");
      passwordAttempt += 1;
      logger.info(`Flach-Extraktion Versuch ${passwordAttempt}/${passwords.length} für ${path.basename(archivePath)} (password=<redacted>)`);
      onLog?.("INFO", `Flach-Extraktion Versuch ${passwordAttempt}/${flatPasswords.length}: archive=${path.basename(archivePath)}, password=<redacted>`);
      const result = await runAttempt(password, flatPasswords.length, true);
      logger.info(`Flach-Extraktion Versuch ${passwordAttempt}/${passwords.length}: ok=${result.ok}, bestPercent=${bestPercent}`);
      onLog?.("INFO", `Flach-Extraktion Ergebnis ${passwordAttempt}/${flatPasswords.length}: archive=${path.basename(archivePath)}, ok=${result.ok}, timedOut=${result.timedOut}, missingCommand=${result.missingCommand}, bestPercent=${bestPercent}`);
      if (result.ok) { if (flatModeResult) flatModeResult.needed = true; return password; }
      if (result.aborted) throw new Error("aborted:extract");
      if (result.timedOut || result.missingCommand) {
        rememberError(result.errorText);
        break;
      }
      const attemptCategory = classifyExtractionError(result.errorText);
      const unencryptedCrcFailure = await isUnencryptedCrcAttempt(result.errorText, attemptCategory);
      const highProgressCorrupt = passwordAttempt === flatPasswords.length && isHighProgressCorruptFailure(attemptPercent, result.errorText, attemptCategory);
      if ((passwordAttempt === flatPasswords.length || unencryptedCrcFailure) && ["crc_error", "wrong_password"].includes(attemptCategory)) {
        const damage = await checkDamage?.();
        if (damage) throw damage;
      }
      rememberError(result.errorText);
      if (highProgressCorrupt) {
        highProgressCorruptDetected = true;
        break;
      }
      if (attemptCategory === "missing_parts" || unencryptedCrcFailure) break;
    }
  }

  throw withExtractionErrorHints(new Error(lastError || "Entpacken fehlgeschlagen"), {
    highProgressCorrupt: highProgressCorruptDetected,
    legacyBestPercent: bestPercent,
    legacyExtractor: extractorName
  });
}

function isRepairableError(error: unknown): error is Error {
  const category = classifyExtractionError(error);
  return error instanceof Error && (category === "crc_error" || category === "wrong_password");
}

function provesDamagedCopy(error: unknown): boolean {
  const category = classifyExtractionError(error);
  return category !== "disk_full" && category !== "no_extractor" && !isSystemError(error) && !PATH_CREATE_ERROR_RE.test(String(error));
}

async function findRarRepairCommand(archivePath: string): Promise<string | undefined> {
  for (const candidate of nativeExtractorCandidates(archivePath)) {
    if (/^rar(?:\.exe)?$/i.test(path.basename(candidate)) && isAbsoluteCommand(candidate) && await fileExistsAsync(candidate)) return candidate;
  }
  return undefined;
}

async function runExternalExtract(
  archivePath: string,
  targetDir: string,
  conflictMode: ConflictMode,
  passwordCandidates: string[],
  progress: ArchiveProgressListener,
  signal?: AbortSignal,
  hybridMode = false,
  forceFlatMode = false,
  flatModeResult?: { needed: boolean },
  onLog?: ExtractOptions["onLog"],
  prepareTarget?: () => Promise<void>,
  diagnosticContext?: PasswordDiagnosticContext
): Promise<string> {
  const timeoutMs = await computeExtractTimeoutMs(archivePath);
  const configuredBackendMode = extractorBackendMode();
  const backendMode = extractorBackendModeForArchive(archivePath);
  const archiveName = path.basename(archivePath);
  const totalStartedAt = Date.now();
  let jvmFailureReason = "";
  let jvmCodecError = false;
  let fallbackFromJvm = false;
  let damageCheck: Promise<Error | undefined> | undefined;
  const checkDamage = (): Promise<Error | undefined> => damageCheck ??= (async () => {
    if (!isRarArchivePath(archivePath)) return;
    progress.onActivity("integrity");
    const volumes = (await collectArchiveCleanupTargetsAsync(archivePath)).filter(file => /\.(rar|r\d{2,3})$/i.test(file));
    const intactVolumes: string[] = [];
    let damageMessage = "";
    for (const volume of volumes.reverse()) {
      try {
        const result = await checkRarVolumeCrc(volume, signal);
        if (result?.damaged) {
          const message = `Volume-CRC beschädigt: ${result.fileName} (erwartet ${result.expected}, gelesen ${result.actual})`;
          onLog?.("WARN", message);
          damageMessage ||= message;
        } else if (result) {
          intactVolumes.push(result.fileName);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }
    if (damageMessage) {
      return Object.assign(new ExtractionError(damageMessage, "crc_error"), { confirmedArchiveDamage: true, suggestRedownload: true, intactVolumes });
    }
  })();
  logger.info(`Extract-Backend Start: archive=${archiveName}, mode=${backendMode}, configuredMode=${configuredBackendMode}, pwCandidates=${passwordCandidates.length}, timeoutMs=${timeoutMs}, hybrid=${hybridMode}`);
  onLog?.("INFO", `Extract-Backend Start: archive=${archiveName}, mode=${backendMode}, configuredMode=${configuredBackendMode}, pwCandidates=${passwordCandidates.length}, timeoutMs=${timeoutMs}, hybrid=${hybridMode}`);

  await fs.promises.mkdir(targetDir, { recursive: true });

  let target: ExtractTargetPath | null = null;

  try {
    if (backendMode !== "legacy") {
      progress.onActivity("opening");
      const layout = await resolveJvmExtractorLayout();
      if (!layout) {
        jvmFailureReason = NO_JVM_EXTRACTOR_MESSAGE;
        if (backendMode === "jvm") {
          throw new Error(NO_JVM_EXTRACTOR_MESSAGE);
        }
        logger.warn(`JVM-Extractor nicht verfügbar, nutze Legacy-Extractor: ${path.basename(archivePath)}`);
      } else {
        const emptyCount = passwordCandidates.filter((candidate) => candidate === "").length;
        logger.info(`JVM-Extractor aktiv (${layout.rootDir}): ${archiveName}, passwordCount=${passwordCandidates.length}, redacted=true, emptyCandidates=${emptyCount}`);
        const jvmStartedAt = Date.now();
        onLog?.("INFO", `JVM-Extractor vorbereitet: archive=${archiveName}, passwordCandidates=${passwordCandidates.length}, layout=${layout.rootDir}`);
        await prepareTarget?.();
        const jvmResult = await runJvmExtractCommand(
          layout, archivePath, targetDir, conflictMode, passwordCandidates,
          progress, signal, timeoutMs, diagnosticContext
        );
        const jvmMs = Date.now() - jvmStartedAt;
        onLog?.("INFO", `JVM-Extractor Ergebnis: archive=${archiveName}, ok=${jvmResult.ok}, ms=${jvmMs}, timedOut=${jvmResult.timedOut}, aborted=${jvmResult.aborted}, backend=${jvmResult.backend || "unknown"}, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);
        logger.info(`JVM-Extractor Ergebnis: archive=${archiveName}, ok=${jvmResult.ok}, ms=${jvmMs}, timedOut=${jvmResult.timedOut}, aborted=${jvmResult.aborted}, backend=${jvmResult.backend || "unknown"}, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);

        if (jvmResult.ok) {
          logger.info(`Entpackt via ${jvmResult.backend || "jvm"}: ${archiveName}`);
          logger.info(`Extract-Backend Ende: archive=${archiveName}, backend=${jvmResult.backend || "jvm"}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, fallbackFromJvm=false, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);
          return jvmResult.usedPassword;
        }
        if (jvmResult.aborted) {
          throw new Error("aborted:extract");
        }
        if (jvmResult.timedOut) {
          throw new Error(jvmResult.errorText || `Entpacken Timeout nach ${Math.ceil(timeoutMs / 1000)}s`);
        }

        jvmFailureReason = jvmResult.errorText || "JVM-Extractor fehlgeschlagen";
        fallbackFromJvm = true;
        const jvmFailureLower = jvmFailureReason.toLowerCase();
        const isUnsupportedMethod = jvmFailureReason.includes("UNSUPPORTEDMETHOD");
        const isCodecError = jvmFailureLower.includes("registered codecs")
          || jvmFailureLower.includes("can not open")
          || jvmFailureLower.includes("cannot open archive");
        jvmCodecError = isCodecError;
        const isWrongPassword = jvmFailureReason.includes("WRONG_PASSWORD")
          || jvmFailureLower.includes("wrong password")
          || jvmFailureLower.includes("falsches archiv-passwort")
          || jvmFailureLower.includes("falsches passwort")
          || jvmFailureLower.includes("incorrect password")
          || classifyExtractionError(jvmFailureReason) === "wrong_password";
        const shouldFallbackToLegacy = isUnsupportedMethod || isCodecError || isWrongPassword;
        onLog?.("WARN", `JVM-Extractor Fallback-Analyse: archive=${archiveName}, unsupportedMethod=${isUnsupportedMethod}, codecError=${isCodecError}, wrongPassword=${isWrongPassword}, backendMode=${backendMode}`);
        if (backendMode === "jvm" && !shouldFallbackToLegacy) {
          throw new Error(jvmFailureReason);
        }
        if (isUnsupportedMethod) {
          logger.warn(`JVM-Extractor: Komprimierungsmethode nicht unterstützt, fallback auf Legacy: ${path.basename(archivePath)}`);
        } else if (isCodecError) {
          logger.warn(`JVM-Extractor: Archiv-Format nicht erkannt, fallback auf Legacy: ${path.basename(archivePath)}`);
        } else if (isWrongPassword) {
          logger.warn(`JVM-Extractor: Kein Passwort hat funktioniert, fallback auf Legacy: ${path.basename(archivePath)}`);
        } else {
          logger.warn(`JVM-Extractor Fehler, fallback auf Legacy: ${jvmFailureReason}`);
        }
      }
    }

    const extractTarget = target = await openExtractTargetPath(targetDir);
    if (extractTarget.dir !== targetDir) {
      onLog?.("INFO", `Legacy-Zielpfad verkürzt via subst: archive=${archiveName}, originalTargetDir=${targetDir}, effectiveTargetDir=${extractTarget.dir}`);
    }

    const command = await resolveExtractorCommand(archivePath);
    const legacyStartedAt = Date.now();
    let password: string;
    let usedCommand = command;
    try {
      try {
        password = await runExternalExtractInner(
          command, archivePath, extractTarget, conflictMode, passwordCandidates,
          progress, signal, timeoutMs, hybridMode,
          forceFlatMode, flatModeResult, onLog, prepareTarget, diagnosticContext, checkDamage
        );
      } catch (primaryError) {
        if ((primaryError as ExtractionErrorWithHints).confirmedArchiveDamage) throw primaryError;
        const primaryHints = primaryError as ExtractionErrorWithHints;
        const isRar = /\.rar$/i.test(archiveName) || /\.r\d{2,3}$/i.test(archiveName);
        const errText = String((primaryError as Error)?.message || primaryError || "");
        const primaryCategory = classifyExtractionError(errText);
        const primaryBestPercent = Number.isFinite(primaryHints.legacyBestPercent) ? Number(primaryHints.legacyBestPercent || 0) : 0;
        if (primaryHints.highProgressCorrupt || isHighProgressCorruptFailure(primaryBestPercent, errText, primaryCategory)) {
          const damage = await checkDamage();
          if (damage) throw damage;
          logger.info(`Legacy-Alternativ-Entpacker übersprungen (CRC-/Datenbeschädigung bei ${primaryBestPercent}%): ${archiveName}`);
          onLog?.("INFO", `Legacy-Alternativ-Entpacker übersprungen (CRC-/Datenbeschädigung bei ${primaryBestPercent}%): ${archiveName}`);
          throw primaryError;
        }
        const isPasswordOrCorrupt = primaryCategory !== "missing_parts" && /wrong.password|checksum error|corrupt/i.test(errText);
        if (isRar && isPasswordOrCorrupt && !signal?.aborted) {
          const alt = await findAlternativeExtractor(command, archivePath);
          if (alt) {
            progress.onActivity("checking");
            const altName = path.basename(alt).replace(/\.exe$/i, "");
            onLog?.("INFO", `Legacy-Fallback: primary=${path.basename(command)}, alternative=${altName}, archive=${archiveName}`);
            logger.info(`Legacy-Fallback: ${path.basename(command)} fehlgeschlagen bei RAR, versuche ${altName}: ${archiveName}`);
            usedCommand = alt;
            password = await runExternalExtractInner(
              alt, archivePath, extractTarget, conflictMode, passwordCandidates,
              progress, signal, timeoutMs, hybridMode,
              forceFlatMode, flatModeResult, onLog, prepareTarget, diagnosticContext, checkDamage
            );
          } else {
            throw primaryError;
          }
        } else {
          throw primaryError;
        }
      }
    } catch (legacyError) {
      if ((legacyError as ExtractionErrorWithHints).confirmedArchiveDamage) throw legacyError;
      const initialLegacyText = String((legacyError as Error)?.message || legacyError || "");
      const initialLegacyCategory = classifyExtractionError(initialLegacyText);
      const initialLegacyHints = legacyError as ExtractionErrorWithHints;
      const initialLegacyBestPercent = Number.isFinite(initialLegacyHints.legacyBestPercent)
        ? Number(initialLegacyHints.legacyBestPercent || 0)
        : 0;
      const isCrcOrWrongPw = initialLegacyCategory === "crc_error" || initialLegacyCategory === "wrong_password";
      const isHighProgressLegacyCorrupt = initialLegacyHints.highProgressCorrupt === true
        || isHighProgressCorruptFailure(initialLegacyBestPercent, initialLegacyText, initialLegacyCategory);
      const alreadyTriedAlternativeExtractor = usedCommand !== command;
      let finalLegacyError: Error;

      if (isHighProgressLegacyCorrupt && !signal?.aborted) {
        const damage = await checkDamage();
        if (damage) throw damage;
        logger.info(`Legacy-Retry übersprungen (CRC-/Datenbeschädigung bei ${initialLegacyBestPercent}%): ${archiveName}`);
        onLog?.("INFO", `Legacy-Retry übersprungen (CRC-/Datenbeschädigung bei ${initialLegacyBestPercent}%): ${archiveName}`);
        finalLegacyError = withExtractionErrorHints(legacyError, {
          highProgressCorrupt: true,
          suggestRedownload: true,
          jvmFailureReason: jvmFailureReason || undefined
        });
      } else if (isCrcOrWrongPw && !alreadyTriedAlternativeExtractor && !signal?.aborted) {
        progress.onActivity("retrying");
        const retryDelayMs = 2500;
        logger.warn(
          `Legacy-Extraktion fehlgeschlagen (${initialLegacyCategory}), Retry nach ${retryDelayMs}ms Delay: ${archiveName}`
        );
        onLog?.("WARN", `Legacy-Extraktion fehlgeschlagen (${initialLegacyCategory}), Retry nach ${retryDelayMs}ms Delay: ${archiveName}`);
        await extractRetryDelay(retryDelayMs);
        if (!signal?.aborted) {
          try {
            const retryCmd = usedCommand;
            const retryPassword = await runExternalExtractInner(
              retryCmd,
              archivePath,
              extractTarget,
              conflictMode,
              passwordCandidates,
              progress,
              signal,
              timeoutMs,
              hybridMode,
              forceFlatMode,
              flatModeResult,
              onLog,
              prepareTarget,
              diagnosticContext,
              checkDamage
            );
            logger.info(`Legacy-Retry erfolgreich: ${archiveName}`);
            onLog?.("INFO", `Legacy-Retry erfolgreich: ${archiveName}`);
            password = retryPassword;
            usedCommand = retryCmd;
            const retryExtractorName = path.basename(retryCmd).replace(/\.exe$/i, "");
            const retryLegacyMs = Date.now() - legacyStartedAt;
            if (jvmFailureReason) {
              logger.info(`Entpackt via legacy/${retryExtractorName} (nach JVM-Fehler): ${archiveName}`);
            } else {
              logger.info(`Entpackt via legacy/${retryExtractorName} (nach Legacy-Retry): ${archiveName}`);
            }
            logger.info(`Extract-Backend Ende: archive=${archiveName}, backend=legacy/${retryExtractorName}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, legacyMs=${retryLegacyMs}, fallbackFromJvm=${fallbackFromJvm}, usedPassword=${password ? "yes" : "no"}`);
            onLog?.("INFO", `Extract-Backend Ende: archive=${archiveName}, backend=legacy/${retryExtractorName}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, legacyMs=${retryLegacyMs}, fallbackFromJvm=${fallbackFromJvm}, usedPassword=${password ? "yes" : "no"}`);
            return password;
          } catch (retryError) {
            const retryText = String((retryError as Error)?.message || retryError || "");
            const retryCategory = classifyExtractionError(retryText);
            logger.warn(`Legacy-Retry ebenfalls fehlgeschlagen (${retryCategory}): ${archiveName}`);
            onLog?.("WARN", `Legacy-Retry ebenfalls fehlgeschlagen (${retryCategory}): ${archiveName}`);
            const suggestRedownload = jvmCodecError && (retryCategory === "crc_error" || retryCategory === "wrong_password");
            finalLegacyError = withExtractionErrorHints(retryError, {
              suggestRedownload,
              jvmFailureReason: jvmFailureReason || undefined
            });
          }
        } else {
          finalLegacyError = withExtractionErrorHints(legacyError, {
            jvmFailureReason: jvmFailureReason || undefined
          });
        }
      } else {
        const suggestRedownload = jvmCodecError && isCrcOrWrongPw;
        finalLegacyError = withExtractionErrorHints(legacyError, {
          suggestRedownload,
          jvmFailureReason: jvmFailureReason || undefined
        });
      }

      const finalLegacyHints = finalLegacyError as ExtractionErrorWithHints;
      const finalLegacyText = String(finalLegacyError?.message || finalLegacyError || "");
      const finalLegacyBestPercent = Number.isFinite(finalLegacyHints.legacyBestPercent)
        ? Number(finalLegacyHints.legacyBestPercent || 0)
        : initialLegacyBestPercent;

      if (!signal?.aborted && shouldFallbackLegacyRarToJvm(archivePath, configuredBackendMode, backendMode, finalLegacyText, finalLegacyBestPercent)) {
        const layout = await resolveJvmExtractorLayout();
        if (layout) {
          progress.onActivity("checking");
          logger.warn(`Legacy->JVM-Fallback: archive=${archiveName}, bestPercent=${finalLegacyBestPercent}, reason=${cleanErrorText(finalLegacyText)}`);
          onLog?.("WARN", `Legacy->JVM-Fallback: archive=${archiveName}, bestPercent=${finalLegacyBestPercent}, reason=${cleanErrorText(finalLegacyText)}`);
          const jvmStartedAt = Date.now();
          await prepareTarget?.();
          const jvmResult = await runJvmExtractCommand(
            layout,
            archivePath,
            targetDir,
            conflictMode,
            passwordCandidates,
            progress,
            signal,
            timeoutMs,
            diagnosticContext
          );
          const jvmMs = Date.now() - jvmStartedAt;
          logger.info(`JVM-Extractor Ergebnis (nach Legacy-Fallback): archive=${archiveName}, ok=${jvmResult.ok}, ms=${jvmMs}, timedOut=${jvmResult.timedOut}, aborted=${jvmResult.aborted}, backend=${jvmResult.backend || "unknown"}, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);
          onLog?.("INFO", `JVM-Extractor Ergebnis (nach Legacy-Fallback): archive=${archiveName}, ok=${jvmResult.ok}, ms=${jvmMs}, timedOut=${jvmResult.timedOut}, aborted=${jvmResult.aborted}, backend=${jvmResult.backend || "unknown"}, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);
          if (jvmResult.ok) {
            logger.info(`Entpackt via ${jvmResult.backend || "jvm"} (nach Legacy-Fallback): ${archiveName}`);
            logger.info(`Extract-Backend Ende: archive=${archiveName}, backend=${jvmResult.backend || "jvm"}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, fallbackFromJvm=${fallbackFromJvm}, fallbackFromLegacy=true, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);
            onLog?.("INFO", `Extract-Backend Ende: archive=${archiveName}, backend=${jvmResult.backend || "jvm"}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, fallbackFromJvm=${fallbackFromJvm}, fallbackFromLegacy=true, usedPassword=${jvmResult.usedPassword ? "yes" : "no"}`);
            return jvmResult.usedPassword;
          }
          if (jvmResult.aborted) {
            throw new Error("aborted:extract");
          }
          finalLegacyError = withExtractionErrorHints(finalLegacyError, {
            jvmFailureReason: jvmResult.errorText || "JVM-Extractor fehlgeschlagen"
          });
          logger.warn(`Legacy->JVM-Fallback ebenfalls fehlgeschlagen: ${archiveName} (${cleanErrorText(jvmResult.errorText || "JVM-Extractor fehlgeschlagen")})`);
          onLog?.("WARN", `Legacy->JVM-Fallback ebenfalls fehlgeschlagen: archive=${archiveName}, error=${cleanErrorText(jvmResult.errorText || "JVM-Extractor fehlgeschlagen")}`);
        } else {
          logger.warn(`Legacy->JVM-Fallback übersprungen: JVM-Extractor nicht verfügbar für ${archiveName}`);
          onLog?.("WARN", `Legacy->JVM-Fallback übersprungen: archive=${archiveName}, reason=no_jvm_extractor`);
        }
      }

      throw finalLegacyError;
    }
    const legacyMs = Date.now() - legacyStartedAt;
    const extractorName = path.basename(usedCommand).replace(/\.exe$/i, "");
    if (jvmFailureReason) {
      logger.info(`Entpackt via legacy/${extractorName} (nach JVM-Fehler): ${archiveName}`);
    } else {
      logger.info(`Entpackt via legacy/${extractorName}: ${archiveName}`);
    }
    logger.info(`Extract-Backend Ende: archive=${archiveName}, backend=legacy/${extractorName}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, legacyMs=${legacyMs}, fallbackFromJvm=${fallbackFromJvm}, usedPassword=${password ? "yes" : "no"}`);
    onLog?.("INFO", `Extract-Backend Ende: archive=${archiveName}, backend=legacy/${extractorName}, mode=${backendMode}, ms=${Date.now() - totalStartedAt}, legacyMs=${legacyMs}, fallbackFromJvm=${fallbackFromJvm}, usedPassword=${password ? "yes" : "no"}`);
    return password;
  } finally {
    await target?.release();
  }
}

function isZipSafetyGuardError(error: unknown): boolean {
  const text = String(error || "").toLowerCase();
  return text.includes("path traversal")
    || text.includes("zip-eintrag verdächtig groß")
    || text.includes("zip-eintrag verdaechtig gross");
}

function isZipInternalLimitError(error: unknown): boolean {
  const text = String(error || "").toLowerCase();
  return text.includes("zip-eintrag zu groß")
    || text.includes("zip-eintrag komprimiert zu groß")
    || text.includes("zip-eintrag ohne sichere größenangabe");
}

function shouldFallbackToExternalZip(error: unknown): boolean {
  if (isZipSafetyGuardError(error)) {
    return false;
  }
  if (isZipInternalLimitError(error)) {
    return true;
  }
  const text = String(error || "").toLowerCase();
  if (text.includes("aborted:extract") || text.includes("extract_aborted")) {
    return false;
  }
  return true;
}

export function selectZipFallbackError(internalError: unknown, externalError: unknown): unknown {
  const category = classifyExtractionError(externalError);
  if (category === "no_extractor" || category === "unsupported_format") {
    return internalError;
  }
  return externalError;
}

function readZipEntry(entry: AdmZip.IZipEntry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    entry.getDataAsync((data, error) => {
      if (error) reject(error);
      else resolve(data);
    });
  });
}

async function extractZipArchive(
  archivePath: string,
  targetDir: string,
  conflictMode: ConflictMode,
  signal?: AbortSignal,
  onPercent?: (percent: number) => void
): Promise<void> {
  const mode = effectiveConflictMode(conflictMode);
  const memoryLimitBytes = zipEntryMemoryLimitBytes();
  const zip = new AdmZip(await fs.promises.readFile(archivePath));
  const entries = zip.getEntries();
  const totalBytes = entries.reduce((sum, entry) => sum + (Number(entry.header?.size) || 0), 0);
  let handledBytes = 0;
  const finishEntry = async (entryBytes: number): Promise<void> => {
    handledBytes += entryBytes;
    if (totalBytes > 0) onPercent?.((handledBytes / totalBytes) * 100);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const resolvedTarget = path.resolve(targetDir);
  const usedOutputs = new Set<string>();
  const renameCounters = new Map<string, number>();

  for (const entry of entries) {
    if (signal?.aborted) {
      throw new Error("aborted:extract");
    }
    const baseOutputPath = path.resolve(targetDir, entry.entryName);
    if (!baseOutputPath.startsWith(resolvedTarget + path.sep) && baseOutputPath !== resolvedTarget) {
      logger.warn(`ZIP-Eintrag übersprungen (Path Traversal): ${entry.entryName}`);
      continue;
    }
    if (entry.isDirectory) {
      await fs.promises.mkdir(baseOutputPath, { recursive: true });
      continue;
    }

    const header = (entry as unknown as {
      header?: {
        size?: number;
        compressedSize?: number;
        crc?: number;
        dataHeader?: {
          size?: number;
          compressedSize?: number;
          crc?: number;
        };
      };
    }).header;
    const uncompressedSize = Number(header?.size ?? header?.dataHeader?.size ?? NaN);
    const compressedSize = Number(header?.compressedSize ?? header?.dataHeader?.compressedSize ?? NaN);

    if (!Number.isFinite(uncompressedSize) || uncompressedSize < 0) {
      throw new Error("ZIP-Eintrag ohne sichere Größenangabe für internen Entpacker");
    }
    if (!Number.isFinite(compressedSize) || compressedSize < 0) {
      throw new Error("ZIP-Eintrag ohne sichere Größenangabe für internen Entpacker");
    }

    if (uncompressedSize > memoryLimitBytes) {
      const entryMb = Math.ceil(uncompressedSize / (1024 * 1024));
      const limitMb = Math.ceil(memoryLimitBytes / (1024 * 1024));
      throw new Error(`ZIP-Eintrag zu groß für internen Entpacker (${entryMb} MB > ${limitMb} MB)`);
    }
    if (compressedSize > memoryLimitBytes) {
      const entryMb = Math.ceil(compressedSize / (1024 * 1024));
      const limitMb = Math.ceil(memoryLimitBytes / (1024 * 1024));
      throw new Error(`ZIP-Eintrag komprimiert zu groß für internen Entpacker (${entryMb} MB > ${limitMb} MB)`);
    }

    let outputPath = baseOutputPath;
    let outputKey = pathSetKey(outputPath);

    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    const outputExists = usedOutputs.has(outputKey) || await fs.promises.access(outputPath).then(() => true, () => false);
    if (outputExists) {
      if (mode === "skip") {
        await finishEntry(uncompressedSize);
        continue;
      }
      if (mode === "rename") {
        const parsed = path.parse(baseOutputPath);
        const counterKey = pathSetKey(baseOutputPath);
        let n = renameCounters.get(counterKey) || 1;
        let candidate = baseOutputPath;
        let candidateKey = outputKey;
        while (n <= 10000) {
          candidate = path.join(parsed.dir, `${parsed.name} (${n})${parsed.ext}`);
          candidateKey = pathSetKey(candidate);
          if (!usedOutputs.has(candidateKey) && !(await fs.promises.access(candidate).then(() => true, () => false))) {
            break;
          }
          n += 1;
        }
        if (n > 10000) {
          throw new Error(`ZIP-Rename-Limit erreicht für ${entry.entryName}`);
        }
        renameCounters.set(counterKey, n + 1);
        if (signal?.aborted) {
          throw new Error("aborted:extract");
        }
        outputPath = candidate;
        outputKey = candidateKey;
      }
    }

    if (signal?.aborted) {
      throw new Error("aborted:extract");
    }
    const data = await readZipEntry(entry);
    if (data.length > memoryLimitBytes) {
      const entryMb = Math.ceil(data.length / (1024 * 1024));
      const limitMb = Math.ceil(memoryLimitBytes / (1024 * 1024));
      throw new Error(`ZIP-Eintrag zu groß für internen Entpacker (${entryMb} MB > ${limitMb} MB)`);
    }
    const maxDeclaredSize = Math.max(uncompressedSize, compressedSize);
    if (maxDeclaredSize > 0 && data.length > maxDeclaredSize * 20) {
      throw new Error(`ZIP-Eintrag verdächtig groß nach Entpacken (${entry.entryName})`);
    }
    await fs.promises.writeFile(outputPath, data);
    usedOutputs.add(outputKey);
    await finishEntry(uncompressedSize);
  }
}

function computeRequiredExtractBytes(archiveBytes: number): number {
  if (archiveBytes <= 0) return 0;
  const extra = Math.min(
    Math.ceil(archiveBytes * (DISK_SPACE_SAFETY_FACTOR - 1)),
    DISK_SPACE_MAX_OVERHEAD_BYTES
  );
  return archiveBytes + extra;
}

async function getFreeDiskBytes(targetDir: string): Promise<number | null> {
  try {
    const stats = await fs.promises.statfs(targetDir);
    const blocks = typeof stats.bavail === "number" && Number.isFinite(stats.bavail) && stats.bavail >= 0
      ? stats.bavail
      : stats.bfree;
    const freeBytes = blocks * stats.bsize;
    return Number.isFinite(freeBytes) && freeBytes >= 0 ? freeBytes : null;
  } catch {
    return null;
  }
}

async function estimateArchivesTotalBytes(
  candidates: string[],
  caches?: { dirFilesCache?: Map<string, string[]>; archiveBytesCache?: Map<string, number> }
): Promise<number> {
  let total = 0;
  for (const archivePath of candidates) {
    total += await computeArchiveSetBytesAsync(archivePath, caches);
  }
  return total;
}

function humanSizeGB(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

async function checkDiskSpaceForExtraction(
  targetDir: string,
  candidates: string[],
  caches?: { dirFilesCache?: Map<string, string[]>; archiveBytesCache?: Map<string, number> }
): Promise<void> {
  if (candidates.length === 0) return;
  const archiveBytes = await estimateArchivesTotalBytes(candidates, caches);
  if (archiveBytes <= 0) return;
  const requiredBytes = computeRequiredExtractBytes(archiveBytes);

  const freeBytes = await getFreeDiskBytes(targetDir);
  if (freeBytes === null) {
    return;
  }

  if (freeBytes < requiredBytes) {
    const msg = `Nicht genug Speicherplatz: ${humanSizeGB(requiredBytes)} benötigt, ${humanSizeGB(freeBytes)} frei`;
    logger.error(`Disk-Space-Check: ${msg} (target=${targetDir})`);
    throw new ExtractionError(msg, "disk_full");
  }
  logger.info(`Disk-Space-Check OK: ${humanSizeGB(freeBytes)} frei, ${humanSizeGB(requiredBytes)} benötigt (target=${targetDir})`);
}

async function computeEffectiveMaxParallel(
  targetDir: string,
  pendingCandidates: string[],
  requestedMaxParallel: number,
  deferredOuterCleanup: boolean,
  caches?: { dirFilesCache?: Map<string, string[]>; archiveBytesCache?: Map<string, number>; freeBytes?: number | null }
): Promise<{ effectiveMaxParallel: number; freeBytes: number | null; totalBytes: number }> {
  const safeRequested = Math.max(1, requestedMaxParallel);
  if (safeRequested <= 1 || pendingCandidates.length <= 1) {
    return { effectiveMaxParallel: safeRequested, freeBytes: null, totalBytes: 0 };
  }
  const freeBytes = caches && caches.freeBytes !== undefined ? caches.freeBytes : await getFreeDiskBytes(targetDir);
  if (freeBytes === null) {
    return { effectiveMaxParallel: safeRequested, freeBytes: null, totalBytes: 0 };
  }
  const sizes: number[] = [];
  let totalBytes = 0;
  for (const archivePath of pendingCandidates) {
    const archiveBytes = await computeArchiveSetBytesAsync(archivePath, caches);
    sizes.push(archiveBytes);
    totalBytes += archiveBytes;
  }
  if (deferredOuterCleanup && computeRequiredExtractBytes(totalBytes) > freeBytes) {
    return { effectiveMaxParallel: 1, freeBytes, totalBytes };
  }
  sizes.sort((a, b) => b - a);
  const maxWorkers = Math.min(safeRequested, sizes.length);
  for (let workers = maxWorkers; workers >= 2; workers -= 1) {
    let concurrentBytes = 0;
    for (let i = 0; i < workers; i += 1) {
      concurrentBytes += sizes[i];
    }
    if (computeRequiredExtractBytes(concurrentBytes) <= freeBytes) {
      return { effectiveMaxParallel: workers === sizes.length ? safeRequested : workers, freeBytes, totalBytes };
    }
  }
  return { effectiveMaxParallel: 1, freeBytes, totalBytes };
}

function zipEntryMemoryLimitBytes(): number {
  const fromEnvMb = Number(process.env.RD_ZIP_ENTRY_MEMORY_LIMIT_MB ?? NaN);
  if (Number.isFinite(fromEnvMb) && fromEnvMb >= 8 && fromEnvMb <= 4096) {
    return Math.floor(fromEnvMb * 1024 * 1024);
  }
  return DEFAULT_ZIP_ENTRY_MEMORY_LIMIT_MB * 1024 * 1024;
}

async function shouldPreferExternalZip(archivePath: string): Promise<boolean> {
  if (extractorBackendMode() !== "legacy") {
    return true;
  }
  try {
    const stat = await fs.promises.stat(archivePath);
    return stat.size >= 64 * 1024 * 1024;
  } catch {
    return true;
  }
}

async function computeArchiveSetBytesAsync(
  archivePath: string,
  caches?: { dirFilesCache?: Map<string, string[]>; archiveBytesCache?: Map<string, number> }
): Promise<number> {
  const cached = caches?.archiveBytesCache?.get(archivePath);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const relatedFiles = await collectArchiveCleanupTargetsAsync(archivePath, caches?.dirFilesCache);
    let totalBytes = 0;
    const batchSize = 8;
    for (let i = 0; i < relatedFiles.length; i += batchSize) {
      const slice = relatedFiles.slice(i, i + batchSize);
      const sizes = await Promise.all(slice.map((filePath) => fs.promises.stat(filePath).then((stat) => stat.size, () => 0)));
      for (let j = 0; j < sizes.length; j += 1) {
        totalBytes += sizes[j];
      }
    }
    if (totalBytes <= 0) {
      totalBytes = (await fs.promises.stat(archivePath)).size;
    }
    caches?.archiveBytesCache?.set(archivePath, totalBytes);
    return totalBytes;
  } catch {
    return 0;
  }
}

async function computeExtractTimeoutMs(
  archivePath: string,
  caches?: { dirFilesCache?: Map<string, string[]>; archiveBytesCache?: Map<string, number> }
): Promise<number> {
  const totalBytes = await computeArchiveSetBytesAsync(archivePath, caches);
  if (totalBytes <= 0) return EXTRACT_BASE_TIMEOUT_MS;
  const gib = totalBytes / (1024 * 1024 * 1024);
  const dynamicMs = EXTRACT_BASE_TIMEOUT_MS + Math.floor(gib * EXTRACT_PER_GIB_TIMEOUT_MS);
  return Math.max(EXTRACT_BASE_TIMEOUT_MS, Math.min(EXTRACT_MAX_TIMEOUT_MS, dynamicMs));
}

function extractProgressFilePath(packageDir: string, packageId?: string): string {
  if (packageId) {
    return path.join(packageDir, `.rd_extract_progress_${packageId}.json`);
  }
  return path.join(packageDir, EXTRACT_PROGRESS_FILE);
}

async function hasUnverifiedExtractionOutput(rootDir: string): Promise<boolean> {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const entries = await fs.promises.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (isExtractionStagingDirectoryName(entry.name)
        || /^\.rd_(?:verified_extraction|extract_progress(?:_[^.]+)?)\.json(?:\..+\.tmp)?$/i.test(entry.name)
        || /^(?:desktop\.ini|thumbs\.db|\.ds_store)$/i.test(entry.name)) continue;
      const filePath = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(filePath);
      else if (entry.isFile() && !await isVerifiedExtractionOutput(rootDir, filePath)) return true;
    }
  }
  return false;
}

async function readExtractResumeState(
  packageDir: string,
  packageId?: string,
  revalidate?: { targetDir: string; candidateNames: Set<string> }
): Promise<Set<string>> {
  const progressPath = extractProgressFilePath(packageDir, packageId);
  try {
    await fs.promises.access(progressPath);
  } catch {
    return new Set<string>();
  }
  try {
    const payload = JSON.parse(await fs.promises.readFile(progressPath, "utf8")) as Partial<ExtractResumeState>;
    const names = Array.isArray(payload.completedArchives) ? payload.completedArchives : [];
    const completed = new Set(names.map((value) => archiveNameKey(String(value || "").trim())).filter(Boolean));
    if (completed.size > 0 && payload.outputVerificationVersion !== 1 && revalidate
      && await hasUnverifiedExtractionOutput(revalidate.targetDir)) {
      for (const name of revalidate.candidateNames) completed.delete(name);
      logger.info(`Entpackfortschritt wird nachgeprüft: unbestätigte vorhandene Ausgaben in ${revalidate.targetDir}`);
    }
    return completed;
  } catch {
    return new Set<string>();
  }
}

async function writeExtractResumeState(packageDir: string, completedArchives: Set<string>, packageId?: string): Promise<void> {
  try {
    await fs.promises.mkdir(packageDir, { recursive: true });
    const progressPath = extractProgressFilePath(packageDir, packageId);
    const payload: ExtractResumeState = {
      outputVerificationVersion: 1,
      completedArchives: Array.from(completedArchives)
        .map((name) => archiveNameKey(name))
        .sort((a, b) => a.localeCompare(b))
    };
    const tmpPath = progressPath + "." + Date.now() + "." + Math.random().toString(36).slice(2, 8) + ".tmp";
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload), "utf8");
    await fs.promises.rename(tmpPath, progressPath).catch(async () => {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    });
  } catch (error) {
    logger.warn(`ExtractResumeState schreiben fehlgeschlagen: ${String(error)}`);
  }
}

export async function clearExtractResumeState(packageDir: string, packageId?: string): Promise<void> {
  try {
    await fs.promises.rm(extractProgressFilePath(packageDir, packageId), { force: true });
  } catch {
  }
}

function emitExtractLog(
  onLog: ExtractOptions["onLog"] | undefined,
  level: "INFO" | "WARN" | "ERROR",
  message: string
): void {
  if (level === "INFO") {
    logger.info(message);
  } else if (level === "WARN") {
    logger.warn(message);
  } else {
    logger.error(message);
  }
  onLog?.(level, message);
}

function effectiveConflictMode(conflictMode: ConflictMode): "overwrite" | "skip" | "rename" {
  if (conflictMode === "rename") {
    return "rename";
  }
  if (conflictMode === "overwrite") {
    return "overwrite";
  }
  return "skip";
}

async function describeArchiveFiles(archivePath: string): Promise<string> {
  const files = await collectArchiveCleanupTargetsAsync(archivePath);
  const states = await Promise.all(files.sort().map((file) => fs.promises.stat(file).then((stat) => `${file}|${stat.size}|${stat.mtimeMs}`, () => file)));
  return states.join("\n");
}

async function waitForArchiveFilesToSettle(archivePath: string, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + ADDED_ARCHIVE_SETTLE_LIMIT_MS;
  for (;;) {
    if (signal?.aborted) throw new Error("aborted:extract");
    const files = await collectArchiveCleanupTargetsAsync(archivePath);
    const writtenAt = await Promise.all(files.map((file) => fs.promises.stat(file).then((stat) => stat.mtimeMs, () => 0)));
    const ageMs = Date.now() - Math.max(0, ...writtenAt);
    if (ageMs >= ADDED_ARCHIVE_SETTLE_AGE_MS || ageMs < -ADDED_ARCHIVE_SETTLE_AGE_MS || Date.now() >= deadline) return;
    await extractRetryDelay(ADDED_ARCHIVE_SETTLE_POLL_MS);
  }
}

interface PackageExtractionResult {
  extracted: number;
  failed: number;
  lastError: string;
  nestedFailedNames?: string[];
}

export async function extractPackageArchives(options: ExtractOptions): Promise<PackageExtractionResult> {
  const slots = new ExtractionRunSlots(options.signal);
  const repairs = options.repairs ?? new RarRepairScope({ signal: options.signal, reserveSpace: options.reserveRepairSpace });
  try {
    return await runPackageExtraction(options, slots, repairs);
  } finally {
    slots.close();
    if (repairs !== options.repairs) await repairs.close();
  }
}

async function collectRarVolumes(archivePath: string): Promise<string[]> {
  const targets = await collectArchiveCleanupTargetsAsync(archivePath);
  const names = await fs.promises.readdir(path.dirname(archivePath)).catch((): string[] => []);
  const aliases = planRarVolumeAliases(path.basename(archivePath), names);
  if (aliases.length > 0) return aliases.map(({ sourceName }) => path.join(path.dirname(archivePath), sourceName));
  return targets.filter((file) => RAR_VOLUME_NAME_RE.test(file));
}

async function runPackageExtraction(options: ExtractOptions, slots: ExtractionRunSlots, repairs: RarRepairScope): Promise<PackageExtractionResult> {
  if (options.signal?.aborted) {
    throw new Error("aborted:extract");
  }
  try {
    await fs.promises.mkdir(options.targetDir, { recursive: true });
  } catch {  }
  options.onProgress?.({ current: 0, total: 0, percent: 0, archiveName: "Archive scannen...", phase: "preparing" });
  const allCandidates = options.drainNestedOnly ? [] : await findArchiveCandidates(options.packageDir, { preferred: options.onlyArchives });
  const candidates = options.drainNestedOnly
    ? []
    : options.onlyArchives
      ? allCandidates.filter((archivePath) => {
        const key = process.platform === "win32" ? path.resolve(archivePath).toLowerCase() : path.resolve(archivePath);
        return options.onlyArchives!.has(key);
      })
      : [...allCandidates];
  const nestedAtStart = options.extractNested !== false
    ? await findNestedArchiveCandidates(options.targetDir)
    : [];
  const modeSuffix = options.drainNestedOnly
    ? " (drainNestedOnly)"
    : options.onlyArchives
      ? ` (hybrid, gesamt=${allCandidates.length})`
      : "";
  const nestedSuffix = nestedAtStart.length > 0 ? `, nested=${nestedAtStart.length}` : "";
  logger.info(`Entpacken gestartet: packageDir=${options.packageDir}, targetDir=${options.targetDir}, archives=${candidates.length}${modeSuffix}${nestedSuffix}, cleanupMode=${options.cleanupMode}, conflictMode=${options.conflictMode}`);
  options.onLog?.("INFO", `Entpacken gestartet: packageDir=${options.packageDir}, targetDir=${options.targetDir}, archives=${candidates.length}${modeSuffix}${nestedSuffix}, cleanupMode=${options.cleanupMode}, conflictMode=${options.conflictMode}`);

  if (candidates.length === 0 && nestedAtStart.length === 0 && !options.archiveSource) {
    if (!options.onlyArchives && !options.drainNestedOnly) {
      const existingResume = await readExtractResumeState(options.packageDir, options.packageId);
      if (existingResume.size > 0 && await hasAnyEntries(options.targetDir)) {
        await clearExtractResumeState(options.packageDir, options.packageId);
        logger.info(`Entpacken übersprungen (Archive bereinigt, Ziel hat Dateien): ${options.packageDir}`);
        options.onProgress?.({
          current: existingResume.size,
          total: existingResume.size,
          percent: 100,
          archiveName: "",
          phase: "done"
        });
        return { extracted: existingResume.size, failed: 0, lastError: "" };
      }
      await clearExtractResumeState(options.packageDir, options.packageId);
    }
    logger.info(`Entpacken übersprungen (keine Archive gefunden): ${options.packageDir}`);
    return { extracted: 0, failed: 0, lastError: "" };
  }

  const conflictMode = effectiveConflictMode(options.conflictMode);
  if (options.conflictMode === "ask") {
    logger.warn("Extract-ConflictMode 'ask' wird ohne Prompt als 'skip' behandelt");
  }
  const passwordCacheKey = packagePasswordCacheKey(options.packageDir, options.packageId);
  const passwordCacheLabel = packagePasswordCacheLabel(options.packageDir, options.packageId);
  let passwordCandidates = archivePasswords(options.passwordList || "");
  const cachedPackagePassword = readCachedPackagePassword(passwordCacheKey);
  if (cachedPackagePassword) {
    passwordCandidates = prioritizePassword(passwordCandidates, cachedPackagePassword);
    logger.info(`Passwort-Cache Treffer: ${passwordCacheLabel}, bekanntes Passwort wird zuerst getestet`);
    options.onLog?.("INFO", `Passwort-Cache Treffer: ${passwordCacheLabel}, bekanntes Passwort wird zuerst getestet`);
  }
  const allCandidateNames = new Set(allCandidates.map((archivePath) => archiveNameKey(path.basename(archivePath))));
  const resumeCompleted = await readExtractResumeState(options.packageDir, options.packageId, {
    targetDir: options.targetDir,
    candidateNames: allCandidateNames
  });
  const resumeCompletedAtStart = resumeCompleted.size;
  if (!options.drainNestedOnly) {
    for (const archiveName of Array.from(resumeCompleted.values())) {
      if (archiveName.startsWith("nested:")) {
        continue;
      }
      if (archiveName.startsWith("chunk:")) {
        const rest = archiveName.slice("chunk:".length);
        let ownedByCandidate = false;
        for (const candidateName of allCandidateNames) {
          if (rest.startsWith(`${candidateName}:`)) {
            ownedByCandidate = true;
            break;
          }
        }
        if (ownedByCandidate) {
          continue;
        }
      }
      if (!allCandidateNames.has(archiveName)) {
        resumeCompleted.delete(archiveName);
      }
    }
  }
  if (resumeCompleted.size > 0) {
    if (resumeCompleted.size !== resumeCompletedAtStart) {
      await writeExtractResumeState(options.packageDir, resumeCompleted, options.packageId);
    }
  } else if (resumeCompletedAtStart > 0) {
    await clearExtractResumeState(options.packageDir, options.packageId);
  }

  const unfinishedCandidates = candidates.filter((archivePath) => !resumeCompleted.has(archiveNameKey(path.basename(archivePath))));
  let pendingCandidates = unfinishedCandidates.filter((archivePath) => repairs.find(archivePath)?.settled !== false);
  let extracted = candidates.length - unfinishedCandidates.length;
  let committedOutputCount = 0;
  let failed = 0;
  let lastError = "";
  let learnedPassword = cachedPackagePassword;
  let packageNeedsFlatMode = false;
  const extractedArchives = new Set<string>();
  const skippedNonArchives = new Set<string>();
  const failedArchiveCategories = new Map<string, ExtractErrorCategory>();
  const replacedArchives = new Set<string>();
  const addedArchives = new Set<string>();
  const repeatedArchives = new Set<string>();
  const unrepairableArchives = new Set<string>();
  for (const archivePath of candidates) {
    if (resumeCompleted.has(archiveNameKey(path.basename(archivePath)))) {
      const resumedName = path.basename(archivePath);
      const resumedIsGenericSplit = /\.\d{3}$/i.test(resumedName) && !/\.(zip|7z)\.\d{3}$/i.test(resumedName);
      if (resumedIsGenericSplit && !(await detectArchiveSignature(archivePath))) {
        skippedNonArchives.add(pathSetKey(archivePath));
        continue;
      }
      extractedArchives.add(archivePath);
    }
  }

  const rememberLearnedPassword = (password: string): void => {
    const normalized = String(password || "").trim();
    if (!normalized) {
      return;
    }
    const changed = normalized !== learnedPassword;
    learnedPassword = normalized;
    passwordCandidates = prioritizePassword(passwordCandidates, normalized);
    writeCachedPackagePassword(passwordCacheKey, normalized);
    if (changed) {
      logger.info(`Passwort-Cache Update: ${passwordCacheLabel}, neues Passwort gelernt`);
      options.onLog?.("INFO", `Passwort-Cache Update: ${passwordCacheLabel}, neues Passwort gelernt`);
    }
  };

  const emitProgress = (
    current: number,
    archiveName: string,
    phase: "extracting" | "done",
    archivePercent?: number,
    elapsedMs?: number,
    stateInfo?: Pick<ExtractProgressUpdate, "passwordAttempt" | "passwordTotal" | "activity" | "percentKnown">,
    archiveInfo?: {
      archiveDone?: boolean;
      archiveSuccess?: boolean;
      archiveSkipped?: boolean;
      parentArchiveName?: string;
      nestedCurrent?: number;
      nestedTotal?: number;
      nestedItemPercent?: number;
      nestedPassDone?: boolean;
      nestedFailed?: number;
      nestedFailedNames?: string[];
    },
    archivePath?: string
  ): void => {
    if (!options.onProgress) {
      return;
    }
    const total = Math.max(1, candidates.length);
    let percent = Math.max(0, Math.min(100, Math.floor((current / total) * 100)));
    let normalizedArchivePercent = Math.max(0, Math.min(100, Number(archivePercent ?? 0)));
    if (phase !== "done") {
      const boundedCurrent = Math.max(0, Math.min(total, current));
      if (archiveInfo?.archiveDone !== true && normalizedArchivePercent >= 100) {
        normalizedArchivePercent = 99;
      }
      percent = Math.max(0, Math.min(100, Math.floor(((boundedCurrent + (normalizedArchivePercent / 100)) / total) * 100)));
    }
    try {
      options.onProgress({
        current,
        total,
        percent,
        archiveName,
        ...(archivePath ? { archivePath: path.resolve(archivePath) } : {}),
        archivePercent: normalizedArchivePercent,
        elapsedMs,
        phase,
        ...(archiveInfo || {}),
        ...(stateInfo || {})
      });
    } catch (error) {
      logger.warn(`onProgress callback Fehler unterdrückt: ${cleanErrorText(String(error))}`);
    }
  };

  emitProgress(extracted, "", "extracting");

  for (const archivePath of candidates) {
    if (resumeCompleted.has(archiveNameKey(path.basename(archivePath))) && repairs.ofOuterArchive(archivePath).length === 0) {
      emitProgress(extracted, path.basename(archivePath), "extracting", 100, 0, undefined, { archiveDone: true, archiveSuccess: true }, archivePath);
    }
  }

  const maxParallel = Math.max(1, options.maxParallel || 1);
  extractionLimiter.updateLimit(maxParallel);
  let effectiveMaxParallel = maxParallel;
  const skipOuterCleanup = Boolean(options.skipPostCleanup || options.drainNestedOnly);
  const sourceAndTargetEqual = pathSetKey(path.resolve(options.packageDir)) === pathSetKey(path.resolve(options.targetDir));
  const cleanedOuterArchives = new Set<string>();
  let inlineRemovedArchives = 0;
  let noExtractorEncountered = false;
  let lastArchiveFinishedAt: number | null = null;

  let nestedExtractionChain: Promise<unknown> = Promise.resolve();
  let resumeWriteActive: Promise<void> | null = null;
  let resumeWritePendingSnapshot: Set<string> | null = null;
  let resumeWriteWaiters: Array<() => void> = [];
  const drainResumeStateWrites = (): void => {
    if (resumeWriteActive) return;
    resumeWriteActive = (async () => {
      while (resumeWritePendingSnapshot) {
        const snapshot = resumeWritePendingSnapshot;
        const waiters = resumeWriteWaiters;
        resumeWritePendingSnapshot = null;
        resumeWriteWaiters = [];
        try {
          await writeExtractResumeState(options.packageDir, snapshot, options.packageId);
        } finally {
          for (let i = 0; i < waiters.length; i += 1) {
            waiters[i]();
          }
        }
      }
    })().finally(() => {
      resumeWriteActive = null;
      if (resumeWritePendingSnapshot) {
        drainResumeStateWrites();
      }
    });
  };
  const queueResumeStateWrite = (): Promise<void> => {
    resumeWritePendingSnapshot = new Set(resumeCompleted);
    return new Promise<void>((resolve) => {
      resumeWriteWaiters.push(resolve);
      drainResumeStateWrites();
    });
  };
  const archiveSizeCaches = {
    dirFilesCache: new Map<string, string[]>(),
    archiveBytesCache: new Map<string, number>()
  };
  const nestedKeyForPath = (nestedArchive: string): { nestedName: string; safeNestedRelDir: string; nestedKey: string } => {
    const nestedName = path.basename(nestedArchive);
    const rawNestedRelDir = path.relative(options.targetDir, path.dirname(nestedArchive));
    const safeNestedRelDir = rawNestedRelDir && rawNestedRelDir !== "." && !rawNestedRelDir.startsWith("..") && !path.isAbsolute(rawNestedRelDir)
      ? rawNestedRelDir
      : "";
    const nestedKey = archiveNameKey(safeNestedRelDir ? `nested:${safeNestedRelDir}/${nestedName}` : `nested:${nestedName}`);
    return { nestedName, safeNestedRelDir, nestedKey };
  };
  const inFlightNestedKeys = new Set<string>();
  interface FailedNestedArchive {
    name: string;
    counted: boolean;
    damagedState: string;
  }
  const failedNested = new Map<string, FailedNestedArchive>();
  const publishedBy = repairs.nestedOrigins;
  const rememberOrigin = (publishedFiles: string[], origin: string): void => {
    for (const file of publishedFiles.filter(isArchiveVolumeName)) {
      const nestedArchive = path.join(options.targetDir, file);
      publishedBy.set(nestedKeyForPath(nestedArchive).nestedKey, origin);
      repairs.find(nestedArchive)?.assignOwner(candidates.find((candidate) => path.basename(candidate) === origin));
    }
  };
  const owningArchiveName = (nestedKey: string): string | undefined => {
    let origin = publishedBy.get(nestedKey);
    for (let depth = 0; depth < 5 && origin?.startsWith("nested:"); depth += 1) origin = publishedBy.get(origin);
    return origin?.startsWith("nested:") ? undefined : origin;
  };
  const archivesAwaitingNested = new Map<string, () => void>();
  const rememberFailedNested = (nestedKey: string, name: string, counted = false, damagedState = ""): void => {
    failedNested.set(nestedKey, { name, counted: counted || failedNested.get(nestedKey)?.counted === true, damagedState });
    repairs.nestedFailures.set(nestedKey, name);
  };
  const describeProgress = ({ activity, percentKnown, passwordAttempt, passwordTotal }: ArchiveProgressState): Pick<ExtractProgressUpdate, "activity" | "percentKnown" | "passwordAttempt" | "passwordTotal"> => ({
    activity,
    percentKnown,
    ...(passwordAttempt !== undefined ? { passwordAttempt, passwordTotal } : {})
  });
  const describeFailedNested = (parentArchiveName: string): Pick<ExtractProgressUpdate, "nestedFailed" | "nestedFailedNames"> => {
    const names = [...repairs.nestedFailures].filter(([nestedKey]) => owningArchiveName(nestedKey) === parentArchiveName).map(([, name]) => name);
    return names.length > 0 ? { nestedFailed: names.length, nestedFailedNames: names } : {};
  };
  const listenToTool = (progress: ArchiveProgress, onAttempt?: (attempt: number, total: number) => void): ArchiveProgressListener => ({
    onPercent: (percent) => progress.report(percent),
    onAttempt: (attempt, total) => {
      progress.startAttempt(attempt, total);
      onAttempt?.(attempt, total);
    },
    onActivity: (activity) => progress.enter(activity)
  });
  const publishPhases = (progress: ArchiveProgress, slot: ExtractionSlot, claimFiles: (files: string[]) => void): StagedExtractionHooks => ({
    onPublishWait: () => {
      slot.toolFinished();
      progress.enter("publish_wait");
    },
    onPublishStart: (files) => {
      claimFiles(files);
      progress.enter("publishing");
    }
  });
  const showRepairState = (repair: RarRepair): void => {
    if (repair.settled) return;
    const { nested, ownerPath } = repair.request;
    const name = path.basename(repair.archivePath);
    emitProgress(
      extracted + failed,
      nested ? `nested: ${name}` : name,
      "extracting",
      0,
      Date.now() - repair.since,
      { activity: repair.state === "repairing" ? "repairing" : "repair_wait", percentKnown: false },
      nested ? { nestedCurrent: 1, nestedTotal: 1, ...(ownerPath ? { parentArchiveName: path.basename(ownerPath) } : {}) } : undefined,
      repair.archivePath
    );
  };
  if (repairs !== options.repairs) repairs.subscribe(showRepairState);
  const openRepair = async (
    archivePath: string,
    error: unknown,
    passwords: string[],
    nestedKey?: string
  ): Promise<"opened" | "exhausted" | "unavailable"> => {
    if (!isRepairableError(error) || !isRarArchivePath(archivePath)) return "unavailable";
    const volumes = await collectRarVolumes(archivePath);
    const intactVolumes = (error as ExtractionErrorWithHints).intactVolumes || [];
    let repairable = false;
    for (const volume of excludeIntactVolumes(volumes, intactVolumes)) {
      repairable = await hasRarRecoveryRecord(volume, passwords, options.signal);
      if (repairable) break;
    }
    const command = repairable ? await findRarRepairCommand(archivePath) : undefined;
    if (!command) return "unavailable";
    if (await hasFailedRepair(volumes)) {
      emitExtractLog(options.onLog, "INFO", `RAR-Wiederherstellung übersprungen, unveränderte Dateien waren bereits nicht reparierbar: archive=${path.basename(archivePath)}`);
      return "exhausted";
    }
    const ownerName = nestedKey === undefined ? undefined : owningArchiveName(nestedKey);
    const knownOwners = [...candidates, ...repairs.all.flatMap(({ request }) => request.ownerPath ?? [])];
    showRepairState(repairs.open({
      archivePath,
      nested: nestedKey !== undefined,
      ownerPath: ownerName === undefined ? undefined : knownOwners.find((ownerPath) => path.basename(ownerPath) === ownerName),
      volumes,
      intactVolumes,
      passwords,
      command,
      failure: error,
      log: (level, message) => emitExtractLog(options.onLog, level, message),
      terminate: killProcessTree
    }));
    return "opened";
  };
  const failureAfterRepair = async (repair: RarRepair | undefined, error: unknown): Promise<unknown> => {
    if (!repair || isExtractAbortError(String(error))) return error;
    if (repair.state === "repaired") {
      if (provesDamagedCopy(error)) await repair.reject(error);
      else repair.discard(error);
    }
    return isRepairableError(error) ? repair.request.failure : error;
  };
  const finishSuccessfulRepair = async (repair: RarRepair): Promise<void> => {
    repair.confirm();
    if (repair.filesKey) options.repairedArchives?.add(repair.filesKey);
    await repairs.finish(repair);
  };
  const wasExtractedFromRepairedCopy = async (archivePath: string): Promise<boolean> => {
    if (!options.repairedArchives?.size || !isRarArchivePath(archivePath)) return false;
    const files = await describeRarSet(await collectRarVolumes(archivePath));
    return files !== null && options.repairedArchives.has(files.key);
  };
  const readArchive = <T>(archivePath: string, repair: RarRepair | undefined, operation: (readablePath: string) => Promise<T>): Promise<T> =>
    repair ? operation(repair.repairedPath) : withRarVolumeAliases(archivePath, operation, options.signal);
  const notifyNestedExtracted = async (archivePath: string): Promise<void> => {
    try {
      await options.onNestedArchiveExtracted?.(archivePath);
    } catch (callbackError) {
      if (isExtractAbortError(String(callbackError))) throw callbackError;
      emitExtractLog(options.onLog, "WARN", `Nachbearbeitung nach dem Entpacken fehlgeschlagen: archive=${path.basename(archivePath)}, reason=${cleanErrorText(String(callbackError))}`);
    }
  };
  const logUnusedAudioCleanup = (archivePath: string, reason: string): null => {
    if (options.audioCleanup) emitExtractLog(options.onLog, "INFO", describeSkippedAudioCleanup(archivePath, reason));
    return null;
  };
  const localAudioSkipCache = options.audioCleanup ? (options.audioCleanup.skipCache ?? new StreamedAudioSkipCache()) : undefined;
  const extractWithAudioCleanup = async (
    archivePath: string,
    stagingDir: string,
    relativeRoot: string,
    archiveConflictMode: ConflictMode,
    passwords: string[],
    progress: ArchiveProgress
  ): Promise<string | null> => {
    if (!options.audioCleanup) return null;
    const audioCleanup: AudioCleanupDuringExtraction = options.audioCleanup.skipCache
      ? options.audioCleanup
      : { ...options.audioCleanup, skipCache: localAudioSkipCache };
    const notUsed = (reason: string): null => logUnusedAudioCleanup(archivePath, reason);
    if (!isRarArchivePath(archivePath)) return notUsed("kein RAR-Archiv");
    if (packageNeedsFlatMode) return notUsed("flacher Entpackmodus");
    if (extractorBackendModeForArchive(archivePath) !== "legacy") return notUsed("Java-Entpacker eingestellt");
    const command = await resolveExtractorCommand(archivePath);
    if (!isRarNativeCommand(command) || /^winrar/i.test(path.basename(command))) {
      return notUsed(`Rar.exe oder UnRAR.exe nicht gefunden, Entpacker=${path.basename(command)}`);
    }
    const parsePercent = createProgressParser();
    let maxPercent = -1;
    const reportPercent = (percent: number): void => {
      if (!Number.isFinite(percent) || percent <= maxPercent) return;
      maxPercent = percent;
      progress.report(percent);
    };
    const streamed = await extractVideoWithSingleAudioTrack({
      command,
      switches: externalExtractorSupportsPerfFlags && shouldUseExtractorPerformanceFlags()
        ? ["-idc", "-c-", extractorThreadSwitch(Boolean(options.hybridMode), options.extractCpuPriority)]
        : [],
      archivePath,
      archiveBytes: await computeArchiveSetBytesAsync(archivePath),
      outputDir: stagingDir,
      relativeRoot,
      passwords,
      cleanup: audioCleanup,
      timeoutMs: await computeExtractTimeoutMs(archivePath),
      signal: options.signal,
      cpuPriority: options.extractCpuPriority,
      isUnencrypted: () => isUnencryptedRarArchive(archivePath, options.signal),
      existingOutputSize: archiveConflictMode === "skip" || archiveConflictMode === "ask"
        ? (relativePath) => fs.promises.stat(toWindowsLongPathIfNeeded(path.join(options.targetDir, relativePath))).then((stat) => stat.size, () => null)
        : undefined,
      terminate: killProcessTree,
      onExtractorOutput: (text) => {
        const percent = parsePercent(text);
        if (percent !== null) reportPercent(percent);
      },
      onProgressPercent: reportPercent,
      onPhase: (phase) => progress.enter(phase),
      onLog: (level, message) => emitExtractLog(options.onLog, level, message),
      beginAttempt: (password) => {
        const attempt = beginPasswordAttempt({
          packageId: options.packageId, archivePath, backend: "legacy/stream", password,
          attempt: passwords.indexOf(password) + 1, total: passwords.length
        });
        return (outcome) => finishPasswordAttempt(attempt, outcome);
      }
    });
    if (!streamed) {
      return null;
    }
    audioCleanup.onCleaned(streamed.video);
    return streamed.password;
  };

  const extractOneNestedArchive = async (
    nestedArchive: string,
    depth: number,
    group: NestedProgressGroup
  ): Promise<boolean> => {
    if (depth >= 5 || options.signal?.aborted) return false;
    const { nestedName, safeNestedRelDir, nestedKey } = nestedKeyForPath(nestedArchive);
    const repair = repairs.find(nestedArchive);
    if (resumeCompleted.has(nestedKey) || inFlightNestedKeys.has(nestedKey) || repair?.settled === false) {
      return false;
    }
    inFlightNestedKeys.add(nestedKey);
    const slot = slots.createSlot();
    const nested: NestedArchive = group.begin(nestedName, nestedArchive, depth === 0);
    const { progress } = nested;
    let nestedState = "";
    try {
      nestedState = `${learnedPassword}\n${await describeArchiveFiles(nestedArchive)}`;
      if (!repair && failedNested.get(nestedKey)?.damagedState === nestedState) return false;
      if (!repair && await wasExtractedFromRepairedCopy(nestedArchive)) {
        resumeCompleted.add(nestedKey);
        return false;
      }
      if (repair?.state === "failed") throw repair.request.failure;
      await slot.acquire();
      if (options.cleanupMode === "delete") {
        try {
          await checkDiskSpaceForExtraction(options.targetDir, [nestedArchive]);
        } catch (spaceError) {
          emitExtractLog(options.onLog, "WARN", `Nested-Extraction Disk-Space-Check fehlgeschlagen (${nestedName}): ${String(spaceError)}`);
          rememberFailedNested(nestedKey, nestedName);
          return false;
        }
      }
      progress.enter("opening");
      const hybrid = Boolean(options.hybridMode);
      logger.info(`Nested-Entpacke (Ebene ${depth + 1}): ${nestedName} -> ${options.targetDir}${hybrid ? " (hybrid)" : ""}`);
      const ext = path.extname(nestedArchive).toLowerCase();
      const publishedFiles = await withStagedExtraction(options.targetDir, options.conflictMode, async (stagingDir, resetStage) => {
        const nestedStagingDir = safeNestedRelDir ? path.join(stagingDir, safeNestedRelDir) : stagingDir;
        const prepareNestedStaging = async (): Promise<void> => {
          if (safeNestedRelDir) {
            await fs.promises.mkdir(nestedStagingDir, { recursive: true });
          }
        };
        await prepareNestedStaging();
        const resetNestedStage = async (): Promise<void> => {
          await resetStage();
          await prepareNestedStaging();
        };
        if (ext === ".zip" && !(await shouldPreferExternalZip(nestedArchive))) {
          logUnusedAudioCleanup(nestedArchive, "kein RAR-Archiv");
          try {
            progress.enter("extracting");
            await extractZipArchive(nestedArchive, nestedStagingDir, "overwrite", options.signal, (percent) => progress.report(percent));
          } catch (zipErr) {
            if (!shouldFallbackToExternalZip(zipErr)) throw zipErr;
            const usedPw = await runExternalExtract(nestedArchive, nestedStagingDir, "overwrite", passwordCandidates, listenToTool(progress), options.signal, hybrid, false, undefined, options.onLog, resetNestedStage, { packageId: options.packageId });
            rememberLearnedPassword(usedPw);
          }
        } else {
          currentExtractCpuPriority = normalizeToolCpuPriority(options.extractCpuPriority);
          const nestedFilenamePasswords = archiveFilenamePasswords(nestedName);
          const nestedNonEmptyBase = passwordCandidates.filter((p) => p !== "");
          const nestedOrderedNonEmpty = learnedPassword
            ? [learnedPassword, ...nestedNonEmptyBase.filter((p) => p !== learnedPassword), ...nestedFilenamePasswords]
            : [...nestedFilenamePasswords, ...nestedNonEmptyBase];
          const nestedPasswordCandidates = learnedPassword
            ? Array.from(new Set([...nestedOrderedNonEmpty, ""]))
            : Array.from(new Set(["", ...nestedOrderedNonEmpty]));
          const usedPw = await readArchive(nestedArchive, repair, async (readableNestedArchive) => {
            const cleanedPassword = repair ? null : await extractWithAudioCleanup(
              readableNestedArchive,
              nestedStagingDir,
              safeNestedRelDir,
              options.conflictMode,
              nestedPasswordCandidates,
              progress
            );
            if (cleanedPassword !== null) return cleanedPassword;
            if (options.audioCleanup) {
              progress.enter("opening");
              await resetNestedStage();
            }
            return runExternalExtract(
              readableNestedArchive,
              nestedStagingDir,
              "overwrite",
              nestedPasswordCandidates,
              listenToTool(progress),
              options.signal,
              hybrid,
              false,
              undefined,
              options.onLog,
              resetNestedStage,
              { packageId: options.packageId }
            );
          });
          rememberLearnedPassword(usedPw);
        }
        progress.complete();
      }, options.signal, options.publishOutput, publishPhases(progress, slot, (files) => rememberOrigin(files, nestedKey)));
      const publishedArchives = new Set(publishedFiles.filter(isArchiveVolumeName).map((file) => pathSetKey(path.join(options.targetDir, file))));
      rememberOrigin(publishedFiles, nestedKey);
      committedOutputCount += publishedFiles.length;
      extracted += 1;
      extractedArchives.add(nestedArchive);
      resumeCompleted.add(nestedKey);
      if (failedNested.get(nestedKey)?.counted) failed -= 1;
      failedNested.delete(nestedKey);
      repairs.nestedFailures.delete(nestedKey);
      await queueResumeStateWrite();
      logger.info(`Nested-Entpacken erfolgreich (Ebene ${depth + 1}): ${nestedName}`);
      if (repair) {
        await finishSuccessfulRepair(repair);
      }
      if (options.cleanupMode !== "none") {
        progress.enter("cleaning");
        await cleanupArchives([nestedArchive], options.cleanupMode);
      }
      slot.release();
      if (publishedArchives.size > 0) progress.enter("scanning");
      const childArchives = (publishedArchives.size > 0 ? await findNestedArchiveCandidates(path.dirname(nestedArchive)) : []).filter((child) => {
        if (!publishedArchives.has(pathSetKey(child))) return false;
        const childInfo = nestedKeyForPath(child);
        return !resumeCompleted.has(childInfo.nestedKey) && !inFlightNestedKeys.has(childInfo.nestedKey);
      });
      let descendedChild = false;
      if (childArchives.length > 0 && depth + 1 < 5) {
        for (const childArchive of childArchives) {
          if (options.signal?.aborted) throw new Error("aborted:extract");
          const childOk = await extractOneNestedArchive(childArchive, depth + 1, group);
          if (childOk) descendedChild = true;
        }
      }
      if (!descendedChild && options.onNestedArchiveExtracted) {
        progress.enter("publishing");
        await notifyNestedExtracted(nestedArchive);
      }
      return true;
    } catch (caughtError) {
      slot.release();
      const nestedErr = await failureAfterRepair(repair, caughtError);
      const errText = String(nestedErr);
      if (isExtractAbortError(errText)) throw new Error("aborted:extract");
      if (isNoExtractorError(errText)) {
        if (!resumeCompleted.has(nestedKey)) rememberFailedNested(nestedKey, nestedName);
        logger.warn(`Nested-Extraction: Kein Extractor, übersprungen`);
        noExtractorEncountered = true;
        return false;
      }
      if (!repair && !resumeCompleted.has(nestedKey)) {
        const repairPasswords = [...new Set([learnedPassword, ...passwordCandidates, ...archiveFilenamePasswords(nestedName)])];
        if (await openRepair(nestedArchive, nestedErr, repairPasswords, nestedKey) === "opened") return false;
      }
      const nestedCategory = classifyExtractionError(nestedErr);
      if (!failedNested.get(nestedKey)?.counted) failed += 1;
      if (!resumeCompleted.has(nestedKey)) {
        const damaged = nestedCategory === "crc_error" || nestedCategory === "wrong_password" || nestedCategory === "missing_parts";
        rememberFailedNested(nestedKey, nestedName, true, damaged ? nestedState : "");
      }
      lastError = errText;
      logger.error(`Nested-Entpack-Fehler ${nestedName} [${nestedCategory}]: ${errText}`);
      return false;
    } finally {
      group.end(nested);
      inFlightNestedKeys.delete(nestedKey);
      slot.release();
      if (repair) await repairs.finish(repair);
    }
  };
  const runNestedExtractionPass = (parentArchiveName?: string, knownArchives?: string[]): Promise<number> => {
    const run = async (): Promise<number> => {
      if (options.extractNested === false) return 0;
      if (options.signal?.aborted) throw new Error("aborted:extract");
      let totalPassExtracted = 0;
      try {
        for (let round = 0; round < 5; round += 1) {
          const allNestedCandidates = round === 0 && knownArchives ? knownArchives : await findNestedArchiveCandidates(options.targetDir);
          const archivesOfThisRun = new Set(candidates.map(pathSetKey));
          const nestedCandidates = allNestedCandidates.filter((nestedArchive) => {
            const { nestedKey } = nestedKeyForPath(nestedArchive);
            return !archivesOfThisRun.has(pathSetKey(nestedArchive))
              && !resumeCompleted.has(nestedKey) && !inFlightNestedKeys.has(nestedKey) && repairs.find(nestedArchive)?.settled !== false;
          });
          if (nestedCandidates.length === 0) {
            break;
          }
          nestedCandidates.sort((a, b) => b.split(/[\\/]/).length - a.split(/[\\/]/).length || a.localeCompare(b));
          const parentNames = nestedCandidates.map((nestedArchive) => {
            const owner = owningArchiveName(nestedKeyForPath(nestedArchive).nestedKey);
            return owner !== undefined && archivesAwaitingNested.has(owner) ? owner : parentArchiveName;
          });
          if (round > 0 && !parentNames.includes(parentArchiveName)) break;
          if (options.cleanupMode !== "delete") {
            try {
              await checkDiskSpaceForExtraction(options.targetDir, nestedCandidates);
            } catch (spaceError) {
              emitExtractLog(options.onLog, "WARN", `Nested-Extraction Disk-Space-Check fehlgeschlagen: ${String(spaceError)}`);
              for (const nestedArchive of nestedCandidates) {
                const { nestedKey, nestedName } = nestedKeyForPath(nestedArchive);
                if (!failedNested.has(nestedKey)) rememberFailedNested(nestedKey, nestedName);
              }
              break;
            }
          }
          const nestedTargetParallel = Math.min(3, maxParallel);
          const nestedParallelPlan = nestedTargetParallel > 1 && nestedCandidates.length > 1
            ? await computeEffectiveMaxParallel(options.targetDir, nestedCandidates, nestedTargetParallel, options.cleanupMode !== "delete")
            : { effectiveMaxParallel: 1, freeBytes: null, totalBytes: 0 };
          const nestedWorkerCount = Math.min(nestedParallelPlan.effectiveMaxParallel, nestedCandidates.length);
          logger.info(`Nested-Extraction (Runde ${round + 1}): ${nestedCandidates.length} Archive im Output gefunden${nestedWorkerCount > 1 ? ` (parallel=${nestedWorkerCount})` : ""}`);
          const groups = new Map([...new Set(parentNames)].map((parentName) => [parentName, new NestedProgressGroup(
            parentNames.filter((name) => name === parentName).length,
            parentName,
            (report) => emitProgress(
              extracted + failed,
              `nested: ${report.name}`,
              "extracting",
              report.percent,
              Date.now() - report.startedAt,
              describeProgress(report),
              {
                ...(report.parentArchiveName ? { parentArchiveName: report.parentArchiveName } : {}),
                nestedCurrent: report.current,
                nestedTotal: report.total,
                ...(report.itemPercent !== undefined ? { nestedItemPercent: report.itemPercent } : {})
              },
              report.archivePath
            )
          )] as const));
          const extractCandidate = async (nestedArchive: string): Promise<boolean> => {
            const parentName = parentNames[nestedCandidates.indexOf(nestedArchive)];
            const group = groups.get(parentName)!;
            const exists = await fileExistsAsync(nestedArchive);
            const ok = exists && await extractOneNestedArchive(nestedArchive, 0, group);
            if (!exists) group.skip();
            if (parentName !== undefined && groups.size > 1 && group.finished) archivesAwaitingNested.get(parentName)?.();
            return ok;
          };
          let roundExtracted = 0;
          if (nestedWorkerCount <= 1) {
            for (const nestedArchive of nestedCandidates) {
              if (options.signal?.aborted || noExtractorEncountered) break;
              if (await extractCandidate(nestedArchive)) roundExtracted += 1;
            }
          } else {
            let parallelNestedQueue = nestedCandidates;
            if (passwordCandidates.length > 1 && !learnedPassword && !await isUnencryptedRarArchive(nestedCandidates[0], options.signal)) {
              if (await extractCandidate(nestedCandidates[0])) roundExtracted += 1;
              parallelNestedQueue = nestedCandidates.slice(1);
            }
            if (parallelNestedQueue.length > 0 && !options.signal?.aborted && !noExtractorEncountered) {
              let nextIdx = 0;
              let nestedAbortError: Error | null = null;
              const nestedWorker = async (): Promise<void> => {
                while (nextIdx < parallelNestedQueue.length && !nestedAbortError && !noExtractorEncountered) {
                  if (options.signal?.aborted) break;
                  const idx = nextIdx;
                  nextIdx += 1;
                  try {
                    if (await extractCandidate(parallelNestedQueue[idx])) roundExtracted += 1;
                  } catch (err) {
                    const errText = String(err);
                    if (isExtractAbortError(errText)) {
                      nestedAbortError = err instanceof Error ? err : new Error(errText);
                      break;
                    }
                  }
                }
              };
              const workerCount = Math.min(nestedWorkerCount, parallelNestedQueue.length);
              await Promise.all(Array.from({ length: workerCount }, () => nestedWorker()));
              if (nestedAbortError) throw nestedAbortError;
            }
          }
          totalPassExtracted += roundExtracted;
          if (roundExtracted === 0 || noExtractorEncountered) {
            break;
          }
        }
        if (options.signal?.aborted) throw new Error("aborted:extract");
        if (!parentArchiveName && totalPassExtracted > 0) {
          emitProgress(extracted + failed, "nested:done", "extracting", 100, 0, undefined, { nestedPassDone: true, nestedFailed: failedNested.size, nestedFailedNames: [...failedNested.values()].map((entry) => entry.name) });
        }
      } catch (nestedError) {
        const errText = String(nestedError);
        if (isExtractAbortError(errText)) throw new Error("aborted:extract");
        logger.warn(`Nested-Extraction Fehler: ${cleanErrorText(errText)}`);
      }
      return totalPassExtracted;
    };
    const next = nestedExtractionChain.catch(() => undefined).then(run);
    nestedExtractionChain = next;
    return next;
  };

  const extractRepairedNestedArchives = async (): Promise<void> => {
    for (const repair of repairs.settled.filter(({ request }) => request.nested)) {
      const { ownerPath } = repair.request;
      const ownerName = ownerPath && path.basename(ownerPath);
      await runNestedExtractionPass(ownerName, [repair.archivePath]);
      await repairs.finish(repair);
      if (!ownerName || repairs.ofOuterArchive(ownerPath).length > 0) continue;
      emitProgress(extracted + failed, ownerName, "extracting", 100, undefined, undefined, { archiveDone: true, archiveSuccess: true, ...describeFailedNested(ownerName) }, ownerPath);
    }
  };

  const forgetNestedResults = (archivePath: string, publishedFiles: string[]): void => {
    if (!repeatedArchives.has(pathSetKey(archivePath))) return;
    for (const file of publishedFiles.filter(isArchiveVolumeName)) {
      const nestedArchive = path.join(options.targetDir, file);
      resumeCompleted.delete(nestedKeyForPath(nestedArchive).nestedKey);
      if (extractedArchives.delete(nestedArchive)) extracted -= 1;
    }
  };

  const extractSingleArchive = async (archivePath: string, onNestedStage?: () => void): Promise<void> => {
    const slot = slots.createSlot();
    const repair = repairs.find(archivePath);
    try {
      if (repair?.state !== "failed") await slot.acquire();
      await extractSingleArchiveWithSlot(archivePath, slot, onNestedStage, repair);
    } finally {
      archivesAwaitingNested.delete(path.basename(archivePath));
      slot.release();
      if (repair) await repairs.finish(repair);
    }
  };

  const extractSingleArchiveWithSlot = async (
    archivePath: string,
    slot: ExtractionSlot,
    onNestedStage?: () => void,
    repair?: RarRepair
  ): Promise<void> => {
    if (options.signal?.aborted) {
      throw new Error("aborted:extract");
    }
    if (noExtractorEncountered) {
      throw new Error("noextractor:skipped");
    }
    const archiveName = path.basename(archivePath);
    const archiveResumeKey = archiveNameKey(archiveName);
    const archiveStartedAt = Date.now();
    const startedCurrent = extracted + failed;
    if (lastArchiveFinishedAt !== null) {
      logger.info(`Extract-Trace Gap: before=${archiveName}, prevDoneToStartMs=${archiveStartedAt - lastArchiveFinishedAt}, progress=${startedCurrent}/${candidates.length}`);
    }
    let reached99At: number | null = null;
    const progress = new ArchiveProgress((state) => {
      if (reached99At === null && state.percent >= 99) {
        reached99At = Date.now();
        logger.info(`Extract-Trace 99%: archive=${archiveName}, elapsedMs=${reached99At - archiveStartedAt}`);
      }
      emitProgress(extracted + failed, archiveName, "extracting", state.percent, Date.now() - archiveStartedAt, describeProgress(state), undefined, archivePath);
    });
    const claimNestedArchives = (files: string[]): void => {
      if (!files.some(isArchiveVolumeName)) return;
      rememberOrigin(files, archiveName);
      archivesAwaitingNested.set(archiveName, () => emitProgress(
        extracted + failed, archiveName, "extracting", progress.state.percent, Date.now() - archiveStartedAt, describeProgress(progress.state), undefined, archivePath
      ));
    };
    let publishedArchives = false;
    let archiveOutcome: "success" | "failed" | "skipped" | "repair" = "failed";
    let archiveOutputCount = 0;
    const isGenericSplit = /\.\d{3}$/i.test(archiveName) && !/\.(zip|7z)\.\d{3}$/i.test(archiveName);
    if (isGenericSplit) {
      const sig = await detectArchiveSignature(archivePath);
      if (!sig) {
        logger.info(`Generische Split-Datei übersprungen (keine Archiv-Signatur): ${archiveName}`);
        extracted += 1;
        resumeCompleted.add(archiveResumeKey);
        skippedNonArchives.add(pathSetKey(archivePath));
        await writeExtractResumeState(options.packageDir, resumeCompleted, options.packageId);
        archiveOutcome = "skipped";
        const skippedAt = Date.now();
        lastArchiveFinishedAt = skippedAt;
        logger.info(`Extract-Trace Archiv Übersprungen: archive=${archiveName}, ms=${skippedAt - archiveStartedAt}, reason=no-signature`);
        emitProgress(extracted + failed, archiveName, "extracting", 100, skippedAt - archiveStartedAt, undefined, { archiveDone: true, archiveSkipped: true }, archivePath);
        return;
      }
      logger.info(`Generische Split-Datei verifiziert (Signatur: ${sig}): ${archiveName}`);
    }

    const hybrid = Boolean(options.hybridMode);
    const filenamePasswords = archiveFilenamePasswords(archiveName);
    const nonEmptyBasePasswords = passwordCandidates.filter((p) => p !== "");
    const orderedNonEmpty = learnedPassword
      ? [learnedPassword, ...nonEmptyBasePasswords.filter((p) => p !== learnedPassword), ...filenamePasswords]
      : [...filenamePasswords, ...nonEmptyBasePasswords];
    const archivePasswordCandidates = learnedPassword
      ? Array.from(new Set([...orderedNonEmpty, ""]))
      : Array.from(new Set(["", ...orderedNonEmpty]));
    const toolProgress = listenToTool(progress, (attempt, total) => {
      if (total > 1) {
        options.onLog?.("INFO", `Passwort-Versuch ${attempt}/${total}: archive=${archiveName}, password=<redacted>`);
      }
    });
    let completedViaChunkedFallback = false;
    try {
      if (repair?.state === "failed") throw repair.request.failure;
      let chunkedFallbackPlan: RarChunkedExtractionPlan | null = null;
      if (options.cleanupMode === "delete" || addedArchives.has(pathSetKey(archivePath))) {
        try {
          await checkDiskSpaceForExtraction(options.targetDir, [archivePath], archiveSizeCaches);
        } catch (spaceError) {
          if (options.cleanupMode === "delete" && classifyExtractionError(spaceError) === "disk_full" && isRarArchivePath(archivePath)) {
            chunkedFallbackPlan = await planChunkedRarExtraction(
              repair?.repairedPath || archivePath,
              options.targetDir,
              archivePasswordCandidates,
              resumeCompleted,
              archiveResumeKey,
              options.signal,
              options.onLog
            );
            if (!chunkedFallbackPlan) {
              throw spaceError;
            }
          } else {
            throw spaceError;
          }
        }
      }
      progress.enter("opening");
      logger.info(`Entpacke Archiv: ${path.basename(archivePath)} -> ${options.targetDir}${reservesCoresForDownloads(hybrid) ? " (Downloads aktiv, weniger Threads)" : ""}${chunkedFallbackPlan ? " (chunked fallback)" : ""}`);
      options.onLog?.("INFO", `Entpacke Archiv: ${path.basename(archivePath)} -> ${options.targetDir}${reservesCoresForDownloads(hybrid) ? " (Downloads aktiv, weniger Threads)" : ""}${chunkedFallbackPlan ? " (chunked fallback)" : ""}`);
      const emptyArchivePasswordCount = archivePasswordCandidates.filter((candidate) => candidate === "").length;
      options.onLog?.("INFO", `Archiv-Passwortliste: archive=${archiveName}, passwordCount=${archivePasswordCandidates.length}, redacted=true, emptyCandidates=${emptyArchivePasswordCount}`);
      currentExtractCpuPriority = normalizeToolCpuPriority(options.extractCpuPriority);
      const ext = path.extname(archivePath).toLowerCase();
      const archiveConflictMode = options.overwriteArchives?.has(pathSetKey(path.resolve(archivePath)))
        ? "overwrite"
        : options.conflictMode;
      const rawOutputSubdir = String(options.outputSubdir || "").trim();
      const normalizedOutputSubdir = rawOutputSubdir ? path.normalize(rawOutputSubdir).replace(/^[\\/]+/, "") : "";
      const safeOutputSubdir = normalizedOutputSubdir && normalizedOutputSubdir !== "." && !normalizedOutputSubdir.startsWith("..") && !path.isAbsolute(normalizedOutputSubdir)
        ? normalizedOutputSubdir
        : "";
      if (chunkedFallbackPlan) {
        completedViaChunkedFallback = true;
        logUnusedAudioCleanup(archivePath, "stückweise entpackt wegen knappem Speicherplatz");
        const { rarCommand, groups, totalArchiveBytes, listingPassword } = chunkedFallbackPlan;
        let chunkPasswords = listingPassword
          ? prioritizePassword(archivePasswordCandidates, listingPassword)
          : [...archivePasswordCandidates];
        if (listingPassword) {
          rememberLearnedPassword(listingPassword);
        }
        const chunkPrefix = `chunk:${archiveResumeKey}:`;
        const chunkKeyFor = (groupKey: string): string => archiveNameKey(`${chunkPrefix}${groupKey}`);
        const totalGroups = groups.length;
        let completedBytes = 0;
        let completedGroupCount = 0;
        const remainingGroups: RarChunkGroup[] = [];
        for (const group of groups) {
          if (resumeCompleted.has(chunkKeyFor(group.key))) {
            completedBytes += group.totalBytes;
            completedGroupCount += 1;
          } else {
            remainingGroups.push(group);
          }
        }
        const completedPercent = (): number => mapBatchPercent(0, {
          completedBytes, batchBytes: 0, totalBytes: totalArchiveBytes,
          completedGroups: completedGroupCount, batchGroups: 0, totalGroups
        });
        if (completedGroupCount > 0) {
          progress.setBase(completedPercent());
          logger.info(`Chunked-Extraction Resume: archive=${archiveName}, bereitsFertig=${completedGroupCount}/${totalGroups}, verbleibend=${remainingGroups.length}`);
          options.onLog?.("INFO", `Chunked-Extraction Resume: archive=${archiveName}, bereitsFertig=${completedGroupCount}/${totalGroups}, verbleibend=${remainingGroups.length}`);
        } else {
          logger.info(`Chunked-Extraction Start: archive=${archiveName}, gruppen=${totalGroups}, gesamt=${humanSizeGB(totalArchiveBytes)}`);
          options.onLog?.("INFO", `Chunked-Extraction Start: archive=${archiveName}, gruppen=${totalGroups}, gesamt=${humanSizeGB(totalArchiveBytes)}`);
        }

        const batchTimeoutMs = await computeExtractTimeoutMs(archivePath, archiveSizeCaches);
        let batchIndex = 0;
        while (remainingGroups.length > 0) {
          if (options.signal?.aborted) {
            throw new Error("aborted:extract");
          }
          await slot.acquire();
          const currentFreeBytes = await getFreeDiskBytes(options.targetDir);
          const firstGroupNeeded = computeRequiredExtractBytes(remainingGroups[0].totalBytes);
          if (currentFreeBytes !== null && currentFreeBytes < firstGroupNeeded) {
            const msg = `Nicht genug Speicherplatz für Chunk-Batch: ${humanSizeGB(firstGroupNeeded)} benötigt, ${humanSizeGB(currentFreeBytes)} frei`;
            logger.warn(`Chunked-Extraction pausiert (${archiveName}): ${msg} (${completedGroupCount}/${totalGroups} Gruppen gesichert)`);
            options.onLog?.("WARN", `Chunked-Extraction pausiert (${archiveName}): ${msg} (${completedGroupCount}/${totalGroups} Gruppen gesichert)`);
            throw new ExtractionError(msg, "disk_full");
          }
          const largestRemainingBytes = Math.max(...remainingGroups.map((group) => group.totalBytes));
          const batchBudget = computeRarChunkBatchBudget(currentFreeBytes, largestRemainingBytes);
          const batchGroups: RarChunkGroup[] = [];
          let batchBytes = 0;
          for (const candidateGroup of remainingGroups) {
            if (batchGroups.length === 0) {
              batchGroups.push(candidateGroup);
              batchBytes += candidateGroup.totalBytes;
              continue;
            }
            const nextBytes = batchBytes + candidateGroup.totalBytes;
            if (nextBytes > batchBudget) {
              break;
            }
            if (currentFreeBytes !== null && computeRequiredExtractBytes(nextBytes) > currentFreeBytes) {
              break;
            }
            batchGroups.push(candidateGroup);
            batchBytes = nextBytes;
          }
          const batchRequiredBytes = computeRequiredExtractBytes(batchBytes);
          if (currentFreeBytes !== null && currentFreeBytes < batchRequiredBytes) {
            const msg = `Nicht genug Speicherplatz für Chunk-Batch: ${humanSizeGB(batchRequiredBytes)} benötigt, ${humanSizeGB(currentFreeBytes)} frei`;
            throw new ExtractionError(msg, "disk_full");
          }

          batchIndex += 1;
          const batchEntryNames = batchGroups.flatMap((group) => group.entries.map((entry) => entry.name));
          logger.info(`Chunk-Batch ${batchIndex}: archive=${archiveName}, gruppen=${batchGroups.length}, dateien=${batchEntryNames.length}, größe=${humanSizeGB(batchBytes)}, frei=${currentFreeBytes !== null ? humanSizeGB(currentFreeBytes) : "unbekannt"}`);
          options.onLog?.("INFO", `Chunk-Batch ${batchIndex}: archive=${archiveName}, gruppen=${batchGroups.length}, dateien=${batchEntryNames.length}, größe=${humanSizeGB(batchBytes)}, frei=${currentFreeBytes !== null ? humanSizeGB(currentFreeBytes) : "unbekannt"}`);

          const batch = {
            completedBytes, batchBytes, totalBytes: totalArchiveBytes,
            completedGroups: completedGroupCount, batchGroups: batchGroups.length, totalGroups
          };
          progress.enter("opening");
          const flatResult = { needed: false };
          let batchUsedPassword = "";
          const batchFiles = await withStagedExtraction(options.targetDir, archiveConflictMode, async (stagingDir, resetStage) => {
            const extractStagingDir = safeOutputSubdir ? path.join(stagingDir, safeOutputSubdir) : stagingDir;
            const prepareExtractStaging = async (): Promise<void> => {
              if (safeOutputSubdir) {
                await fs.promises.mkdir(extractStagingDir, { recursive: true });
              }
            };
            await prepareExtractStaging();
            const resetExtractStage = async (): Promise<void> => {
              await resetStage();
              await prepareExtractStaging();
            };
            batchUsedPassword = await readArchive(
              archivePath,
              repair,
              (readableArchivePath) => runRarChunkBatchExtract(
                rarCommand,
                readableArchivePath,
                batchEntryNames,
                extractStagingDir,
                chunkPasswords,
                { ...toolProgress, onPercent: (percent) => progress.report(mapBatchPercent(percent, batch)) },
                options.signal,
                batchTimeoutMs,
                hybrid,
                packageNeedsFlatMode,
                flatResult,
                options.onLog,
                resetExtractStage,
                { packageId: options.packageId }
              )
            );
            progress.report(mapBatchPercent(100, batch));
          }, options.signal, options.publishOutput, publishPhases(progress, slot, claimNestedArchives));
          slot.release();
          forgetNestedResults(archivePath, batchFiles);
          claimNestedArchives(batchFiles);

          if (batchFiles.length === 0) {
            throw new Error(`Chunk-Batch ${batchIndex} lieferte keine entpackten Dateien (${archiveName})`);
          }
          archiveOutputCount += batchFiles.length;
          if (flatResult.needed) packageNeedsFlatMode = true;
          if (batchUsedPassword) {
            rememberLearnedPassword(batchUsedPassword);
            chunkPasswords = prioritizePassword(chunkPasswords, batchUsedPassword);
          }

          remainingGroups.splice(0, batchGroups.length);
          for (const group of batchGroups) {
            resumeCompleted.add(chunkKeyFor(group.key));
            completedBytes += group.totalBytes;
            completedGroupCount += 1;
          }
          await queueResumeStateWrite();
          progress.setBase(completedPercent());

          let nestedExtractedInBatch = 0;
          if (options.extractNested !== false && batchFiles.some(isArchiveVolumeName)) {
            progress.enter("scanning");
            nestedExtractedInBatch = await runNestedExtractionPass(archiveName);
          }
          if (nestedExtractedInBatch === 0 && options.onNestedArchiveExtracted) {
            progress.enter("publishing");
            await notifyNestedExtracted(archivePath);
          }
        }

        const chunkKeyPrefixLower = archiveNameKey(chunkPrefix);
        for (const existingKey of Array.from(resumeCompleted.values())) {
          if (existingKey.startsWith(chunkKeyPrefixLower)) {
            resumeCompleted.delete(existingKey);
          }
        }
      } else {
        const publishedFiles = await withStagedExtraction(options.targetDir, archiveConflictMode, async (stagingDir, resetStage) => {
          const extractStagingDir = safeOutputSubdir ? path.join(stagingDir, safeOutputSubdir) : stagingDir;
          const prepareExtractStaging = async (): Promise<void> => {
            if (safeOutputSubdir) {
              await fs.promises.mkdir(extractStagingDir, { recursive: true });
            }
          };
          await prepareExtractStaging();
          const resetExtractStage = async (): Promise<void> => {
            await resetStage();
            await prepareExtractStaging();
          };
          const extractExternally = (source: string, forceFlatMode: boolean, flatResult?: { needed: boolean }): Promise<string> => runExternalExtract(
            source, extractStagingDir, "overwrite", archivePasswordCandidates, toolProgress, options.signal, hybrid,
            forceFlatMode, flatResult, options.onLog, resetExtractStage, { packageId: options.packageId }
          );
          const extractInternally = (): Promise<void> => {
            progress.enter("extracting");
            return extractZipArchive(archivePath, extractStagingDir, "overwrite", options.signal, (percent) => progress.report(percent));
          };
          if (ext === ".zip") {
            logUnusedAudioCleanup(archivePath, "kein RAR-Archiv");
            if (await shouldPreferExternalZip(archivePath)) {
              try {
                rememberLearnedPassword(await extractExternally(archivePath, false));
              } catch (error) {
                if (!isNoExtractorError(String(error))) throw error;
                await resetExtractStage();
                await extractInternally();
              }
            } else {
              try {
                await extractInternally();
              } catch (error) {
                if (!shouldFallbackToExternalZip(error)) throw error;
                try {
                  rememberLearnedPassword(await extractExternally(archivePath, false));
                } catch (externalError) {
                  throw selectZipFallbackError(error, externalError);
                }
              }
            }
          } else {
            const flatResult = { needed: false };
            const usedPassword = await readArchive(archivePath, repair, async (readableArchivePath) => {
              const cleanedPassword = repair ? null : await extractWithAudioCleanup(
                readableArchivePath,
                extractStagingDir,
                safeOutputSubdir,
                archiveConflictMode,
                archivePasswordCandidates,
                progress
              );
              if (cleanedPassword !== null) return cleanedPassword;
              if (options.audioCleanup) {
                progress.enter("opening");
                await resetExtractStage();
              }
              return extractExternally(readableArchivePath, packageNeedsFlatMode, flatResult);
            });
            rememberLearnedPassword(usedPassword);
            if (flatResult.needed) packageNeedsFlatMode = true;
          }
          progress.complete();
        }, options.signal, options.publishOutput, publishPhases(progress, slot, claimNestedArchives));
        archiveOutputCount = publishedFiles.length;
        publishedArchives = publishedFiles.some(isArchiveVolumeName);
        forgetNestedResults(archivePath, publishedFiles);
        claimNestedArchives(publishedFiles);
      }
      committedOutputCount += archiveOutputCount;
      extracted += 1;
      extractedArchives.add(archivePath);
      failedArchiveCategories.delete(archivePath);
      resumeCompleted.add(archiveResumeKey);
      await queueResumeStateWrite();
      logger.info(`Entpacken erfolgreich: ${path.basename(archivePath)}`);
      options.onLog?.("INFO", `Entpacken erfolgreich: ${path.basename(archivePath)}`);
      if (repair) {
        await finishSuccessfulRepair(repair);
      }
      archiveOutcome = "success";
      const successAt = Date.now();
      const tailAfter99Ms = reached99At ? (successAt - reached99At) : -1;
      logger.info(`Extract-Trace Archiv Erfolg: archive=${archiveName}, totalMs=${successAt - archiveStartedAt}, tailAfter99Ms=${tailAfter99Ms >= 0 ? tailAfter99Ms : "n/a"}, pwCandidates=${archivePasswordCandidates.length}`);
      lastArchiveFinishedAt = successAt;
    } catch (caughtError) {
      slot.release();
      const error = await failureAfterRepair(repair, caughtError);
      const hintedError = error as ExtractionErrorWithHints;
      const errorCategory = classifyExtractionError(error);
      const baseErrorText = String(error);
      const errorText = hintedError?.jvmFailureReason && classifyExtractionError(baseErrorText) === "unknown"
        ? `${baseErrorText} | JVM: ${hintedError.jvmFailureReason}`
        : baseErrorText;
      if (isExtractAbortError(errorText)) {
        throw error;
      }
      const failure: ExtractArchiveFailureInfo = {
        archiveName,
        errorText,
        category: errorCategory,
        suggestRedownload: errorCategory === "crc_error" || hintedError?.suggestRedownload === true,
        jvmFailureReason: hintedError?.jvmFailureReason,
        intactVolumes: hintedError?.intactVolumes
      };
      const downloadFirst = !repair && await options.canDownloadAgain?.(failure) === true;
      let replacementQueued = downloadFirst && await options.onArchiveFailure?.(failure) === true;
      let repairFailed = repair?.final === true;
      if (!replacementQueued && !repair && !completedViaChunkedFallback) {
        const repairState = await openRepair(archivePath, error, archivePasswordCandidates);
        if (repairState === "opened") {
          archiveOutcome = "repair";
          return;
        }
        repairFailed = repairState === "exhausted";
      }
      failed += 1;
      lastError = errorText;
      failedArchiveCategories.set(archivePath, errorCategory);
      if (repairFailed) {
        failure.repairFailed = true;
        unrepairableArchives.add(archivePath);
      }
      if (!replacementQueued && (!downloadFirst || repairFailed)) {
        replacementQueued = await options.onArchiveFailure?.(failure) === true;
      }
      if (replacementQueued) replacedArchives.add(archivePath);
      logger.error(`Entpack-Fehler ${path.basename(archivePath)} [${errorCategory}]: ${errorText}`);
      options.onLog?.("ERROR", `Entpack-Fehler ${path.basename(archivePath)} [${errorCategory}]: ${errorText}`);
      if (errorCategory === "wrong_password" && learnedPassword) {
        learnedPassword = "";
        clearCachedPackagePassword(passwordCacheKey);
        logger.warn(`Passwort-Cache verworfen: ${passwordCacheLabel} (wrong_password)`);
        options.onLog?.("WARN", `Passwort-Cache verworfen: ${passwordCacheLabel} (wrong_password)`);
      }
      const failedAt = Date.now();
      const tailAfter99Ms = reached99At ? (failedAt - reached99At) : -1;
      logger.warn(`Extract-Trace Archiv Fehler: archive=${archiveName}, totalMs=${failedAt - archiveStartedAt}, tailAfter99Ms=${tailAfter99Ms >= 0 ? tailAfter99Ms : "n/a"}, category=${errorCategory}`);
      lastArchiveFinishedAt = failedAt;
      emitProgress(extracted + failed, archiveName, "extracting", progress.state.percent, Date.now() - archiveStartedAt, undefined, { archiveDone: true, archiveSuccess: false }, archivePath);
      if (isNoExtractorError(errorText)) {
        noExtractorEncountered = true;
      }
    } finally {
      if (lastArchiveFinishedAt === null || lastArchiveFinishedAt < archiveStartedAt) {
        lastArchiveFinishedAt = Date.now();
      }
      logger.info(`Extract-Trace Archiv Ende: archive=${archiveName}, outcome=${archiveOutcome}, elapsedMs=${lastArchiveFinishedAt - archiveStartedAt}, percent=${progress.state.percent}`);
    }
    if (archiveOutcome === "success") {
      if (options.onOuterArchiveExtracted) {
        progress.enter("cleaning");
        try {
          await options.onOuterArchiveExtracted(archivePath, { pending: publishedArchives && options.extractNested !== false, failedNames: describeFailedNested(archiveName).nestedFailedNames ?? [] });
        } catch (cleanupCallbackErr) {
          if (isExtractAbortError(String(cleanupCallbackErr))) {
            throw cleanupCallbackErr;
          }
          logger.warn(`onOuterArchiveExtracted Fehler (${archiveName}): ${cleanErrorText(String(cleanupCallbackErr))}`);
        }
      } else if (!skipOuterCleanup && options.cleanupMode === "delete" && !sourceAndTargetEqual && (archiveOutputCount > 0 || completedViaChunkedFallback)) {
        progress.enter("cleaning");
        inlineRemovedArchives += await cleanupArchives([archivePath], "delete");
        cleanedOuterArchives.add(pathSetKey(archivePath));
      }
      slot.release();
      if (options.extractNested !== false && publishedArchives) {
        progress.enter("scanning");
        onNestedStage?.();
        await runNestedExtractionPass(archiveName);
        const pendingRepairs = repairs.ofOuterArchive(archivePath);
        if (pendingRepairs.length > 0) {
          for (const pendingRepair of pendingRepairs) showRepairState(pendingRepair);
          return;
        }
      }
      emitProgress(extracted + failed, archiveName, "extracting", 100, Date.now() - archiveStartedAt, undefined, { archiveDone: true, archiveSuccess: true, ...describeFailedNested(archiveName) }, archivePath);
    }
  };

  await extractRepairedNestedArchives();
  if (nestedAtStart.length > 0) {
    await runNestedExtractionPass(undefined, nestedAtStart);
    const handledArchives = await Promise.all(pendingCandidates.map(async (archivePath) =>
      repairs.find(archivePath)?.request.nested === true || await wasExtractedFromRepairedCopy(archivePath)));
    pendingCandidates = pendingCandidates.filter((_archivePath, index) => !handledArchives[index]);
  }

  if (pendingCandidates.length > 0 && options.cleanupMode !== "delete") {
    options.onProgress?.({ current: extracted, total: candidates.length, percent: 0, archiveName: "Speicherplatz prüfen...", phase: "preparing" });
    await checkDiskSpaceForExtraction(options.targetDir, pendingCandidates, archiveSizeCaches);
  }

  let cachedFreeBytesForSort: number | null | undefined;
  if (options.cleanupMode === "delete" && pendingCandidates.length > 1) {
    const freeBytesForSort = await getFreeDiskBytes(options.targetDir);
    cachedFreeBytesForSort = freeBytesForSort;
    if (freeBytesForSort !== null) {
      const candidateSizes = new Map<string, number>();
      let totalPendingBytes = 0;
      for (const archivePath of pendingCandidates) {
        const bytes = await computeArchiveSetBytesAsync(archivePath, archiveSizeCaches);
        candidateSizes.set(archivePath, bytes);
        totalPendingBytes += bytes;
      }
      if (computeRequiredExtractBytes(totalPendingBytes) > freeBytesForSort) {
        const sortedCandidates = sortArchiveCandidatesSmallestFirst(pendingCandidates, candidateSizes);
        const orderChanged = sortedCandidates.some((archivePath, index) => archivePath !== pendingCandidates[index]);
        pendingCandidates = sortedCandidates;
        if (orderChanged) {
          const preview = pendingCandidates.slice(0, 4).map((p) => `${path.basename(p)} (${humanSizeGB(candidateSizes.get(p) || 0)})`).join(", ");
          logger.info(`Speicherplatz-Sortierung (kleinstes Archiv zuerst): ${preview} (${humanSizeGB(freeBytesForSort)} frei, ${humanSizeGB(totalPendingBytes)} gesamt)`);
          options.onLog?.("INFO", `Speicherplatz-Sortierung (kleinstes Archiv zuerst): ${preview} (${humanSizeGB(freeBytesForSort)} frei, ${humanSizeGB(totalPendingBytes)} gesamt)`);
        }
      }
    }
  }

  if (options.cleanupMode === "delete" && maxParallel > 1 && pendingCandidates.length > 1) {
    const parallelBudget = await computeEffectiveMaxParallel(
      options.targetDir,
      pendingCandidates,
      maxParallel,
      Boolean(options.skipPostCleanup && !options.onOuterArchiveExtracted),
      { ...archiveSizeCaches, freeBytes: cachedFreeBytesForSort }
    );
    if (parallelBudget.effectiveMaxParallel < maxParallel) {
      effectiveMaxParallel = parallelBudget.effectiveMaxParallel;
      const freeLabel = parallelBudget.freeBytes !== null ? humanSizeGB(parallelBudget.freeBytes) : "unbekannt";
      logger.info(`Serielle/gedrosselte Extraktion (Speicherplatz-Schutz): maxParallel ${maxParallel} -> ${effectiveMaxParallel} (${freeLabel} frei, ${humanSizeGB(parallelBudget.totalBytes)} gesamt, ${pendingCandidates.length} Archive)`);
      options.onLog?.("INFO", `Serielle/gedrosselte Extraktion (Speicherplatz-Schutz): maxParallel ${maxParallel} -> ${effectiveMaxParallel} (${freeLabel} frei, ${humanSizeGB(parallelBudget.totalBytes)} gesamt, ${pendingCandidates.length} Archive)`);
    }
  }

  const source = options.archiveSource;
  const activeArchives = new Map<string, string>();
  const archivesInNestedStage = new Set<string>();
  const offeredWhileBusy = new Set<string>();
  const postponedOffers: string[] = [];
  let startedInParallel = new Set<string>();
  let frozenPasswords: string[] | null = null;
  let passwordDiscoveryActive = false;
  let firstArchiveStarted = false;
  let abortedByArchive = false;
  let unexpectedError: unknown;
  let archivesChanged = false;
  let wakeScheduler = (): void => {};
  const notifyScheduler = (): void => {
    archivesChanged = true;
    wakeScheduler();
  };
  const schedulingStopped = (): boolean =>
    abortedByArchive || unexpectedError !== undefined || options.signal?.aborted === true || noExtractorEncountered;

  const planParallelArchives = async (): Promise<void> => {
    if (options.cleanupMode !== "delete" || maxParallel <= 1) return;
    const budget = await computeEffectiveMaxParallel(
      options.targetDir,
      [...activeArchives.values(), ...pendingCandidates],
      maxParallel,
      Boolean(options.skipPostCleanup && !options.onOuterArchiveExtracted),
      archiveSizeCaches
    );
    effectiveMaxParallel = budget.effectiveMaxParallel;
  };

  const extractedFileStates = new Map<string, string>();
  const rememberFileState = async (archivePath: string): Promise<void> => {
    if (source) extractedFileStates.set(pathSetKey(archivePath), await describeArchiveFiles(archivePath));
  };
  const isAlreadyExtracted = async (archivePath: string): Promise<boolean> => extractedArchives.has(archivePath)
    && (!await fileExistsAsync(archivePath) || extractedFileStates.get(pathSetKey(archivePath)) === await describeArchiveFiles(archivePath));

  const forgetArchiveResult = (archivePath: string): void => {
    const key = pathSetKey(archivePath);
    const nameKey = archiveNameKey(path.basename(archivePath));
    if (extractedArchives.delete(archivePath) || skippedNonArchives.delete(key)) {
      extracted -= 1;
    } else if (failedArchiveCategories.delete(archivePath)) {
      failed -= 1;
    }
    replacedArchives.delete(archivePath);
    cleanedOuterArchives.delete(key);
    for (const resumeKey of Array.from(resumeCompleted)) {
      if (resumeKey === nameKey || resumeKey.startsWith(archiveNameKey(`chunk:${nameKey}:`))) resumeCompleted.delete(resumeKey);
    }
  };

  const adoptOfferedArchive = async (offeredPath: string): Promise<void> => {
    const key = pathSetKey(offeredPath);
    const nameKey = archiveNameKey(path.basename(offeredPath));
    if (activeArchives.has(key) || archivesInNestedStage.has(key) || repairs.find(offeredPath)) {
      offeredWhileBusy.add(key);
      return;
    }
    if (pendingCandidates.some((entry) => pathSetKey(entry) === key)) return;
    const knownArchive = candidates.find((entry) => pathSetKey(entry) === key);
    if (knownArchive && await isAlreadyExtracted(knownArchive)) return;
    const archivePath = knownArchive ?? offeredPath;
    archiveSizeCaches.dirFilesCache.delete(path.dirname(archivePath));
    archiveSizeCaches.archiveBytesCache.delete(archivePath);
    if (knownArchive) {
      forgetArchiveResult(knownArchive);
      repeatedArchives.add(key);
      await queueResumeStateWrite();
    } else {
      candidates.push(archivePath);
      allCandidateNames.add(nameKey);
      if (resumeCompleted.has(nameKey)) {
        extracted += 1;
        extractedArchives.add(archivePath);
        await rememberFileState(archivePath);
        emitProgress(extracted + failed, path.basename(archivePath), "extracting", 100, 0, undefined, { archiveDone: true, archiveSuccess: true }, archivePath);
        return;
      }
    }
    addedArchives.add(key);
    pendingCandidates.push(archivePath);
    logger.info(`Archiv in laufende Extraktion aufgenommen: ${path.basename(archivePath)}, archives=${candidates.length}`);
    options.onLog?.("INFO", `Archiv in laufende Extraktion aufgenommen: ${path.basename(archivePath)}, archives=${candidates.length}`);
    emitProgress(extracted + failed, "", "extracting");
    await planParallelArchives();
  };

  const askArchiveSource = async (archiveSource: ArchiveSource): Promise<string | null> => {
    try {
      return await archiveSource.take();
    } catch (error) {
      logger.warn(`Nächstes Archiv konnte nicht abgefragt werden: ${cleanErrorText(String(error))}`);
      return null;
    }
  };

  const takeOfferedArchives = async (): Promise<boolean> => {
    const offeredKeys = new Set<string>();
    while (source && pendingCandidates.length === 0 && !schedulingStopped()) {
      const offered = postponedOffers.shift() ?? await askArchiveSource(source);
      if (!offered) break;
      const offeredPath = path.resolve(offered);
      if (offeredKeys.has(pathSetKey(offeredPath))) break;
      offeredKeys.add(pathSetKey(offeredPath));
      await adoptOfferedArchive(offeredPath);
    }
    return pendingCandidates.length > 0;
  };

  const needsPasswordDiscovery = async (archivePath: string): Promise<boolean> => {
    if (firstArchiveStarted || effectiveMaxParallel <= 1 || learnedPassword || passwordCandidates.length <= 1) return false;
    if (pendingCandidates.length === 0 && !source) return false;
    return !await isUnencryptedRarArchive(archivePath, options.signal);
  };

  const startArchive = async (archivePath: string): Promise<void> => {
    const key = pathSetKey(archivePath);
    const discovery = await needsPasswordDiscovery(archivePath);
    firstArchiveStarted = true;
    if (discovery) {
      passwordDiscoveryActive = true;
      if (pendingCandidates.length > 0) {
        logger.info(`Passwort-Discovery: Extrahiere erstes Archiv seriell (${passwordCandidates.length} Passwort-Kandidaten)...`);
        options.onLog?.("INFO", `Passwort-Discovery: Extrahiere erstes Archiv seriell (${passwordCandidates.length} Passwort-Kandidaten)...`);
      }
    } else if (effectiveMaxParallel > 1) {
      frozenPasswords ??= [...passwordCandidates];
      if (!repairs.find(archivePath)) startedInParallel.add(archivePath);
    }
    let discovering = discovery;
    const endDiscovery = (): void => {
      if (!discovering) return;
      discovering = false;
      passwordDiscoveryActive = false;
      if (pendingCandidates.length > 0) {
        logger.info(`Passwort-Discovery abgeschlossen, starte parallele Extraktion für ${pendingCandidates.length} verbleibende Archive`);
      }
    };
    const enterNestedStage = (): void => {
      activeArchives.delete(key);
      archivesInNestedStage.add(key);
      endDiscovery();
      notifyScheduler();
    };
    const run = async (): Promise<void> => {
      if (addedArchives.has(key)) await waitForArchiveFilesToSettle(archivePath, options.signal);
      await rememberFileState(archivePath);
      await extractSingleArchive(archivePath, enterNestedStage);
    };
    activeArchives.set(key, archivePath);
    void run().catch((error: unknown) => {
      const errText = String(error);
      if (errText.includes("noextractor:skipped")) return;
      if (isExtractAbortError(errText)) {
        abortedByArchive = true;
      } else if (effectiveMaxParallel <= 1) {
        unexpectedError ??= error;
      } else {
        logger.warn(`Unerwarteter Fehler beim Entpacken: archive=${path.basename(archivePath)}, reason=${cleanErrorText(errText)}`);
      }
    }).finally(() => {
      activeArchives.delete(key);
      archivesInNestedStage.delete(key);
      if (offeredWhileBusy.delete(key)) postponedOffers.push(archivePath);
      endDiscovery();
      notifyScheduler();
    });
  };

  const hasRoomForArchive = (): boolean => {
    const limit = passwordDiscoveryActive ? 1 : effectiveMaxParallel;
    const extraDuringNestedStage = maxParallel > 1 && effectiveMaxParallel === maxParallel ? maxParallel : 0;
    return activeArchives.size < limit && activeArchives.size + archivesInNestedStage.size < limit + extraDuringNestedStage;
  };

  const runPendingArchives = async (): Promise<void> => {
    for (;;) {
      archivesChanged = false;
      if (source && activeArchives.size > 0) await planParallelArchives();
      while (!schedulingStopped() && hasRoomForArchive()) {
        if (!await takeOfferedArchives() || schedulingStopped()) break;
        if (!hasRoomForArchive()) break;
        await startArchive(pendingCandidates.shift()!);
      }
      if (activeArchives.size + archivesInNestedStage.size === 0 && (schedulingStopped() || !archivesChanged)) return;
      if (!archivesChanged) {
        await new Promise<void>((resolve) => {
          wakeScheduler = resolve;
        });
      }
    }
  };

  const repeatFailedArchives = async (): Promise<void> => {
    const parallelArchives = [...startedInParallel];
    startedInParallel = new Set<string>();
    if (parallelArchives.length <= 1 || failed === 0 || schedulingStopped()) return;
    const nothingExtracted = extracted === 0;
    const failedArchives = parallelArchives.filter((archivePath) =>
      !replacedArchives.has(archivePath) && !unrepairableArchives.has(archivePath) && !repairs.find(archivePath)
      && !extractedArchives.has(archivePath) && !resumeCompleted.has(archiveNameKey(path.basename(archivePath))));
    const failedCategories = failedArchives.map((archivePath) => failedArchiveCategories.get(archivePath) || "unknown");
    if (failedArchives.length === 0 || (nothingExtracted && !shouldSerialRetryParallelFailures(extracted, failedCategories))) return;
    const label = nothingExtracted ? "Serielle Wiederholung nach Parallel-Fehlstart" : "Serielle Wiederholung";
    logger.info(`${label}: ${failedArchives.length} Archive werden einzeln wiederholt (categories=${[...new Set(failedCategories)].join(",")})`);
    let recovered = 0;
    for (const archivePath of failedArchives) {
      if (options.signal?.aborted || noExtractorEncountered) break;
      failed -= 1;
      const extractedBefore = extracted;
      try {
        await extractSingleArchive(archivePath);
        recovered += extracted - extractedBefore;
      } catch (retryError) {
        if (isExtractAbortError(String(retryError))) throw retryError;
      }
    }
    if (recovered > 0) logger.info(`${label}: ${recovered}/${failedArchives.length} Archive erfolgreich entpackt`);
  };

  const waitForRepairs = async (): Promise<boolean> => {
    repairs.startWaiting();
    while (repairs !== options.repairs && repairs.all.length > 0 && !schedulingStopped()) {
      await extractRepairedNestedArchives();
      const repairedArchives = repairs.settled.filter(({ request }) => !request.nested).map(({ archivePath }) => archivePath);
      if (repairedArchives.length > 0) {
        pendingCandidates.push(...repairedArchives);
        return true;
      }
      if (archivesChanged) return true;
      repairs.startWaiting();
      slots.rest();
      await Promise.race([repairs.nextSettled(), new Promise<void>((resolve) => {
        wakeScheduler = resolve;
      })]);
    }
    if (options.signal?.aborted) throw new Error("aborted:extract");
    return false;
  };

  const stopListening = source?.subscribe(notifyScheduler);
  try {
    if (source) await Promise.all([...extractedArchives].filter((archivePath) => candidates.includes(archivePath)).map(rememberFileState));
    do {
      if (effectiveMaxParallel > 1 && pendingCandidates.length > 1) {
        logger.info(`Parallele Extraktion: ${Math.min(effectiveMaxParallel, pendingCandidates.length)} gleichzeitige Worker für ${pendingCandidates.length} Archive`);
      }
      await runPendingArchives();
      if (frozenPasswords) passwordCandidates = frozenPasswords;
      frozenPasswords = null;
      if (unexpectedError !== undefined) throw unexpectedError;
      if (abortedByArchive || (options.signal?.aborted && pendingCandidates.length > 0)) throw new Error("aborted:extract");
      await repeatFailedArchives();
    } while ((await takeOfferedArchives() || await waitForRepairs()) && !schedulingStopped());
  } finally {
    stopListening?.();
  }

  if (noExtractorEncountered) {
    const remaining = candidates.length - (extracted + failed);
    if (remaining > 0) {
      failed += remaining;
      emitProgress(candidates.length, "", "extracting", 0, 0);
    }
  }

  if (extracted > 0 && failed === 0 && options.extractNested !== false) {
    await runNestedExtractionPass();
    archivesChanged = false;
    await waitForRepairs();
  }

  if (extracted > 0) {
    const hasOutputAfter = await hasAnyFilesRecursive(options.targetDir);
    const hadResumeProgress = resumeCompletedAtStart > 0;
    if (!hasOutputAfter && committedOutputCount === 0 && conflictMode !== "skip" && !hadResumeProgress) {
      lastError = "Keine entpackten Dateien erkannt";
      failed += extracted;
      extracted = 0;
      logger.error(`Entpacken ohne neue Ausgabe erkannt: ${options.targetDir}. Cleanup wird NICHT ausgeführt.`);
    } else {
      if (!skipOuterCleanup) {
        const cleanupSources = (failed === 0 ? candidates.filter((archivePath) => extractedArchives.has(archivePath)) : Array.from(extractedArchives.values()))
          .filter((archivePath) => !skippedNonArchives.has(pathSetKey(archivePath)) && !cleanedOuterArchives.has(pathSetKey(archivePath)));
        const removedArchives = sourceAndTargetEqual
          ? 0
          : await cleanupArchives(cleanupSources, options.cleanupMode);
        if (sourceAndTargetEqual && options.cleanupMode !== "none") {
          logger.warn(`Archive-Cleanup übersprungen (Quelle=Ziel): ${options.packageDir}`);
        }
        if (options.cleanupMode !== "none") {
          logger.info(`Archive-Cleanup abgeschlossen: ${removedArchives + inlineRemovedArchives} Datei(en) entfernt`);
        }
        if (options.removeLinks) {
          const removedLinks = await removeDownloadLinkArtifacts(options.targetDir);
          logger.info(`Link-Artefakt-Cleanup: ${removedLinks} Datei(en) entfernt`);
        }
        if (options.removeSamples) {
          const removedSamples = await removeSampleArtifacts(options.targetDir);
          logger.info(`Sample-Cleanup: ${removedSamples.files} Datei(en), ${removedSamples.dirs} Ordner entfernt`);
        }
      }

      const allOuterResumed = Array.from(allCandidateNames).every((name) => resumeCompleted.has(name));
      const hasPendingChunkState = Array.from(resumeCompleted).some((key) => key.startsWith("chunk:"));
      if (failed === 0 && allOuterResumed && !hasPendingChunkState && !skipOuterCleanup && repairs.all.length === 0) {
        await clearExtractResumeState(options.packageDir, options.packageId);
      }

      if (!skipOuterCleanup && options.cleanupMode === "delete" && !(await hasAnyFilesRecursive(options.packageDir))) {
        const removedDirs = await removeEmptyDirectoryTree(options.packageDir);
        if (removedDirs > 0) {
          logger.info(`Leere Download-Ordner entfernt: ${removedDirs} (root=${options.packageDir})`);
        }
      }
    }
  } else if (!skipOuterCleanup) {
    try {
      const targetFs = toWindowsLongPathIfNeeded(options.targetDir);
      const targetExists = await fs.promises.access(targetFs).then(() => true, () => false);
      if (targetExists && (await fs.promises.readdir(targetFs)).length === 0) {
        await rmWithRetry(options.targetDir, { recursive: true, force: true });
      }
    } catch {
    }
  }

  if (failed > 0) {
    if (resumeCompleted.size > 0) {
      await writeExtractResumeState(options.packageDir, resumeCompleted, options.packageId);
    } else {
      await clearExtractResumeState(options.packageDir, options.packageId);
    }
  }

  emitProgress(extracted, "", "done");

  logger.info(`Entpacken beendet: extracted=${extracted}, failed=${failed}, repairs=${repairs.all.length}, targetDir=${options.targetDir}`);

  return {
    extracted,
    failed,
    lastError,
    ...(failedNested.size > 0 ? { nestedFailedNames: [...failedNested.values()].map((entry) => entry.name) } : {})
  };
}
