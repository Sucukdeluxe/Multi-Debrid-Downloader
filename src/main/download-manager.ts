import fs from "node:fs";
import type { OfflineSkipScope } from "../shared/types";
import { resolveOfflineArchiveItemsFromList } from "../shared/offline-archive-items";
export { resolveOfflineArchiveItemsFromList } from "../shared/offline-archive-items";
import { getPackagesWithOfflineLinks } from "../shared/offline-packages";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { v4 as uuidv4 } from "uuid";
import {
  AllDebridHostInfo,
  AppSettings,
  DebridProvider,
  AudioStripSummary,
  DownloadItem,
  DownloadStats,
  DownloadSummary,
  DownloadStatus,
  DuplicatePolicy,
  HistoryEntry,
  ArchiveOperationMetric,
  RemuxOperationMetric,
  PackageEntry,
  PackagePriority,
  PackageResult,
  ParsedPackageInput,
  SessionState,
  StatisticsLedger,
  StartConflictEntry,
  StartConflictResolutionResult,
  UiSnapshot, DebridAccountStatus } from "../shared/types";
import { parseDebridLinkApiKeys } from "../shared/debrid-link-keys";
import { extractHosterFromUrl } from "../shared/hoster";
import { isMegaDebridTransientResolveFailure, germanMegaDebridResolveReason } from "../shared/mega-debrid-errors";
import { getMegaDebridAccountsForMode } from "../shared/mega-debrid-accounts";
import { getRealDebridAccounts } from "../shared/real-debrid-accounts";
import {
  addDebridLinkApiKeyDailyUsageBytes,
  addDebridLinkApiKeyTotalUsageBytes,
  addMegaDebridAccountDailyUsageBytes,
  addMegaDebridAccountTotalUsageBytes,
  addProviderDailyUsageBytes,
  addProviderTotalUsageBytes,
  addRealDebridAccountDailyUsageBytes,
  addRealDebridAccountTotalUsageBytes,
  getProviderUsageDayKey,
  isProviderDailyLimitReached,
  isRealDebridAccountDailyLimitReached
} from "../shared/provider-daily-limits";
import { REQUEST_RETRIES, SAMPLE_TOKEN_RE, SAMPLE_VIDEO_EXTENSIONS, SPEED_WINDOW_SECONDS, WRITE_BUFFER_SIZE, WRITE_FLUSH_TIMEOUT_MS, ALLOCATION_UNIT_SIZE, STREAM_HIGH_WATER_MARK, DISK_BUSY_THRESHOLD_MS, DISK_BUSY_STATUS_THRESHOLD_MS } from "./constants";
import { parseCollectorInput } from "./link-parser";
import { chooseFocusedPackageCandidate, choosePackageCandidate, type PackageFocusCandidate } from "./package-spread";
import { noteRealDebridDownloadRejection, noteRealDebridDownloadSuccess, noteRealDebridDownloadWithoutData, refusesRealDebridDownload } from "./realdebrid-download-rejections";
import { RealDebridDownloadBackoffError, RealDebridRepresentationChangedError, getRealDebridDownloadRetryDelay, shouldRelinkAfterRepresentationChange } from "./download-server-backoff";
import { getProcessingBudget } from "./processing-budget";

let tlsSkipRefCount = 0;
function acquireTlsSkip(): void {
  tlsSkipRefCount += 1;
  if (tlsSkipRefCount === 1) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }
}
function releaseTlsSkip(): void {
  tlsSkipRefCount -= 1;
  if (tlsSkipRefCount <= 0) {
    tlsSkipRefCount = 0;
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  }
}
import { cleanupCancelledPackageArtifactsAsync, removeDownloadLinkArtifacts, removeSampleArtifacts } from "./cleanup";
import { planDownloadCompletion, reconcileFinalizedSize, validateDownloadedFileCompletion } from "./download-completion";
import { type ProxyFallbackReason } from "./proxy-segmented-download";
import {
  configureProxyWorker,
  downloadWithProxySegmentsInWorker,
  openSingleProxyWorkerDownload,
  proxyDownloadWorkerEnabled,
  registerProxyWorkerPidHook,
  setProxyWorkerDownloadPaused,
  setProxyWorkerSpeedLimit,
  shutdownProxyDownloadWorker
} from "./proxy-download-host";
import { applyProcessIoAndPagePriority } from "./win-io-priority";
import { downloadWorkerEnabled, openWorkerDownload, shutdownDownloadWorkers, type WorkerDownloadHandle } from "./download-worker-host";
import { getNetworkProxyState } from "./network-proxy";
import { DIRECT_HTTP_USER_AGENT } from "./direct-http-fallback";
import { formatSpeed, speedLimitBytesPerSecond } from "../shared/speed-format";
import { AllDebridWebUnrestrictor, BestDebridWebUnrestrictor, DebridService, MegaWebUnrestrictor, RealDebridWebUnrestrictor, checkDdownloadOnline, checkOneFichierLinks, checkRapidgatorOnline, fetchAllDebridHostInfo, filenameFromDdownloadUrlPath, getAvailableDebridLinkApiKeys, getAvailableMegaDebridAccounts, getAvailableRealDebridAccounts, getMegaDebridAccountCooldownState, getMegaDebridInFlightCountForMode, getRealDebridAccountAttemptTimeoutMs, getRealDebridParisDayKey, getRealDebridPoolLimitStatus, isDdownloadLink, isOneFichierLink, isRealDebridAccountBlockedForStart, isRealDebridFairUseProbing, isRealDebridSustainedFairUse, msUntilNextRealDebridDailyReset, pruneExpiredDebridLinkRuntimeState, pruneExpiredMegaDebridRuntimeState, pruneExpiredRealDebridRuntimeState, releaseRealDebridAccountCooldown, resetRealDebridFairUseRuntimeState, REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS, REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS, REAL_DEBRID_FAIR_USAGE_RETRY_MS, type DdownloadCheckResult, type OneFichierCheckResult } from "./debrid";
import { cleanupArchives, clearExtractResumeState, collectArchiveCleanupTargets, detectArchiveSignature, extractionActivityLabel, extractPackageArchives, findArchiveCandidates, findNestedArchiveCandidates, hasAnyFilesRecursive, isAuxiliaryArchivePath, removeEmptyDirectoryTree, resetExtractorCachesForPasswordChange, type ExtractArchiveFailureInfo, type ExtractProgressUpdate } from "./extractor";
import { ExtractionStatusTracker, reconcileStaleExtractionItemsAsync, reconcileStaleExtractionItemsSync } from "./extraction-status-tracker";
import { canonicalizeArchiveStem, isMultipartSeparatorDriftOnly, planRarVolumeAliases } from "./archive-volume-names";
import { filesHaveEqualContent, validateFileAgainstManifest } from "./integrity";
import { forgetVerifiedExtractionOutput, forgetVerifiedExtractionOutputs, isExtractionStagingDirectoryName, isVerifiedExtractionOutput, moveVerifiedExtractionOutput, pruneVerifiedExtractionOutputs, recordVerifiedExtractionOutput } from "./extraction-output";
import { classifyDiskError } from "./fs-error";
import { listBlockingPaths, retryFsOp, rmdirWithRetry, rmWithRetry, toWindowsLongPathIfNeeded, unlinkWithRetry } from "./fs-retry";
import { ExtractionLimiter } from "./extraction-limiter";
import type { AudioCleanupDuringExtraction, CleanedVideo } from "./streamed-audio-cleanup";
import { processVideoFile, resolveVideoTooling, stripDualLangMarker, hasDualLangMarker, isRemuxableVideoFile, type GermanAudioMode, type VideoProcessResult } from "./video-processor";
import { logger } from "./logger";
import { getRecentRotationEvents, runWithRotationItemSink, setRotationEventListener } from "./account-rotation-log";
import { createAccountRuntimeEntries } from "./account-runtime-snapshot";
import { runWithConversionTrace, traceConversionPhase, traceConversionNote } from "./conversion-trace";
import type { RotationEvent } from "../shared/types";
import { ensureItemLog, getItemLogPath as getPersistedItemLogPath, logItemEvent as writeItemLogEvent } from "./item-log";
import { ensurePackageLog, getPackageLogPath as getPersistedPackageLogPath, logPackageEvent as writePackageLogEvent } from "./package-log";
import { logRenameEvent as writeRenameLogEvent } from "./rename-log";
import { logDesktopRename, verifyRename, verifyRenameAsync, type RenameVerification } from "./desktop-rename-log";
import { StoragePaths, saveSession, saveSessionAsync, saveSettings, saveSettingsAsync } from "./storage";
import { compactErrorText, ensureDirPath, filenameFromUrl, formatEta, humanSize, isProxyConnectionFailureText, looksLikeOpaqueFilename, nowMs, sanitizeFilename, sleep } from "./utils";
import { mergeKnownTotalBytes } from "./download-size";
import { DiskCapacityError, DiskReservationCoordinator, type DiskReservationLease } from "./disk-space";
import { createRendererState } from "./renderer-state";
import {
  RollingAccountStatisticsAccumulator,
  addStatisticsActiveIntervalInPlace,
  addStatisticsBytesInPlace,
  addStatisticsOutcomeInPlace,
  createStatisticsLedger,
  loadStatisticsLedger,
  normalizeStatisticsLedger,
  projectStatisticsLedger,
  rebaseStatisticsProviderSeedBaseline,
  saveStatisticsLedger,
  saveStatisticsLedgerAsync,
  seedStatisticsDayProviderBytes,
  suppressStatisticsProviderSeedForDay
} from "./statistics-ledger";
import { finalizePackageResult, projectPackageFailureCategory } from "./package-telemetry";
import type { NotificationEvent } from "./notification-outbox";
import type { DownloadHealthSnapshot } from "./download-health-monitor";
import {
  buildHistoryEntry,
  buildPackageDigestEvents,
  buildPackageNotificationEvent,
  buildRemainingThresholdNotificationEvent,
  buildRunNotificationEvent,
  buildRunResult,
  evaluateRemainingThreshold,
  type PackageResultEnvelope,
  type RemainingThresholdState,
  type RunRemainingSnapshot
} from "./notification-events";

type ActiveTask = {
  itemId: string;
  packageId: string;
  abortController: AbortController;
  abortReason: "stop" | "cancel" | "reconnect" | "package_toggle" | "stall" | "shutdown" | "reset" | "offline_skip" | "account_switch" | "none";
  accountSwitchSample?: { at: number; bytes: number };
  accountSwitchCheckedAt?: number;
  resumable: boolean;
  nonResumableCounted: boolean;
  freshRetryUsed?: boolean;
  resumeHardResetUsed?: boolean;
  stallRetries?: number;
  genericErrorRetries?: number;
  unrestrictRetries?: number;
  blockedOnDiskWrite?: boolean;
  blockedOnDiskSince?: number;
  blockedOnThrottleUntil?: number;
  waitingOnOriginBackoff?: boolean;
  phase?: "validating" | "downloading" | "integrity_check";
  phaseStartedAt?: number;
  phaseDeadlineAt?: number;
  lastProgressAt?: number;
};

const REAL_DEBRID_LOCKED_PACKAGE_DEFER_MS = 10 * 60_000;
const ACCOUNT_SWITCH_SAMPLE_MS = 20_000;
const ACCOUNT_SWITCH_RECHECK_MS = 2 * 60_000;
const ACCOUNT_SWITCH_MIN_BYTES_PER_SECOND = 3 * 1024 * 1024;
const ACCOUNT_SWITCH_MIN_REMAINING_SECONDS = 60;

const HTML_FILE_EXT_RE = /\.(?:html?|xhtml|mhtml|shtml)$/i;
const HTML_DOWNLOAD_PREFIX_RE = /^\s*(?:<script\b[\s\S]{0,256}<\/script>\s*)*(?:<!doctype\s+html\b|<html\b)/i;

function expectsHtmlFile(nameOrPath: string): boolean {
  return HTML_FILE_EXT_RE.test(String(nameOrPath || "").trim());
}

function looksLikeHtmlDownloadPrefix(buf: Buffer | Uint8Array): boolean {
  if (!buf || buf.length === 0) return false;
  const prefix = Buffer.from(buf.subarray(0, Math.min(buf.length, 512))).toString("utf8");
  return HTML_DOWNLOAD_PREFIX_RE.test(prefix);
}

function isUnresolvedSourceFileName(name: string, sourceUrl: string): boolean {
  const cleaned = sanitizeFilename(name || "");
  if (!cleaned || looksLikeOpaqueFilename(cleaned)) {
    return true;
  }
  if (!path.parse(cleaned).ext) {
    if (
      isDdownloadLink(sourceUrl)
      && !filenameFromDdownloadUrlPath(sourceUrl)
      && cleaned.toLowerCase() === filenameFromUrl(sourceUrl).toLowerCase()
    ) {
      return true;
    }
    if (/^[a-z0-9]{8,20}$/i.test(cleaned) && /[a-z]/i.test(cleaned) && /\d/.test(cleaned)) {
      return true;
    }
  }
  return false;
}

function shouldReplaceItemFileName(currentName: string, candidateName: string, sourceUrl: string): boolean {
  const candidate = sanitizeFilename(candidateName || "");
  if (!candidate || candidate.toLowerCase() === "download.bin") {
    return false;
  }
  const current = sanitizeFilename(currentName || "");
  if (candidate === current) {
    return false;
  }
  if (isUnresolvedSourceFileName(candidate, sourceUrl)) {
    return false;
  }
  if (current && !isUnresolvedSourceFileName(current, sourceUrl)) {
    if (isMultipartSeparatorDriftOnly(current, candidate)) {
      return false;
    }
    if (Boolean(path.parse(current).ext) && !path.parse(candidate).ext) {
      return false;
    }
  }
  return true;
}

const DOWNLOAD_ACCOUNT_PROVIDERS: readonly DebridProvider[] = [
  "realdebrid",
  "megadebrid-api",
  "megadebrid-web",
  "bestdebrid",
  "alldebrid",
  "deepbrid",
  "ddownload",
  "onefichier",
  "debridlink",
  "linksnappy"
];

type PackageItemDiskState = {
  diskPath: string | null;
  exists: boolean;
  size: number;
  minBytes: number;
  fullOnDisk: boolean;
  persistedBytesReady: boolean;
  reason: "ok" | "missing_path" | "missing_file" | "too_small" | "persisted_shortfall";
};

type HybridFailedArchiveState = {
  marker: string;
  lastError: string;
  updatedAt: number;
};

const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 25000;

const GLOBAL_SPEED_LIMIT_BURST_MS = 100;

const DEFAULT_DOWNLOAD_CONNECT_TIMEOUT_MS = 25000;

const DEFAULT_GLOBAL_STALL_WATCHDOG_TIMEOUT_MS = 60000;

const DEFAULT_POST_EXTRACT_TIMEOUT_MS = 4 * 60 * 60 * 1000;

const EXTRACT_PROGRESS_EMIT_INTERVAL_MS = 260;

const DEFAULT_UNRESTRICT_TIMEOUT_MS = 60000;

const DEFAULT_LOW_THROUGHPUT_TIMEOUT_MS = 120000;

const DEFAULT_LOW_THROUGHPUT_MIN_BYTES = 64 * 1024;

const MINI_DOWNLOAD_RETRY_THRESHOLD_BYTES = 5 * 1024;

const ALLDEBRID_HOST_INFO_TTL_MS = 60000;

const ALLDEBRID_START_STAGGER_MS = 3000;

const ARCHIVE_SETTLE_MIN_DELAY_MS = 1500;

const ARCHIVE_SETTLE_POLL_MS = 250;

const ARCHIVE_SETTLE_MAX_WAIT_MS = 5000;

const MAX_SAME_DIRECT_URL_ATTEMPTS = 3;
const SOURCE_PAGE_MISSING_MIN_CONFIRMATIONS = 4;
const SOURCE_PAGE_MISSING_MIN_DURATION_MS = 60 * 60_000;

const MAX_HTTP416_FRESH_RESTARTS = 2;
const HTTP416_FRESH_RESTART_DELAY_MS = 8000;
const DOWNLOAD_LIVE_UPDATE_INTERVAL_MS = 750;
const BACKGROUND_AVAILABILITY_INITIAL_DELAY_MS = 10000;
const BACKGROUND_AVAILABILITY_INTERVAL_MS = 30000;
const BACKGROUND_AVAILABILITY_STALE_MS = 30 * 60 * 1000;
const BACKGROUND_AVAILABILITY_BATCH_SIZE = 40;
const BACKGROUND_AVAILABILITY_CONCURRENCY = 4;
const BACKGROUND_AVAILABILITY_TIMEOUT_MS = 15000;

function getHttp416FreshRestartDelayMs(): number {
  const fromEnv = Number(process.env.RD_HTTP416_FRESH_RESTART_DELAY_MS ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 0 && fromEnv <= 600000) {
    return Math.floor(fromEnv);
  }
  return HTTP416_FRESH_RESTART_DELAY_MS;
}

const RESUME_REWIND_BYTES = 256 * 1024;

const REALDEBRID_TOTAL_MISMATCH_TOLERANCE_BYTES = 64 * 1024;

const PREALLOC_RESUME_MISMATCH_THRESHOLD_BYTES = 1024 * 1024;

const LARGE_BINARY_FILE_RE = /\.(?:part\d+\.rar|rar|r\d{2,3}|zip(?:\.\d+)?|7z(?:\.\d+)?|tar|gz|bz2|xz|iso|mkv|mp4|avi|mov|wmv|m4v|ts|m2ts|webm|mp3|flac|aac|wav)$/i;

const KNOWN_SMALL_FILE_RE = /\.(?:sfv|nfo|nzb|md5|sha1|sha256|crc|txt|url|lnk|srr)$/i;

const BONUS_DIR_NORMALIZED_PATTERNS = [
  "extras", "extra", "bonus", "featurettes", "featurette",
  "specials", "specialfeatures",
  "behindthescenes", "deletedscenes", "deletedscene",
  "makingof", "outtakes", "trailers", "interviews", "documentaries",
  "alternateending", "gagreel"
];

const BONUS_FILENAME_RE = /(?:^|[._\-\s])(?:making[._\-\s]?of|behind[._\-\s]?the[._\-\s]?scenes|deleted[._\-\s]?scene|alternate[._\-\s]?ending|gag[._\-\s]?reel|featurette|outtakes?|bloopers?|interview|extended[._\-\s]?scene|exclusive[._\-\s]?scene|inside[._\-\s]?e\d+|making[._\-\s]?of[._\-\s]?e\d+)(?:[._\-\s]|$)/i;

function normalizeBonusSegment(segment: string): string {
  return String(segment || "").toLowerCase().replace(/[._\-\s]+/g, "");
}

function isInsideBonusDir(filePath: string, packageDir: string): boolean {
  if (!filePath || !packageDir) return false;
  let current = path.dirname(filePath);
  const root = path.resolve(packageDir);
  let safety = 0;
  while (current && safety++ < 32) {
    const resolvedCurrent = path.resolve(current);
    if (resolvedCurrent === root) return false;
    if (!isPathInsideDir(current, packageDir)) return false;
    const normalized = normalizeBonusSegment(path.basename(current));
    for (const pattern of BONUS_DIR_NORMALIZED_PATTERNS) {
      if (normalized.includes(pattern)) return true;
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return false;
}

export function isBonusContent(filePath: string, packageDir: string, nameWithoutExt: string): boolean {
  if (extractEpisodeToken(nameWithoutExt)) {
    return false;
  }
  return isInsideBonusDir(filePath, packageDir) || BONUS_FILENAME_RE.test(nameWithoutExt);
}

function expectedMinBytes(totalBytes: number | null | undefined, strict: boolean): number {
  if (!totalBytes || totalBytes <= 0) {
    return 10240;
  }
  return strict ? totalBytes : Math.max(10240, totalBytes - ALLOCATION_UNIT_SIZE);
}

function itemExpectedMinBytes(item: DownloadItem): number {
  const strict = isLargeBinaryLikePath(item.targetPath || item.fileName || "");
  return expectedMinBytes(item.totalBytes, strict);
}

function resolvePreallocResumeMismatchThreshold(pathHint: string): number {
  return isLargeBinaryLikePath(pathHint)
    ? 0
    : PREALLOC_RESUME_MISMATCH_THRESHOLD_BYTES;
}

function resolvePackageItemDiskPath(pkg: PackageEntry, item: DownloadItem): string | null {
  if (item.targetPath) {
    return item.targetPath;
  }
  if (item.fileName && pkg.outputDir) {
    return path.join(pkg.outputDir, item.fileName);
  }
  return null;
}

function inspectPackageItemDiskState(pkg: PackageEntry, item: DownloadItem): PackageItemDiskState {
  const minBytes = itemExpectedMinBytes(item);
  const diskPath = resolvePackageItemDiskPath(pkg, item);
  if (!diskPath) {
    return {
      diskPath: null,
      exists: false,
      size: 0,
      minBytes,
      fullOnDisk: false,
      persistedBytesReady: false,
      reason: "missing_path"
    };
  }

  try {
    const stat = fs.statSync(diskPath);
    const fullOnDisk = stat.size >= minBytes;
    const persistedBytesReady = item.downloadedBytes >= minBytes;
    return {
      diskPath,
      exists: true,
      size: stat.size,
      minBytes,
      fullOnDisk,
      persistedBytesReady,
      reason: !fullOnDisk
        ? "too_small"
        : !persistedBytesReady
          ? "persisted_shortfall"
          : "ok"
    };
  } catch {
    return {
      diskPath,
      exists: false,
      size: 0,
      minBytes,
      fullOnDisk: false,
      persistedBytesReady: false,
      reason: "missing_file"
    };
  }
}

async function inspectPackageItemDiskStateAsync(pkg: PackageEntry, item: DownloadItem): Promise<PackageItemDiskState> {
  const minBytes = itemExpectedMinBytes(item);
  const diskPath = resolvePackageItemDiskPath(pkg, item);
  if (!diskPath) {
    return {
      diskPath: null,
      exists: false,
      size: 0,
      minBytes,
      fullOnDisk: false,
      persistedBytesReady: false,
      reason: "missing_path"
    };
  }

  try {
    const stat = await fs.promises.stat(diskPath);
    const fullOnDisk = stat.size >= minBytes;
    const persistedBytesReady = item.downloadedBytes >= minBytes;
    return {
      diskPath,
      exists: true,
      size: stat.size,
      minBytes,
      fullOnDisk,
      persistedBytesReady,
      reason: !fullOnDisk
        ? "too_small"
        : !persistedBytesReady
          ? "persisted_shortfall"
          : "ok"
    };
  } catch {
    return {
      diskPath,
      exists: false,
      size: 0,
      minBytes,
      fullOnDisk: false,
      persistedBytesReady: false,
      reason: "missing_file"
    };
  }
}

function stripArchiveSuffixForMatching(fileName: string): string {
  const trimmed = path.basename(String(fileName || "").trim());
  if (!trimmed) {
    return "";
  }
  let next = trimmed.replace(/\.(?:part\d+\.rar|zip\.\d+|7z\.\d+|rar|r\d{2,3}|zip|7z|\d{3})$/i, "");
  next = next.replace(/\.part\d+$/i, "").replace(/\.vol\d+[+\d]*$/i, "");
  return next.toLowerCase();
}

function isPreferredArchiveEntryPointName(fileName: string): boolean {
  const normalized = path.basename(String(fileName || "").trim()).toLowerCase();
  if (!normalized) {
    return false;
  }
  return /\.part0*1\.rar$/.test(normalized)
    || (/\.rar$/.test(normalized) && !/\.part\d+\.rar$/.test(normalized) && !/\.r\d{2,3}$/.test(normalized))
    || /\.zip\.001$/.test(normalized)
    || /\.7z\.001$/.test(normalized)
    || (/\.001$/.test(normalized) && !/\.(zip|7z)\.001$/.test(normalized));
}

function getDownloadStallTimeoutMs(): number {
  const fromEnv = Number(process.env.RD_STALL_TIMEOUT_MS ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 2000 && fromEnv <= 600000) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;
}

function getDownloadConnectTimeoutMs(): number {
  const fromEnv = Number(process.env.RD_CONNECT_TIMEOUT_MS ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 250 && fromEnv <= 180000) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_DOWNLOAD_CONNECT_TIMEOUT_MS;
}

function getGlobalStallWatchdogTimeoutMs(): number {
  const fromEnv = Number(process.env.RD_GLOBAL_STALL_TIMEOUT_MS ?? NaN);
  if (Number.isFinite(fromEnv)) {
    if (fromEnv <= 0) {
      return 0;
    }
    if (fromEnv >= 2000 && fromEnv <= 600000) {
      return Math.floor(fromEnv);
    }
  }
  return DEFAULT_GLOBAL_STALL_WATCHDOG_TIMEOUT_MS;
}

function getPostExtractTimeoutMs(): number {
  const fromEnv = Number(process.env.RD_POST_EXTRACT_TIMEOUT_MS ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 2000 && fromEnv <= 24 * 60 * 60 * 1000) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_POST_EXTRACT_TIMEOUT_MS;
}

function getUnrestrictTimeoutMs(): number {
  const fromEnv = Number(process.env.RD_UNRESTRICT_TIMEOUT_MS ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 5000 && fromEnv <= 15 * 60 * 1000) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_UNRESTRICT_TIMEOUT_MS;
}

export function resolveUnrestrictTimeoutBudgetMs(
  baseTimeoutMs: number,
  preferredLeadProvider: DebridProvider | null,
  settings: AppSettings,
  link: string,
  realDebridAccountAttemptTimeoutMs = getRealDebridAccountAttemptTimeoutMs()
): number {
  const configuredOrder = settings.providerOrder?.length > 0
    ? [...settings.providerOrder]
    : [settings.providerPrimary, settings.providerSecondary, settings.providerTertiary]
      .filter((provider): provider is DebridProvider => provider !== "none");
  const orderedProviders = preferredLeadProvider
    ? [preferredLeadProvider, ...configuredOrder.filter((provider) => provider !== preferredLeadProvider)]
    : configuredOrder;
  const hosterKey = extractHosterFromUrl(link);
  const routedProvider = hosterKey ? settings.hosterRouting?.[hosterKey] : undefined;
  const routedPlan = routedProvider
    ? [routedProvider, ...orderedProviders.filter((provider) => provider !== routedProvider)]
    : orderedProviders;
  const plan = settings.autoProviderFallback || routedProvider ? routedPlan : routedPlan.slice(0, 1);
  const uniqueProviders: DebridProvider[] = [];
  const seen = new Set<DebridProvider>();
  for (const provider of plan) {
    const effectiveProvider = resolveMegaDebridProvider(settings, provider) || provider;
    if (!seen.has(effectiveProvider)) {
      seen.add(effectiveProvider);
      uniqueProviders.push(effectiveProvider);
    }
  }
  const accountCount = getAvailableRealDebridAccounts(settings).length;
  const budgetMs = uniqueProviders.reduce((total, provider) => {
    if (provider !== "realdebrid") {
      return total + baseTimeoutMs;
    }
    if (accountCount === 0) {
      return total;
    }
    return total
      + Math.max(baseTimeoutMs, realDebridAccountAttemptTimeoutMs * accountCount)
      + REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS
      + Math.max(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS - 1, accountCount) * (REAL_DEBRID_FAIR_USAGE_RETRY_MS + realDebridAccountAttemptTimeoutMs);
  }, 0);
  return Math.max(baseTimeoutMs, Math.min(Number.MAX_SAFE_INTEGER, budgetMs));
}

function getLowThroughputTimeoutMs(): number {
  const fromEnv = Number(process.env.RD_LOW_THROUGHPUT_TIMEOUT_MS ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 30000 && fromEnv <= 20 * 60 * 1000) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_LOW_THROUGHPUT_TIMEOUT_MS;
}

function getLowThroughputMinBytes(): number {
  const fromEnv = Number(process.env.RD_LOW_THROUGHPUT_MIN_BYTES ?? NaN);
  if (Number.isFinite(fromEnv) && fromEnv >= 1024 && fromEnv <= 32 * 1024 * 1024) {
    return Math.floor(fromEnv);
  }
  return DEFAULT_LOW_THROUGHPUT_MIN_BYTES;
}

function normalizeRetryLimit(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return REQUEST_RETRIES;
  }
  return Math.max(0, Math.min(99, Math.floor(num)));
}

function retryLimitLabel(retryLimit: number): string {
  return retryLimit <= 0 ? "inf" : String(retryLimit);
}

function retryLimitToMaxRetries(retryLimit: number): number {
  return retryLimit <= 0 ? Number.MAX_SAFE_INTEGER : retryLimit;
}

type HistoryEntryCallback = (entry: HistoryEntry) => void;

type DownloadManagerOptions = {
  megaWebUnrestrict?: MegaWebUnrestrictor;
  allDebridWebUnrestrict?: AllDebridWebUnrestrictor;
  realDebridWebUnrestrict?: RealDebridWebUnrestrictor;
  bestDebridWebUnrestrict?: BestDebridWebUnrestrictor;
  ddownloadWebCookieProvider?: () => Promise<string>;
  invalidateMegaSession?: () => void;
  onHistoryEntry?: HistoryEntryCallback;
  enqueueNotification?: (event: NotificationEvent) => Promise<void>;
  protectEmptyClobber?: boolean;
  enableBackgroundAvailabilityChecks?: boolean;
};

type BackgroundAvailabilityHoster = "rapidgator" | "ddownload" | "onefichier";

type BackgroundAvailabilityResult =
  | { hoster: "rapidgator"; value: NonNullable<Awaited<ReturnType<typeof checkRapidgatorOnline>>> }
  | { hoster: "ddownload"; value: DdownloadCheckResult }
  | { hoster: "onefichier"; value: OneFichierCheckResult };

type RunLifecycleContext = {
  id: string;
  startedAt: number;
  packageGenerations: Map<string, number>;
  downloadsFinished: boolean;
  remainingNotification: RemainingThresholdState;
};

function generateHistoryId(): string {
  return `hist-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const EMPTY_PACKAGE_SPEED_BPS: Readonly<Record<string, number>> = Object.freeze({});

function cloneSession(session: SessionState): SessionState {
  return {
    ...session,
    packageOrder: [...session.packageOrder],
    packages: { ...session.packages },
    items: { ...session.items }
  };
}

type ParsedContentRange = {
  start: number;
  end: number;
  total: number | null;
};

function parseContentRange(contentRange: string | null): ParsedContentRange | null {
  if (!contentRange) {
    return null;
  }
  const match = contentRange.match(/^bytes\s+(\d+)-(\d*)\/(\d+|\*)$/i);
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const total = match[3] === "*" ? null : Number(match[3]);
  const end = match[2] ? Number(match[2]) : total === null ? NaN : total - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
    return null;
  }
  if (total !== null && (!Number.isFinite(total) || total <= 0 || end >= total)) {
    return null;
  }
  return { start, end, total };
}

function parseContentRangeTotal(contentRange: string | null): number | null {
  const parsed = parseContentRange(contentRange)?.total;
  if (parsed !== null && parsed !== undefined) {
    return parsed;
  }
  const match = contentRange?.match(/^bytes\s+\*\/(\d+)$/i);
  if (!match) {
    return null;
  }
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function parseContentDispositionFilename(contentDisposition: string | null): string {
  if (!contentDisposition) {
    return "";
  }

  const encodedMatch = contentDisposition.match(/filename\*\s*=\s*([^;]+)/i);
  if (encodedMatch?.[1]) {
    let value = encodedMatch[1].trim();
    value = value.replace(/^[A-Za-z0-9._-]+(?:'[^']*)?'/, "");
    value = value.replace(/^['"]+|['"]+$/g, "");
    try {
      const decoded = decodeURIComponent(value).trim();
      if (decoded) {
        return decoded;
      }
    } catch {
      if (value) {
        return value;
      }
    }
  }

  const plainMatch = contentDisposition.match(/filename\s*=\s*([^;]+)/i);
  if (!plainMatch?.[1]) {
    return "";
  }
  return plainMatch[1].trim().replace(/^['"]+|['"]+$/g, "");
}

function isArchiveLikePath(filePath: string): boolean {
  const lower = path.basename(filePath).toLowerCase();
  return /\.(?:part\d+\.rar|rar|r\d{2,3}|zip(?:\.\d+)?|z\d{1,3}|7z(?:\.\d+)?)$/i.test(lower);
}

export function isOrphanSplitArchiveFile(fileName: string, siblingFileNamesLower: Set<string>): boolean {
  const lower = String(fileName || "").toLowerCase();
  const oldRarMatch = /^(.+)\.(?:r\d{2,3}|s\d{2,3})$/i.exec(lower);
  if (oldRarMatch) {
    return !siblingFileNamesLower.has(`${oldRarMatch[1]}.rar`);
  }
  const partRarMatch = /^(.+)\.part(\d+)\.rar$/i.exec(lower);
  if (partRarMatch && Number(partRarMatch[2]) > 1) {
    const stem = partRarMatch[1];
    for (const sibling of siblingFileNamesLower) {
      if (sibling.startsWith(`${stem}.part`) && /\.part0*1\.rar$/i.test(sibling)) {
        return false;
      }
    }
    return true;
  }
  const zipSplitMatch = /^(.+)\.z(\d{1,3})$/i.exec(lower);
  if (zipSplitMatch) {
    return !siblingFileNamesLower.has(`${zipSplitMatch[1]}.zip`);
  }
  const splitNumericMatch = /^(.+\.(?:zip|7z))\.(\d+)$/i.exec(lower);
  if (splitNumericMatch && Number(splitNumericMatch[2]) > 1) {
    const prefix = `${splitNumericMatch[1]}.`;
    for (const sibling of siblingFileNamesLower) {
      if (sibling.startsWith(prefix) && /^0*1$/.test(sibling.slice(prefix.length))) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function extractHosterKey(link: string): string {
  return extractHosterFromUrl(link);
}

function isLargeBinaryLikePath(filePath: string): boolean {
  const lower = path.basename(String(filePath || "")).toLowerCase();
  return isArchiveLikePath(lower) || LARGE_BINARY_FILE_RE.test(lower);
}

export function shouldRejectSuspiciousSmallDownload(
  filePath: string,
  fileName: string,
  fileSizeOnDisk: number,
  expectedTotal: number | null
): boolean {
  const size = Math.max(0, Math.floor(Number(fileSizeOnDisk) || 0));
  const expected = Number.isFinite(expectedTotal || NaN) ? Math.max(0, Math.floor(expectedTotal || 0)) : 0;
  const binaryLike = isLargeBinaryLikePath(filePath || fileName);
  const name = path.basename(String(filePath || fileName || ""));

  if (KNOWN_SMALL_FILE_RE.test(name) && (expected <= 0 || size >= expected)) {
    return false;
  }

  if (size <= 0) {
    return expected > 0 || binaryLike;
  }
  if (size < 512) {
    if (expected > 0 && size >= expected && binaryLike) {
      return false;
    }
    return true;
  }
  if (size >= MINI_DOWNLOAD_RETRY_THRESHOLD_BYTES) {
    return false;
  }
  if (expected >= MINI_DOWNLOAD_RETRY_THRESHOLD_BYTES) {
    return true;
  }
  if (expected > 0 && size >= expected && binaryLike) {
    return false;
  }
  return binaryLike;
}

function isFetchFailure(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("fetch failed") || text.includes("socket hang up") || text.includes("econnreset") || text.includes("network error") || isProxyConnectionFailureText(text);
}

function shouldRewindResumeTail(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  if (!text) {
    return false;
  }
  return text.includes("terminated")
    || text.includes("stall_timeout")
    || text.includes("slow_throughput")
    || text.includes("write_drain_timeout")
    || text.includes("premature close")
    || text.includes("unexpected eof")
    || text.includes("download_underflow")
    || isFetchFailure(text);
}

function isHttp416Text(errorText: string): boolean {
  return /(^|\D)416(\D|$)/.test(String(errorText || ""));
}

function shouldPreflightFinalizeItemFromDisk(item: DownloadItem): boolean {
  const text = `${item.fullStatus || ""} ${item.lastError || ""}`.toLowerCase();
  return text.includes("resume-link erneuern")
    || text.includes("resume link erneuern")
    || text.includes("direktlink erneuern")
    || text.includes("direktlink erschöpft")
    || text.includes("direct_link_retry_exhausted")
    || text.includes("download_underflow")
    || text.includes("resume_download_underflow")
    || text.includes("range_ignored_on_resume")
    || text.includes("server ignorierte range");
}

function isResumeHardResetReason(errorText: string): boolean {
  const text = String(errorText || "");
  return text.startsWith("resume_download_underflow:");
}

function isRealDebridProvider(provider: string | null | undefined): boolean {
  return String(provider || "").trim().toLowerCase() === "realdebrid";
}

export function getAuthoritativeRealDebridTotal(
  provider: string | null | undefined,
  knownTotal: number,
  existingBytes: number,
  responseStatus: number,
  contentLength: number,
  totalFromRange: number | null,
  resumeHardResetUsed: boolean
): { totalBytes: number; source: "content-range" | "content-length"; mismatchBytes: number } | null {
  if (!isRealDebridProvider(provider) || !knownTotal || knownTotal <= 0) {
    return null;
  }

  const evaluateCandidate = (
    candidateTotal: number,
    source: "content-range" | "content-length"
  ): { totalBytes: number; source: "content-range" | "content-length"; mismatchBytes: number } | null => {
    if (!Number.isFinite(candidateTotal) || candidateTotal <= 0 || candidateTotal >= knownTotal) {
      return null;
    }

    const mismatchBytes = knownTotal - candidateTotal;
    if (mismatchBytes > REALDEBRID_TOTAL_MISMATCH_TOLERANCE_BYTES) {
      return null;
    }

    if (candidateTotal + ALLOCATION_UNIT_SIZE < existingBytes) {
      return null;
    }

    if (responseStatus === 206) {
      if (existingBytes <= 0) {
        return null;
      }
      const maxReachableBytes = existingBytes + Math.max(0, contentLength);
      if (candidateTotal > maxReachableBytes + ALLOCATION_UNIT_SIZE) {
        return null;
      }
    } else if (responseStatus === 200) {
      if ((!resumeHardResetUsed && existingBytes > 0) || source !== "content-length") {
        return null;
      }
    } else {
      return null;
    }

    return {
      totalBytes: candidateTotal,
      source,
      mismatchBytes
    };
  };

  return evaluateCandidate(totalFromRange || 0, "content-range")
    || evaluateCandidate(contentLength, "content-length");
}

function isProviderPoolCooldownError(errorText: string): boolean {
  return /(?:real_debrid|mega_debrid|debrid_link)_cooldown:\d+:/i.test(String(errorText || ""));
}

function isPermanentLinkError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("source_link_offline:")
    || text.includes("permanent ungültig")
    || /(?:^|[^a-z0-9_])(?:file_unavailable|invalid_link|bad_link)(?:$|[^a-z0-9_])/.test(text)
    || /(?:^|[^a-z0-9_])file[ -]+unavailable(?:$|[^a-z0-9_])/.test(text)
    || /file.?not.?found/.test(text)
    || /link.?is.?dead/.test(text)
    || text.includes("datei nicht gefunden")
    || text.includes("datei nicht mehr verfügbar")
    || text.includes("file has been removed")
    || text.includes("file has been deleted")
    || text.includes("file is no longer available")
    || text.includes("file was removed")
    || text.includes("file was deleted");
}

export function isProviderUnrestrictFailure(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("unrestrict") || text.includes("debrid-link") || text.includes("debrid_link_")
    || text.includes("real-debrid") || text.includes("realdebrid")
    || text.includes("mega-web") || text.includes("mega-debrid")
    || text.includes("bestdebrid") || text.includes("alldebrid") || text.includes("deepbrid") || text.includes("kein debrid")
    || text.includes("session-cookie") || text.includes("session cookie") || text.includes("session blockiert")
    || text.includes("session expired") || text.includes("invalid session")
    || text.includes("login ungültig") || text.includes("login liefert")
    || text.includes("login required") || text.includes("login failed");
}

function isProviderDailyLimitError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return /tageslimit.*erreicht|daily[ _-]?limit|alle aktiven accounts deaktiviert, im cooldown oder ausgesch/i.test(text);
}

function msUntilNextLocalMidnight(now = nowMs()): number {
  const next = new Date(now);
  next.setHours(24, 0, 5, 0);
  return Math.max(60_000, next.getTime() - now);
}

function parseDebridLinkCooldownRetry(errorText: string): { delayMs: number; detail: string } | null {
  const match = String(errorText || "").match(/debrid_link_cooldown:(\d+):(.*)$/i);
  if (!match) {
    return null;
  }
  const delayMs = Math.max(1000, Math.min(15 * 60 * 1000, Number(match[1]) || 0));
  const detail = String(match[2] || "").trim();
  if (!delayMs) {
    return null;
  }
  return { delayMs, detail };
}

export function parseRealDebridFileCooldownRetry(errorText: string): { delayMs: number; detail: string } | null {
  const match = String(errorText || "").match(/real_debrid_file_cooldown:(\d+):([^|]*)/i);
  if (!match) {
    return null;
  }
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return { delayMs: Math.max(1000, Math.min(2 * 60 * 60 * 1000, raw)), detail: String(match[2] || "").trim() };
}

export function parseRealDebridCooldownRetry(errorText: string): { delayMs: number; detail: string } | null {
  const match = String(errorText || "").match(/real_debrid_cooldown:(\d+):([^|]*)/i);
  if (!match) {
    return null;
  }
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return { delayMs: Math.max(1000, Math.min(2 * 60 * 60 * 1000, raw)), detail: String(match[2] || "").trim() };
}

export function parseMegaDebridCooldownRetry(errorText: string): { delayMs: number; detail: string } | null {
  const text = String(errorText || "");
  const matches = [...text.matchAll(/mega_debrid_cooldown:(\d+)/gi)];
  if (matches.length === 0) {
    return null;
  }
  const delays = matches.map((m) => Number(m[1])).filter((n) => Number.isFinite(n) && n > 0);
  if (delays.length === 0) {
    return null;
  }
  const delayMs = Math.max(1000, Math.min(15 * 60 * 1000, Math.min(...delays)));
  return { delayMs, detail: text.replace(/mega_debrid_cooldown:\d+:/i, "").trim() };
}

export function parseMegaDebridSlowLinkRetry(errorText: string): { delayMs: number; detail: string } | null {
  const text = String(errorText || "");
  const match = text.match(/mega_debrid_slow_link:(\d+)/i);
  if (!match) {
    return null;
  }
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const delayMs = Math.max(1000, Math.min(15 * 60 * 1000, raw));
  return { delayMs, detail: text.replace(/mega_debrid_slow_link:\d+:/i, "").trim() };
}

export function parseMegaDebridResetPark(errorText: string): { delayMs: number; detail: string } | null {
  const match = String(errorText || "").match(/mega_debrid_reset_park:(\d+):(.*)$/is);
  if (!match) {
    return null;
  }
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const delayMs = Math.max(1000, Math.min(26 * 60 * 60 * 1000, raw));
  return { delayMs, detail: String(match[2] || "").trim() };
}

export function parseDebridLinkTerminalFailure(errorText: string): { kind: "invalid_all" | "no_active_key"; detail: string } | null {
  const raw = String(errorText || "");
  const match = raw.match(/debrid_link_(invalid_all|no_active_key):(.*)$/i);
  if (!match) {
    if (/^(?:Error:\s*)?Debrid-Link.+(?:deaktiviert|ausgeschopft|kein aktiver api-key)/i.test(raw)) {
      return {
        kind: "no_active_key",
        detail: raw.trim()
      };
    }
    return null;
  }
  const kind = String(match[1] || "").toLowerCase() === "invalid_all" ? "invalid_all" : "no_active_key";
  const detail = String(match[2] || "").trim();
  return {
    kind,
    detail: detail || "Debrid-Link ist aktuell nicht verfuegbar"
  };
}

function isProviderBusyUnrestrictError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("too many active")
    || text.includes("too many concurrent")
    || text.includes("too many downloads")
    || text.includes("active download")
    || text.includes("concurrent limit")
    || text.includes("slot limit")
    || text.includes("limit reached")
    || text.includes("zu viele aktive")
    || text.includes("zu viele gleichzeitige")
    || text.includes("zu viele downloads");
}

function isRealDebridUnavailableFileError(errorText: string): boolean {
  return /\bunavailable_file\b/i.test(String(errorText || ""));
}

function isHosterUnavailableError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("hosternotavailable")
    || /hoster[ _-]?(?:temporarily[ _-]?)?unavailable/.test(text)
    || /hoster[ _-]?(?:maintenance|not[ _-]?supported)/.test(text);
}

function isTemporaryUnrestrictError(errorText: string): boolean {
  const text = String(errorText || "").toLowerCase();
  return text.includes("server error")
    || text.includes("internal server error")
    || text.includes("notdebrid")
    || text.includes("unable to generate link")
    || text.includes("kann aktuell nicht generiert werden")
    || text.includes("temporarily unavailable")
    || text.includes("temporary unavailable")
    || text.includes("temporarily disabled")
    || text.includes("try again later")
    || text.includes("service unavailable")
    || text.includes("host is down")
    || text.includes("maintenance")
    || text.includes("bad gateway")
    || text.includes("gateway timeout")
    || text.includes("cloudflare")
    || text.includes("worker error");
}

function isRapidgatorSourceLink(link: string): boolean {
  try {
    const hostname = new URL(link).hostname.toLowerCase();
    return hostname === "rapidgator.net"
      || hostname.endsWith(".rapidgator.net")
      || hostname === "rg.to"
      || hostname.endsWith(".rg.to")
      || hostname === "rapidgator.asia"
      || hostname.endsWith(".rapidgator.asia");
  } catch {
    return false;
  }
}

export function classifyProviderUnrestrictBackoff(errorText: string): "busy" | "temporary" | null {
  const deepbridClassification = String(errorText || "").match(/deepbrid-anfrage fehlgeschlagen \((auth|rate_limit|temporary|link|malformed),/i)?.[1]?.toLowerCase();
  if (deepbridClassification === "rate_limit") {
    return "busy";
  }
  if (deepbridClassification === "temporary") {
    return "temporary";
  }
  if (deepbridClassification) {
    return null;
  }
  if (isProviderBusyUnrestrictError(errorText)) {
    return "busy";
  }
  return isTemporaryUnrestrictError(errorText) ? "temporary" : null;
}

export function transientResolveRetryDelayMs(retryCount: number): number {
  const steps = [3000, 6000, 10000];
  const n = Math.max(1, Math.floor(Number(retryCount) || 1));
  return steps[Math.min(n - 1, steps.length - 1)];
}

function isFinishedStatus(status: DownloadStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function resolveNestedParentItemsBySubdir(
  archivePath: string | undefined,
  extractDir: string | undefined,
  candidateItems: readonly DownloadItem[]
): { key: string; items: DownloadItem[] } | null {
  if (!archivePath || !extractDir || candidateItems.length === 0) {
    return null;
  }
  const rel = path.relative(extractDir, archivePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) {
    return null;
  }
  const topSegment = parts[0];
  const topKey = canonicalizeArchiveStem(topSegment) || topSegment.toLowerCase();
  if (!topKey) {
    return null;
  }
  const matched: DownloadItem[] = [];
  for (const item of candidateItems) {
    const base = path.basename(item.targetPath || item.fileName || "");
    if (!base) continue;
    const stripped = base.replace(/\.(?:part\d+\.rar|r(?:\d{2,3}|ar)|z(?:\d{2,3}|ip)|(?:zip|7z)\.\d{3}|7z|\d{3})$/i, "");
    const itemKey = canonicalizeArchiveStem(stripped) || stripped.toLowerCase();
    if (itemKey === topKey) {
      matched.push(item);
    }
  }
  return matched.length > 0 ? { key: `nested-dir:${topKey}`, items: matched } : null;
}

function isExtractedLabel(statusText: string): boolean {
  return /^entpackt\b/i.test(String(statusText || "").trim());
}

function isDeletedExtractFailureLabel(statusText: string): boolean {
  return String(statusText || "").trim().startsWith(DELETED_EXTRACT_FAILURE_PREFIX);
}

function isListCleanupDoneLabel(statusText: string): boolean {
  return isExtractedLabel(statusText) || isDeletedExtractFailureLabel(statusText);
}

const REAL_DEBRID_LOCKED_FILES_PER_PACKAGE = 3;
const REAL_DEBRID_LOCKED_PACKAGE_LABEL = /^Real-Debrid: Datei derzeit nicht freigegeben \(Fair Use\), Tagesreset um /;

const DISK_SPACE_EXTRACT_WAIT_LABEL = "Warte auf Speicherplatz";
const HYBRID_DISK_RETRY_DELAY_MS = 15_000;
const LOW_DISK_EXTRACTION_GUARD_FLOOR_BYTES = 10 * 1024 * 1024 * 1024;
const LOW_DISK_EXTRACTION_GUARD_MIN_VOLUME_BYTES = 40 * 1024 * 1024 * 1024;
const ARCHIVE_SETTLE_OPEN_CHECK_MAX_AGE_MS = 15_000;
const ARCHIVE_SETTLE_CONCURRENCY = 12;
const EXTRACT_DISK_MAX_OVERHEAD_BYTES = 4 * 1024 * 1024 * 1024;

function isDiskSpaceExtractError(categoryOrError: unknown, errorText?: unknown): boolean {
  const cat = String(categoryOrError || "").trim().toLowerCase();
  if (cat === "disk_full" || cat === "disk_space") {
    return true;
  }
  const text = `${cat} ${String(errorText || "")}`.toLowerCase();
  return text.includes("nicht genug speicherplatz")
    || text.includes("zu wenig speicherplatz")
    || text.includes("disk full")
    || text.includes("no space left")
    || text.includes("not enough space")
    || text.includes("enospc");
}

function isDiskSpaceWaitLabel(statusText: string): boolean {
  const text = String(statusText || "").trim();
  return text === DISK_SPACE_EXTRACT_WAIT_LABEL || text === "Warte auf Festplatte";
}

function parseRequiredDiskBytesFromExtractError(errorText: string): number {
  const match = String(errorText || "").match(/(\d+(?:[.,]\d+)?)\s*(TB|GB|MB)\s+benötigt/i);
  if (!match) {
    return 0;
  }
  const value = Number(match[1].replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const unit = match[2].toUpperCase();
  const multiplier = unit === "TB" ? 1024 ** 4 : unit === "GB" ? 1024 ** 3 : 1024 ** 2;
  return Math.ceil(value * multiplier);
}

function isRecoverableBareExtractError(item: DownloadItem): boolean {
  const status = String(item.fullStatus || "").trim();
  if (!status) {
    return false;
  }
  return isDiskSpaceExtractError(item.lastError, status);
}

function computeOuterExtractRequiredBytes(archiveBytes: number): number {
  if (!Number.isFinite(archiveBytes) || archiveBytes <= 0) {
    return 0;
  }
  const overhead = Math.min(Math.ceil(archiveBytes * 0.1), EXTRACT_DISK_MAX_OVERHEAD_BYTES);
  return Math.ceil(archiveBytes + overhead);
}

function isExtractErrorLabel(statusText: string): boolean {
  const text = String(statusText || "").trim();
  return /^entpacken\b/i.test(text) && /\berror\b/i.test(text)
    || /^entpack-fehler\b/i.test(text)
    || /^entpacken\b.*\btimeout\b/i.test(text);
}

function isTransientExtractStatus(statusText: string): boolean {
  const text = String(statusText || "").trim();
  return /^entpacken\b/i.test(text)
    || /^passwort\b/i.test(text)
    || /^finalisieren\b/i.test(text);
}

function shouldAutoRetryExtraction(statusText: string): boolean {
  return !isExtractedLabel(statusText) && !isExtractErrorLabel(statusText);
}

function shouldPreserveExtractionResumeLabel(statusText: string): boolean {
  const text = String(statusText || "").trim();
  return isTransientExtractStatus(text) || /^entpacken abgebrochen\b/i.test(text);
}

function formatExtractDone(elapsedMs: number): string {
  if (elapsedMs < 1000) return "Entpackt - Done (<1s)";
  const secs = elapsedMs / 1000;
  return secs < 100
    ? `Entpackt - Done (${secs.toFixed(1)}s)`
    : `Entpackt - Done (${Math.round(secs)}s)`;
}

function providerLabel(provider: DownloadItem["provider"]): string {
  if (provider === "realdebrid") {
    return "Real-Debrid";
  }
  if (provider === "megadebrid") {
    return "Mega-Debrid";
  }
  if (provider === "megadebrid-api") {
    return "Mega-Debrid API";
  }
  if (provider === "megadebrid-web") {
    return "Mega-Debrid Web";
  }
  if (provider === "bestdebrid") {
    return "BestDebrid";
  }
  if (provider === "alldebrid") {
    return "AllDebrid";
  }
  if (provider === "ddownload") {
    return "DDownload";
  }
  if (provider === "onefichier") {
    return "1Fichier";
  }
  if (provider === "debridlink") {
    return "Debrid-Link";
  }
  if (provider === "linksnappy") {
    return "LinkSnappy";
  }
  return "Debrid";
}

function resolveMegaDebridProvider(settings: AppSettings, provider: DebridProvider | null): DebridProvider | null {
  if (provider !== "megadebrid") {
    return provider;
  }
  const apiEnabled = settings.megaDebridApiEnabled
    || (settings.megaLogin.trim() && settings.megaPassword.trim() && !settings.megaDebridApiEnabled && !settings.megaDebridWebEnabled && settings.megaDebridPreferApi);
  const webEnabled = settings.megaDebridWebEnabled
    || (settings.megaLogin.trim() && settings.megaPassword.trim() && !settings.megaDebridApiEnabled && !settings.megaDebridWebEnabled && !settings.megaDebridPreferApi);
  if (apiEnabled && !webEnabled) {
    return "megadebrid-api";
  }
  if (webEnabled && !apiEnabled) {
    return "megadebrid-web";
  }
  return settings.megaDebridPreferApi ? "megadebrid-api" : "megadebrid-web";
}

function pathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function archiveSetStem(fileName: string): string {
  return String(fileName || "")
    .toLowerCase()
    .replace(/\.part\d+\.rar$/, "")
    .replace(/\.(?:rar|r\d{2,3}|zip|z\d{2,3}|7z(?:\.\d{3})?|\d{3})$/, "");
}

export const DELETED_EXTRACT_FAILURE_PREFIX = "Entpack-Fehler - gelöscht";

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const file = pathKey(filePath);
  const dir = pathKey(dirPath);
  if (file === dir) {
    return true;
  }
  const withSep = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  return file.startsWith(withSep);
}

const EMPTY_DIR_IGNORED_FILE_NAMES = new Set([
  "thumbs.db",
  "desktop.ini",
  ".ds_store"
]);
const EMPTY_DIR_IGNORED_FILE_RE = /^\.rd_extract_progress(?:_[^.\\/]+)?\.json$/i;
const EXTRACTION_OUTPUT_METADATA_FILE_RE = /^\.rd_verified_extraction\.json(?:\..+\.tmp)?$/i;
const STALE_REMUX_TEMP_RE = /^~rd[a-z0-9]+\.(mkv|mp4)$/i;
const AUDIO_CLEANED_FILES_LIMIT = 2000;
let proxyWorkerIoHookRegistered = false;

function ensureProxyWorkerIoHookRegistered(): void {
  if (proxyWorkerIoHookRegistered) return;
  proxyWorkerIoHookRegistered = true;
  registerProxyWorkerPidHook((pid) => {
    void applyProcessIoAndPagePriority(pid, { ioPriority: "low", pagePriority: 1 });
  });
}

function audioCleanupKey(file: { ino: bigint; size: number | bigint }): string {
  return `${file.ino}:${file.size}`;
}

function isIgnorableEmptyDirFileName(fileName: string): boolean {
  const normalized = String(fileName || "").trim().toLowerCase();
  return EMPTY_DIR_IGNORED_FILE_NAMES.has(normalized) || EMPTY_DIR_IGNORED_FILE_RE.test(normalized)
    || EXTRACTION_OUTPUT_METADATA_FILE_RE.test(normalized);
}

function verifyHeadline(v: RenameVerification): string {
  if (v.ok) {
    return "Rename verifiziert";
  }
  if (v.level === "WARN") {
    return "Rename vollzogen, aber Schreibweise nicht verifiziert";
  }
  return "Rename meldet OK, aber Verifikation FEHLGESCHLAGEN";
}

const SCENE_RELEASE_FOLDER_RE = /-(?:4sf|4sj)$/i;
const SCENE_GROUP_SUFFIX_RE = /-(?=[A-Za-z0-9]{2,}$)(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]+$/;
const SCENE_EPISODE_RE = /(?:^|[._\-\s])s(\d{1,2})e(\d{1,3})(?:e(\d{1,3}))?(?!\d)/i;
const SCENE_EPISODE_JOINED_RE = /s(\d{1,2})e(\d{1,3})(?:e(\d{1,3}))?(?!\d)/i;
const SCENE_EPISODE_TYPO_SS_RE = /(?:^|[._\-\s])s(\d{1,2})s(\d{1,3})(?!\d)/i;
const SCENE_SEASON_ONLY_RE = /(^|[._\-\s])s\d{1,2}(?=[._\-\s]|$)/i;

export function hasMeaningfulSeriesPrefix(name: string): boolean {
  const text = String(name || "");
  const seasonMatch = text.match(/(?:^|[._\-\s])s\d{1,2}/i);
  if (!seasonMatch || seasonMatch.index === undefined) {
    return false;
  }
  const prefix = text.slice(0, seasonMatch.index);
  const alphaChars = (prefix.match(/[A-Za-z]/g) || []).length;
  return alphaChars >= 3;
}

export function looksLikeObfuscatedSceneFileName(name: string): boolean {
  const text = String(name || "").toLowerCase();
  if (!text) {
    return true;
  }
  let markers = 0;
  if (/(?:^|[._\-\s])(?:480|540|576|720|1080|1440|2160|4320)p(?:[._\-\s]|$)/.test(text)) markers += 1;
  if (/(?:^|[._\-\s])(?:german|english|french|italian|spanish|dutch|nordic|multi|ger|eng|ita|fre|spa)(?:[._\-\s]|$)/.test(text)) markers += 1;
  if (/(?:^|[._\-\s])(?:bluray|brrip|bdrip|webrip|web-?dl|web|hdtv|dvdrip|amazonhd|amzn|nflx|nf|hulu|dsnp)(?:[._\-\s]|$)/.test(text)) markers += 1;
  if (/(?:^|[._\-\s])(?:x264|x265|h264|h265|hevc|xvid|divx|avc)(?:[._\-\s]|$)/.test(text)) markers += 1;
  if (/(?:^|[._\-\s])(?:ac3|aac|dd5\.?1|dd51|dts|eac3|atmos|truehd|flac)(?:[._\-\s]|$)/.test(text)) markers += 1;
  if (markers >= 2) {
    return false;
  }
  const dotCount = (text.match(/\./g) || []).length;
  if (dotCount >= 5) {
    return false;
  }
  return true;
}
const SCENE_SEASON_CAPTURE_RE = /(?:^|[._\-\s])s(\d{1,2})(?=[._\-\s]|$)/i;
const SCENE_EPISODE_ONLY_RE = /(?:^|[._\-\s])e(?:p(?:isode)?)?\s*0*(\d{1,3})(?:[._\-\s]|$)/i;
const SCENE_PART_TOKEN_RE = /(?:^|[._\-\s])(?:teil|part)\s*0*(\d{1,3})(?=[._\-\s]|$)/i;
const SCENE_COMPACT_EPISODE_CODE_RE = /(?:^|[._\-\s])(\d{3,4})([a-z])?(?=$|[._\-\s])/i;
const SCENE_RP_TOKEN_RE = /(?:^|[._\-\s])rp(?:[._\-\s]|$)/i;
const SCENE_REPACK_TOKEN_RE = /(?:^|[._\-\s])repack(?:[._\-\s]|$)/i;
const SCENE_QUALITY_TOKEN_RE = /([._\-\s])((?:4320|2160|1440|1080|720|576|540|480|360)p)(?=[._\-\s]|$)/i;
const SCENE_RESOLUTION_MARKER_RE = /\b(?:480|540|576|720|1080|1440|2160|4320)[pi]\b/i;
const SCENE_CODEC_MARKER_RE = /\b(?:x264|x265|x266|h\.?264|h\.?265|h\.?266|hevc|avc|vvc|av1|xvid|divx)\b/i;
const SCENE_GROUP_SUFFIX_FALLBACK_RE = /-([A-Za-z0-9]{2,})$/;
const SCENE_FLEXIBLE_GROUP_SUFFIX_RE = /-([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*)$/;
const SCENE_MIXED_GROUP_SUFFIX_RE = /-[^-]*[\/\\|\u2044\u2215][^-]*$/;
const SCENE_NON_GROUP_SUFFIXES = new Set([
  "x264",
  "x265",
  "h264",
  "h265",
  "avc",
  "hevc",
  "web",
  "webrip",
  "webdl",
  "bluray",
  "bdrip",
  "hdtv",
  "dvdrip",
  "remux"
]);

function isValidSceneGroupSuffix(suffix: string): boolean {
  const normalizedSuffix = String(suffix || "").trim();
  if (!normalizedSuffix) {
    return false;
  }

  const lower = normalizedSuffix.toLowerCase();
  if (SCENE_NON_GROUP_SUFFIXES.has(lower)) {
    return false;
  }
  if (/^s\d{1,2}e\d{1,3}(?:e\d{1,3})?$/i.test(normalizedSuffix) || /^s\d{1,2}$/i.test(normalizedSuffix) || /^e\d{1,3}$/i.test(normalizedSuffix)) {
    return false;
  }
  if (/^\d+p$/.test(lower) || /^\d+$/.test(lower)) {
    return false;
  }
  if (/^\d/.test(normalizedSuffix)) {
    return false;
  }
  if (/4s(?:f|j)/i.test(normalizedSuffix) && !/^(?:4sf|4sj)$/i.test(normalizedSuffix)) {
    return false;
  }
  return /[a-z]/i.test(normalizedSuffix);
}

function extractFlexibleSceneGroupSuffix(fileName: string): string | null {
  const text = String(fileName || "").trim();
  if (!text) {
    return null;
  }

  const match = text.match(SCENE_FLEXIBLE_GROUP_SUFFIX_RE);
  const suffix = String(match?.[1] || "").trim();
  if (!suffix || !/[a-z]/i.test(suffix)) {
    return null;
  }

  const suffixParts = suffix.split("_").filter(Boolean);
  if (suffixParts.length === 0) {
    return null;
  }
  if (!suffixParts.every((part) => isValidSceneGroupSuffix(part))) {
    return null;
  }
  return suffix;
}

function hasMixedSceneGroupSuffix(fileName: string): boolean {
  const text = String(fileName || "").trim();
  if (!text) {
    return false;
  }
  return SCENE_MIXED_GROUP_SUFFIX_RE.test(text);
}

function applySourceSceneGroupSuffix(targetBaseName: string, sourceFileName: string): string {
  const target = String(targetBaseName || "").trim();
  const suffix = extractFlexibleSceneGroupSuffix(sourceFileName);
  if (!target || !suffix) {
    return target;
  }

  if (/-[^-]+$/.test(target)) {
    return target.replace(/-[^-]+$/, `-${suffix}`);
  }
  return `${target}-${suffix}`;
}

function hasSceneGroupSuffix(fileName: string): boolean {
  const text = String(fileName || "").trim();
  if (!text) {
    return false;
  }

  if (SCENE_GROUP_SUFFIX_RE.test(text)) {
    const directMatch = text.match(SCENE_GROUP_SUFFIX_FALLBACK_RE);
    return isValidSceneGroupSuffix(String(directMatch?.[1] || ""));
  }

  const fallbackMatch = text.match(SCENE_GROUP_SUFFIX_FALLBACK_RE);
  const suffix = String(fallbackMatch?.[1] || "").trim();
  if (isValidSceneGroupSuffix(suffix)) {
    return true;
  }
  return extractFlexibleSceneGroupSuffix(text) !== null;
}

const SCENE_EPISODE_X_RE = /(?:^|[._\-\s])(\d{1,2})x(\d{1,2})(?:x(\d{1,2}))?(?![\dx])/i;

export function extractEpisodeToken(fileName: string): string | null {
  const text = String(fileName || "");
  const match = text.match(SCENE_EPISODE_RE)
    || text.match(SCENE_EPISODE_JOINED_RE)
    || text.match(SCENE_EPISODE_TYPO_SS_RE)
    || text.match(SCENE_EPISODE_X_RE);
  if (!match) {
    return null;
  }

  const season = Number(match[1]);
  const episode = Number(match[2]);
  if (!Number.isFinite(season) || !Number.isFinite(episode) || season < 0 || episode < 0) {
    return null;
  }

  let token = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
  if (match[3]) {
    const episode2 = Number(match[3]);
    if (Number.isFinite(episode2) && episode2 > 0) {
      token += `E${String(episode2).padStart(2, "0")}`;
    }
  }
  return token;
}

function extractSeasonToken(fileName: string): string | null {
  const text = String(fileName || "");
  const episodeMatch = text.match(SCENE_EPISODE_RE);
  if (episodeMatch?.[1]) {
    const season = Number(episodeMatch[1]);
    if (Number.isFinite(season) && season >= 0) {
      return `S${String(season).padStart(2, "0")}`;
    }
  }
  const seasonMatch = text.match(SCENE_SEASON_CAPTURE_RE);
  if (!seasonMatch?.[1]) {
    return null;
  }
  const season = Number(seasonMatch[1]);
  if (!Number.isFinite(season) || season < 0) {
    return null;
  }
  return `S${String(season).padStart(2, "0")}`;
}

function extractPartEpisodeNumber(fileName: string): number | null {
  const match = String(fileName || "").match(SCENE_PART_TOKEN_RE);
  if (!match?.[1]) {
    return null;
  }
  const episode = Number(match[1]);
  if (!Number.isFinite(episode) || episode <= 0) {
    return null;
  }
  return episode;
}

function extractEpisodeOnlyNumber(fileName: string): number | null {
  const match = String(fileName || "").match(SCENE_EPISODE_ONLY_RE);
  if (!match?.[1]) {
    return null;
  }
  const episode = Number(match[1]);
  if (!Number.isFinite(episode) || episode <= 0 || episode > 999) {
    return null;
  }
  return episode;
}

function extractCompactEpisodeToken(fileName: string, seasonHint: number | null): string | null {
  const trimmed = String(fileName || "").trim();
  if (!trimmed) {
    return null;
  }
  const match = trimmed.match(SCENE_COMPACT_EPISODE_CODE_RE);
  if (!match?.[1]) {
    return null;
  }

  const code = match[1];
  const episodeSuffix = String(match[2] || "").toLowerCase();
  if (code === "4320" || code === "2160" || code === "1440" || code === "1080"
    || code === "0720" || code === "720" || code === "0576" || code === "576"
    || code === "0540" || code === "540" || code === "0480" || code === "480"
    || code === "0360" || code === "360") {
    return null;
  }

  const letterOffset = episodeSuffix
    ? episodeSuffix.charCodeAt(0) - "a".charCodeAt(0)
    : 0;
  const toToken = (season: number, episode: number): string | null => {
    const effectiveEpisode = episode + Math.max(0, letterOffset);
    if (episodeSuffix && (letterOffset < 0 || letterOffset > 25)) {
      return null;
    }
    if (!Number.isFinite(season) || !Number.isFinite(effectiveEpisode) || season < 0 || season > 99 || effectiveEpisode <= 0 || effectiveEpisode > 999) {
      return null;
    }
    return `S${String(season).padStart(2, "0")}E${String(effectiveEpisode).padStart(2, "0")}`;
  };

  if (seasonHint !== null && Number.isFinite(seasonHint) && seasonHint >= 0 && seasonHint <= 99) {
    const seasonRaw = String(Math.trunc(seasonHint));
    const seasonPadded = String(Math.trunc(seasonHint)).padStart(2, "0");
    const seasonPrefixes = [seasonPadded, seasonRaw].filter((value, index, array) => value.length > 0 && array.indexOf(value) === index)
      .sort((a, b) => b.length - a.length);
    for (const prefix of seasonPrefixes) {
      if (!code.startsWith(prefix) || code.length <= prefix.length) {
        continue;
      }
      const episode = Number(code.slice(prefix.length));
      const token = toToken(Number(seasonRaw), episode);
      if (token) {
        return token;
      }
    }
  }

  if (code.length === 3) {
    return toToken(Number(code[0]), Number(code.slice(1)));
  }
  if (code.length === 4) {
    return toToken(Number(code.slice(0, 2)), Number(code.slice(2)));
  }
  return null;
}

function resolveEpisodeTokenForAutoRename(sourceFileName: string, folderNames: string[]): { token: string; fromPart: boolean } | null {
  const directFromSource = extractEpisodeToken(sourceFileName);
  if (directFromSource) {
    return { token: directFromSource, fromPart: false };
  }

  for (const folderName of folderNames) {
    const directFromFolder = extractEpisodeToken(folderName);
    if (directFromFolder) {
      return { token: directFromFolder, fromPart: false };
    }
  }

  const seasonTokenHint = extractSeasonToken(sourceFileName)
    ?? folderNames.map((folderName) => extractSeasonToken(folderName)).find(Boolean)
    ?? null;
  const episodeOnly = extractEpisodeOnlyNumber(sourceFileName)
    ?? folderNames.map((folderName) => extractEpisodeOnlyNumber(folderName)).find((value) => Number.isFinite(value) && (value as number) > 0)
    ?? null;
  if (seasonTokenHint && episodeOnly) {
    return {
      token: `${seasonTokenHint}E${String(episodeOnly).padStart(2, "0")}`,
      fromPart: false
    };
  }
  const seasonHint = seasonTokenHint ? Number(seasonTokenHint.slice(1)) : null;
  const compactEpisode = extractCompactEpisodeToken(sourceFileName, seasonHint);
  if (compactEpisode) {
    return { token: compactEpisode, fromPart: false };
  }

  const partEpisode = extractPartEpisodeNumber(sourceFileName)
    ?? folderNames.map((folderName) => extractPartEpisodeNumber(folderName)).find((value) => Number.isFinite(value) && (value as number) > 0)
    ?? null;
  if (!partEpisode) {
    return null;
  }

  const seasonToken = seasonTokenHint || "S01";

  return {
    token: `${seasonToken}E${String(partEpisode).padStart(2, "0")}`,
    fromPart: true
  };
}

export function applyEpisodeTokenToFolderName(folderName: string, episodeToken: string): string {
  const trimmed = String(folderName || "").trim();
  if (!trimmed) {
    return episodeToken;
  }

  const episodeRe = /(^|[._\-\s])s\d{1,2}e\d{1,3}(?:e\d{1,3})?(?:[-]e?\d{1,3})?(?=[._\-\s]|$)/i;
  if (episodeRe.test(trimmed)) {
    return trimmed.replace(episodeRe, `$1${episodeToken}`);
  }

  const withSeason = trimmed.replace(SCENE_SEASON_ONLY_RE, `$1${episodeToken}`);
  if (withSeason !== trimmed) {
    return withSeason;
  }

  const withSuffixInsert = trimmed.replace(/-(4sf|4sj)$/i, `.${episodeToken}-$1`);
  if (withSuffixInsert !== trimmed) {
    return withSuffixInsert;
  }

  return `${trimmed}.${episodeToken}`;
}

export function sourceHasRpToken(fileName: string): boolean {
  return SCENE_RP_TOKEN_RE.test(String(fileName || ""));
}

function removeRpTokens(baseName: string): string {
  const normalized = String(baseName || "")
    .replace(/(^|[._\-\s])rp(?=([._\-\s]|$))/ig, "$1")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/_{2,}/g, "_")
    .replace(/\s{2,}/g, " ")
    .replace(/^[._\-\s]+|[._\-\s]+$/g, "");
  return normalized || String(baseName || "");
}

export function ensureRepackToken(baseName: string): string {
  if (SCENE_REPACK_TOKEN_RE.test(baseName)) {
    return baseName;
  }

  const withQualityToken = baseName.replace(SCENE_QUALITY_TOKEN_RE, "$1REPACK.$2");
  if (withQualityToken !== baseName) {
    return withQualityToken;
  }

  const withSuffixToken = baseName.replace(/-(4sf|4sj)$/i, ".REPACK-$1");
  if (withSuffixToken !== baseName) {
    return withSuffixToken;
  }

  return `${baseName}.REPACK`;
}

export function buildAutoRenameBaseName(folderName: string, sourceFileName: string): string | null {
  const normalizedFolderName = String(folderName || "").trim();
  const normalizedSourceFileName = String(sourceFileName || "").trim();
  if (!normalizedFolderName || !normalizedSourceFileName) {
    return null;
  }

  const isLegacy4sf4sjFolder = SCENE_RELEASE_FOLDER_RE.test(normalizedFolderName);
  const isSceneGroupFolder = hasSceneGroupSuffix(normalizedFolderName);
  const isCompleteEpisodeFolder = Boolean(extractEpisodeToken(normalizedFolderName))
    && (SCENE_RESOLUTION_MARKER_RE.test(normalizedFolderName) || SCENE_CODEC_MARKER_RE.test(normalizedFolderName));
  if (!isLegacy4sf4sjFolder && !isSceneGroupFolder && !isCompleteEpisodeFolder) {
    return null;
  }

  const episodeToken = extractEpisodeToken(normalizedSourceFileName);
  if (!episodeToken) {
    return null;
  }

  let next = isLegacy4sf4sjFolder
    ? applyEpisodeTokenToFolderName(normalizedFolderName, episodeToken)
    : normalizedFolderName;

  if (!isLegacy4sf4sjFolder && (isSceneGroupFolder || isCompleteEpisodeFolder)) {
    const episodeRangeRe = /(^|[._\-\s])s\d{1,2}e\d{1,3}[-]e?\d{1,3}(?=[._\-\s]|$)/i;
    if (episodeRangeRe.test(normalizedFolderName)) {
      next = applyEpisodeTokenToFolderName(normalizedFolderName, episodeToken);
    }
  }

  const hasRepackHint = sourceHasRpToken(normalizedSourceFileName)
    || SCENE_REPACK_TOKEN_RE.test(normalizedSourceFileName)
    || sourceHasRpToken(normalizedFolderName)
    || SCENE_REPACK_TOKEN_RE.test(normalizedFolderName);
  if (hasRepackHint) {
    next = removeRpTokens(next);
    next = ensureRepackToken(next);
  }

  return sanitizeFilename(next);
}

export function buildAutoRenameBaseNameFromFolders(folderNames: string[], sourceFileName: string): string | null {
  return buildAutoRenameBaseNameFromFoldersWithOptions(folderNames, sourceFileName, { forceEpisodeForSeasonFolder: false });
}

export function buildAutoRenameBaseNameFromFoldersWithOptions(
  folderNames: string[],
  sourceFileName: string,
  options: { forceEpisodeForSeasonFolder?: boolean }
): string | null {
  const ordered = folderNames
    .map((value) => String(value || "").trim())
    .filter((value) => value.length > 0);
  if (ordered.length === 0) {
    return null;
  }

  const normalizedSourceFileName = String(sourceFileName || "").trim();
  const resolvedEpisode = resolveEpisodeTokenForAutoRename(normalizedSourceFileName, ordered);
  const forceEpisodeForSeasonFolder = Boolean(options.forceEpisodeForSeasonFolder);
  const globalRepackHint = sourceHasRpToken(normalizedSourceFileName)
    || SCENE_REPACK_TOKEN_RE.test(normalizedSourceFileName)
    || ordered.some((folderName) => sourceHasRpToken(folderName) || SCENE_REPACK_TOKEN_RE.test(folderName));

  for (const folderName of ordered) {
    const folderHasEpisode = Boolean(extractEpisodeToken(folderName));
    const folderHasSeason = Boolean(extractSeasonToken(folderName));
    const folderHasPart = extractPartEpisodeNumber(folderName) !== null;
    if (folderHasPart && !folderHasEpisode && !folderHasSeason) {
      continue;
    }

    let target = buildAutoRenameBaseName(folderName, normalizedSourceFileName);
    if (!target && resolvedEpisode && hasSceneGroupSuffix(folderName) && (folderHasSeason || folderHasEpisode)) {
      target = applyEpisodeTokenToFolderName(folderName, resolvedEpisode.token);
    }
    if (!target) {
      continue;
    }

    if (resolvedEpisode
      && forceEpisodeForSeasonFolder
      && hasSceneGroupSuffix(target)
      && !extractEpisodeToken(target)
      && SCENE_SEASON_ONLY_RE.test(target)) {
      target = applyEpisodeTokenToFolderName(target, resolvedEpisode.token);
    }

    if (resolvedEpisode?.fromPart
      && hasSceneGroupSuffix(target)
      && !extractEpisodeToken(target)
      && SCENE_SEASON_ONLY_RE.test(target)) {
      target = applyEpisodeTokenToFolderName(target, resolvedEpisode.token);
    }

    if (resolvedEpisode
      && folderHasSeason
      && !folderHasEpisode
      && (hasMixedSceneGroupSuffix(folderName) || !hasSceneGroupSuffix(folderName))) {
      target = applySourceSceneGroupSuffix(target, normalizedSourceFileName);
    }

    if (globalRepackHint) {
      target = ensureRepackToken(removeRpTokens(target));
    }
    return sanitizeFilename(target);
  }

  if (resolvedEpisode && forceEpisodeForSeasonFolder) {
    for (const folderName of ordered) {
      if (!SCENE_SEASON_ONLY_RE.test(folderName) || extractEpisodeToken(folderName)) {
        continue;
      }
      let target = applyEpisodeTokenToFolderName(folderName, resolvedEpisode.token);
      if (hasMixedSceneGroupSuffix(folderName) || !hasSceneGroupSuffix(folderName)) {
        target = applySourceSceneGroupSuffix(target, normalizedSourceFileName);
      }
      if (globalRepackHint) {
        target = ensureRepackToken(removeRpTokens(target));
      }
      return sanitizeFilename(target);
    }
  }

  return null;
}

export type AutoRenameNameDecision =
  | { kind: "rename"; baseName: string; note?: "token-inserted" | "token-applyToken" | "folder-override" | "folder-as-is"; sourceEpisodeToken?: string; targetEpisodeToken?: string }
  | { kind: "skip"; reason: "no-target" | "source-better" | "token-loss" | "token-mismatch"; targetBaseName?: string; sourceEpisodeToken?: string; targetEpisodeToken?: string };

export function decideAutoRenameBaseName(
  folderCandidates: string[],
  sourceName: string,
  sourceBaseName: string,
  parentFolderName: string,
  extractDirName: string
): AutoRenameNameDecision {
  let targetBaseName = buildAutoRenameBaseNameFromFoldersWithOptions(folderCandidates, sourceBaseName, {
    forceEpisodeForSeasonFolder: true
  });

  if (targetBaseName) {
    const anyFolderHasSeasonOrEpisode = folderCandidates.some(
      (folderName) => Boolean(extractSeasonToken(folderName)) || Boolean(extractEpisodeToken(folderName))
    );
    if (!anyFolderHasSeasonOrEpisode) {
      return { kind: "skip", reason: "no-target" };
    }
  }

  if (targetBaseName && sourceBaseName.length > 0) {
    const sourceHasEpisode = Boolean(extractEpisodeToken(sourceBaseName));
    const targetHasEpisode = Boolean(extractEpisodeToken(targetBaseName));
    const sourceHasSeriesPrefix = hasMeaningfulSeriesPrefix(sourceBaseName);
    const targetHasSeriesPrefix = hasMeaningfulSeriesPrefix(targetBaseName);
    const targetIsMuchShorter = targetBaseName.length * 2 < sourceBaseName.length;
    if (sourceHasEpisode && targetHasEpisode && sourceHasSeriesPrefix && !targetHasSeriesPrefix && targetIsMuchShorter) {
      return { kind: "skip", reason: "source-better", targetBaseName };
    }
  }

  let note: "token-inserted" | "token-applyToken" | "folder-override" | undefined;
  const sourceEpisodeToken = extractEpisodeToken(sourceBaseName);
  if (targetBaseName && sourceEpisodeToken) {
    const targetEpisodeToken = extractEpisodeToken(targetBaseName);
    if (!targetEpisodeToken) {
      if (!looksLikeObfuscatedSceneFileName(sourceName)) {
        return { kind: "skip", reason: "source-better", targetBaseName };
      }
      const insertedEpisode = targetBaseName.replace(
        /(^|[._\-\s])(s\d{1,2})(?=[A-Za-z0-9])/i,
        `$1${sourceEpisodeToken}.`
      );
      if (insertedEpisode !== targetBaseName && extractEpisodeToken(insertedEpisode)) {
        targetBaseName = insertedEpisode;
        note = "token-inserted";
      } else {
        const repaired = applyEpisodeTokenToFolderName(targetBaseName, sourceEpisodeToken);
        if (repaired && extractEpisodeToken(repaired)) {
          targetBaseName = repaired;
          note = "token-applyToken";
        } else {
          return { kind: "skip", reason: "token-loss", targetBaseName, sourceEpisodeToken };
        }
      }
    } else if (targetEpisodeToken !== sourceEpisodeToken) {
      const parentEpisodeToken = extractEpisodeToken(parentFolderName);
      const sourceLooksObfuscated = looksLikeObfuscatedSceneFileName(sourceName);
      const folderIsAuthoritative = Boolean(
        parentEpisodeToken
        && parentEpisodeToken === targetEpisodeToken
        && parentFolderName.toLowerCase() !== extractDirName.toLowerCase()
        && sourceLooksObfuscated
      );
      if (folderIsAuthoritative) {
        note = "folder-override";
        return { kind: "rename", baseName: targetBaseName, note, sourceEpisodeToken, targetEpisodeToken };
      }
      return { kind: "skip", reason: "token-mismatch", targetBaseName, sourceEpisodeToken, targetEpisodeToken };
    }
  }

  if (!targetBaseName) {
    if (!extractEpisodeToken(sourceBaseName)) {
      for (const folderName of folderCandidates) {
        const f = sanitizeFilename(String(folderName || "").trim());
        if (!f) {
          continue;
        }
        if (hasSceneGroupSuffix(f) && (SCENE_RESOLUTION_MARKER_RE.test(f) || SCENE_CODEC_MARKER_RE.test(f)) && !SCENE_SEASON_ONLY_RE.test(f)) {
          return { kind: "rename", baseName: f, note: "folder-as-is" };
        }
      }
    }
    return { kind: "skip", reason: "no-target" };
  }
  return { kind: "rename", baseName: targetBaseName, note };
}

const ARCHIVE_MULTIPART_RAR_RE = /^(.*)\.part0*1\.rar$/;
const ARCHIVE_RAR_RE = /^(.*)\.rar$/;
const ARCHIVE_ZIP_SPLIT_RE = /^(.*)\.zip\.001$/;
const ARCHIVE_7Z_SPLIT_RE = /^(.*)\.7z\.001$/;
const ARCHIVE_GENERIC_001_RE = /^(.*)\.001$/;
const ARCHIVE_KNOWN_001_RE = /\.(zip|7z)\.001$/;
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;

export function resolveArchiveItemsFromList(archiveName: string, items: DownloadItem[]): DownloadItem[] {
  const normalizeArchiveMatchName = (value: string): string =>
    stripDuplicateSuffixBeforeExtension(path.basename(String(value || "")));
  const entryLower = normalizeArchiveMatchName(archiveName).toLowerCase();

  const itemBaseName = (item: DownloadItem): string =>
    normalizeArchiveMatchName(item.targetPath || item.fileName || "");

  const aliases = planRarVolumeAliases(entryLower, items.map(itemBaseName));
  if (aliases.length > 0) {
    const members = new Set(aliases.map(alias => alias.sourceName.toLowerCase()));
    return items.filter(item => members.has(itemBaseName(item).toLowerCase()));
  }

  let pattern: RegExp | null = null;
  const multipartMatch = entryLower.match(ARCHIVE_MULTIPART_RAR_RE);
  if (multipartMatch) {
    const prefix = multipartMatch[1].replace(REGEX_ESCAPE_RE, "\\$&");
    pattern = new RegExp(`^${prefix}\\.part\\d+\\.rar$`, "i");
  }
  if (!pattern) {
    const rarMatch = entryLower.match(ARCHIVE_RAR_RE);
    if (rarMatch) {
      const stem = rarMatch[1].replace(REGEX_ESCAPE_RE, "\\$&");
      pattern = new RegExp(`^${stem}\\.r(ar|\\d{2,3})$`, "i");
    }
  }
  if (!pattern) {
    const zipSplitMatch = entryLower.match(ARCHIVE_ZIP_SPLIT_RE);
    if (zipSplitMatch) {
      const stem = zipSplitMatch[1].replace(REGEX_ESCAPE_RE, "\\$&");
      pattern = new RegExp(`^${stem}\\.zip(\\.\\d+)?$`, "i");
    }
  }
  if (!pattern) {
    const sevenSplitMatch = entryLower.match(ARCHIVE_7Z_SPLIT_RE);
    if (sevenSplitMatch) {
      const stem = sevenSplitMatch[1].replace(REGEX_ESCAPE_RE, "\\$&");
      pattern = new RegExp(`^${stem}\\.7z(\\.\\d+)?$`, "i");
    }
  }
  if (!pattern && ARCHIVE_GENERIC_001_RE.test(entryLower) && !ARCHIVE_KNOWN_001_RE.test(entryLower)) {
    const genericSplitMatch = entryLower.match(ARCHIVE_GENERIC_001_RE);
    if (genericSplitMatch) {
      const stem = genericSplitMatch[1].replace(REGEX_ESCAPE_RE, "\\$&");
      pattern = new RegExp(`^${stem}\\.\\d{3}$`, "i");
    }
  }

  if (pattern) {
    const matched = items.filter((item) => pattern!.test(itemBaseName(item)));
    if (multipartMatch) {
      const canonicalPrefix = canonicalizeArchiveStem(multipartMatch[1]);
      if (canonicalPrefix) {
        const seen = new Set(matched.map((item) => item.id));
        for (const item of items) {
          if (seen.has(item.id)) continue;
          const itemMatch = itemBaseName(item).toLowerCase().match(ARCHIVE_MULTIPART_RAR_RE);
          if (itemMatch && canonicalizeArchiveStem(itemMatch[1]) === canonicalPrefix) {
            matched.push(item);
            seen.add(item.id);
          }
        }
      }
    }
    if (matched.length > 0) return matched;
  }

  const exactMatch = items.filter((item) => itemBaseName(item).toLowerCase() === entryLower);
  if (exactMatch.length > 0) return exactMatch;

  const archiveStem = entryLower
    .replace(/\.part\d+\.rar$/i, "")
    .replace(/\.r\d{2,3}$/i, "")
    .replace(/\.rar$/i, "")
    .replace(/\.(zip|7z)\.\d{3}$/i, "")
    .replace(/\.\d{3}$/i, "")
    .replace(/\.(zip|7z)$/i, "");
  if (archiveStem.length > 3) {
    const stemMatch = items.filter((item) => {
      const name = itemBaseName(item).toLowerCase();
      return name.startsWith(archiveStem) && /\.(rar|r\d{2,3}|zip|7z|\d{3})$/i.test(name);
    });
    if (stemMatch.length > 0) return stemMatch;
  }

  if (items.length === 1) {
    const singleName = itemBaseName(items[0]).toLowerCase();
    if (/\.(rar|zip|7z|\d{3})$/i.test(singleName)) {
      return items;
    }
  }

  return [];
}


function stripDuplicateSuffixBeforeExtension(fileName: string): string {
  return String(fileName || "").replace(/ \(\d+\)(?=\.[^.]+$)/, "");
}

function hasDuplicateSuffixBeforeExtension(fileName: string): boolean {
  const normalized = stripDuplicateSuffixBeforeExtension(fileName);
  return normalized !== String(fileName || "");
}

function startupDuplicateStateRank(item: DownloadItem, diskExists: boolean): number {
  let rank = diskExists ? 40 : 0;
  switch (item.status) {
    case "completed":
      rank += 40;
      break;
    case "downloading":
    case "validating":
    case "integrity_check":
      rank += 25;
      break;
    case "queued":
    case "reconnect_wait":
    case "paused":
      rank += 10;
      break;
    case "failed":
      rank += 5;
      break;
    default:
      break;
  }
  const fullStatus = String(item.fullStatus || "").trim();
  if (isExtractedLabel(fullStatus)) {
    rank += 65;
  } else if (/^fertig\b/i.test(fullStatus)) {
    rank += 30;
  } else if (isTransientExtractStatus(fullStatus)) {
    rank += 20;
  } else if (isExtractErrorLabel(fullStatus)) {
    rank += 5;
  }
  rank += Math.max(0, Math.min(9, Math.floor(Number(item.progressPercent || 0) / 12)));
  if (Number(item.downloadedBytes || 0) > 0) {
    rank += 1;
  }
  return rank;
}

export function extractArchiveNameFromExtractorLogMessage(message: string): string | null {
  const text = String(message || "").trim();
  if (!text) {
    return null;
  }

  const patterns = [
    /archive=([^,\s|]+)/i,
    /Entpacke Archiv:\s*([^\s]+)\s*->/i,
    /Entpack-Fehler\s+([^\s]+)\s+\[/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

export function summarizeExtractFailureReason(reason: string): string {
  const text = compactErrorText(reason).replace(/^Error:\s*/i, "").trim();
  if (!text) {
    return "Entpacken fehlgeschlagen";
  }
  if (
    (/checksum error in the encrypted file/i.test(text) && /wrong password|falsches(?: archiv-)?passwort|corrupt file or wrong password|password/i.test(text))
    || (/encrypted/i.test(text) && /checksum error|crc/i.test(text) && /wrong password|falsches(?: archiv-)?passwort|password/i.test(text))
    || (/checksum error|crc/i.test(text) && /wrong password|falsches(?: archiv-)?passwort/i.test(text))
  ) {
    return "Checksum- oder Passwortfehler im verschluesselten Archiv";
  }
  if (/checksum error|crc/i.test(text)) {
    return "Checksum/CRC-Fehler im Archiv";
  }
  if (/missing_file|next volume is required|cannot find volume|volume.*missing|part.*missing/i.test(text)) {
    return "Teilarchiv fehlt oder ist nicht lesbar";
  }
  if (/unexpected end of archive|no end header found|invalid or unsupported zip format|not a rar archive|ungueltig|unsupported_format/i.test(text)) {
    return "Archiv unvollstaendig oder ungueltig";
  }
  return text;
}

function formatExtractFailureLabel(reason: string, archiveName = ""): string {
  const summary = summarizeExtractFailureReason(reason);
  const archive = String(archiveName || "").trim();
  return archive
    ? `Entpack-Fehler [${archive}]: ${summary}`
    : `Entpack-Fehler: ${summary}`;
}

function retryDelayWithJitter(attempt: number, baseMs: number): number {
  const exponential = baseMs * Math.pow(1.5, Math.min(attempt - 1, 14));
  const capped = Math.min(exponential, 120000);
  const jitter = capped * (0.5 + Math.random() * 0.5);
  return Math.floor(jitter);
}

export function getDiskWriteWaitReason(error: unknown): string | null {
  const text = compactErrorText(error).replace(/^Error:\s*/i, "");
  const marked = text.match(/^disk_write_wait:(.+)$/i);
  if (marked?.[1]) {
    return marked[1].trim();
  }
  if (/write_drain_timeout/i.test(text)) {
    return "Festplatte reagiert nicht auf Schreibzugriffe";
  }
  const reason = classifyDiskError(error);
  return reason && /\((?:ENOSPC|EDQUOT|EBUSY)\)/.test(reason) ? reason : null;
}

export async function runWithLimitedConcurrency<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency)));
  let nextIndex = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex];
      nextIndex += 1;
      await worker(item);
    }
  });
  await Promise.all(workers);
}

export class DownloadManager extends EventEmitter {
  private settings: AppSettings;

  private session: SessionState;

  private storagePaths: StoragePaths;

  public skipShutdownPersist = false;

  public blockAllPersistence = false;

  private protectAgainstEmptyClobber = false;

  private emptyClobberProtectionLogged = false;

  private debridService: DebridService;

  private invalidateMegaSessionFn?: () => void;

  private activeTasks = new Map<string, ActiveTask>();

  private scheduleRunning = false;
  private schedulerGeneration = 0;

  private persistTimer: NodeJS.Timeout | null = null;
  private persistTimerUrgent = false;

  private speedEvents: Array<{ at: number; bytes: number; pid: string; itemId: string }> = [];

  private summary: DownloadSummary | null = null;

  private nonResumableActive = 0;

  private stateEmitTimer: NodeJS.Timeout | null = null;
  private lastStateEmitAt = 0;

  private speedBytesLastWindow = 0;

  private speedBytesPerItem = new Map<string, number>();

  private sessionDownloadedBytes = 0;
  private sessionCompletedFiles = 0;

  private statsCache: DownloadStats | null = null;

  private statsCacheAt = 0;

  private statisticsLedger: StatisticsLedger;

  private rollingAccountStatistics: RollingAccountStatisticsAccumulator;

  private statisticsDirty = false;

  private statisticsUrgent = false;

  private lastStatisticsPersistAt = 0;

  private statisticsActivityAt = 0;

  private statisticsActivityWasActive = false;

  private settingsSnapshotCache: ReturnType<typeof createRendererState> | null = null;
  private settingsSnapshotVersion = 0;
  private settingsSnapshotCacheVersion = -1;
  private settingsSnapshotBuiltAt = 0;
  private settingsUsageDirty = false;
  private invalidateSettingsSnapshotCache(): void {
    this.settingsSnapshotVersion += 1;
    this.settingsSnapshotCache = null;
    this.settingsSnapshotCacheVersion = -1;
    this.settingsSnapshotBuiltAt = 0;
    this.settingsUsageDirty = false;
    this.cachedRealDebridAccountKey = "";
    this.usableAccountCache = null;
  }

  public getSettingsSnapshotVersion(): number {
    return this.settingsSnapshotVersion;
  }

  private statisticsLedgerRevision = 0;
  private statisticsProjectionCache: {
    ledgerRef: StatisticsLedger;
    revision: number;
    minuteBucket: number;
    projected: StatisticsLedger;
  } | null = null;
  private usableAccountCache: {
    version: number;
    dayKey: string;
    value: boolean;
    checkedAt: number;
  } | null = null;
  private runTotalsCache: {
    key: string;
    capturedAt: number;
    doneItems: number;
    remainingBytes: number;
    unknownItems: number;
  } | null = null;
  private healthFingerprintCache: {
    key: string;
    queueFingerprint: string;
    runFingerprint: string;
  } | null = null;
  private lastRemainingNotificationEvalAt = 0;
  private archiveOperationIdCache = new Map<string, string>();
  private lastEmittedStatisticsLedgerObj: StatisticsLedger | null = null;
  private lastEmittedStatisticsRev = -1;
  private lastEmittedStatisticsAt = 0;
  private lastEmittedRotationKey = "";
  private lastEmittedAccountRuntimeKey = "";
  private lastEmittedAccountRuntimeAt = 0;
  private deltaCandidateBuffer = new Set<string>();
  private deltaPkgCandidateBuffer = new Set<string>();
  private lastEmittedItemVersions = new Map<string, {
    updatedAt: number;
    status: string;
    progressPercent: number;
    speedBps: number;
    downloadedBytes: number;
    totalBytes: number | null;
    retries: number;
    fullStatus: string;
    fileName: string;
    providerLabel: string;
    provider: string;
    onlineStatus: string;
    lastError: string;
  }>();
  private lastEmittedPackageVersions = new Map<string, {
    updatedAt: number;
    status: string;
    name: string;
    enabled: boolean;
    cancelled: boolean;
    priority: string;
    itemCount: number;
    postProcessLabel: string;
    audioStripAt: number;
  }>();
  private dirtyItemIds = new Set<string>();
  private dirtyPackageIds = new Set<string>();
  private lastEmittedActiveItemIds = new Set<string>();
  private lastDeltaSweepAt = 0;
  private lastEmittedItemCount = -1;
  private lastEmittedPackageCount = -1;
  private cachedUsageDayKey = "";
  private cachedUsageDayNextMidnightMs = 0;
  private cachedRealDebridAccountKey = "";
  private cachedRealDebridAccountIds = new Set<string>();
  private schedulerWakeResolve: (() => void) | null = null;
  private lastSchedulerBlockedWakeAt = 0;
  private hadRealDebridFairUseOrCooldown = false;
  private lastRealDebridParisDayKey = getRealDebridParisDayKey();
  private realDebridPackageFairUseStreak = new Map<string, number>();
  private realDebridPackageDeferUntil = new Map<string, number>();

  private realDebridLockedPackages = new Set<string>();
  private realDebridRecoveryAttemptsByItem = new Map<string, { count: number; lastReleasedAt: number }>();
  private realDebridFairUseLocksByItem = new Map<string, number>();
  private lastRealDebridRecoveryReleaseAt = 0;
  private snapshotRevision = 0;
  private firstEmitDone = false;
  private lastFullEmitAt = 0;
  private static readonly FULL_RESYNC_INTERVAL_MS = 180000;

  private lastPersistAt = 0;
  private lastSettingsPersistAt = 0;
  private appSessionStartedAt = 0;
  private runtimePersistedTotalMs = 0;
  private runtimePersistedAt = 0;

  private cleanupQueue: Promise<void> = Promise.resolve();

  private packagePostProcessQueue: Promise<void> = Promise.resolve();

  private packagePostProcessActive = 0;

  private packagePostProcessWaiters: Array<{ packageId: string; resolve: () => void }> = [];

  private packagePostProcessTasks = new Map<string, Promise<void>>();

  private packagePostProcessAbortControllers = new Map<string, AbortController>();

  private packageDeferredPostProcessAbortControllers = new Map<string, AbortController>();

  private packageDeferredPostProcessTasks = new Map<string, Set<Promise<void>>>();

  private packageHybridPostProcessControllers = new Map<string, Set<AbortController>>();

  private packageHybridPostProcessTasks = new Map<string, Set<Promise<void>>>();

  private packageHybridPostProcessLabels = new Map<string, Map<AbortController, string>>();

  private packagePostProcessVersions = new Map<string, number>();

  private hybridExtractRequeue = new Set<string>();

  private hybridExtractedPaths = new Map<string, Set<string>>();

  private hybridFailedArchives = new Map<string, Map<string, HybridFailedArchiveState>>();

  private autoRecoveredForRedownload = new Set<string>();

  private failedAudioStripPathsByPackage = new Map<string, Set<string>>();

  private reservedTargetPaths = new Map<string, string>();

  private claimedTargetPathByItem = new Map<string, string>();

  private itemContributedBytes = new Map<string, number>();

  private packageFileOpChain = new Map<string, Promise<unknown>>();

  private fileStabilizeMinAgeMs = process.env.VITEST ? 0 : 2000;

  public setFileStabilizeMinAgeMsForTests(ms: number): void {
    this.fileStabilizeMinAgeMs = Math.max(0, Math.floor(ms));
  }

  private runItemIds = new Set<string>();

  private runPackageIds = new Set<string>();

  private runOutcomes = new Map<string, "completed" | "failed" | "cancelled">();

  private runCompletedPackages = new Set<string>();

  private historyRecordedPackages = new Set<string>();

  private finalizedPackageResults = new Map<string, PackageResult>();

  private activeArchiveOperations = new Map<string, { packageId: string; operation: ArchiveOperationMetric }>();

  private runContexts = new Map<string, RunLifecycleContext>();

  private activeRunContextId: string | null = null;

  private standalonePackageResults = new Set<string>();

  private suppressedPackageResults = new Set<string>();

  private successDigestResults = new Map<string, PackageResultEnvelope>();

  private successDigestTimer: NodeJS.Timeout | null = null;

  private notificationEnqueueChain: Promise<void> = Promise.resolve();

  private notificationsShuttingDown = false;

  private itemCount = 0;

  private lastSchedulerHeartbeatAt = 0;

  private lastSchedulerTickAt = 0;

  private downloadProgressSequence = 0;

  private itemCompletionSequence = 0;

  private lastPositiveByteAt = 0;

  private technicalRecoveryCount = 0;

  private healthManualStop = false;

  private healthShuttingDown = false;
  private shutdownPrepared = false;
  private interruptedDeferredPackages = new Set<string>();
  private latestDeferredRunByPackage = new Map<string, symbol>();

  private healthTerminalFailure = false;

  private lastReconnectMarkAt = 0;

  private consecutiveReconnects = 0;

  private lastGlobalProgressBytes = 0;

  private lastGlobalProgressAt = 0;

  private retryAfterByItem = new Map<string, number>();

  private sourceAvailabilityRecheckAt = new Map<string, number>();
  private sourcePageMissingByItem = new Map<string, { firstAt: number; confirmations: number }>();

  private backgroundAvailabilityTimer: NodeJS.Timeout | null = null;

  private backgroundAvailabilityAbortController: AbortController | null = null;

  private backgroundAvailabilityItemIds = new Map<string, DownloadItem["onlineStatus"]>();

  private readonly backgroundAvailabilityChecksEnabled: boolean;

  private packageDiskRetryAfterByPackage = new Map<string, number>();

  private extractionDiskNeededBytesByPackage = new Map<string, number>();

  private lastDiskWaitPackageCheckAt = 0;

  private deferredAudioStripLimiter = new ExtractionLimiter("aborted:deferred", 4);
  private audioCleanedDuringExtraction = new Map<string, CleanedVideo>();

  private remuxDiskRetryDelayMs = 15_000;

  private diskWaitEvents: NonNullable<UiSnapshot["diskWaitEvents"]> = [];

  private diskReservations = new DiskReservationCoordinator();

  private diskLeasesByOwner = new Map<string, DiskReservationLease>();

  private retryStateByItem = new Map<string, {
    freshRetryUsed: boolean;
    resumeHardResetUsed: boolean;
    stallRetries: number;
    genericErrorRetries: number;
    unrestrictRetries: number;
  }>();

  private static readonly DIRECT_LINK_CACHE_TTL_MS = 25 * 60_000;
  private static readonly DIRECT_LINK_CACHE_MAX_REUSES = 8;
  private cachedDirectLinkByItem = new Map<string, {
    unrestricted: Awaited<ReturnType<DebridService["unrestrictLink"]>>;
    cachedAt: number;
    url: string;
    reuseCount: number;
  }>();

  private getReusableCachedDirectLink(
    item: DownloadItem,
    now = nowMs()
  ): { unrestricted: Awaited<ReturnType<DebridService["unrestrictLink"]>>; reuseCount: number } | null {
    const entry = this.cachedDirectLinkByItem.get(item.id);
    if (!entry) return null;
    if (
      entry.url !== item.url
      || !entry.unrestricted.directUrl
      || now - entry.cachedAt >= DownloadManager.DIRECT_LINK_CACHE_TTL_MS
      || entry.reuseCount >= DownloadManager.DIRECT_LINK_CACHE_MAX_REUSES
      || (entry.unrestricted.provider !== null && !this.isProviderConfigured(entry.unrestricted.provider))
      || this.shouldReplaceRealDebridLink(item, entry.unrestricted.sourceAccountId, now)
    ) {
      this.cachedDirectLinkByItem.delete(item.id);
      return null;
    }
    entry.reuseCount += 1;
    return { unrestricted: entry.unrestricted, reuseCount: entry.reuseCount };
  }

  private countRealDebridDownloads(accountId: string): number {
    let count = 0;
    for (const itemId of this.activeTasks.keys()) {
      const item = this.session.items[itemId];
      if (item?.status === "downloading" && item.provider === "realdebrid" && item.providerAccountId === accountId) count += 1;
    }
    return count;
  }

  private hasOtherRealDebridAccount(item: DownloadItem, accountId: string, now = nowMs()): boolean {
    return getAvailableRealDebridAccounts(this.settings, now).some((account) => account.id !== accountId && !refusesRealDebridDownload(account.id, item.url, now));
  }

  private shouldReplaceRealDebridLink(item: DownloadItem, accountId: string | undefined, now = nowMs()): boolean {
    return Boolean(accountId)
      && refusesRealDebridDownload(accountId!, item.url, now)
      && !isRealDebridSustainedFairUse()
      && this.hasOtherRealDebridAccount(item, accountId!, now);
  }

  private switchSlowDownloadsFromPausedAccounts(now: number): void {
    if (!this.session.running || this.session.paused || this.getEffectiveSpeedLimitKbps() > 0) return;
    for (const active of this.activeTasks.values()) {
      const item = this.session.items[active.itemId];
      if (!item
        || item.status !== "downloading"
        || item.provider !== "realdebrid"
        || active.abortController.signal.aborted
        || !this.shouldReplaceRealDebridLink(item, item.providerAccountId, now)) {
        active.accountSwitchSample = undefined;
        continue;
      }
      const bytes = Math.max(0, item.downloadedBytes || 0);
      const sample = active.accountSwitchSample;
      if (sample && now - sample.at < ACCOUNT_SWITCH_SAMPLE_MS) continue;
      active.accountSwitchSample = { at: now, bytes };
      if (!sample || now - (active.accountSwitchCheckedAt || 0) < ACCOUNT_SWITCH_RECHECK_MS) continue;
      const bytesPerSecond = Math.max(0, bytes - sample.bytes) * 1000 / (now - sample.at);
      const remainingSeconds = Math.max(0, (item.totalBytes || 0) - bytes) / Math.max(1, bytesPerSecond);
      if (bytesPerSecond >= ACCOUNT_SWITCH_MIN_BYTES_PER_SECOND || remainingSeconds < ACCOUNT_SWITCH_MIN_REMAINING_SECONDS) continue;
      active.accountSwitchCheckedAt = now;
      void this.switchDownloadAccount(active, item);
    }
  }

  private async switchDownloadAccount(active: ActiveTask, item: DownloadItem): Promise<void> {
    const controller = active.abortController;
    const previousAccountId = item.providerAccountId;
    try {
      const replacement = await this.debridService.unrestrictLink(item.url, controller.signal, undefined, "realdebrid");
      if (controller.signal.aborted
        || active.abortController !== controller
        || this.activeTasks.get(item.id) !== active
        || item.status !== "downloading"
        || replacement.provider !== "realdebrid"
        || !replacement.directUrl
        || !replacement.sourceAccountId
        || replacement.sourceAccountId === previousAccountId) return;
      this.cachedDirectLinkByItem.set(item.id, { unrestricted: replacement, cachedAt: nowMs(), url: item.url, reuseCount: 0 });
      active.abortReason = "account_switch";
      controller.abort("account_switch");
    } catch (error) {
      this.logPackageForItem(item, "INFO", "Kein anderes Real-Debrid-Konto für laufenden Download", {
        error: compactErrorText(error)
      });
    }
  }

  private dropCachedDirectLinkAfterFailedAttempts(item: DownloadItem): void {
    if (item.provider === "realdebrid" && isRealDebridSustainedFairUse()) return;
    this.cachedDirectLinkByItem.delete(item.id);
  }

  private countsAsProviderFailure(errorText: string): boolean {
    return isProviderUnrestrictFailure(errorText) && !isRealDebridUnavailableFileError(errorText);
  }

  private shouldInvalidateCachedDirectLinkOnError(error: unknown, errorText: string): boolean {
    if (error instanceof RealDebridRepresentationChangedError) return true;
    if (error instanceof RealDebridDownloadBackoffError) return false;
    if (error instanceof DiskCapacityError) return false;
    if (/direct_link_retry_exhausted:/i.test(errorText)) return true;
    if (isHttp416Text(errorText) || isPermanentLinkError(errorText) || isHosterUnavailableError(errorText)) return true;
    if (/\bHTTP\s*(401|403|404|410|416)\b|status[=:\s]+(401|403|404|410|416)\b|expired|abgelaufen|text\/html|invalid link|range_ignored_on_resume/i.test(errorText)) {
      return true;
    }
    return false;
  }

  private http416FreshRestartByItem = new Map<string, number>();

  private representationRelinksByItem = new Map<string, number>();

  private providerFailures = new Map<string, { count: number; lastFailAt: number; cooldownUntil: number }>();

  private realDebridCooldownLoggedUntil = 0;

  private allDebridHostInfoCache = new Map<string, { info: AllDebridHostInfo; cachedAt: number }>();

  private providerStartReservations = new Map<string, number>();
  private pacedStartReservationByItem = new Map<string, number>();

  private lastStaleResetAt = 0;

  private onHistoryEntryCallback?: HistoryEntryCallback;

  private enqueueNotificationCallback?: (event: NotificationEvent) => Promise<void>;

  public constructor(settings: AppSettings, session: SessionState, storagePaths: StoragePaths, options: DownloadManagerOptions = {}) {
    super();
    ensureProxyWorkerIoHookRegistered();
    this.settings = settings;
    this.backgroundAvailabilityChecksEnabled = options.enableBackgroundAvailabilityChecks ?? !process.env.VITEST;
    const startedAt = nowMs();
    this.appSessionStartedAt = startedAt;
    this.runtimePersistedTotalMs = Math.max(0, Number(settings.totalRuntimeAllTimeMs || 0));
    this.runtimePersistedAt = startedAt;
    this.session = session;
    this.itemCount = Object.keys(this.session.items).length;
    this.storagePaths = storagePaths;
    this.statisticsLedger = seedStatisticsDayProviderBytes(
      loadStatisticsLedger(storagePaths.statisticsFile, startedAt),
      settings.providerDailyUsageBytes,
      startedAt
    );
    this.rollingAccountStatistics = new RollingAccountStatisticsAccumulator(this.statisticsLedger, startedAt);
    this.protectAgainstEmptyClobber = Boolean(options.protectEmptyClobber);
    if (this.protectAgainstEmptyClobber) {
      logger.warn("Session-Schutz aktiv: Start mit unlesbarer Session — leere Speicherungen blockiert, bis echte Daten vorliegen");
    }
    this.debridService = new DebridService(settings, {
      megaWebUnrestrict: options.megaWebUnrestrict,
      allDebridWebUnrestrict: options.allDebridWebUnrestrict,
      realDebridWebUnrestrict: options.realDebridWebUnrestrict,
      bestDebridWebUnrestrict: options.bestDebridWebUnrestrict,
      ddownloadWebCookieProvider: options.ddownloadWebCookieProvider,
      realDebridActiveDownloads: (accountId) => this.countRealDebridDownloads(accountId)
    });
    this.invalidateMegaSessionFn = options.invalidateMegaSession;
    this.onHistoryEntryCallback = options.onHistoryEntry;
    this.enqueueNotificationCallback = options.enqueueNotification;
    logger.info(`DownloadManager Init: ${Object.keys(this.session.packages).length} Pakete, ${this.itemCount} Items, cleanupPolicy=${this.settings.completedCleanupPolicy}`);
    for (const pkg of Object.values(this.session.packages)) {
      this.ensurePackageLogForPackage(pkg);
      this.logPackageForPackage(pkg, "INFO", "Paket aus Session wiederhergestellt", {
        itemCount: pkg.itemIds.length,
        status: pkg.status,
        enabled: pkg.enabled,
        cancelled: pkg.cancelled
      });
    }
    this.applyOnStartCleanupPolicy();
    this.normalizeSessionStatuses();
    this.restoreRealDebridPackageLocks(startedAt);
    this.restoreTargetPathReservations();
    this.finalizeExistingResolvedMetadataTargets();
    this.resolveExistingQueuedOpaqueFilenames();
    this.revalidateCompletedItems();
    void this.recoverRetryableItems("startup").catch((err) => logger.warn(`recoverRetryableItems Fehler (startup): ${compactErrorText(err)}`));
    this.recoverPostProcessingOnStartup();
    this.checkExistingRapidgatorLinks();
    this.checkExistingDdownloadLinks();
    this.checkExistingOneFichierLinks();
    this.scheduleBackgroundAvailabilityCheck(BACKGROUND_AVAILABILITY_INITIAL_DELAY_MS);
    void this.cleanupExistingExtractedArchives().catch((err) => logger.warn(`cleanupExistingExtractedArchives Fehler (constructor): ${compactErrorText(err)}`));
    void this.cleanupStaleWorkingFiles(startedAt).catch((err) => logger.warn(`cleanupStaleWorkingFiles Fehler (constructor): ${compactErrorText(err)}`));
    setRotationEventListener(() => {
      if (this.rotationListenerActive === false) {
        return;
      }
      try {
        this.emitState(true);
      } catch {
      }
    });
  }

  private rotationListenerActive = true;

  private metadataChecksActive = true;

  public getPackageLogPath(packageId: string): string | null {
    const pkg = this.session.packages[packageId];
    if (pkg) {
      return this.ensurePackageLogForPackage(pkg);
    }
    return getPersistedPackageLogPath(packageId);
  }

  public getItemLogPath(itemId: string): string | null {
    const item = this.session.items[itemId];
    if (item) {
      return this.ensureItemLogForItem(item);
    }
    return getPersistedItemLogPath(itemId);
  }

  private ensurePackageLogForPackage(pkg: PackageEntry): string | null {
    return ensurePackageLog({
      packageId: pkg.id,
      name: pkg.name,
      outputDir: pkg.outputDir,
      extractDir: pkg.extractDir
    });
  }

  private ensureItemLogForItem(item: DownloadItem): string | null {
    const pkg = this.session.packages[item.packageId];
    return ensureItemLog({
      itemId: item.id,
      packageId: item.packageId,
      packageName: pkg?.name || "",
      fileName: item.fileName,
      targetPath: item.targetPath
    });
  }

  private logPackage(packageId: string, level: "INFO" | "WARN" | "ERROR", message: string, fields?: Record<string, unknown>): void {
    writePackageLogEvent(packageId, level, message, fields);
  }

  private logPackageForPackage(pkg: PackageEntry, level: "INFO" | "WARN" | "ERROR", message: string, fields?: Record<string, unknown>): void {
    this.ensurePackageLogForPackage(pkg);
    this.logPackage(pkg.id, level, message, {
      packageName: pkg.name,
      ...fields
    });
  }

  private logExtractionForItems(
    pkg: PackageEntry,
    items: DownloadItem[],
    prefix: string,
    level: "INFO" | "WARN" | "ERROR",
    message: string
  ): void {
    const fullMessage = `${prefix}: ${message}`;
    this.logPackageForPackage(pkg, level, fullMessage);

    const archiveName = extractArchiveNameFromExtractorLogMessage(message);
    if (!archiveName) {
      return;
    }
    for (const item of resolveArchiveItemsFromList(archiveName, items)) {
      this.logPackageForItem(item, level, fullMessage, { archiveName });
    }
  }

  private logPackageForItem(
    item: DownloadItem,
    level: "INFO" | "WARN" | "ERROR",
    message: string,
    fields?: Record<string, unknown>
  ): void {
    const pkg = this.session.packages[item.packageId];
    if (pkg) {
      this.ensurePackageLogForPackage(pkg);
    }
    this.ensureItemLogForItem(item);
    this.logPackage(item.packageId, level, message, {
      packageName: pkg?.name || "",
      itemId: item.id,
      fileName: item.fileName,
      status: item.status,
      targetPath: item.targetPath,
      ...fields
    });
    writeItemLogEvent(item.id, level, message, {
      packageId: item.packageId,
      packageName: pkg?.name || "",
      itemId: item.id,
      fileName: item.fileName,
      status: item.status,
      targetPath: item.targetPath,
      ...fields
    });
  }

  private logItemOnly(
    item: DownloadItem,
    level: "INFO" | "WARN" | "ERROR",
    message: string,
    fields?: Record<string, unknown>
  ): void {
    const pkg = this.session.packages[item.packageId];
    this.ensureItemLogForItem(item);
    writeItemLogEvent(item.id, level, message, {
      packageId: item.packageId,
      packageName: pkg?.name || "",
      itemId: item.id,
      fileName: item.fileName,
      status: item.status,
      targetPath: item.targetPath,
      ...fields
    });
  }

  private collectRenameMatchTokensForItem(pkg: PackageEntry, item: DownloadItem): string[] {
    const tokens = new Set<string>();
    const maybeAdd = (value: string | null | undefined): void => {
      const normalized = String(value || "").trim().toLowerCase();
      if (!normalized || normalized.length < 4) {
        return;
      }
      tokens.add(normalized);
    };

    maybeAdd(stripArchiveSuffixForMatching(item.fileName || ""));
    maybeAdd(stripArchiveSuffixForMatching(item.targetPath ? path.basename(item.targetPath) : ""));
    const diskPath = resolvePackageItemDiskPath(pkg, item);
    if (diskPath) {
      maybeAdd(stripArchiveSuffixForMatching(path.basename(diskPath)));
    }
    const episodeToken = extractEpisodeToken(item.fileName || path.basename(item.targetPath || ""));
    if (episodeToken) {
      maybeAdd(episodeToken);
    }
    return [...tokens].sort((a, b) => b.length - a.length);
  }

  private inferItemForMediaLog(
    pkg: PackageEntry,
    ...candidates: Array<string | null | undefined>
  ): { item: DownloadItem | null; matchedBy: string | null } {
    const items = pkg.itemIds
      .map((itemId) => this.session.items[itemId])
      .filter(Boolean) as DownloadItem[];
    if (items.length === 0) {
      return { item: null, matchedBy: null };
    }
    if (items.length === 1) {
      return { item: items[0] || null, matchedBy: items[0] ? "single_item_package" : null };
    }

    const haystack = candidates
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean)
      .join(" || ");
    if (!haystack) {
      return { item: null, matchedBy: null };
    }

    let bestItem: DownloadItem | null = null;
    let bestScore = 0;
    let bestMatchedBy: string | null = null;
    let bestPreferredEntry = false;
    let ambiguous = false;

    for (const item of items) {
      const fileName = item.fileName || path.basename(item.targetPath || "");
      const preferredEntry = isPreferredArchiveEntryPointName(fileName);
      let score = preferredEntry ? 5 : 0;
      let matchedBy: string | null = preferredEntry ? "entry_point" : null;

      const episodeToken = extractEpisodeToken(fileName);
      if (episodeToken && haystack.includes(episodeToken.toLowerCase())) {
        score = 110 + (preferredEntry ? 5 : 0);
        matchedBy = "episode_token";
      } else {
        for (const token of this.collectRenameMatchTokensForItem(pkg, item)) {
          if (haystack.includes(token)) {
            score = Math.max(score, Math.min(100, 40 + token.length) + (preferredEntry ? 5 : 0));
            matchedBy = token === episodeToken?.toLowerCase() ? "episode_token" : `token:${token}`;
            break;
          }
        }
      }

      if (score > bestScore || (score === bestScore && score > 0 && preferredEntry && !bestPreferredEntry)) {
        bestItem = item;
        bestScore = score;
        bestMatchedBy = matchedBy;
        bestPreferredEntry = preferredEntry;
        ambiguous = false;
        continue;
      }
      if (score > 0 && score === bestScore && preferredEntry === bestPreferredEntry) {
        ambiguous = true;
      }
    }

    if (ambiguous || !bestItem || bestScore <= 0) {
      return { item: null, matchedBy: null };
    }
    return { item: bestItem, matchedBy: bestMatchedBy };
  }

  private logRenameProcess(
    pkg: PackageEntry,
    level: "INFO" | "WARN" | "ERROR",
    stage: "auto-rename" | "mkv-move" | "audio-strip",
    message: string,
    fields?: Record<string, unknown>,
    item?: DownloadItem | null,
    matchedBy?: string | null
  ): void {
    writeRenameLogEvent(level, message, {
      stage,
      packageId: pkg.id,
      packageName: pkg.name,
      ...(item ? { itemId: item.id, fileName: item.fileName } : {}),
      ...(matchedBy ? { matchedBy } : {}),
      ...fields
    });
    logDesktopRename(level, `[${stage}] ${message}`, {
      paket: pkg.name,
      ...(item ? { datei: item.fileName } : {}),
      ...(matchedBy ? { matchedBy } : {}),
      ...fields
    });
    if (item) {
      this.logItemOnly(item, level, message, {
        stage,
        ...(matchedBy ? { matchedBy } : {}),
        ...fields
      });
    }
  }

  public applyDebridAccountStatuses(statuses: DebridAccountStatus[]): void {
    const confirmed = statuses.filter((status) => !status.checkFailure);
    if (confirmed.length === 0) return;
    const map: Record<string, DebridAccountStatus> = { ...(this.settings.debridAccountStatuses || {}) };
    for (const status of confirmed) {
      map[status.accountId] = status;
    }
    this.settings.debridAccountStatuses = map;
    this.invalidateSettingsSnapshotCache();
    void saveSettingsAsync(this.storagePaths, this.settings).catch((err) => logger.warn(`saveSettingsAsync Fehler (account-status): ${compactErrorText(err as Error)}`));
    this.emitState(true);
  }

  public setSettings(next: AppSettings, opts?: { suppressRetroactiveCleanup?: boolean; settingsOnlyImport?: boolean }): void {
    const previous = this.settings;
    const previousRealDebridAccounts = new Map(getRealDebridAccounts(previous).map((account) => [account.id, account]));
    const previousRealDebridProviderDisabled = (previous.disabledProviders || []).includes("realdebrid");
    const nextRealDebridProviderDisabled = (next.disabledProviders || []).includes("realdebrid");
    const reenabledRealDebridAccountIds = getRealDebridAccounts(next)
      .filter((account) => account.enabled && (
        previousRealDebridAccounts.get(account.id)?.enabled === false
        || (previousRealDebridProviderDisabled && !nextRealDebridProviderDisabled)
      ))
      .map((account) => account.id);
    const previousMegaPool = (["api", "web"] as const)
      .flatMap((mode) => getAvailableMegaDebridAccounts(previous, mode).map((account) => `${mode}:${account.id}:${account.password}`))
      .sort()
      .join("\n");
    const nextMegaAccounts = (["api", "web"] as const)
      .flatMap((mode) => getAvailableMegaDebridAccounts(next, mode));
    const nextMegaPool = (["api", "web"] as const)
      .flatMap((mode) => getAvailableMegaDebridAccounts(next, mode).map((account) => `${mode}:${account.id}:${account.password}`))
      .sort()
      .join("\n");
    const previousMegaWebCredentials = getMegaDebridAccountsForMode(previous, "web")
      .map((account) => `${account.id}:${account.password}`)
      .sort()
      .join("\n");
    const nextMegaWebCredentials = getMegaDebridAccountsForMode(next, "web")
      .map((account) => `${account.id}:${account.password}`)
      .sort()
      .join("\n");
    const megaPoolChanged = previousMegaPool !== nextMegaPool && nextMegaAccounts.length > 0;
    next.totalDownloadedAllTime = Math.max(next.totalDownloadedAllTime || 0, this.settings.totalDownloadedAllTime || 0);
    next.totalCompletedFilesAllTime = Math.max(next.totalCompletedFilesAllTime || 0, this.settings.totalCompletedFilesAllTime || 0);
    const now = nowMs();
    next.totalRuntimeAllTimeMs = Math.max(next.totalRuntimeAllTimeMs || 0, this.getLiveTotalRuntimeMs(now));
    this.settings = next;
    this.invalidateSettingsSnapshotCache();
    this.runtimePersistedTotalMs = this.settings.totalRuntimeAllTimeMs || 0;
    this.runtimePersistedAt = now;
    this.ensureProviderDailyUsageFresh(nowMs());
    if (previousMegaWebCredentials !== nextMegaWebCredentials) {
      this.invalidateMegaSessionFn?.();
    }
    this.debridService.setSettings(next);
    this.syncProxyWorkerControlState();
    for (const accountId of reenabledRealDebridAccountIds) {
      if (releaseRealDebridAccountCooldown(accountId)) {
        logger.info(`Settings-Update: Real-Debrid-Cooldown für reaktivierten Account freigegeben (${accountId})`);
      }
    }
    this.allDebridHostInfoCache.clear();

    const prevOrder = JSON.stringify(previous.providerOrder ?? []);
    const nextOrder = JSON.stringify(next.providerOrder ?? []);
    const prevRouting = JSON.stringify(previous.hosterRouting ?? {});
    const nextRouting = JSON.stringify(next.hosterRouting ?? {});
    if (!opts?.settingsOnlyImport && (prevOrder !== nextOrder || prevRouting !== nextRouting)) {
      const activeItemIds = new Set([...this.activeTasks.values()].map((t) => t.itemId));
      for (const item of Object.values(this.session.items)) {
        if (!activeItemIds.has(item.id) && item.status !== "completed" && item.status !== "failed") {
          item.provider = null;
        }
      }
    }

    const previousArchivePasswords = String(previous.archivePasswordList || "").replace(/\r\n|\r/g, "\n");
    const nextArchivePasswords = String(next.archivePasswordList || "").replace(/\r\n|\r/g, "\n");
    if (!opts?.settingsOnlyImport && previousArchivePasswords !== nextArchivePasswords) {
      this.hybridExtractedPaths.clear();
      this.hybridFailedArchives.clear();
      const pwCount = nextArchivePasswords.split("\n").filter(Boolean).length;
      const reset = resetExtractorCachesForPasswordChange();
      logger.info(`Archiv-Passwortliste geaendert (${pwCount} Eintraege): Extractor-Caches zurueckgesetzt (learned=${reset.learnedCleared}, daemonRestart=${reset.daemonRestarted})`);
    }

    const credChanges: Array<{ prev: string; next: string; providers: string[] }> = [
      {
        prev: `${previous.token || ""}|${previous.realDebridApiTokens || ""}|${(previous.realDebridWebAccountIds || []).join(",")}|${(previous.realDebridDisabledAccountIds || []).join(",")}`,
        next: `${next.token || ""}|${next.realDebridApiTokens || ""}|${(next.realDebridWebAccountIds || []).join(",")}|${(next.realDebridDisabledAccountIds || []).join(",")}`,
        providers: ["realdebrid"]
      },
      { prev: previous.allDebridToken || "", next: next.allDebridToken || "", providers: ["alldebrid"] },
      { prev: previous.bestToken || "", next: next.bestToken || "", providers: ["bestdebrid"] },
      { prev: previous.debridLinkApiKeys || "", next: next.debridLinkApiKeys || "", providers: ["debridlink"] },
      { prev: previous.linkSnappyLogin + "|" + previous.linkSnappyPassword, next: next.linkSnappyLogin + "|" + next.linkSnappyPassword, providers: ["linksnappy"] },
      { prev: previous.ddownloadLogin + "|" + previous.ddownloadPassword, next: next.ddownloadLogin + "|" + next.ddownloadPassword, providers: ["ddownload"] },
      {
        prev: `${previous.megaDebridApiCredentials}|${previous.megaDebridWebCredentials}|${previous.megaDebridApiEnabled}|${previous.megaDebridWebEnabled}`,
        next: `${next.megaDebridApiCredentials}|${next.megaDebridWebCredentials}|${next.megaDebridApiEnabled}|${next.megaDebridWebEnabled}`,
        providers: ["megadebrid", "megadebrid-api", "megadebrid-web"]
      }
    ];
    let clearedProviderFailures = 0;
    for (const change of credChanges) {
      if (change.prev === change.next) continue;
      for (const provider of change.providers) {
        for (const key of [...this.providerFailures.keys()]) {
          if (key === provider || key.startsWith(`${provider}:`)) {
            this.providerFailures.delete(key);
            clearedProviderFailures += 1;
          }
        }
      }
    }
    if (clearedProviderFailures > 0) {
      this.cachedDirectLinkByItem.clear();
      logger.info(`Settings-Update: ${clearedProviderFailures} Provider-Failure(s) gecleart wegen geaenderter Credentials`);
    }

    if (!opts?.settingsOnlyImport && megaPoolChanged) {
      this.releaseMegaDebridResetParks();
    }

    const providerSetupChanged = megaPoolChanged
      || credChanges.some((change) => change.prev !== change.next)
      || (previous.providerOrder || []).join(",") !== (next.providerOrder || []).join(",")
      || previous.providerPrimary !== next.providerPrimary
      || previous.providerSecondary !== next.providerSecondary
      || previous.providerTertiary !== next.providerTertiary
      || previous.autoProviderFallback !== next.autoProviderFallback
      || (previous.disabledProviders || []).join(",") !== (next.disabledProviders || []).join(",");
    if (!opts?.settingsOnlyImport && providerSetupChanged) {
      resetRealDebridFairUseRuntimeState();
      this.clearRealDebridPackageLocks();
      this.realDebridRecoveryAttemptsByItem.clear();
      this.realDebridFairUseLocksByItem.clear();
      this.releaseRealDebridCooldownParks("geänderter Provider-Einstellungen");
    }

    if (!opts?.settingsOnlyImport) {
      this.resolveExistingQueuedOpaqueFilenames();
      if (previous.proxyDownloadEnabled !== next.proxyDownloadEnabled || previous.proxyListPath !== next.proxyListPath) {
        this.checkExistingRapidgatorLinks();
        this.checkExistingDdownloadLinks();
        this.checkExistingOneFichierLinks();
      }
      this.drainPostProcessWaiters();
      void this.cleanupExistingExtractedArchives().catch((err) => logger.warn(`cleanupExistingExtractedArchives Fehler (setSettings): ${compactErrorText(err)}`));
      if (!opts?.suppressRetroactiveCleanup && next.completedCleanupPolicy !== "never") {
        this.applyRetroactiveCleanupPolicy();
      }
    }
    this.emitState(true);
  }

  private releaseMegaDebridResetParks(): number {
    return this.releaseParkedItems(/Mega-Debrid bis Tagesreset gesperrt/i, "Mega-Debrid-Tagesreset-Warteitem(s)");
  }

  private releaseRealDebridCooldownParks(reason = "geänderter Provider-Einstellungen"): number {
    return this.releaseParkedItems(/^Real-Debrid: (?:Tageslimit aller Accounts erreicht|alle Accounts pausiert|Datei derzeit nicht freigegeben)/i, "Real-Debrid-Warteitem(s)", reason);
  }

  private checkRealDebridDailyResetRollover(now = nowMs()): number {
    const currentParisDay = getRealDebridParisDayKey(now);
    if (currentParisDay === this.lastRealDebridParisDayKey) {
      return 0;
    }
    this.lastRealDebridParisDayKey = currentParisDay;
    resetRealDebridFairUseRuntimeState();
    this.clearRealDebridPackageLocks();
    this.realDebridRecoveryAttemptsByItem.clear();
    this.realDebridFairUseLocksByItem.clear();
    for (const key of [...this.providerFailures.keys()]) {
      if (key === "realdebrid" || key.startsWith("realdebrid:")) {
        this.providerFailures.delete(key);
      }
    }
    this.hadRealDebridFairUseOrCooldown = false;
    return this.releaseRealDebridCooldownParks("Real-Debrid-Tagesreset (00:00 Europe/Paris)");
  }

  private getRealDebridLockedFileLimit(packageId: string): number {
    return this.realDebridLockedPackages.has(packageId) || isRealDebridSustainedFairUse() ? 1 : REAL_DEBRID_LOCKED_FILES_PER_PACKAGE;
  }

  private labelRealDebridLockedPackage(packageId: string, label: string): void {
    for (const itemId of this.session.packages[packageId]?.itemIds || []) {
      const item = this.session.items[itemId];
      if (!item || item.status !== "queued" || this.activeTasks.has(itemId)) continue;
      if (item.fullStatus === label || (item.fullStatus !== "Wartet" && !REAL_DEBRID_LOCKED_PACKAGE_LABEL.test(item.fullStatus || ""))) continue;
      item.fullStatus = label;
      item.updatedAt = nowMs();
      this.markItemDirty(itemId, packageId);
    }
  }

  private clearRealDebridPackageLock(packageId: string): void {
    if (this.realDebridLockedPackages.has(packageId)) this.labelRealDebridLockedPackage(packageId, "Wartet");
    this.realDebridPackageFairUseStreak.delete(packageId);
    this.realDebridPackageDeferUntil.delete(packageId);
    this.realDebridLockedPackages.delete(packageId);
    delete this.session.packages[packageId]?.realDebridLockedUntil;
  }

  private clearRealDebridPackageLocks(keepForRestart = false): void {
    this.realDebridPackageFairUseStreak.clear();
    this.realDebridPackageDeferUntil.clear();
    this.realDebridLockedPackages.clear();
    if (keepForRestart) return;
    for (const pkg of Object.values(this.session.packages)) delete pkg.realDebridLockedUntil;
  }

  private restoreRealDebridPackageLocks(now = nowMs()): void {
    for (const pkg of Object.values(this.session.packages)) {
      const until = pkg.realDebridLockedUntil || 0;
      if (until <= now || until > now + REAL_DEBRID_LOCKED_PACKAGE_DEFER_MS) {
        delete pkg.realDebridLockedUntil;
        continue;
      }
      this.markRealDebridPackageLocked(pkg.id, until, now);
    }
  }

  private markRealDebridPackageLocked(packageId: string, until: number, now: number): void {
    const pkg = this.session.packages[packageId];
    if (pkg) pkg.realDebridLockedUntil = until;
    this.realDebridPackageDeferUntil.set(packageId, until);
    this.realDebridLockedPackages.add(packageId);
    const resetClock = new Date(now + msUntilNextRealDebridDailyReset(now)).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    this.labelRealDebridLockedPackage(packageId, `Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), Tagesreset um ${resetClock}`);
  }

  private isRealDebridProbeLimitReached(packageId: string, now: number): boolean {
    const lockedBefore = this.realDebridLockedPackages.has(packageId);
    if (!lockedBefore && !isRealDebridFairUseProbing(now)) return false;
    const remaining = Math.max(1, this.getRealDebridLockedFileLimit(packageId) - (this.realDebridPackageFairUseStreak.get(packageId) || 0));
    let probing = 0;
    for (const task of this.activeTasks.values()) {
      if (this.session.items[task.itemId]?.status !== "validating") continue;
      if (task.packageId !== packageId && !(lockedBefore && this.realDebridLockedPackages.has(task.packageId))) continue;
      probing += 1;
      if (probing >= remaining) return true;
    }
    return false;
  }

  private noteRealDebridItemFairUseLock(itemId: string): void {
    this.realDebridFairUseLocksByItem.set(itemId, (this.realDebridFairUseLocksByItem.get(itemId) || 0) + 1);
  }

  private noteRealDebridPackageFairUseFailure(packageId: string, now = nowMs()): boolean {
    const streak = (this.realDebridPackageFairUseStreak.get(packageId) || 0) + 1;
    this.realDebridPackageFairUseStreak.set(packageId, streak);
    if (streak >= this.getRealDebridLockedFileLimit(packageId)) {
      const deferMs = Math.min(REAL_DEBRID_LOCKED_PACKAGE_DEFER_MS, msUntilNextRealDebridDailyReset(now));
      this.markRealDebridPackageLocked(packageId, now + deferMs, now);
      this.realDebridPackageFairUseStreak.delete(packageId);
      const pkg = this.session.packages[packageId];
      logger.info(`Real-Debrid Fair-Use-Probe: Paket ${pkg?.name || packageId} nach ${streak} gesperrten Datei(en) für ${Math.max(1, Math.round(deferMs / 60_000))} min zurückgestellt, prüfe nächste Pakete`);
      return true;
    }
    return false;
  }

  private releaseParkedItems(statusPattern: RegExp, label: string, reason = "geänderter Provider-Einstellungen"): number {
    const activeItemIds = new Set([...this.activeTasks.values()].map((task) => task.itemId));
    const affectedPackageIds = new Set<string>();
    let released = 0;
    for (const item of Object.values(this.session.items)) {
      if (activeItemIds.has(item.id)) continue;
      if (item.status !== "queued" && item.status !== "reconnect_wait") continue;
      if (!statusPattern.test(item.fullStatus || "")) continue;
      this.retryAfterByItem.delete(item.id);
      this.retryStateByItem.delete(item.id);
      item.status = "queued";
      item.fullStatus = "Wartet";
      item.lastError = "";
      item.provider = null;
      item.providerLabel = undefined;
      item.providerAccountId = undefined;
      item.providerAccountLabel = undefined;
      item.updatedAt = nowMs();
      affectedPackageIds.add(item.packageId);
      released += 1;
    }
    for (const packageId of affectedPackageIds) {
      const pkg = this.session.packages[packageId];
      if (pkg) this.refreshPackageStatus(pkg);
    }
    if (released > 0) {
      logger.info(`Recovery: ${released} ${label} wegen ${reason} freigegeben`);
      this.persistSoon();
      if (this.session.running) {
        this.notifyScheduler();
        void this.ensureScheduler().catch((error) => logger.error(`Scheduler nach Recovery fehlgeschlagen: ${compactErrorText(error)}`));
      }
    }
    return released;
  }

  public getSettings(): AppSettings {
    return this.settings;
  }

  public getSession(): SessionState {
    return cloneSession(this.session);
  }

  public getSummary(): DownloadSummary | null {
    return this.summary;
  }

  public getDownloadHealthSnapshot(now = nowMs()): DownloadHealthSnapshot {
    if (!this.session.running && this.runItemIds.size === 0 && this.runPackageIds.size === 0) {
      const emptyQueueFp = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
      const emptyRunFp = "3f7c4f2057249b5a69b86c57a3c58e2a3b4f6743f0d97b9b0f8bb649f0360f6d";
      const cachedEmpty = this.healthFingerprintCache?.key === "empty"
        ? this.healthFingerprintCache
        : (() => {
          const runFingerprint = createHash("sha256").update(`|${emptyQueueFp}`).digest("hex");
          const entry = { key: "empty", queueFingerprint: emptyQueueFp, runFingerprint };
          this.healthFingerprintCache = entry;
          return entry;
        })();
      void emptyRunFp;
      return {
        runActive: false,
        runFingerprint: cachedEmpty.runFingerprint,
        queueFingerprint: cachedEmpty.queueFingerprint,
        openItems: 0,
        openPackages: 0,
        knownDownloadedBytes: 0,
        activeTasks: 0,
        startableItems: 0,
        lastSchedulerTickAt: this.lastSchedulerTickAt,
        downloadProgressSequence: this.downloadProgressSequence,
        itemCompletionSequence: this.itemCompletionSequence,
        lastPositiveByteAt: this.lastPositiveByteAt,
        technicalRecoveryCount: this.technicalRecoveryCount,
        paused: this.session.paused,
        reconnectUntil: this.session.reconnectUntil,
        nextRetryAt: 0,
        providerCooldownUntil: 0,
        blockedOnDisk: false,
        blockedOnThrottleUntil: 0,
        activePhaseDeadlineAt: 0,
        terminalFailure: this.healthTerminalFailure,
        manualStop: this.healthManualStop,
        shuttingDown: this.healthShuttingDown,
        currentSpeedBps: 0
      };
    }
    const openPackages = new Set<string>();
    const activeTasks: ActiveTask[] = [];
    let openItems = 0;
    let knownDownloadedBytes = 0;
    let currentSpeedBps = 0;
    let startableItems = 0;
    let nextRetryAt = 0;
    let providerCooldownUntil = 0;

    for (const itemId of this.runItemIds) {
      const item = this.session.items[itemId];
      if (!item || isFinishedStatus(item.status)) {
        continue;
      }
      const pkg = this.session.packages[item.packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      openItems += 1;
      openPackages.add(pkg.id);
      knownDownloadedBytes += Math.max(0, Math.floor(Number(item.downloadedBytes) || 0));
      currentSpeedBps += Math.max(0, Math.floor(Number(item.speedBps) || 0));
      const active = this.activeTasks.get(itemId);
      if (active && !active.abortController.signal.aborted) {
        activeTasks.push(active);
        continue;
      }
      if (item.status !== "queued" && item.status !== "reconnect_wait") {
        continue;
      }
      const itemRetryAt = this.retryAfterByItem.get(itemId) || 0;
      const pkgDeferAt = this.realDebridPackageDeferUntil.get(pkg.id) || 0;
      const retryAt = Math.max(itemRetryAt, pkgDeferAt);
      const failureKey = this.getProviderFailureKeyForItem(item);
      const cooldownAt = this.providerFailures.get(failureKey)?.cooldownUntil || 0;
      if (retryAt > now) {
        nextRetryAt = nextRetryAt === 0 ? retryAt : Math.min(nextRetryAt, retryAt);
      }
      if (cooldownAt > now) {
        providerCooldownUntil = providerCooldownUntil === 0
          ? cooldownAt
          : Math.min(providerCooldownUntil, cooldownAt);
      }
      if (retryAt <= now && cooldownAt <= now) {
        startableItems += 1;
      }
    }

    const blockedOnDisk = activeTasks.length > 0 && activeTasks.every((active) => Boolean(active.blockedOnDiskWrite));
    let blockedOnThrottleUntil = 0;
    let allThrottled = activeTasks.length > 0;
    let activePhaseDeadlineAt = 0;
    let allPhaseDeadlines = activeTasks.length > 0;
    for (const active of activeTasks) {
      const throttleDeadline = active.blockedOnThrottleUntil || 0;
      if (throttleDeadline > now) {
        blockedOnThrottleUntil = blockedOnThrottleUntil === 0 ? throttleDeadline : Math.min(blockedOnThrottleUntil, throttleDeadline);
      } else {
        allThrottled = false;
      }
      const phaseDeadline = active.phaseDeadlineAt || 0;
      if (phaseDeadline > now) {
        activePhaseDeadlineAt = activePhaseDeadlineAt === 0 ? phaseDeadline : Math.min(activePhaseDeadlineAt, phaseDeadline);
      } else {
        allPhaseDeadlines = false;
      }
    }
    if (!allThrottled) blockedOnThrottleUntil = 0;
    if (!allPhaseDeadlines) activePhaseDeadlineAt = 0;

    let runGenSignature = `${this.runItemIds.size}|`;
    for (const packageId of this.runPackageIds) {
      const generation = Math.max(1, Math.floor(Number(this.session.packages[packageId]?.resultGeneration) || 1));
      runGenSignature += `${packageId}:${generation},`;
    }
    let queueFingerprint: string;
    let runFingerprint: string;
    if (this.healthFingerprintCache && this.healthFingerprintCache.key === runGenSignature) {
      queueFingerprint = this.healthFingerprintCache.queueFingerprint;
      runFingerprint = this.healthFingerprintCache.runFingerprint;
    } else {
      const sortedQueue = [...this.runItemIds].sort();
      queueFingerprint = createHash("sha256")
        .update(sortedQueue.join("\n"))
        .digest("hex");
      const runParts = [...this.runPackageIds].map((packageId) => {
        const generation = Math.max(1, Math.floor(Number(this.session.packages[packageId]?.resultGeneration) || 1));
        return `${packageId}:${generation}`;
      });
      runFingerprint = createHash("sha256")
        .update(`${runParts.sort().join("\n")}|${queueFingerprint}`)
        .digest("hex");
      this.healthFingerprintCache = { key: runGenSignature, queueFingerprint, runFingerprint };
    }

    return {
      runActive: this.session.running && openItems > 0,
      runFingerprint,
      queueFingerprint,
      openItems,
      openPackages: openPackages.size,
      knownDownloadedBytes,
      activeTasks: activeTasks.length,
      startableItems,
      lastSchedulerTickAt: this.lastSchedulerTickAt,
      downloadProgressSequence: this.downloadProgressSequence,
      itemCompletionSequence: this.itemCompletionSequence,
      lastPositiveByteAt: this.lastPositiveByteAt,
      technicalRecoveryCount: this.technicalRecoveryCount,
      paused: this.session.paused,
      reconnectUntil: this.session.reconnectUntil,
      nextRetryAt: activeTasks.length === 0 && startableItems === 0 ? nextRetryAt : 0,
      providerCooldownUntil: activeTasks.length === 0 && startableItems === 0 ? providerCooldownUntil : 0,
      blockedOnDisk,
      blockedOnThrottleUntil,
      activePhaseDeadlineAt,
      terminalFailure: this.healthTerminalFailure,
      manualStop: this.healthManualStop,
      shuttingDown: this.healthShuttingDown,
      currentSpeedBps: this.session.running && !this.session.paused ? currentSpeedBps : 0
    };
  }

  private beginHealthRun(): void {
    this.healthManualStop = false;
    this.healthShuttingDown = false;
    this.healthTerminalFailure = false;
  }

  public suspendDownloadHealthMonitoring(): void {
    this.healthShuttingDown = true;
  }

  public isSessionRunning(): boolean {
    return this.session.running;
  }

  public abortAllPostProcessing(): void {
    this.abortPostProcessing("external");
    for (const waiter of this.packagePostProcessWaiters) { waiter.resolve(); }
    this.packagePostProcessWaiters = [];
    this.packagePostProcessActive = 0;
  }

  public triggerIdleExtractions(): void {
    if (this.session.running || !this.settings.autoExtract || !this.settings.autoExtractWhenStopped) {
      return;
    }
    void this.triggerIdleExtractionsAsync().catch((err) => {
      logger.warn(`triggerIdleExtractionsAsync Fehler: ${compactErrorText(err)}`);
    });
  }

  private async triggerIdleExtractionsAsync(): Promise<void> {
    if (this.session.running || !this.settings.autoExtract || !this.settings.autoExtractWhenStopped) {
      return;
    }
    await this.recoverPostProcessingOnStartupAsync();
    if (this.session.running || !this.settings.autoExtract || !this.settings.autoExtractWhenStopped) {
      return;
    }
    await this.triggerPendingExtractionsAsync();
    this.persistSoon();
    this.emitState();
  }

  private markItemDirty(itemId: string, packageId?: string): void {
    this.dirtyItemIds.add(itemId);
    if (!this.activeTasks.has(itemId)) {
      this.runTotalsCache = null;
    }
    if (packageId) {
      this.dirtyPackageIds.add(packageId);
    }
  }

  private markPackageDirty(packageId: string): void {
    this.dirtyPackageIds.add(packageId);
  }

  private getCachedUsageDayKey(now = nowMs()): string {
    if (!this.cachedUsageDayKey || now >= this.cachedUsageDayNextMidnightMs) {
      this.cachedUsageDayKey = getProviderUsageDayKey(now);
      const nextMidnight = new Date(now);
      nextMidnight.setHours(24, 0, 0, 0);
      this.cachedUsageDayNextMidnightMs = nextMidnight.getTime();
    }
    return this.cachedUsageDayKey;
  }

  private getCachedRealDebridAccountIds(): Set<string> {
    const webIds = this.settings.realDebridWebAccountIds || [];
    const key = `${this.settings.realDebridApiTokens || ""}|${webIds.join(",")}|${this.settings.token || ""}|${this.settings.realDebridUseWebLogin ? 1 : 0}`;
    if (this.cachedRealDebridAccountKey !== key) {
      this.cachedRealDebridAccountKey = key;
      const accounts = getRealDebridAccounts(this.settings);
      const ids = new Set<string>();
      for (const account of accounts) {
        ids.add(account.id);
      }
      if (accounts.length === 0 && Boolean(this.settings.token.trim())) {
        ids.add("rda_legacy_1");
      }
      if (accounts.length === 0 && this.settings.realDebridUseWebLogin) {
        ids.add("rdw_legacy");
      }
      this.cachedRealDebridAccountIds = ids;
    }
    return this.cachedRealDebridAccountIds;
  }

  private getRendererStateSnapshot(now: number): ReturnType<typeof createRendererState> {
    const usageRefreshNeeded = this.settingsUsageDirty && (!this.session.running || now - this.settingsSnapshotBuiltAt >= 5000);
    if (
      this.settingsSnapshotCache
      && this.settingsSnapshotCacheVersion === this.settingsSnapshotVersion
      && !usageRefreshNeeded
    ) {
      return this.settingsSnapshotCache;
    }
    const next = createRendererState(this.settings);
    this.settingsSnapshotCache = next;
    this.settingsSnapshotCacheVersion = this.settingsSnapshotVersion;
    this.settingsSnapshotBuiltAt = now;
    this.settingsUsageDirty = false;
    return next;
  }

  private collectActiveItemsForRuntime(): DownloadItem[] {
    const paused = this.session.running && this.session.paused;
    if (!paused && !this.reconnectActive()) {
      const items: DownloadItem[] = [];
      for (const itemId of this.activeTasks.keys()) {
        const item = this.session.items[itemId];
        if (item) items.push(item);
      }
      return items;
    }
    const items: DownloadItem[] = [];
    for (const id in this.session.items) {
      const item = this.session.items[id];
      if (
        item.status === "validating"
        || item.status === "downloading"
        || item.status === "paused"
        || item.status === "reconnect_wait"
      ) {
        items.push(item);
      }
    }
    return items;
  }

  private snapshotItemVersion(item: DownloadItem, speedBps: number) {
    return {
      updatedAt: item.updatedAt,
      status: item.status,
      progressPercent: item.progressPercent,
      speedBps,
      downloadedBytes: item.downloadedBytes,
      totalBytes: item.totalBytes,
      retries: item.retries,
      fullStatus: item.fullStatus || "",
      fileName: item.fileName,
      providerLabel: item.providerLabel || "",
      provider: item.provider || "",
      onlineStatus: item.onlineStatus || "",
      lastError: item.lastError || ""
    };
  }

  private isItemVersionChanged(
    prev: {
      updatedAt: number;
      status: string;
      progressPercent: number;
      speedBps: number;
      downloadedBytes: number;
      totalBytes: number | null;
      retries: number;
      fullStatus: string;
      fileName: string;
      providerLabel: string;
      provider: string;
      onlineStatus: string;
      lastError: string;
    } | undefined,
    item: DownloadItem,
    speedBps: number
  ): boolean {
    if (!prev) return true;
    return prev.updatedAt !== item.updatedAt
      || prev.status !== item.status
      || prev.progressPercent !== item.progressPercent
      || prev.speedBps !== speedBps
      || prev.downloadedBytes !== item.downloadedBytes
      || prev.totalBytes !== item.totalBytes
      || prev.retries !== item.retries
      || prev.fullStatus !== (item.fullStatus || "")
      || prev.fileName !== item.fileName
      || prev.providerLabel !== (item.providerLabel || "")
      || prev.provider !== (item.provider || "")
      || prev.onlineStatus !== (item.onlineStatus || "")
      || prev.lastError !== (item.lastError || "");
  }

  private snapshotPackageVersion(pkg: PackageEntry) {
    return {
      updatedAt: pkg.updatedAt,
      status: pkg.status,
      name: pkg.name,
      enabled: Boolean(pkg.enabled),
      cancelled: Boolean(pkg.cancelled),
      priority: pkg.priority || "",
      itemCount: pkg.itemIds.length,
      postProcessLabel: pkg.postProcessLabel || "",
      audioStripAt: pkg.audioStripSummary?.at || 0
    };
  }

  private isPackageVersionChanged(
    prev: {
      updatedAt: number;
      status: string;
      name: string;
      enabled: boolean;
      cancelled: boolean;
      priority: string;
      itemCount: number;
      postProcessLabel: string;
      audioStripAt: number;
    } | undefined,
    pkg: PackageEntry
  ): boolean {
    if (!prev) return true;
    return prev.updatedAt !== pkg.updatedAt
      || prev.status !== pkg.status
      || prev.name !== pkg.name
      || prev.enabled !== Boolean(pkg.enabled)
      || prev.cancelled !== Boolean(pkg.cancelled)
      || prev.priority !== (pkg.priority || "")
      || prev.itemCount !== pkg.itemIds.length
      || prev.postProcessLabel !== (pkg.postProcessLabel || "")
      || prev.audioStripAt !== (pkg.audioStripSummary?.at || 0);
  }

  private buildSnapshotHeader(now: number) {
    this.ensureProviderDailyUsageFresh(now, true);
    this.pruneSpeedEvents(now);
    const paused = this.session.running && this.session.paused;
    const speedBps = !this.session.running || paused ? 0 : this.speedBytesLastWindow / SPEED_WINDOW_SECONDS;

    let totalItems = 0;
    let doneItems = 0;
    let runRemainingBytes = 0;
    let runRemainingUnknownItems = 0;
    if (this.session.running && this.runItemIds.size > 0) {
      totalItems = this.runItemIds.size;
      const activeIdsKey = this.activeTasks.size > 0
        ? Array.from(this.activeTasks.keys()).join(",")
        : "";
      const cacheKey = `${totalItems}:${this.runOutcomes.size}:${this.itemCount}:${activeIdsKey}`;
      let base = this.runTotalsCache;
      if (!base || base.key !== cacheKey || now - base.capturedAt >= 2000) {
        let inactiveDone = 0;
        let inactiveRemainingBytes = 0;
        let inactiveUnknown = 0;
        for (const itemId of this.runItemIds) {
          if (this.activeTasks.has(itemId)) continue;
          if (this.runOutcomes.has(itemId)) {
            inactiveDone += 1;
            continue;
          }
          const item = this.session.items[itemId];
          if (!item) continue;
          if (isFinishedStatus(item.status)) {
            inactiveDone += 1;
            continue;
          }
          if (item.totalBytes && item.totalBytes > 0) {
            inactiveRemainingBytes += Math.max(0, item.totalBytes - Math.max(0, item.downloadedBytes));
          } else {
            inactiveUnknown += 1;
          }
        }
        base = {
          key: cacheKey,
          capturedAt: now,
          doneItems: inactiveDone,
          remainingBytes: inactiveRemainingBytes,
          unknownItems: inactiveUnknown
        };
        this.runTotalsCache = base;
      }
      doneItems = base.doneItems;
      runRemainingBytes = base.remainingBytes;
      runRemainingUnknownItems = base.unknownItems;
      for (const itemId of this.activeTasks.keys()) {
        if (!this.runItemIds.has(itemId)) continue;
        if (this.runOutcomes.has(itemId)) {
          doneItems += 1;
          continue;
        }
        const item = this.session.items[itemId];
        if (!item) continue;
        if (isFinishedStatus(item.status)) {
          doneItems += 1;
          continue;
        }
        if (item.totalBytes && item.totalBytes > 0) {
          runRemainingBytes += Math.max(0, item.totalBytes - Math.max(0, item.downloadedBytes));
        } else {
          runRemainingUnknownItems += 1;
        }
      }
    }
    const elapsed = this.session.runStartedAt > 0 ? (now - this.session.runStartedAt) / 1000 : 0;
    const rate = doneItems > 0 && elapsed > 0 ? doneItems / elapsed : 0;
    const remaining = totalItems - doneItems;
    const eta = remaining > 0 && rate > 0 ? remaining / rate : -1;
    const reconnectMs = Math.max(0, this.session.reconnectUntil - now);
    const rendererState = this.getRendererStateSnapshot(now);
    const snapshotSummary = this.summary ? { ...this.summary } : null;
    const packageSpeedBps = !this.session.running || paused
      ? EMPTY_PACKAGE_SPEED_BPS
      : (() => {
        const out: Record<string, number> = {};
        for (const [pid, bytes] of this.speedBytesPerPackage) {
          out[pid] = Math.floor(bytes / SPEED_WINDOW_SECONDS);
        }
        return out;
      })();

    return {
      paused,
      speedBps,
      eta,
      reconnectMs,
      rendererState,
      snapshotSummary,
      packageSpeedBps,
      runRemainingBytes,
      runRemainingUnknownItems
    };
  }

  public getSnapshotForEmit(forceFull = false): UiSnapshot {
    const now = nowMs();
    const needsFullResync = !this.firstEmitDone || forceFull
      || (now - this.lastFullEmitAt) > DownloadManager.FULL_RESYNC_INTERVAL_MS;

    if (needsFullResync) {
      const base = this.getSnapshot();
      this.lastEmittedItemVersions.clear();
      this.lastEmittedPackageVersions.clear();
      this.lastEmittedActiveItemIds.clear();
      let itemCount = 0;
      for (const id in base.session.items) {
        itemCount += 1;
        const item = base.session.items[id];
        this.lastEmittedItemVersions.set(id, this.snapshotItemVersion(item, item.speedBps));
        if (item.status === "downloading" || item.speedBps > 0) {
          this.lastEmittedActiveItemIds.add(id);
        }
      }
      let packageCount = 0;
      for (const id in base.session.packages) {
        packageCount += 1;
        this.lastEmittedPackageVersions.set(id, this.snapshotPackageVersion(base.session.packages[id]));
      }
      this.dirtyItemIds.clear();
      this.dirtyPackageIds.clear();
      this.itemCount = itemCount;
      this.lastEmittedItemCount = itemCount;
      this.lastEmittedPackageCount = packageCount;
      this.lastDeltaSweepAt = now;
      this.firstEmitDone = true;
      this.lastFullEmitAt = now;
      this.lastEmittedStatisticsLedgerObj = this.statisticsLedger;
      this.lastEmittedStatisticsRev = this.statisticsLedgerRevision;
      this.lastEmittedStatisticsAt = now;
      this.lastEmittedRotationKey = base.rotationEvents && base.rotationEvents.length > 0
        ? `${base.rotationEvents.length}:${base.rotationEvents[0].id}`
        : "0";
      this.lastEmittedAccountRuntimeKey = "";
      this.lastEmittedAccountRuntimeAt = now;
      return { ...base, payloadKind: "full" };
    }

    const header = this.buildSnapshotHeader(now);
    const changedItems: Record<string, DownloadItem> = {};
    const removedItemIds: string[] = [];
    const changedPackages: Record<string, PackageEntry> = {};
    const removedPackageIds: string[] = [];
    const activeWork = this.session.running
      || this.packagePostProcessTasks.size > 0
      || this.hasAnyDeferredPostProcessPending();
    const sweepDue = now - this.lastDeltaSweepAt >= 5000;
    const needFullItemSweep = !activeWork
      || this.itemCount !== this.lastEmittedItemCount
      || sweepDue;
    const needFullPackageSweep = !activeWork
      || this.session.packageOrder.length !== this.lastEmittedPackageCount
      || sweepDue;

    const nextActiveItemIds = new Set<string>();
    const inspectItem = (id: string): void => {
      const item = this.session.items[id];
      if (!item) {
        if (this.lastEmittedItemVersions.delete(id)) {
          removedItemIds.push(id);
        }
        return;
      }
      const liveSpeedBps = this.session.running && !header.paused && item.status === "downloading"
        ? Math.floor((this.speedBytesPerItem.get(item.id) ?? 0) / SPEED_WINDOW_SECONDS)
        : 0;
      if (item.status === "downloading" || liveSpeedBps > 0) {
        nextActiveItemIds.add(id);
      }
      const prev = this.lastEmittedItemVersions.get(id);
      if (this.isItemVersionChanged(prev, item, liveSpeedBps)) {
        changedItems[id] = item.speedBps === liveSpeedBps ? { ...item } : { ...item, speedBps: liveSpeedBps };
        this.lastEmittedItemVersions.set(id, this.snapshotItemVersion(item, liveSpeedBps));
      }
    };

    if (needFullItemSweep) {
      let countedItems = 0;
      for (const id in this.session.items) {
        countedItems += 1;
        inspectItem(id);
      }
      this.itemCount = countedItems;
      if (this.lastEmittedItemVersions.size > countedItems) {
        for (const id of this.lastEmittedItemVersions.keys()) {
          if (!this.session.items[id]) {
            removedItemIds.push(id);
          }
        }
        for (const id of removedItemIds) {
          this.lastEmittedItemVersions.delete(id);
        }
      }
      this.lastDeltaSweepAt = now;
      this.lastEmittedItemCount = countedItems;
    } else {
      const candidates = this.deltaCandidateBuffer;
      candidates.clear();
      for (const id of this.dirtyItemIds) candidates.add(id);
      for (const id of this.activeTasks.keys()) candidates.add(id);
      for (const id of this.lastEmittedActiveItemIds) candidates.add(id);
      for (const id of candidates) {
        inspectItem(id);
      }
      candidates.clear();
      this.lastEmittedItemCount = this.itemCount;
    }
    this.dirtyItemIds.clear();
    this.lastEmittedActiveItemIds = nextActiveItemIds;

    const inspectPackage = (id: string): void => {
      const pkg = this.session.packages[id];
      if (!pkg) {
        if (this.lastEmittedPackageVersions.delete(id)) {
          removedPackageIds.push(id);
        }
        return;
      }
      const prev = this.lastEmittedPackageVersions.get(id);
      if (this.isPackageVersionChanged(prev, pkg)) {
        changedPackages[id] = {
          ...pkg,
          itemIds: [...pkg.itemIds],
          ...(pkg.cleanedUrls ? { cleanedUrls: [...pkg.cleanedUrls] } : {}),
          ...(pkg.cleanedProviders ? { cleanedProviders: [...pkg.cleanedProviders] } : {}),
          ...(pkg.archiveOperations ? { archiveOperations: pkg.archiveOperations.map((op) => ({ ...op })) } : {}),
          ...(pkg.remuxOperations ? { remuxOperations: pkg.remuxOperations.map((op) => ({ ...op })) } : {}),
          ...(pkg.outputBaselineSignatures ? { outputBaselineSignatures: { ...pkg.outputBaselineSignatures } } : {})
        };
        this.lastEmittedPackageVersions.set(id, this.snapshotPackageVersion(pkg));
      }
    };

    if (needFullPackageSweep) {
      let countedPackages = 0;
      for (const id in this.session.packages) {
        countedPackages += 1;
        inspectPackage(id);
      }
      if (this.lastEmittedPackageVersions.size > countedPackages) {
        for (const id of this.lastEmittedPackageVersions.keys()) {
          if (!this.session.packages[id]) {
            removedPackageIds.push(id);
          }
        }
        for (const id of removedPackageIds) {
          this.lastEmittedPackageVersions.delete(id);
        }
      }
      this.lastEmittedPackageCount = countedPackages;
    } else {
      const pkgCandidates = this.deltaPkgCandidateBuffer;
      pkgCandidates.clear();
      for (const pkgId of this.dirtyPackageIds) pkgCandidates.add(pkgId);
      for (const active of this.activeTasks.values()) pkgCandidates.add(active.packageId);
      for (const pkgId of this.packagePostProcessTasks.keys()) pkgCandidates.add(pkgId);
      for (const pkgId of this.packageDeferredPostProcessTasks.keys()) pkgCandidates.add(pkgId);
      for (const pkgId of this.packageHybridPostProcessTasks.keys()) pkgCandidates.add(pkgId);
      for (const id of pkgCandidates) {
        inspectPackage(id);
      }
      pkgCandidates.clear();
      this.lastEmittedPackageCount = this.session.packageOrder.length;
    }
    this.dirtyPackageIds.clear();

    const recentRotations = getRecentRotationEvents(40);
    const rotationKey = recentRotations.length > 0
      ? `${recentRotations.length}:${recentRotations[0].id}`
      : "0";
    const includeRotations = rotationKey !== this.lastEmittedRotationKey;
    if (includeRotations) {
      this.lastEmittedRotationKey = rotationKey;
    }

    const activeRuntimeItems = this.collectActiveItemsForRuntime();
    let runtimeKey = `${this.settingsSnapshotVersion}:${activeRuntimeItems.length}:`;
    for (let i = 0; i < activeRuntimeItems.length; i += 1) {
      const rtItem = activeRuntimeItems[i];
      runtimeKey += `${rtItem.id}:${rtItem.status}:${rtItem.provider || ""}:${rtItem.providerAccountId || ""},`;
    }
    const includeAccountRuntime = runtimeKey !== this.lastEmittedAccountRuntimeKey
      || now - this.lastEmittedAccountRuntimeAt >= 2000;
    let accountRuntime: ReturnType<typeof createAccountRuntimeEntries> | undefined;
    if (includeAccountRuntime) {
      accountRuntime = createAccountRuntimeEntries(header.rendererState.accounts, activeRuntimeItems, now);
      this.lastEmittedAccountRuntimeKey = runtimeKey;
      this.lastEmittedAccountRuntimeAt = now;
    }

    const statsChanged = this.statisticsLedger !== this.lastEmittedStatisticsLedgerObj
      || this.statisticsLedgerRevision !== this.lastEmittedStatisticsRev;
    const includeHeavyStats = statsChanged && (!activeWork || now - this.lastEmittedStatisticsAt >= 3000);
    let deltaStats: DownloadStats;
    if (includeHeavyStats) {
      deltaStats = this.getStats(now);
      this.lastEmittedStatisticsLedgerObj = this.statisticsLedger;
      this.lastEmittedStatisticsRev = this.statisticsLedgerRevision;
      this.lastEmittedStatisticsAt = now;
    } else {
      deltaStats = {
        totalDownloaded: this.sessionDownloadedBytes,
        totalDownloadedAllTime: this.settings.totalDownloadedAllTime,
        totalFiles: this.sessionCompletedFiles,
        totalFilesSession: this.sessionCompletedFiles,
        totalFilesAllTime: this.settings.totalCompletedFilesAllTime,
        totalPackages: this.session.packageOrder.length,
        sessionStartedAt: this.session.runStartedAt,
        appSessionStartedAt: this.appSessionStartedAt,
        sessionRuntimeMs: this.getAppSessionRuntimeMs(now),
        totalRuntimeMs: this.getLiveTotalRuntimeMs(now),
        runtimeMeasuredAt: now
      };
    }

    return {
      snapshotRevision: ++this.snapshotRevision,
      settingsVersion: this.settingsSnapshotVersion,
      ...(includeRotations ? { rotationEvents: recentRotations } : {}),
      ...(includeAccountRuntime ? { accountRuntime } : {}),
      settings: header.rendererState.settings,
      accounts: header.rendererState.accounts,
      session: {
        ...this.session,
        packageOrder: [...this.session.packageOrder],
        items: changedItems,
        packages: changedPackages
      },
      summary: header.snapshotSummary,
      stats: deltaStats,
      speedText: `Geschwindigkeit: ${formatSpeed(header.speedBps)}`,
      etaText: header.paused || !this.session.running ? "ETA: --" : `ETA: ${formatEta(header.eta)}`,
      canStart: (!this.session.running || header.paused) && this.hasUsableDownloadAccount(),
      canStop: this.session.running,
      canPause: this.session.running,
      clipboardActive: this.settings.clipboardWatch,
      reconnectSeconds: Math.ceil(header.reconnectMs / 1000),
      diskWaitEvents: this.diskWaitEvents,
      packageSpeedBps: header.packageSpeedBps,
      runRemainingBytes: header.runRemainingBytes,
      runRemainingUnknownItems: header.runRemainingUnknownItems,
      payloadKind: "delta",
      removedItemIds,
      removedPackageIds
    };
  }

  public getSnapshot(): UiSnapshot {
    const now = nowMs();
    const header = this.buildSnapshotHeader(now);
    const snapshotSession = cloneSession(this.session);
    const runtimeItems: DownloadItem[] = [];
    const runningNotPaused = this.session.running && !header.paused;
    for (const itemId in snapshotSession.items) {
      const item = snapshotSession.items[itemId];
      const speedBps = runningNotPaused && item.status === "downloading"
        ? Math.floor((this.speedBytesPerItem.get(item.id) ?? 0) / SPEED_WINDOW_SECONDS)
        : 0;
      const effectiveItem = item.speedBps !== speedBps ? { ...item, speedBps } : item;
      if (effectiveItem !== item) {
        snapshotSession.items[itemId] = effectiveItem;
      }
      if (
        effectiveItem.status === "validating"
        || effectiveItem.status === "downloading"
        || effectiveItem.status === "paused"
        || effectiveItem.status === "reconnect_wait"
      ) {
        runtimeItems.push(effectiveItem);
      }
    }

    return {
      snapshotRevision: ++this.snapshotRevision,
      settingsVersion: this.settingsSnapshotVersion,
      rotationEvents: getRecentRotationEvents(40),
      accountRuntime: createAccountRuntimeEntries(header.rendererState.accounts, runtimeItems, now),
      settings: header.rendererState.settings,
      accounts: header.rendererState.accounts,
      session: snapshotSession,
      summary: header.snapshotSummary,
      stats: this.getStats(now),
      speedText: `Geschwindigkeit: ${formatSpeed(header.speedBps)}`,
      etaText: header.paused || !this.session.running ? "ETA: --" : `ETA: ${formatEta(header.eta)}`,
      canStart: (!this.session.running || header.paused) && this.hasUsableDownloadAccount(),
      canStop: this.session.running,
      canPause: this.session.running,
      clipboardActive: this.settings.clipboardWatch,
      reconnectSeconds: Math.ceil(header.reconnectMs / 1000),
      diskWaitEvents: this.diskWaitEvents,
      packageSpeedBps: header.packageSpeedBps,
      runRemainingBytes: header.runRemainingBytes,
      runRemainingUnknownItems: header.runRemainingUnknownItems
    };
  }

  private getProjectedStatisticsLedger(now: number): StatisticsLedger {
    const minuteBucket = Math.floor(now / 60_000);
    const cached = this.statisticsProjectionCache;
    if (
      cached
      && cached.ledgerRef === this.statisticsLedger
      && cached.revision === this.statisticsLedgerRevision
      && cached.minuteBucket === minuteBucket
    ) {
      return cached.projected;
    }
    const projected = projectStatisticsLedger(this.statisticsLedger, now);
    this.statisticsProjectionCache = {
      ledgerRef: this.statisticsLedger,
      revision: this.statisticsLedgerRevision,
      minuteBucket,
      projected
    };
    return projected;
  }

  public getStats(now = nowMs()): DownloadStats {
    if (this.statsCache && now >= this.statsCacheAt && now - this.statsCacheAt < 1000) {
      return {
        ...this.statsCache,
        totalDownloaded: this.sessionDownloadedBytes,
        totalDownloadedAllTime: this.settings.totalDownloadedAllTime,
        totalFiles: this.sessionCompletedFiles,
        totalFilesSession: this.sessionCompletedFiles,
        totalFilesAllTime: this.settings.totalCompletedFilesAllTime,
        totalPackages: this.session.packageOrder.length,
        sessionRuntimeMs: this.getAppSessionRuntimeMs(now),
        totalRuntimeMs: this.getLiveTotalRuntimeMs(now),
        runtimeMeasuredAt: now
      };
    }

    this.resetSessionTotalsIfQueueEmpty();

    const stats = {
      totalDownloaded: this.sessionDownloadedBytes,
      totalDownloadedAllTime: this.settings.totalDownloadedAllTime,
      totalFiles: this.sessionCompletedFiles,
      totalFilesSession: this.sessionCompletedFiles,
      totalFilesAllTime: this.settings.totalCompletedFilesAllTime,
      totalPackages: this.session.packageOrder.length,
      sessionStartedAt: this.session.runStartedAt,
      appSessionStartedAt: this.appSessionStartedAt,
      sessionRuntimeMs: this.getAppSessionRuntimeMs(now),
      totalRuntimeMs: this.getLiveTotalRuntimeMs(now),
      runtimeMeasuredAt: now,
      statistics: this.getProjectedStatisticsLedger(now),
      rolling24Hours: this.rollingAccountStatistics.snapshot(now)
    };
    this.statsCache = stats;
    this.statsCacheAt = now;
    return stats;
  }

  public getStatisticsLedgerForBackup(now = nowMs()): StatisticsLedger {
    return normalizeStatisticsLedger(this.statisticsLedger, now);
  }

  public getLiveTotalRuntimeMs(now = nowMs()): number {
    return Math.max(0, this.runtimePersistedTotalMs + Math.max(0, now - this.runtimePersistedAt));
  }

  private getAppSessionRuntimeMs(now = nowMs()): number {
    return this.appSessionStartedAt > 0 ? Math.max(0, now - this.appSessionStartedAt) : 0;
  }

  private foldRuntimeIntoSettings(now = nowMs()): boolean {
    const totalRuntimeMs = this.getLiveTotalRuntimeMs(now);
    if (!Number.isFinite(totalRuntimeMs) || totalRuntimeMs <= (this.settings.totalRuntimeAllTimeMs || 0)) {
      return false;
    }
    this.settings.totalRuntimeAllTimeMs = totalRuntimeMs;
    this.runtimePersistedTotalMs = totalRuntimeMs;
    this.runtimePersistedAt = now;
    this.invalidateStatsCache();
    return true;
  }

  public persistRuntimeStats(sync = false): void {
    if (this.blockAllPersistence) {
      return;
    }
    const now = nowMs();
    if (!this.foldRuntimeIntoSettings(now)) {
      if (sync && !fs.existsSync(this.storagePaths.configFile)) {
        saveSettings(this.storagePaths, this.settings);
      }
      return;
    }
    this.lastSettingsPersistAt = now;
    if (sync) {
      saveSettings(this.storagePaths, this.settings);
      return;
    }
    void saveSettingsAsync(this.storagePaths, this.settings).catch((err) => logger.warn(`saveSettingsAsync Fehler: ${compactErrorText(err as Error)}`));
  }

  private invalidateStatsCache(): void {
    this.statsCache = null;
    this.statsCacheAt = 0;
  }

  private resetSessionTotalsIfQueueEmpty(force = false): void {
    if (this.itemCount > 0 || this.session.packageOrder.length > 0) {
      return;
    }
    if (!force && (this.sessionDownloadedBytes > 0 || this.sessionCompletedFiles > 0 || this.itemContributedBytes.size > 0)) {
      return;
    }
    let changed = false;
    if (this.session.totalDownloadedBytes !== 0) {
      this.session.totalDownloadedBytes = 0;
      changed = true;
    }
    if (this.sessionDownloadedBytes !== 0) {
      this.sessionDownloadedBytes = 0;
      changed = true;
    }
    if (this.sessionCompletedFiles !== 0) {
      this.sessionCompletedFiles = 0;
      changed = true;
    }
    if (this.session.runStartedAt !== 0) {
      this.session.runStartedAt = 0;
      changed = true;
    }
    if (this.session.summaryText) {
      this.session.summaryText = "";
      changed = true;
    }
    if (this.lastGlobalProgressBytes !== 0) {
      this.lastGlobalProgressBytes = 0;
      changed = true;
    }
    if (this.speedEvents.length > 0 || this.speedBytesLastWindow !== 0 || this.speedBytesPerPackage.size > 0) {
      this.speedEvents = [];
      this.speedBytesLastWindow = 0;
      this.speedBytesPerPackage.clear();
      this.speedBytesPerItem.clear();
      this.speedEventsHead = 0;
      changed = true;
    }
    if (changed) {
      this.invalidateStatsCache();
    }
  }

  private getPackagePostProcessVersion(packageId: string): number {
    return this.packagePostProcessVersions.get(packageId) || 0;
  }

  private bumpPackagePostProcessVersion(packageId: string): number {
    const next = this.getPackagePostProcessVersion(packageId) + 1;
    this.packagePostProcessVersions.set(packageId, next);
    return next;
  }

  private abortPackagePostProcessing(packageId: string, reason: string, invalidateDeferred = true): Promise<void>[] {
    const tasks: Promise<void>[] = [];
    if (invalidateDeferred) {
      this.bumpPackagePostProcessVersion(packageId);
    }

    const postProcessTask = this.packagePostProcessTasks.get(packageId);
    if (postProcessTask) tasks.push(postProcessTask);
    const postProcessController = this.packagePostProcessAbortControllers.get(packageId);
    if (postProcessController && !postProcessController.signal.aborted) {
      postProcessController.abort(reason);
    }
    this.packagePostProcessAbortControllers.delete(packageId);
    this.packagePostProcessTasks.delete(packageId);

    const deferredController = this.packageDeferredPostProcessAbortControllers.get(packageId);
    if (deferredController && !deferredController.signal.aborted) {
      deferredController.abort(reason);
    }
    this.packageDeferredPostProcessAbortControllers.delete(packageId);
    const deferredTasks = this.packageDeferredPostProcessTasks.get(packageId);
    if (deferredTasks) tasks.push(...deferredTasks);
    this.packageDeferredPostProcessTasks.delete(packageId);

    const hybridSet = this.packageHybridPostProcessControllers.get(packageId);
    if (hybridSet) {
      for (const controller of hybridSet) {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      }
      this.packageHybridPostProcessControllers.delete(packageId);
    }
    const hybridTasks = this.packageHybridPostProcessTasks.get(packageId);
    if (hybridTasks) tasks.push(...hybridTasks);
    this.packageHybridPostProcessTasks.delete(packageId);
    this.packageHybridPostProcessLabels.delete(packageId);

    this.hybridExtractRequeue.delete(packageId);
    this.clearHybridArchiveState(packageId);
    return tasks;
  }

  private isDeferredPostProcessStillCurrent(
    packageId: string,
    pkg: PackageEntry,
    version: number,
    signal?: AbortSignal
  ): boolean {
    if (signal?.aborted) {
      return false;
    }
    if (this.session.packages[packageId] !== pkg) {
      return false;
    }
    return this.getPackagePostProcessVersion(packageId) === version;
  }

  private throwIfDeferredPostProcessAborted(
    packageId: string,
    pkg: PackageEntry,
    version: number,
    signal?: AbortSignal
  ): void {
    if (this.isDeferredPostProcessStillCurrent(packageId, pkg, version, signal)) {
      return;
    }
    throw new Error(String(signal?.reason || "aborted:deferred"));
  }

  private packageOutputDirInUse(outputDir: string): boolean {
    const key = pathKey(outputDir);
    return Object.values(this.session.packages).some((pkg) => pathKey(pkg.outputDir) === key);
  }

  public resetSessionStats(): void {
    const now = nowMs();
    this.session.totalDownloadedBytes = 0;
    this.sessionDownloadedBytes = 0;
    this.sessionCompletedFiles = 0;
    this.session.runStartedAt = this.session.running ? now : 0;
    this.appSessionStartedAt = now;
    this.session.summaryText = "";
    this.lastGlobalProgressBytes = 0;
    this.lastGlobalProgressAt = now;
    this.speedEvents = [];
    this.speedEventsHead = 0;
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.summary = null;
    this.invalidateStatsCache();
    this.persistSoon();
    this.emitState(true);
  }

  public rebaseStatisticsProviderDailyUsage(provider: DebridProvider, providerUsageBytes: number): void {
    const rebasedAt = nowMs();
    const rebased = rebaseStatisticsProviderSeedBaseline(
      this.statisticsLedger,
      provider,
      providerUsageBytes,
      rebasedAt
    );
    saveStatisticsLedger(this.storagePaths.statisticsFile, rebased);
    this.statisticsLedger = rebased;
    this.statisticsLedgerRevision += 1;
    this.rollingAccountStatistics.reset(rebased, rebasedAt);
    this.statisticsDirty = false;
    this.statisticsUrgent = false;
    this.invalidateStatsCache();
    this.emitState(true);
  }

  public resetDownloadStats(): void {
    const resetAt = nowMs();
    const previousSettings = JSON.parse(JSON.stringify(this.settings)) as AppSettings;
    const previousLedger = normalizeStatisticsLedger(this.statisticsLedger, resetAt);
    const nextSettings = JSON.parse(JSON.stringify(previousSettings)) as AppSettings;
    const currentUsageDay = getProviderUsageDayKey(resetAt);
    if (nextSettings.providerDailyUsageDay !== currentUsageDay) {
      nextSettings.providerDailyUsageDay = currentUsageDay;
      nextSettings.providerDailyUsageBytes = {};
      nextSettings.debridLinkApiKeyDailyUsageBytes = {};
      nextSettings.megaDebridAccountDailyUsageBytes = {};
      nextSettings.realDebridAccountDailyUsageBytes = {};
    }
    nextSettings.totalDownloadedAllTime = 0;
    nextSettings.totalCompletedFilesAllTime = 0;
    nextSettings.providerTotalUsageBytes = {};
    nextSettings.debridLinkApiKeyTotalUsageBytes = {};
    const nextLedger = suppressStatisticsProviderSeedForDay(
      createStatisticsLedger(resetAt),
      resetAt,
      nextSettings.providerDailyUsageBytes
    );
    saveStatisticsLedger(this.storagePaths.statisticsFile, nextLedger);
    try {
      saveSettings(this.storagePaths, nextSettings);
    } catch (error) {
      const rollbackErrors: string[] = [];
      try {
        saveStatisticsLedger(this.storagePaths.statisticsFile, previousLedger);
      } catch (rollbackError) {
        rollbackErrors.push(`Statistik: ${compactErrorText(rollbackError)}`);
      }
      try {
        saveSettings(this.storagePaths, previousSettings);
      } catch (rollbackError) {
        rollbackErrors.push(`Einstellungen: ${compactErrorText(rollbackError)}`);
      }
      if (rollbackErrors.length > 0) {
        logger.error(`Statistik-Reset-Rollback fehlgeschlagen: ${rollbackErrors.join(" | ")}`);
      }
      throw error;
    }
    Object.assign(this.settings, nextSettings);
    this.statisticsLedger = nextLedger;
    this.statisticsLedgerRevision += 1;
    this.statisticsActivityAt = resetAt;
    this.rollingAccountStatistics.reset(nextLedger, resetAt);
    this.statisticsDirty = false;
    this.statisticsUrgent = false;
    this.lastSettingsPersistAt = resetAt;
    this.invalidateStatsCache();
    this.emitState(true);
  }

  public renamePackage(packageId: string, newName: string): void {
    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return;
    }
    const previousName = pkg.name;
    pkg.name = sanitizeFilename(newName) || pkg.name;
    pkg.updatedAt = nowMs();
    this.logPackageForPackage(pkg, "INFO", "Paket umbenannt", {
      oldName: previousName,
      newName: pkg.name
    });
    this.persistSoon(true);
    this.emitState(true);
  }

  public reorderPackages(packageIds: string[]): void {
    const seen = new Set<string>();
    const valid = packageIds.filter((id) => {
      if (!this.session.packages[id] || seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    });
    const remaining = this.session.packageOrder.filter((id) => !seen.has(id));
    this.session.packageOrder = [...valid, ...remaining];
    this.persistSoon(true);
    this.emitState(true);
  }

  public async cleanupFailedExtractionArchives(now = nowMs()): Promise<number> {
    const minutes = this.settings.failedExtractionCleanupMinutes;
    if (!(minutes > 0) || this.failedExtractionCleanupRunning) return 0;
    this.failedExtractionCleanupRunning = true;
    let deleted = 0;
    const cleanedPackageIds = new Set<string>();
    try {
      for (const item of Object.values(this.session.items)) {
        const status = item.fullStatus || "";
        if (item.status !== "completed" || !/^Entpack-Fehler\b/.test(status) || status.startsWith(DELETED_EXTRACT_FAILURE_PREFIX)) continue;
        if (isDiskSpaceExtractError(item.lastError, status)) continue;
        if (now - (item.updatedAt || 0) < minutes * 60_000) continue;
        const pkg = this.session.packages[item.packageId];
        const targetPath = String(item.targetPath || "");
        if (!pkg || !targetPath || !isPathInsideDir(targetPath, pkg.outputDir)) continue;
        if (this.activeTasks.has(item.id) || this.retryAfterByItem.has(item.id) || this.packagePostProcessTasks.has(pkg.id)) continue;
        const stem = archiveSetStem(item.fileName || path.basename(targetPath));
        const archiveStillInUse = pkg.itemIds.some((id) => {
          const other = this.session.items[id];
          return Boolean(other && other.id !== item.id && !isFinishedStatus(other.status) && archiveSetStem(other.fileName || path.basename(other.targetPath || "")) === stem);
        });
        if (archiveStillInUse) continue;
        try {
          await rmWithRetry(targetPath, { force: true });
        } catch (error) {
          this.logPackageForItem(item, "WARN", "Archivteil nach Entpack-Fehler konnte nicht gelöscht werden", { targetPath, error: compactErrorText(error) });
          continue;
        }
        if (this.packagePostProcessTasks.has(pkg.id) || item.status !== "completed") continue;
        item.fullStatus = status.replace(/^Entpack-Fehler\b/, DELETED_EXTRACT_FAILURE_PREFIX);
        item.updatedAt = nowMs();
        this.diskLeasesByOwner.get(item.id)?.release();
        this.diskLeasesByOwner.delete(item.id);
        this.logPackageForItem(item, "WARN", "Archivteil nach Entpack-Fehler gelöscht", { targetPath, waitedMinutes: minutes });
        deleted += 1;
        cleanedPackageIds.add(pkg.id);
      }
      for (const packageId of cleanedPackageIds) {
        const pkg = this.session.packages[packageId];
        if (!pkg) continue;
        const extractDirIsSeparate = Boolean(pkg.extractDir && pkg.outputDir && pathKey(pkg.extractDir) !== pathKey(pkg.outputDir));
        if (this.settings.cleanupMode !== "none" && extractDirIsSeparate && !pkg.postProcessErrorCategory) {
          const extractedTargets = await this.collectExtractedArchiveSetTargets(pkg, new Map());
          const removedExtracted = await this.cleanupArchiveTargetFiles(extractedTargets, pkg.outputDir, this.settings.cleanupMode);
          if (removedExtracted > 0) {
            logger.info(`Entpack-Fehler-Bereinigung entfernte bereits entpackte Archive: pkg=${pkg.name}, entfernt=${removedExtracted}`);
            this.retryDiskWaitingPackages(nowMs(), true);
          }
        }
        await this.removeFoldersAfterFailedExtractionCleanup(pkg);
      }
      for (const pkg of Object.values(this.session.packages)) {
        const deletedFailureIds = pkg.itemIds.filter((itemId) => isDeletedExtractFailureLabel(this.session.items[itemId]?.fullStatus || ""));
        if (deletedFailureIds.length === 0) {
          continue;
        }
        if (this.settings.completedCleanupPolicy === "immediate") {
          for (const itemId of deletedFailureIds) {
            this.applyCompletedCleanupPolicy(pkg.id, itemId, { ignoreDeferred: true });
          }
        } else if (pkg.status === "completed" || pkg.status === "failed") {
          this.applyPackageDoneCleanup(pkg.id);
        }
      }
    } finally {
      this.failedExtractionCleanupRunning = false;
    }
    if (deleted > 0) {
      logger.warn(`Entpack-Fehler-Bereinigung: ${deleted} Archivteil(e) gelöscht`);
      this.persistSoon();
      this.emitState(true);
    }
    return deleted;
  }

  private async removeFoldersAfterFailedExtractionCleanup(pkg: PackageEntry): Promise<void> {
    if (this.packagePostProcessTasks.has(pkg.id)) return;
    const hasOpenItems = pkg.itemIds.some((id) => {
      const item = this.session.items[id];
      return Boolean(item && (!isFinishedStatus(item.status) || this.activeTasks.has(id) || this.retryAfterByItem.has(id)));
    });
    if (hasOpenItems) return;
    const protectedRoots = new Set([this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]
      .map((dir) => String(dir || "").trim())
      .filter(Boolean)
      .map((dir) => path.resolve(dir).toLowerCase()));
    const isProtectedRoot = (dir: string): boolean => protectedRoots.has(path.resolve(dir).toLowerCase());
    try {
      if (pkg.outputDir && !await this.directoryHasAnyFiles(pkg.outputDir)) {
        await clearExtractResumeState(pkg.outputDir, pkg.id);
        await clearExtractResumeState(pkg.outputDir);
        if (!isProtectedRoot(pkg.outputDir)) {
          const removedDirs = await this.removeEmptyDirectoryTree(pkg.outputDir);
          if (removedDirs > 0) {
            this.logPackageForPackage(pkg, "INFO", "Leerer Download-Ordner nach Entpack-Fehler entfernt", { dir: pkg.outputDir, removedDirs });
          }
        }
      }
      const extractDirIsSeparate = pkg.extractDir
        && path.resolve(pkg.extractDir).toLowerCase() !== path.resolve(pkg.outputDir || "").toLowerCase();
      if (extractDirIsSeparate && !isProtectedRoot(pkg.extractDir)) {
        const targetDirRaw = String(this.settings.mkvLibraryDir || "").trim();
        if (this.settings.collectMkvToLibrary && targetDirRaw) {
          const remainingVideos = await this.collectFilesByExtensions(pkg.extractDir, SAMPLE_VIDEO_EXTENSIONS);
          if (remainingVideos.length === 0) {
            await this.cleanupNonMkvResidualFiles(pkg.extractDir, path.resolve(targetDirRaw), true);
          }
        }
        if (!await this.directoryHasAnyFiles(pkg.extractDir)) {
          const removedDirs = await this.removeEmptyDirectoryTree(pkg.extractDir);
          if (removedDirs > 0) {
            this.logPackageForPackage(pkg, "INFO", "Leerer Entpack-Ordner nach Entpack-Fehler entfernt", { dir: pkg.extractDir, removedDirs });
          }
        }
      }
    } catch (error) {
      this.logPackageForPackage(pkg, "WARN", "Ordner nach Entpack-Fehler konnten nicht bereinigt werden", { error: compactErrorText(error) });
    }
  }

  public async sweepStaleOrphanedDirectories(now = nowMs()): Promise<number> {
    if (this.staleOrphanSweepRunning || this.healthShuttingDown) {
      return 0;
    }
    const configuredMinutes = Number(this.settings.failedExtractionCleanupMinutes);
    const minAgeMinutes = Number.isFinite(configuredMinutes) && configuredMinutes > 0 ? configuredMinutes : 10;
    const minAgeMs = minAgeMinutes * 60_000;
    this.staleOrphanSweepRunning = true;
    let removedFolders = 0;

    const isKnownOrProtected = (dirPath: string): boolean => {
      const targetKey = pathKey(path.resolve(dirPath));
      const protectedDirs = [this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]
        .map((dir) => String(dir || "").trim())
        .filter(Boolean)
        .map((dir) => path.resolve(dir));
      for (const protectedDir of protectedDirs) {
        if (pathKey(protectedDir) === targetKey || isPathInsideDir(protectedDir, dirPath)) {
          return true;
        }
      }
      for (const pkg of Object.values(this.session.packages)) {
        for (const pkgDir of [pkg.outputDir, pkg.extractDir]) {
          if (!pkgDir) continue;
          const resolvedPkgDir = path.resolve(pkgDir);
          if (
            pathKey(resolvedPkgDir) === targetKey
            || isPathInsideDir(resolvedPkgDir, dirPath)
            || isPathInsideDir(dirPath, resolvedPkgDir)
          ) {
            return true;
          }
        }
      }
      return false;
    };

    const inspectEmptyOrMetadataTree = async (
      rootDir: string,
      knownPackageIds: Set<string>
    ): Promise<{ clean: boolean; latestMtimeMs: number; hasStaleProgressMarker: boolean }> => {
      let latestMtimeMs = 0;
      let hasStaleProgressMarker = false;
      try {
        const rootStat = await fs.promises.lstat(toWindowsLongPathIfNeeded(rootDir));
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
          return { clean: false, latestMtimeMs: 0, hasStaleProgressMarker: false };
        }
        latestMtimeMs = Math.max(latestMtimeMs, rootStat.mtimeMs);
      } catch {
        return { clean: false, latestMtimeMs: 0, hasStaleProgressMarker: false };
      }

      const stack = [rootDir];
      let inspected = 0;
      while (stack.length > 0) {
        inspected += 1;
        if (inspected > 2000) {
          return { clean: false, latestMtimeMs, hasStaleProgressMarker };
        }
        const current = stack.pop() as string;
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
        } catch {
          return { clean: false, latestMtimeMs, hasStaleProgressMarker };
        }
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          if (entry.isSymbolicLink() || isExtractionStagingDirectoryName(entry.name)) {
            return { clean: false, latestMtimeMs, hasStaleProgressMarker };
          }
          let stat: fs.Stats;
          try {
            stat = await fs.promises.lstat(toWindowsLongPathIfNeeded(full));
          } catch {
            return { clean: false, latestMtimeMs, hasStaleProgressMarker };
          }
          if (stat.isSymbolicLink()) {
            return { clean: false, latestMtimeMs, hasStaleProgressMarker };
          }
          latestMtimeMs = Math.max(latestMtimeMs, stat.mtimeMs);
          if (stat.isDirectory()) {
            stack.push(full);
            continue;
          }
          if (!stat.isFile() || !isIgnorableEmptyDirFileName(entry.name)) {
            return { clean: false, latestMtimeMs, hasStaleProgressMarker };
          }
          const markerMatch = /^\.rd_extract_progress_(.+)\.json$/i.exec(entry.name);
          if (markerMatch) {
            if (knownPackageIds.has(markerMatch[1])) {
              return { clean: false, latestMtimeMs, hasStaleProgressMarker };
            }
            hasStaleProgressMarker = true;
          }
        }
      }
      return { clean: true, latestMtimeMs, hasStaleProgressMarker };
    };

    try {
      const knownPackageIds = new Set(Object.keys(this.session.packages));
      const outputRoot = this.settings.outputDir ? path.resolve(this.settings.outputDir) : "";
      const extractRoot = this.settings.extractDir ? path.resolve(this.settings.extractDir) : "";
      const libraryRoot = this.settings.mkvLibraryDir ? path.resolve(this.settings.mkvLibraryDir) : "";
      const extractRootIsSeparate = Boolean(
        extractRoot
        && (!outputRoot || pathKey(extractRoot) !== pathKey(outputRoot))
        && (!libraryRoot || pathKey(extractRoot) !== pathKey(libraryRoot))
      );

      if (extractRootIsSeparate) {
        let entries: fs.Dirent[] = [];
        try {
          entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(extractRoot), { withFileTypes: true });
        } catch {
          entries = [];
        }
        for (const entry of entries) {
          if (this.healthShuttingDown) break;
          if (!entry.isDirectory() || entry.isSymbolicLink() || isExtractionStagingDirectoryName(entry.name)) {
            continue;
          }
          const entryPath = path.join(extractRoot, entry.name);
          if (isKnownOrProtected(entryPath)) {
            continue;
          }
          const inspection = await inspectEmptyOrMetadataTree(entryPath, knownPackageIds);
          if (!inspection.clean || now - inspection.latestMtimeMs < minAgeMs) {
            continue;
          }
          if (isKnownOrProtected(entryPath)) {
            continue;
          }
          const removed = await this.removeEmptyDirectoryTree(entryPath, {
            shouldAbort: () => this.healthShuttingDown || isKnownOrProtected(entryPath)
          });
          if (removed > 0) {
            removedFolders += 1;
          }
        }
      }

      if (outputRoot) {
        let outputEntries: fs.Dirent[] = [];
        try {
          outputEntries = await fs.promises.readdir(toWindowsLongPathIfNeeded(outputRoot), { withFileTypes: true });
        } catch {
          outputEntries = [];
        }
        for (const entry of outputEntries) {
          if (this.healthShuttingDown) break;
          if (!entry.isDirectory() || entry.isSymbolicLink() || isExtractionStagingDirectoryName(entry.name)) {
            continue;
          }
          const folder = path.join(outputRoot, entry.name);
          if (isKnownOrProtected(folder)) {
            continue;
          }
          const inspection = await inspectEmptyOrMetadataTree(folder, knownPackageIds);
          if (!inspection.clean || !inspection.hasStaleProgressMarker || now - inspection.latestMtimeMs < minAgeMs) {
            continue;
          }
          if (isKnownOrProtected(folder)) {
            continue;
          }
          const removed = await this.removeEmptyDirectoryTree(folder, {
            shouldAbort: () => this.healthShuttingDown || isKnownOrProtected(folder)
          });
          if (removed > 0) {
            removedFolders += 1;
          }
        }
      }
    } finally {
      this.staleOrphanSweepRunning = false;
    }

    if (removedFolders > 0) {
      logger.info(`Periodische Ordner-Bereinigung: ${removedFolders} verwaiste(r) leerer/Metadaten-Ordner entfernt`);
    }
    return removedFolders;
  }

  public removeFailedExtractions(itemIds: string[]): { removed: number; filesPreserved: true } {
    const uniqueIds = [...new Set(itemIds)];
    if (uniqueIds.length === 0 || uniqueIds.length > 500) throw new Error("Ungültige Anzahl von Fehlereinträgen.");
    for (const id of uniqueIds) {
      const item = this.session.items[id];
      if (!item || item.status !== "completed" || !/^Entpack-Fehler\b/.test(item.fullStatus || "")) {
        throw new Error("Auswahl enthält einen Eintrag ohne abgeschlossenen Entpackfehler.");
      }
      if (this.activeTasks.has(id) || this.packagePostProcessTasks.has(item.packageId)) {
        throw new Error("Auswahl wird noch verarbeitet. Bereinigung später erneut ausführen.");
      }
    }
    this.removeItems(uniqueIds, true);
    return { removed: uniqueIds.length, filesPreserved: true };
  }

  private cleanupItemRuntimeMaps(itemId: string): void {
    this.retryAfterByItem.delete(itemId);
    this.sourceAvailabilityRecheckAt.delete(itemId);
    this.sourcePageMissingByItem.delete(itemId);
    this.retryStateByItem.delete(itemId);
    this.cachedDirectLinkByItem.delete(itemId);
    this.http416FreshRestartByItem.delete(itemId);
    this.representationRelinksByItem.delete(itemId);
    this.realDebridRecoveryAttemptsByItem.delete(itemId);
    this.realDebridFairUseLocksByItem.delete(itemId);
    this.pacedStartReservationByItem.delete(itemId);
    this.autoRecoveredForRedownload.delete(itemId);
    this.backgroundAvailabilityItemIds.delete(itemId);
    this.lastEmittedItemVersions.delete(itemId);
  }

  public removeItems(itemIds: readonly string[], preserveFiles = false): void {
    let changed = false;
    for (const itemId of new Set(itemIds)) {
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      changed = true;
      this.logPackageForItem(item, "WARN", "Item entfernt", {
        url: item.url
      });
      this.recordRunOutcome(itemId, "cancelled");
      const active = this.activeTasks.get(itemId);
      const hasActiveTask = Boolean(active);
      if (active) {
        active.abortReason = preserveFiles ? "stop" : "cancel";
        active.abortController.abort(active.abortReason);
      }
      const pkg = this.session.packages[item.packageId];
      let removedByPackageCleanup = false;
      if (pkg) {
        pkg.itemIds = pkg.itemIds.filter((id) => id !== itemId);
        if (pkg.itemIds.length === 0) {
          this.removePackageFromSession(item.packageId, [itemId]);
          removedByPackageCleanup = true;
        } else {
          pkg.updatedAt = nowMs();
        }
      }
      if (!removedByPackageCleanup) {
        delete this.session.items[itemId];
        this.itemCount = Math.max(0, this.itemCount - 1);
      }
      this.cleanupItemRuntimeMaps(itemId);
      this.dropItemContribution(itemId);
      if (!hasActiveTask) {
        this.releaseTargetPath(itemId);
      }
    }
    if (!changed) {
      return;
    }
    this.runTotalsCache = null;
    this.persistSoon(true);
    this.emitState(true);
  }

  public removeItem(itemId: string, preserveFiles = false): void {
    const item = this.session.items[itemId];
    if (!item) {
      return;
    }
    this.logPackageForItem(item, "WARN", "Item entfernt", {
      url: item.url
    });
    this.recordRunOutcome(itemId, "cancelled");
    const active = this.activeTasks.get(itemId);
    const hasActiveTask = Boolean(active);
    if (active) {
      active.abortReason = preserveFiles ? "stop" : "cancel";
      active.abortController.abort(active.abortReason);
    }
    const pkg = this.session.packages[item.packageId];
    let removedByPackageCleanup = false;
    if (pkg) {
      pkg.itemIds = pkg.itemIds.filter((id) => id !== itemId);
      if (pkg.itemIds.length === 0) {
        this.removePackageFromSession(item.packageId, [itemId]);
        removedByPackageCleanup = true;
      } else {
        pkg.updatedAt = nowMs();
      }
    }
    if (!removedByPackageCleanup) {
      delete this.session.items[itemId];
      this.itemCount = Math.max(0, this.itemCount - 1);
    }
    this.cleanupItemRuntimeMaps(itemId);
    this.dropItemContribution(itemId);
    if (!hasActiveTask) {
      this.releaseTargetPath(itemId);
    }
    this.runTotalsCache = null;
    this.persistSoon(true);
    this.emitState(true);
  }

  public togglePackage(packageId: string): void {
    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return;
    }

    const nextEnabled = !pkg.enabled;
    pkg.enabled = nextEnabled;

    if (!nextEnabled) {
      if (pkg.status === "downloading" || pkg.status === "extracting") {
        pkg.status = "paused";
      }
      this.abortPackagePostProcessing(packageId, "package_toggle");
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) {
          continue;
        }
        if (this.session.running && !isFinishedStatus(item.status) && !this.runOutcomes.has(itemId)) {
          this.runItemIds.delete(itemId);
        }
        const active = this.activeTasks.get(itemId);
        if (active) {
          active.abortReason = "package_toggle";
          active.abortController.abort("package_toggle");
          continue;
        }
        if (item.status === "queued" || item.status === "reconnect_wait") {
          item.status = "queued";
          item.speedBps = 0;
          item.fullStatus = "Paket gestoppt";
          item.updatedAt = nowMs();
        }
      }
      this.runPackageIds.delete(packageId);
      this.untrackActiveRunPackage(packageId);
      this.runCompletedPackages.delete(packageId);
    } else {
      if (pkg.status === "paused") {
        pkg.status = "queued";
      }
      let hasReactivatedRunItems = false;
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) {
          continue;
        }
        if (this.session.running && !isFinishedStatus(item.status)) {
          this.runOutcomes.delete(itemId);
          this.runItemIds.add(itemId);
          hasReactivatedRunItems = true;
        }
        if (item.status === "queued" && item.fullStatus === "Paket gestoppt") {
          item.fullStatus = "Wartet";
          item.updatedAt = nowMs();
        }
      }
      if (this.session.running) {
        if (hasReactivatedRunItems) {
          this.runPackageIds.add(packageId);
          this.trackActiveRunPackage(packageId);
        }
        void this.ensureScheduler().catch((err) => logger.warn(`ensureScheduler Fehler (togglePackage): ${compactErrorText(err)}`));
      }
    }

    pkg.updatedAt = nowMs();
    this.persistSoon(true);
    this.emitState(true);
  }

  public exportQueue(): string {
    const exportData = {
      version: 1,
      packages: this.session.packageOrder.map((id) => {
        const pkg = this.session.packages[id];
        if (!pkg) {
          return null;
        }
        const entries = pkg.itemIds
          .map((itemId) => this.session.items[itemId])
          .filter((item): item is DownloadItem => Boolean(item && item.url));
        return {
          name: pkg.name,
          links: entries.map((item) => item.url),
          fileNames: entries.map((item) => item.fileName || "")
        };
      }).filter(Boolean)
    };
    return JSON.stringify(exportData, null, 2);
  }

  public importQueue(json: string): { addedPackages: number; addedLinks: number } {
    const trimmed = String(json || "").trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let data: { packages?: Array<{ name: string; links: string[]; fileNames?: string[] }> };
      try {
        data = JSON.parse(json) as { packages?: Array<{ name: string; links: string[]; fileNames?: string[] }> };
      } catch {
        throw new Error("Ungultige Queue-Datei (JSON)");
      }
      if (!Array.isArray(data.packages)) {
        return { addedPackages: 0, addedLinks: 0 };
      }
      const inputs: ParsedPackageInput[] = data.packages
        .map((pkg) => {
          const name = typeof pkg?.name === "string" ? pkg.name : "";
          const linksRaw = Array.isArray(pkg?.links) ? pkg.links : [];
          const fileNamesRaw = Array.isArray(pkg?.fileNames) ? pkg.fileNames : [];
          const entries = linksRaw
            .map((link, index) => ({
              link: typeof link === "string" ? link.trim() : "",
              fileName: typeof fileNamesRaw[index] === "string" ? fileNamesRaw[index].trim() : ""
            }))
            .filter((entry) => entry.link.length > 0);
          const links = entries.map((entry) => entry.link);
          const fileNames = entries.map((entry) => entry.fileName);
          return {
            name,
            links,
            ...(fileNames.some((fileName) => fileName.length > 0) ? { fileNames } : {})
          };
        })
        .filter((pkg) => pkg.name.trim().length > 0 && pkg.links.length > 0);
      return this.addPackages(inputs);
    }

    const inputs = parseCollectorInput(json, "");
    if (inputs.length === 0) {
      return { addedPackages: 0, addedLinks: 0 };
    }
    return this.addPackages(inputs);
  }

  public clearAll(): void {
    this.clearPersistTimer();
    this.stop();
    this.abortPostProcessing("clear_all");
    if (this.stateEmitTimer) {
      clearTimeout(this.stateEmitTimer);
      this.stateEmitTimer = null;
    }
    this.session.packageOrder = [];
    this.session.packages = {};
    this.session.items = {};
    this.itemCount = 0;
    this.session.summaryText = "";
    this.runItemIds.clear();
    this.runPackageIds.clear();
    this.runOutcomes.clear();
    this.runCompletedPackages.clear();
    this.historyRecordedPackages.clear();
    this.finalizedPackageResults.clear();
    this.runContexts.clear();
    this.activeRunContextId = null;
    this.standalonePackageResults.clear();
    this.suppressedPackageResults.clear();
    this.successDigestResults.clear();
    if (this.successDigestTimer) {
      clearTimeout(this.successDigestTimer);
      this.successDigestTimer = null;
    }
    this.retryAfterByItem.clear();
    this.sourceAvailabilityRecheckAt.clear();
    this.sourcePageMissingByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.retryStateByItem.clear();
    this.cachedDirectLinkByItem.clear();
    this.http416FreshRestartByItem.clear();
    this.representationRelinksByItem.clear();
    this.realDebridRecoveryAttemptsByItem.clear();
    this.realDebridFairUseLocksByItem.clear();
    this.autoRecoveredForRedownload.clear();
    this.backgroundAvailabilityItemIds.clear();
    this.lastEmittedItemVersions.clear();
    this.lastEmittedPackageVersions.clear();
    this.archiveOperationIdCache.clear();
    this.packagePostProcessVersions.clear();
    this.runTotalsCache = null;
    this.healthFingerprintCache = null;
    this.reservedTargetPaths.clear();
    this.claimedTargetPathByItem.clear();
    this.itemContributedBytes.clear();
    this.speedEvents = [];
    this.speedEventsHead = 0;
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.packagePostProcessTasks.clear();
    this.packagePostProcessAbortControllers.clear();
    this.packageDeferredPostProcessAbortControllers.clear();
    this.packageDeferredPostProcessTasks.clear();
    this.packageHybridPostProcessControllers.clear();
    this.packageHybridPostProcessTasks.clear();
    this.packageHybridPostProcessLabels.clear();
    this.hybridExtractRequeue.clear();
    this.hybridExtractedPaths.clear();
    this.hybridFailedArchives.clear();
    this.extractionDiskNeededBytesByPackage.clear();
    this.invalidateReadyOuterFloorCache();
    this.packageDiskRetryAfterByPackage.clear();
    this.failedAudioStripPathsByPackage.clear();
    this.providerFailures.clear();
    this.packagePostProcessQueue = Promise.resolve();
    this.packagePostProcessActive = 0;
    for (const waiter of this.packagePostProcessWaiters) { waiter.resolve(); }
    this.packagePostProcessWaiters = [];
    this.summary = null;
    this.nonResumableActive = 0;
    this.resetSessionTotalsIfQueueEmpty(true);
    this.persistNow();
    this.emitState(true);
  }

  public addPackages(packages: ParsedPackageInput[]): { addedPackages: number; addedLinks: number } {
    let addedPackages = 0;
    let addedLinks = 0;
    const unresolvedByLink = new Map<string, string[]>();
    const newItemIds: string[] = [];
    for (const pkg of packages) {
      const links = pkg.links.filter((link) => !!link.trim());
      if (links.length === 0) {
        continue;
      }
      const packageId = uuidv4();
      const safeName = sanitizeFilename(pkg.name);
      const outputDir = ensureDirPath(this.settings.outputDir, safeName);
      const extractBase = this.settings.extractDir || path.join(this.settings.outputDir, "_entpackt");
      const extractDir = this.settings.createExtractSubfolder ? ensureDirPath(extractBase, safeName) : extractBase;
      const packageEntry: PackageEntry = {
        id: packageId,
        name: safeName,
        outputDir,
        extractDir,
        status: "queued",
        itemIds: [],
        cancelled: false,
        enabled: true,
        priority: "normal",
        cleanedCompletedItemCount: 0,
        cleanedExtractedItemCount: 0,
        cleanedDownloadedBytes: 0,
        cleanedTotalBytes: 0,
        cleanedUrls: [],
        cleanedProviders: [],
        resultGeneration: 1,
        downloadStartedAt: 0,
        downloadCompletedAt: 0,
        createdAt: nowMs(),
        updatedAt: nowMs()
      };
      this.ensurePackageLogForPackage(packageEntry);
      this.logPackageForPackage(packageEntry, "INFO", "Paket angelegt", {
        outputDir,
        extractDir,
        linkCount: links.length
      });

      const registeredLinkSummary: string[] = [];
      for (let linkIdx = 0; linkIdx < links.length; linkIdx += 1) {
        const link = links[linkIdx];
        const itemId = uuidv4();
        const hintName = pkg.fileNames?.[linkIdx];
        const fileName = (hintName && !looksLikeOpaqueFilename(hintName)) ? sanitizeFilename(hintName) : filenameFromUrl(link);
        const item: DownloadItem = {
          id: itemId,
          packageId,
          url: link,
          provider: null,
          status: "queued",
          retries: 0,
          speedBps: 0,
          downloadedBytes: 0,
          totalBytes: null,
          progressPercent: 0,
          fileName,
          targetPath: "",
          resumable: true,
          attempts: 0,
          lastError: "",
          fullStatus: "Wartet",
          createdAt: nowMs(),
          updatedAt: nowMs()
        };
        this.assignItemTargetPath(item, path.join(outputDir, fileName));
        registeredLinkSummary.push(`#${linkIdx + 1} ${fileName} <- ${link}`);
        packageEntry.itemIds.push(itemId);
        this.session.items[itemId] = item;
        this.itemCount += 1;
        if (this.session.running) {
          this.runItemIds.add(itemId);
          this.runPackageIds.add(packageId);
          this.beginPackageResultGeneration(packageId);
          this.trackActiveRunPackage(packageId);
        }
        if (looksLikeOpaqueFilename(fileName)) {
          const existing = unresolvedByLink.get(link) ?? [];
          existing.push(itemId);
          unresolvedByLink.set(link, existing);
        }
        newItemIds.push(itemId);
        addedLinks += 1;
      }

      if (registeredLinkSummary.length > 0) {
        const PREVIEW = 20;
        const linksField = registeredLinkSummary.length <= 50
          ? registeredLinkSummary.join(" | ")
          : `${registeredLinkSummary.slice(0, PREVIEW).join(" | ")} | ... +${registeredLinkSummary.length - PREVIEW} more`;
        this.logPackageForPackage(packageEntry, "INFO", `Links registriert (${registeredLinkSummary.length})`, {
          links: linksField
        });
      }

      this.session.packages[packageId] = packageEntry;
      this.session.packageOrder.push(packageId);
      addedPackages += 1;
    }

    if (addedPackages > 0 || addedLinks > 0) {
      const pkgNames = packages.filter((p) => p.links.length > 0).map((p) => p.name).join(", ");
      logger.info(`Pakete hinzugefügt: ${addedPackages} Paket(e), ${addedLinks} Link(s) [${pkgNames}]`);
    }
    this.persistSoon(true);
    this.emitState();
    if (unresolvedByLink.size > 0) {
      void this.resolveQueuedFilenames(unresolvedByLink).catch((err) => logger.warn(`resolveQueuedFilenames Fehler (addPackages): ${compactErrorText(err)}`));
    }
    if (newItemIds.length > 0) {
      void this.checkRapidgatorLinks(newItemIds).catch((err) => logger.warn(`checkRapidgatorLinks Fehler: ${compactErrorText(err)}`));
      void this.checkDdownloadItems(newItemIds).catch((err) => logger.warn(`checkDdownloadItems Fehler: ${compactErrorText(err)}`));
      void this.checkOneFichierItems(newItemIds).catch((err) => logger.warn(`checkOneFichierItems Fehler: ${compactErrorText(err)}`));
    }
    return { addedPackages, addedLinks };
  }

  public async getStartConflicts(): Promise<StartConflictEntry[]> {
    const hasFilesByExtractDir = new Map<string, boolean>();
    const conflicts: StartConflictEntry[] = [];
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }

      const hasPendingItems = pkg.itemIds.some((itemId) => {
        const item = this.session.items[itemId];
        if (!item) {
          return false;
        }
        return item.status === "queued" || item.status === "reconnect_wait";
      });
      if (!hasPendingItems) {
        continue;
      }

      const hasOwnCompletedOutput = pkg.itemIds.some((itemId) => {
        const item = this.session.items[itemId];
        return Boolean(item && item.status === "completed");
      });
      if (hasOwnCompletedOutput) {
        continue;
      }

      if (!this.isPackageSpecificExtractDir(pkg)) {
        continue;
      }

      const extractDirKey = pathKey(pkg.extractDir);
      const hasExtractedFiles = hasFilesByExtractDir.has(extractDirKey)
        ? Boolean(hasFilesByExtractDir.get(extractDirKey))
        : await this.directoryHasAnyFiles(pkg.extractDir);
      if (!hasFilesByExtractDir.has(extractDirKey)) {
        hasFilesByExtractDir.set(extractDirKey, hasExtractedFiles);
      }

      if (hasExtractedFiles) {
        conflicts.push({
          packageId: pkg.id,
          packageName: pkg.name,
          extractDir: pkg.extractDir
        });
      }
    }
    return conflicts;
  }

  public async resolveStartConflict(packageId: string, policy: DuplicatePolicy): Promise<StartConflictResolutionResult> {
    const pkg = this.session.packages[packageId];
    if (!pkg || pkg.cancelled) {
      return { skipped: false, overwritten: false };
    }

    if (policy === "skip") {
      let hadPendingItems = false;
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) {
          continue;
        }
        if (item.status === "queued" || item.status === "reconnect_wait") {
          hadPendingItems = true;
        }

        const active = this.activeTasks.get(itemId);
        if (active) {
          active.abortReason = "package_toggle";
          active.abortController.abort("package_toggle");
        }

        if (item.status === "queued" || item.status === "reconnect_wait") {
          item.status = "queued";
          item.speedBps = 0;
          item.lastError = "";
          item.fullStatus = "Wartet";
          item.updatedAt = nowMs();
        }

        this.runItemIds.delete(itemId);
        this.runOutcomes.delete(itemId);

        this.retryAfterByItem.delete(itemId);
        this.sourceAvailabilityRecheckAt.delete(itemId);
        this.sourcePageMissingByItem.delete(itemId);
        this.retryStateByItem.delete(itemId);
      }

      this.abortPackagePostProcessing(packageId, "skip");

      this.runPackageIds.delete(packageId);
      this.untrackActiveRunPackage(packageId);
      this.runCompletedPackages.delete(packageId);

      const items = pkg.itemIds
        .map((itemId) => this.session.items[itemId])
        .filter(Boolean) as DownloadItem[];
      const hasPendingNow = items.some((item) => item.status === "queued" || item.status === "reconnect_wait");
      if (hadPendingItems || hasPendingNow) {
        pkg.status = pkg.enabled ? "queued" : "paused";
      }
      pkg.updatedAt = nowMs();

      this.persistSoon();
      this.emitState(true);

      const pkgItemIds = [...pkg.itemIds];
      queueMicrotask(() => {
        for (const iid of pkgItemIds) {
          const it = this.session.items[iid];
          if (it && it.status === "queued" && it.fullStatus === "Paket gestoppt") {
            it.fullStatus = "Wartet";
            it.updatedAt = nowMs();
          }
        }
        this.emitState(true);
      });

      return { skipped: true, overwritten: false };
    }

    if (policy === "overwrite") {
      this.abortPackagePostProcessing(packageId, "overwrite");
      const canDeleteExtractDir = this.isPackageSpecificExtractDir(pkg) && !this.isExtractDirSharedWithOtherPackages(pkg.id, pkg.extractDir);
      if (canDeleteExtractDir) {
        try {
          await fs.promises.rm(pkg.extractDir, { recursive: true, force: true });
        } catch {
        }
      }
      try {
        await fs.promises.rm(pkg.outputDir, { recursive: true, force: true });
      } catch {
      }

      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) {
          continue;
        }
        const active = this.activeTasks.get(itemId);
        if (active) {
          active.abortReason = "reset";
          active.abortController.abort("reset");
        }
        this.releaseTargetPath(itemId);
        item.status = "queued";
        item.retries = 0;
        item.speedBps = 0;
        item.downloadedBytes = 0;
        item.totalBytes = null;
        item.progressPercent = 0;
        item.resumable = true;
        item.attempts = 0;
        delete item.archiveRecoveryRedownloads;
        item.lastError = "";
        item.fullStatus = "Wartet";
        item.provider = null;
        item.updatedAt = nowMs();
        await this.assignItemTargetPathAsync(item, path.join(pkg.outputDir, sanitizeFilename(item.fileName || filenameFromUrl(item.url))));
        this.runOutcomes.delete(itemId);
        this.dropItemContribution(itemId);
        this.retryAfterByItem.delete(itemId);
        this.retryStateByItem.delete(itemId);
        if (this.session.running) {
          this.runItemIds.add(itemId);
        }
      }
      this.runCompletedPackages.delete(packageId);
      if (this.session.running) {
        this.runPackageIds.add(packageId);
        this.trackActiveRunPackage(packageId);
      }
      pkg.status = "queued";
      pkg.updatedAt = nowMs();
      this.persistSoon();
      this.emitState(true);
      void this.ensureScheduler().catch((err) => logger.warn(`ensureScheduler Fehler (resolveStartConflict): ${compactErrorText(err)}`));
      return { skipped: false, overwritten: true };
    }

    return { skipped: false, overwritten: false };
  }

  private isPackageSpecificExtractDir(pkg: PackageEntry): boolean {
    const expectedName = sanitizeFilename(pkg.name).toLowerCase();
    if (!expectedName) {
      return false;
    }
    return path.basename(pkg.extractDir).toLowerCase() === expectedName;
  }

  private isExtractDirSharedWithOtherPackages(packageId: string, extractDir: string): boolean {
    const key = pathKey(extractDir);
    for (const otherId of this.session.packageOrder) {
      if (otherId === packageId) {
        continue;
      }
      const other = this.session.packages[otherId];
      if (!other || other.cancelled) {
        continue;
      }
      if (pathKey(other.extractDir) === key) {
        return true;
      }
    }
    return false;
  }

  private async resolveQueuedFilenames(unresolvedByLink: Map<string, string[]>): Promise<void> {
    try {
      let changed = false;
      const applyResolvedName = (link: string, fileName: string): void => {
        const itemIds = unresolvedByLink.get(link);
        if (!itemIds || itemIds.length === 0) {
          return;
        }
        if (!fileName || fileName.toLowerCase() === "download.bin") {
          return;
        }
        const normalized = sanitizeFilename(fileName);
        if (!normalized || normalized.toLowerCase() === "download.bin") {
          return;
        }

        let changedForLink = false;
        for (const itemId of itemIds) {
          const item = this.session.items[itemId];
          if (!item) {
            continue;
          }
          if (!looksLikeOpaqueFilename(item.fileName)) {
            continue;
          }
          if (item.status !== "queued" && item.status !== "reconnect_wait") {
            continue;
          }
          item.fileName = normalized;
          this.assignItemTargetPath(item, path.join(this.session.packages[item.packageId]?.outputDir || this.settings.outputDir, normalized));
          item.updatedAt = nowMs();
          this.markItemDirty(item.id, item.packageId);
          changed = true;
          changedForLink = true;
        }

        if (changedForLink) {
          this.persistSoon();
          this.emitState();
        }
      };

      await this.debridService.resolveFilenames(Array.from(unresolvedByLink.keys()), applyResolvedName);

      if (changed) {
        this.persistSoon();
        this.emitState();
      }
    } catch (error) {
      logger.warn(`Dateinamen-Resolve fehlgeschlagen: ${compactErrorText(error)}`);
    }
  }

  private async checkRapidgatorLinks(itemIds: string[]): Promise<void> {
    const itemsToCheck: Array<{ itemId: string; url: string }> = [];

    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item || item.status !== "queued") continue;
      item.onlineStatus = "checking";
      this.markItemDirty(item.id, item.packageId);
      itemsToCheck.push({ itemId, url: item.url });
    }
    if (itemsToCheck.length > 0) {
      this.emitState();
    }

    const checkedUrls = new Map<string, ReturnType<typeof checkRapidgatorOnline>>();
    let lastEmitAt = 0;

    await runWithLimitedConcurrency(itemsToCheck, 8, async ({ itemId, url }) => {
      const item = this.session.items[itemId];
      if (!item) return;

      let check = checkedUrls.get(url);
      if (!check) {
        check = checkRapidgatorOnline(url);
        checkedUrls.set(url, check);
      }

      try {
        const result = await check;
        this.applyRapidgatorCheckResult(item, result);
      } catch (err) {
        logger.warn(`checkRapidgatorOnline Fehler für ${url}: ${compactErrorText(err)}`);
        item.onlineStatus = undefined;
        this.markItemDirty(item.id, item.packageId);
      }
      this.persistSoon();
      const now = nowMs();
      if (now - lastEmitAt >= 120) {
        lastEmitAt = now;
        this.emitState();
      }
    });

    this.persistSoon();
    this.emitState();
  }

  private resolveExistingQueuedOpaqueFilenames(): void {
    const unresolvedByLink = new Map<string, string[]>();
    for (const item of Object.values(this.session.items)) {
      if (!looksLikeOpaqueFilename(item.fileName)) {
        continue;
      }
      if (item.status !== "queued" && item.status !== "reconnect_wait") {
        continue;
      }
      const pkg = this.session.packages[item.packageId];
      if (!pkg || pkg.cancelled) {
        continue;
      }
      const existing = unresolvedByLink.get(item.url) ?? [];
      existing.push(item.id);
      unresolvedByLink.set(item.url, existing);
    }

    if (unresolvedByLink.size > 0) {
      void this.resolveQueuedFilenames(unresolvedByLink).catch((err) => logger.warn(`resolveQueuedFilenames Fehler (resolveExisting): ${compactErrorText(err)}`));
    }
  }

  private applyRapidgatorCheckResult(item: DownloadItem, result: Awaited<ReturnType<typeof checkRapidgatorOnline>>): void {
    if (!result) {
      if (item.onlineStatus === "checking") {
        item.onlineStatus = undefined;
        this.markItemDirty(item.id, item.packageId);
      }
      return;
    }
    if (item.status !== "queued") {
      if (item.status === "failed" && item.onlineStatus === "offline") {
        return;
      }
      item.onlineCheckedAt = nowMs();
      item.onlineStatus = result.online ? "online" : "offline";
      item.updatedAt = nowMs();
      this.markItemDirty(item.id, item.packageId);
      return;
    }

    item.onlineCheckedAt = nowMs();
    if (!result.online) {
      item.status = "failed";
      item.fullStatus = "Offline";
      item.lastError = "Datei nicht gefunden auf Rapidgator";
      item.onlineStatus = "offline";
      item.updatedAt = nowMs();
      this.markItemDirty(item.id, item.packageId);
      if (this.runItemIds.has(item.id)) {
        this.recordRunOutcome(item.id, "failed");
      }
      const pkg = this.session.packages[item.packageId];
      if (pkg) this.refreshPackageStatus(pkg);
    } else {
      if (result.fileName && looksLikeOpaqueFilename(item.fileName)) {
        item.fileName = sanitizeFilename(result.fileName);
        this.assignItemTargetPath(item, path.join(this.session.packages[item.packageId]?.outputDir || this.settings.outputDir, item.fileName));
      }
      if (result.fileSizeBytes !== null && result.fileSizeBytes > 0) {
        item.totalBytes = result.fileSizeBytes;
      }
      item.onlineStatus = "online";
      item.updatedAt = nowMs();
      this.markItemDirty(item.id, item.packageId);
    }
  }

  private scheduleBackgroundAvailabilityCheck(delayMs: number): void {
    if (!this.backgroundAvailabilityChecksEnabled || !this.metadataChecksActive || this.backgroundAvailabilityTimer) {
      return;
    }
    this.backgroundAvailabilityTimer = setTimeout(() => {
      this.backgroundAvailabilityTimer = null;
      void this.runBackgroundAvailabilityPass()
        .catch((error) => logger.warn(`Hintergrund-Linkprüfung fehlgeschlagen: ${compactErrorText(error)}`))
        .finally(() => this.scheduleBackgroundAvailabilityCheck(BACKGROUND_AVAILABILITY_INTERVAL_MS));
    }, Math.max(0, delayMs));
    this.backgroundAvailabilityTimer.unref?.();
  }

  private stopBackgroundAvailabilityChecks(): void {
    if (this.backgroundAvailabilityTimer) {
      clearTimeout(this.backgroundAvailabilityTimer);
      this.backgroundAvailabilityTimer = null;
    }
    for (const [itemId, previousOnlineStatus] of this.backgroundAvailabilityItemIds) {
      const item = this.session.items[itemId];
      if (item?.onlineStatus === "checking") item.onlineStatus = previousOnlineStatus;
    }
    this.backgroundAvailabilityItemIds.clear();
    this.backgroundAvailabilityAbortController?.abort("shutdown");
  }

  private backgroundAvailabilityHoster(item: DownloadItem): BackgroundAvailabilityHoster | null {
    if (isRapidgatorSourceLink(item.url)) return "rapidgator";
    if (isDdownloadLink(item.url)) return "ddownload";
    if (isOneFichierLink(item.url)) return "onefichier";
    return null;
  }

  private isBackgroundAvailabilityPending(item: DownloadItem): boolean {
    const pkg = this.session.packages[item.packageId];
    return Boolean(pkg
      && !pkg.cancelled
      && pkg.enabled
      && (item.status === "queued" || item.status === "reconnect_wait")
      && !this.activeTasks.has(item.id)
      && this.backgroundAvailabilityHoster(item));
  }

  private collectBackgroundAvailabilityCandidates(checkedAt: number): DownloadItem[] {
    const staleBefore = checkedAt - BACKGROUND_AVAILABILITY_STALE_MS;
    const candidates: DownloadItem[] = [];
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) continue;
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item || (item.onlineStatus !== "online" && item.onlineStatus !== undefined) || !this.isBackgroundAvailabilityPending(item)) continue;
        if (Number(item.onlineCheckedAt || 0) > staleBefore) continue;
        candidates.push(item);
      }
    }
    return candidates
      .sort((left, right) => {
        const leftUnchecked = left.onlineStatus === undefined ? 0 : 1;
        const rightUnchecked = right.onlineStatus === undefined ? 0 : 1;
        if (leftUnchecked !== rightUnchecked) return leftUnchecked - rightUnchecked;
        return Number(left.onlineCheckedAt || 0) - Number(right.onlineCheckedAt || 0);
      })
      .slice(0, BACKGROUND_AVAILABILITY_BATCH_SIZE);
  }

  private async checkBackgroundAvailability(
    item: DownloadItem,
    hoster: BackgroundAvailabilityHoster,
    signal: AbortSignal
  ): Promise<BackgroundAvailabilityResult | null> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(BACKGROUND_AVAILABILITY_TIMEOUT_MS)]);
    if (hoster === "rapidgator") {
      const result = await checkRapidgatorOnline(item.url, requestSignal);
      return result ? { hoster, value: result } : null;
    }
    if (hoster === "ddownload") {
      const result = await checkDdownloadOnline(item.url, requestSignal);
      return result ? { hoster, value: result } : null;
    }
    const results = await checkOneFichierLinks([item.url], requestSignal);
    const result = results.get(item.url);
    return result ? { hoster, value: result } : null;
  }

  private applyBackgroundAvailabilityResult(
    itemId: string,
    result: BackgroundAvailabilityResult | null,
    previousOnlineStatus: DownloadItem["onlineStatus"]
  ): void {
    const item = this.session.items[itemId];
    if (!item) return;
    if (!this.isBackgroundAvailabilityPending(item)) {
      if (item.onlineStatus === "checking") {
        item.onlineStatus = previousOnlineStatus;
        this.markItemDirty(item.id, item.packageId);
      }
      return;
    }
    if (!result) {
      item.onlineCheckedAt = previousOnlineStatus === undefined
        ? nowMs() - BACKGROUND_AVAILABILITY_STALE_MS + 60_000
        : nowMs();
      if (item.onlineStatus === "checking") {
        item.onlineStatus = previousOnlineStatus;
        this.markItemDirty(item.id, item.packageId);
      }
      return;
    }
    if (result.value.online) {
      if (result.hoster === "rapidgator") {
        this.applyRapidgatorCheckResult(item, result.value);
      } else if (result.hoster === "ddownload") {
        this.applyDdownloadCheckResult(item, result.value);
      } else {
        this.applyOneFichierCheckResult(item, result.value);
      }
      return;
    }
    const pkg = this.session.packages[item.packageId];
    if (!pkg) return;
    const hosterLabel = result.hoster === "rapidgator" ? "Rapidgator" : result.hoster === "ddownload" ? "DDownload" : "1Fichier";
    this.markItemOfflineAndSkipRelated(pkg, item, `Datei nicht gefunden auf ${hosterLabel}`, "hoster", "background");
  }

  private async runBackgroundAvailabilityPass(): Promise<void> {
    if (!this.metadataChecksActive || this.backgroundAvailabilityAbortController) {
      return;
    }
    const candidates = this.collectBackgroundAvailabilityCandidates(nowMs());
    if (candidates.length === 0) return;

    const controller = new AbortController();
    this.backgroundAvailabilityAbortController = controller;
    const pendingByUrl = new Map<string, Promise<BackgroundAvailabilityResult | null>>();
    const previousOnlineStatusById = new Map<string, DownloadItem["onlineStatus"]>();
    for (const item of candidates) {
      previousOnlineStatusById.set(item.id, item.onlineStatus);
      this.backgroundAvailabilityItemIds.set(item.id, item.onlineStatus);
      item.onlineStatus = "checking";
      this.markItemDirty(item.id, item.packageId);
    }
    this.emitState();

    try {
      await runWithLimitedConcurrency(candidates, BACKGROUND_AVAILABILITY_CONCURRENCY, async (candidate) => {
        const item = this.session.items[candidate.id];
        if (!item || !this.isBackgroundAvailabilityPending(item) || controller.signal.aborted) return;
        const hoster = this.backgroundAvailabilityHoster(item);
        if (!hoster) return;
        const key = `${hoster}:${item.url}`;
        let pending = pendingByUrl.get(key);
        if (!pending) {
          pending = this.checkBackgroundAvailability(item, hoster, controller.signal);
          pendingByUrl.set(key, pending);
        }
        let result: BackgroundAvailabilityResult | null = null;
        try {
          result = await pending;
        } catch (error) {
          if (!controller.signal.aborted) {
            logger.warn(`Gedrosselte Link-Nachprüfung fehlgeschlagen: item=${item.fileName || item.id}, error=${compactErrorText(error)}`);
          }
        }
        if (!this.metadataChecksActive || controller.signal.aborted) return;
        this.applyBackgroundAvailabilityResult(candidate.id, result, previousOnlineStatusById.get(candidate.id));
        this.persistSoon();
        this.emitState();
      });
    } finally {
      if (this.backgroundAvailabilityAbortController === controller) {
        this.backgroundAvailabilityAbortController = null;
      }
      for (const candidate of candidates) {
        const item = this.session.items[candidate.id];
        if (item?.onlineStatus === "checking") {
          item.onlineStatus = previousOnlineStatusById.get(candidate.id);
          this.markItemDirty(item.id, item.packageId);
        }
        this.backgroundAvailabilityItemIds.delete(candidate.id);
      }
      this.persistSoon();
      this.emitState();
    }
  }

  private async confirmSourceOfflineAfterFailure(
    item: DownloadItem,
    errorText: string,
    signal: AbortSignal
  ): Promise<"provider" | "hoster" | null> {
    if (isPermanentLinkError(errorText)) {
      return "provider";
    }
    if (isProviderPoolCooldownError(errorText) || parseRealDebridFileCooldownRetry(errorText)) {
      return null;
    }
    if (item.onlineStatus === "offline") {
      return "hoster";
    }
    if (item.status !== "validating" || item.onlineStatus === "checking") {
      return null;
    }
    const supported = isRapidgatorSourceLink(item.url) || isDdownloadLink(item.url) || isOneFichierLink(item.url);
    if (!supported) {
      return null;
    }
    const checkedAt = nowMs();
    const previousCheckAt = this.sourceAvailabilityRecheckAt.get(item.id) || 0;
    if (checkedAt - previousCheckAt < 30_000) {
      return null;
    }
    this.sourceAvailabilityRecheckAt.set(item.id, checkedAt);

    try {
      const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      if (isRapidgatorSourceLink(item.url)) {
        let pageMissing = false;
        const result = await checkRapidgatorOnline(item.url, checkSignal, () => { pageMissing = true; });
        if (result) {
          item.onlineCheckedAt = checkedAt;
          this.sourcePageMissingByItem.delete(item.id);
          return result.online ? null : "hoster";
        }
        return pageMissing && isRealDebridUnavailableFileError(errorText) && this.confirmMissingSourcePage(item.id, checkedAt)
          ? "hoster"
          : null;
      }
      if (isDdownloadLink(item.url)) {
        const result = await checkDdownloadOnline(item.url, checkSignal);
        if (result) {
          if (result.online) {
            this.applyDdownloadCheckResult(item, result);
            return null;
          }
          item.onlineCheckedAt = checkedAt;
          return "hoster";
        }
        return null;
      }
      const results = await checkOneFichierLinks([item.url], checkSignal);
      const result = results.get(item.url);
      if (result) {
        if (result.online) {
          this.applyOneFichierCheckResult(item, result);
          return null;
        }
        item.onlineCheckedAt = checkedAt;
        return "hoster";
      }
      return null;
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      logger.warn(`Quelllink-Nachprüfung fehlgeschlagen: item=${item.fileName || item.id}, error=${compactErrorText(error)}`);
      return null;
    }
  }

  private confirmMissingSourcePage(itemId: string, now: number): boolean {
    const entry = this.sourcePageMissingByItem.get(itemId) || { firstAt: now, confirmations: 0 };
    entry.confirmations += 1;
    this.sourcePageMissingByItem.set(itemId, entry);
    return entry.confirmations >= SOURCE_PAGE_MISSING_MIN_CONFIRMATIONS
      && now - entry.firstAt >= SOURCE_PAGE_MISSING_MIN_DURATION_MS;
  }

  private markItemOfflineAndSkipRelated(
    pkg: PackageEntry,
    item: DownloadItem,
    errorText: string,
    confirmedBy: "provider" | "hoster",
    detectedDuring: "download" | "background" = "download"
  ): void {
    const cleanError = errorText
      .replace(/^Error:\s*/i, "")
      .replace(/^source_link_offline:(?:provider|hoster):/i, "")
      .trim();
    item.status = "failed";
    item.onlineStatus = "offline";
    item.onlineCheckedAt = nowMs();
    item.lastError = cleanError || "Quelllink ist nicht mehr verfügbar";
    item.fullStatus = "Offline";
    item.speedBps = 0;
    item.updatedAt = nowMs();
    this.retryAfterByItem.delete(item.id);
    this.retryStateByItem.delete(item.id);
    this.sourceAvailabilityRecheckAt.delete(item.id);
    this.sourcePageMissingByItem.delete(item.id);
    if (this.runItemIds.has(item.id)) this.recordRunOutcome(item.id, "failed");

    const packageItems = pkg.itemIds
      .map((itemId) => this.session.items[itemId])
      .filter(Boolean) as DownloadItem[];
    const scopeItems = this.settings.offlineSkipScope === "package"
      ? packageItems
      : resolveOfflineArchiveItemsFromList(item.fileName, packageItems);
    const skippedItems: DownloadItem[] = [];
    for (const related of scopeItems) {
      if (related.id === item.id || isFinishedStatus(related.status)) {
        continue;
      }
      const relatedActive = this.activeTasks.get(related.id);
      if (relatedActive) {
        relatedActive.abortReason = "offline_skip";
        relatedActive.abortController.abort("offline_skip");
      }
      related.status = "cancelled";
      related.fullStatus = this.settings.offlineSkipScope === "package"
        ? "Übersprungen (Paket enthält Offline-Link)"
        : "Übersprungen (Archivteil offline)";
      related.lastError = `Übersprungen, weil ${item.fileName} offline ist`;
      related.speedBps = 0;
      related.updatedAt = nowMs();
      this.retryAfterByItem.delete(related.id);
      this.retryStateByItem.delete(related.id);
      this.sourceAvailabilityRecheckAt.delete(related.id);
      this.sourcePageMissingByItem.delete(related.id);
      if (!relatedActive) {
        this.releaseTargetPath(related.id);
      }
      if (this.runItemIds.has(related.id)) this.recordRunOutcome(related.id, "cancelled");
      skippedItems.push(related);
    }

    this.logPackageForItem(item, "WARN", detectedDuring === "background"
      ? "Quelllink bei Hintergrundprüfung offline geworden"
      : "Quelllink während des Downloads offline geworden", {
      confirmedBy,
      detectedDuring,
      offlineSkipScope: this.settings.offlineSkipScope,
      skippedItems: skippedItems.length,
      skippedNames: skippedItems.map((entry) => entry.fileName).join(" | ")
    });
    this.refreshPackageStatus(pkg);
  }

  private async checkDdownloadItems(itemIds: string[]): Promise<void> {
    const itemsToCheck: Array<{ itemId: string; url: string }> = [];
    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item || !isDdownloadLink(item.url)) continue;
      if (item.status !== "queued" && item.status !== "reconnect_wait" && item.status !== "completed" && item.status !== "failed") continue;
      item.onlineStatus = "checking";
      this.markItemDirty(item.id, item.packageId);
      itemsToCheck.push({ itemId, url: item.url });
    }
    if (itemsToCheck.length === 0) return;
    this.emitState();
    const checkedUrls = new Map<string, Promise<DdownloadCheckResult | null>>();
    let lastEmitAt = 0;
    await runWithLimitedConcurrency(itemsToCheck, 8, async ({ itemId, url }) => {
      let pending = checkedUrls.get(url);
      if (!pending) {
        pending = checkDdownloadOnline(url);
        checkedUrls.set(url, pending);
      }
      let result: DdownloadCheckResult | null = null;
      try {
        result = await pending;
      } catch (error) {
        logger.warn(`DDownload-Linkprüfung fehlgeschlagen: ${compactErrorText(error)}`);
      }
      if (!this.metadataChecksActive) return;
      const item = this.session.items[itemId];
      if (item) {
        this.applyDdownloadCheckResult(item, result, false);
        if (item.status === "completed") {
          await this.finalizeResolvedMetadataTargetPathAsync(item);
        }
      }
      this.persistSoon();
      const now = nowMs();
      if (now - lastEmitAt >= 120) {
        lastEmitAt = now;
        this.emitState();
      }
    });
    this.persistSoon();
    this.emitState();
  }

  private applyDdownloadCheckResult(item: DownloadItem, result: DdownloadCheckResult | null, finalizeTarget = true): void {
    if (!result) {
      if (item.onlineStatus === "checking") {
        item.onlineStatus = undefined;
        this.markItemDirty(item.id, item.packageId);
      }
      return;
    }
    if (item.status === "failed" && item.onlineStatus === "offline") {
      return;
    }
    item.onlineCheckedAt = nowMs();
    if (!result.online) {
      item.onlineStatus = "offline";
      item.updatedAt = nowMs();
      this.markItemDirty(item.id, item.packageId);
      if (item.status === "queued" || item.status === "reconnect_wait" || item.status === "failed") {
        item.status = "failed";
        item.fullStatus = "Offline";
        item.lastError = "Datei nicht gefunden auf DDownload";
        if (this.runItemIds.has(item.id)) this.recordRunOutcome(item.id, "failed");
        const pkg = this.session.packages[item.packageId];
        if (pkg) this.refreshPackageStatus(pkg);
      }
      return;
    }
    const unresolvedFileName = looksLikeOpaqueFilename(item.fileName)
      || (!filenameFromDdownloadUrlPath(item.url) && item.fileName === filenameFromUrl(item.url));
    if (result.fileName && unresolvedFileName) this.applyResolvedMetadataName(item, result.fileName);
    if (result.fileSizeBytes !== null && result.fileSizeBytes > 0 && (!item.totalBytes || item.totalBytes <= 0)) item.totalBytes = result.fileSizeBytes;
    item.onlineStatus = "online";
    item.updatedAt = nowMs();
    this.markItemDirty(item.id, item.packageId);
    if (finalizeTarget && item.status === "completed") {
      void this.finalizeResolvedMetadataTargetPathAsync(item);
    }
  }

  private async checkOneFichierItems(itemIds: string[]): Promise<void> {
    const itemIdsByUrl = new Map<string, string[]>();
    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item || !isOneFichierLink(item.url)) continue;
      if (item.status !== "queued" && item.status !== "reconnect_wait" && item.status !== "completed") continue;
      item.onlineStatus = "checking";
      this.markItemDirty(item.id, item.packageId);
      const existing = itemIdsByUrl.get(item.url) ?? [];
      existing.push(itemId);
      itemIdsByUrl.set(item.url, existing);
    }
    if (itemIdsByUrl.size === 0) return;

    this.emitState();
    let results: Map<string, OneFichierCheckResult>;
    try {
      results = await checkOneFichierLinks(Array.from(itemIdsByUrl.keys()));
    } catch (error) {
      logger.warn(`1Fichier-Linkprüfung fehlgeschlagen: ${compactErrorText(error)}`);
      results = new Map();
    }
    if (!this.metadataChecksActive) return;

    for (const [url, ids] of itemIdsByUrl) {
      const result = results.get(url) ?? null;
      for (const itemId of ids) {
        const item = this.session.items[itemId];
        if (item) {
          this.applyOneFichierCheckResult(item, result, false);
          if (item.status === "completed") {
            await this.finalizeResolvedMetadataTargetPathAsync(item);
          }
        }
      }
    }
    this.persistSoon();
    this.emitState();
  }

  private applyOneFichierCheckResult(item: DownloadItem, result: OneFichierCheckResult | null, finalizeTarget = true): void {
    if (!result) {
      if (item.onlineStatus === "checking") {
        item.onlineStatus = undefined;
        this.markItemDirty(item.id, item.packageId);
      }
      return;
    }
    if (item.status === "failed" && item.onlineStatus === "offline") {
      return;
    }
    item.onlineCheckedAt = nowMs();
    if (!result.online) {
      item.onlineStatus = "offline";
      item.updatedAt = nowMs();
      this.markItemDirty(item.id, item.packageId);
      if (item.status === "queued" || item.status === "reconnect_wait") {
        item.status = "failed";
        item.fullStatus = "Offline";
        item.lastError = "Datei nicht gefunden auf 1Fichier";
        if (this.runItemIds.has(item.id)) this.recordRunOutcome(item.id, "failed");
        const pkg = this.session.packages[item.packageId];
        if (pkg) this.refreshPackageStatus(pkg);
      }
      return;
    }
    if (result.fileName && looksLikeOpaqueFilename(item.fileName)) this.applyResolvedMetadataName(item, result.fileName);
    if (result.fileSizeBytes !== null && result.fileSizeBytes > 0 && (!item.totalBytes || item.totalBytes <= 0)) item.totalBytes = result.fileSizeBytes;
    item.onlineStatus = "online";
    item.updatedAt = nowMs();
    this.markItemDirty(item.id, item.packageId);
    if (finalizeTarget && item.status === "completed") {
      void this.finalizeResolvedMetadataTargetPathAsync(item);
    }
  }

  private pendingMetadataRenames = new Set<string>();

  private applyResolvedMetadataName(item: DownloadItem, resolvedFileName: string): void {
    const normalized = sanitizeFilename(resolvedFileName);
    if (!normalized || looksLikeOpaqueFilename(normalized)) return;
    item.fileName = normalized;
    const targetPath = String(item.targetPath || "").trim();
    const hasExistingData = item.downloadedBytes > 0 || Boolean(targetPath);
    const active = this.activeTasks.has(item.id)
      || item.status === "validating"
      || item.status === "downloading"
      || item.status === "integrity_check";
    if (!hasExistingData && !active) {
      this.assignItemTargetPath(item, path.join(this.session.packages[item.packageId]?.outputDir || this.settings.outputDir, normalized));
    }
  }

  private async finalizeResolvedMetadataTargetPathAsync(item: DownloadItem): Promise<void> {
    if (this.pendingMetadataRenames.has(item.id)) return;
    this.pendingMetadataRenames.add(item.id);
    try {
      const pkg = this.session.packages[item.packageId];
      if (!pkg) return;
      if (await this.recoverPendingMetadataRenameAsync(item, pkg)) return;
      const currentPath = String(item.targetPath || "").trim();
      const fileName = sanitizeFilename(item.fileName || "");
      if (!currentPath || !fileName || looksLikeOpaqueFilename(fileName)) return;
      const preferredPath = path.join(pkg.outputDir, fileName);
      if (pathKey(currentPath) === pathKey(preferredPath)) return;
      const currentExists = await fs.promises.access(currentPath).then(() => true, () => false);
      if (!currentExists || this.session.items[item.id] !== item) return;
      const nextPath = await this.claimTargetPathAsync(item.id, preferredPath);
      item.metadataRenameTargetPath = nextPath;
      try {
        if (!this.blockAllPersistence && !this.guardBlocksSessionSave()) {
          await saveSessionAsync(this.storagePaths, this.session, { durable: true });
        }
      } catch (error) {
        delete item.metadataRenameTargetPath;
        this.releaseTargetPath(item.id);
        item.targetPath = await this.claimTargetPathAsync(item.id, currentPath, true);
        logger.warn(`Metadaten-Umbenennung nicht vorgemerkt ${currentPath}: ${compactErrorText(error)}`);
        return;
      }
      try {
        await fs.promises.rename(currentPath, nextPath);
      } catch (error) {
        this.releaseTargetPath(item.id);
        item.targetPath = await this.claimTargetPathAsync(item.id, currentPath, true);
        delete item.metadataRenameTargetPath;
        if (!this.blockAllPersistence && !this.guardBlocksSessionSave()) {
          await saveSessionAsync(this.storagePaths, this.session, { durable: true }).catch(() => {});
        }
        logger.warn(`Metadaten-Umbenennung fehlgeschlagen ${currentPath}: ${compactErrorText(error)}`);
        return;
      }
      item.targetPath = nextPath;
      delete item.metadataRenameTargetPath;
      this.markItemDirty(item.id, item.packageId);
      try {
        if (!this.blockAllPersistence && !this.guardBlocksSessionSave()) {
          await saveSessionAsync(this.storagePaths, this.session, { durable: true });
        }
      } catch (error) {
        item.metadataRenameTargetPath = nextPath;
        logger.warn(`Metadaten-Umbenennung gespeichert, Session-Abschluss fehlgeschlagen ${nextPath}: ${compactErrorText(error)}`);
      }
    } finally {
      this.pendingMetadataRenames.delete(item.id);
    }
  }

  private async recoverPendingMetadataRenameAsync(item: DownloadItem, pkg: PackageEntry): Promise<boolean> {
    const pendingPath = String(item.metadataRenameTargetPath || "").trim();
    if (!pendingPath || !isPathInsideDir(pendingPath, pkg.outputDir)) return false;
    const currentPath = String(item.targetPath || "").trim();
    const pendingOwner = this.reservedTargetPaths.get(pathKey(pendingPath));
    if (pendingOwner && pendingOwner !== item.id) return false;
    try {
      const [currentExists, pendingExists] = await Promise.all([
        currentPath ? fs.promises.access(currentPath).then(() => true, () => false) : Promise.resolve(false),
        fs.promises.access(pendingPath).then(() => true, () => false)
      ]);
      if (this.session.items[item.id] !== item) return false;
      if (currentExists && pendingExists && pathKey(currentPath) !== pathKey(pendingPath)) {
        delete item.metadataRenameTargetPath;
        if (!this.blockAllPersistence && !this.guardBlocksSessionSave()) {
          await saveSessionAsync(this.storagePaths, this.session, { durable: true });
        }
        return false;
      }
      if (!pendingExists) {
        if (!currentExists) return false;
        this.releaseTargetPath(item.id);
        const claimedPath = await this.claimTargetPathAsync(item.id, pendingPath);
        if (pathKey(claimedPath) !== pathKey(pendingPath)) return false;
        await fs.promises.rename(currentPath, pendingPath);
      } else {
        this.releaseTargetPath(item.id);
        const claimedPath = await this.claimTargetPathAsync(item.id, pendingPath, true);
        if (pathKey(claimedPath) !== pathKey(pendingPath)) return false;
      }
      item.targetPath = pendingPath;
      delete item.metadataRenameTargetPath;
      this.markItemDirty(item.id, item.packageId);
      if (!this.blockAllPersistence && !this.guardBlocksSessionSave()) {
        await saveSessionAsync(this.storagePaths, this.session, { durable: true });
      }
      return true;
    } catch (error) {
      logger.warn(`Metadaten-Umbenennung konnte nicht rekonstruiert werden ${pendingPath}: ${compactErrorText(error)}`);
      return false;
    }
  }

  private finalizeResolvedMetadataTargetPath(item: DownloadItem): void {
    const pkg = this.session.packages[item.packageId];
    if (pkg && this.recoverPendingMetadataRename(item, pkg)) return;
    const currentPath = String(item.targetPath || "").trim();
    const fileName = sanitizeFilename(item.fileName || "");
    if (!pkg || !currentPath || !fileName || looksLikeOpaqueFilename(fileName)) return;
    const preferredPath = path.join(pkg.outputDir, fileName);
    if (pathKey(currentPath) === pathKey(preferredPath)) return;
    if (!fs.existsSync(currentPath)) return;
    const nextPath = this.claimTargetPath(item.id, preferredPath);
    item.metadataRenameTargetPath = nextPath;
    try {
      saveSession(this.storagePaths, this.session);
    } catch (error) {
      delete item.metadataRenameTargetPath;
      this.releaseTargetPath(item.id);
      item.targetPath = this.claimTargetPath(item.id, currentPath, true);
      logger.warn(`Metadaten-Umbenennung nicht vorgemerkt ${currentPath}: ${compactErrorText(error)}`);
      return;
    }
    try {
      fs.renameSync(currentPath, nextPath);
    } catch (error) {
      this.releaseTargetPath(item.id);
      item.targetPath = this.claimTargetPath(item.id, currentPath, true);
      delete item.metadataRenameTargetPath;
      try { saveSession(this.storagePaths, this.session); } catch { }
      logger.warn(`Metadaten-Umbenennung fehlgeschlagen ${currentPath}: ${compactErrorText(error)}`);
      return;
    }
    item.targetPath = nextPath;
    delete item.metadataRenameTargetPath;
    try {
      saveSession(this.storagePaths, this.session);
    } catch (error) {
      item.metadataRenameTargetPath = nextPath;
      logger.warn(`Metadaten-Umbenennung gespeichert, Session-Abschluss fehlgeschlagen ${nextPath}: ${compactErrorText(error)}`);
    }
  }

  private recoverPendingMetadataRename(item: DownloadItem, pkg: PackageEntry): boolean {
    const pendingPath = String(item.metadataRenameTargetPath || "").trim();
    if (!pendingPath || !isPathInsideDir(pendingPath, pkg.outputDir)) return false;
    const currentPath = String(item.targetPath || "").trim();
    const pendingOwner = this.reservedTargetPaths.get(pathKey(pendingPath));
    if (pendingOwner && pendingOwner !== item.id) return false;
    try {
      const currentExists = Boolean(currentPath && fs.existsSync(currentPath));
      const pendingExists = fs.existsSync(pendingPath);
      if (currentExists && pendingExists && pathKey(currentPath) !== pathKey(pendingPath)) {
        delete item.metadataRenameTargetPath;
        saveSession(this.storagePaths, this.session);
        return false;
      }
      if (!pendingExists) {
        if (!currentExists) return false;
        this.releaseTargetPath(item.id);
        const claimedPath = this.claimTargetPath(item.id, pendingPath);
        if (pathKey(claimedPath) !== pathKey(pendingPath)) return false;
        fs.renameSync(currentPath, pendingPath);
      } else {
        this.releaseTargetPath(item.id);
        const claimedPath = this.claimTargetPath(item.id, pendingPath, true);
        if (pathKey(claimedPath) !== pathKey(pendingPath)) return false;
      }
      item.targetPath = pendingPath;
      delete item.metadataRenameTargetPath;
      saveSession(this.storagePaths, this.session);
      return true;
    } catch (error) {
      logger.warn(`Metadaten-Umbenennung konnte nicht rekonstruiert werden ${pendingPath}: ${compactErrorText(error)}`);
      return false;
    }
  }

  private finalizeExistingResolvedMetadataTargets(): void {
    for (const item of Object.values(this.session.items)) {
      if (item.status !== "completed") continue;
      if (!isOneFichierLink(item.url) && !isDdownloadLink(item.url)) continue;
      this.finalizeResolvedMetadataTargetPath(item);
    }
  }

  private checkExistingRapidgatorLinks(): void {
    const uncheckedIds: string[] = [];
    for (const item of Object.values(this.session.items)) {
      if (item.status !== "queued") continue;
      if (item.onlineStatus === "offline") continue;
      if (item.onlineStatus === "online" && item.totalBytes !== null && item.totalBytes > 0) continue;
      try {
        const host = new URL(item.url).hostname.toLowerCase();
        if (host !== "rapidgator.net" && !host.endsWith(".rapidgator.net") && host !== "rg.to" && !host.endsWith(".rg.to")) continue;
      } catch { continue; }
      uncheckedIds.push(item.id);
    }
    if (uncheckedIds.length > 0) {
      void this.checkRapidgatorLinks(uncheckedIds).catch((err) => logger.warn(`checkRapidgatorLinks Fehler (startup): ${compactErrorText(err)}`));
    }
  }

  private async collectExtractedArchiveSetTargets(pkg: PackageEntry, dirFilesCache: Map<string, string[]>): Promise<Set<string>> {
    const targets = new Set<string>();
    const items = pkg.itemIds
      .map((itemId) => this.session.items[itemId])
      .filter(Boolean) as DownloadItem[];
    const itemPath = (item: DownloadItem): string => String(item.targetPath || "").trim()
      || (item.fileName ? path.join(pkg.outputDir, sanitizeFilename(item.fileName)) : "");
    const isExtracted = (item: DownloadItem): boolean => item.status === "completed" && isExtractedLabel(item.fullStatus || "");
    const pendingNames = new Set(items
      .filter((item) => !isExtracted(item))
      .map((item) => path.basename(itemPath(item)).toLowerCase())
      .filter(Boolean));
    for (const item of items) {
      if (!isExtracted(item)) {
        continue;
      }
      const targetPath = itemPath(item);
      if (!targetPath || !isArchiveLikePath(targetPath)) {
        continue;
      }
      const dir = path.dirname(targetPath);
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
      const setTargets = collectArchiveCleanupTargets(targetPath, filesInDir);
      if (setTargets.some((target) => pendingNames.has(path.basename(target).toLowerCase()))) {
        continue;
      }
      for (const target of setTargets) {
        targets.add(target);
      }
    }
    return targets;
  }

  private async cleanupStaleWorkingFiles(startedAt: number): Promise<void> {
    const packages = Object.values(this.session.packages);
    const knownPackageIds = new Set(Object.keys(this.session.packages));
    const knownOutputDirs = new Set(packages.map((pkg) => pkg.outputDir ? pathKey(pkg.outputDir) : "").filter(Boolean));
    const outputRootKey = this.settings.outputDir ? pathKey(path.resolve(this.settings.outputDir)) : "";
    const libraryRootKey = this.settings.mkvLibraryDir ? pathKey(path.resolve(this.settings.mkvLibraryDir)) : "";
    const homeDirKey = pathKey(path.resolve(os.homedir()));
    const desktopDirKey = pathKey(path.resolve(path.join(os.homedir(), "Desktop")));
    const isUnsafeExtractScanRoot = (dirPath: string): boolean => {
      const resolved = path.resolve(dirPath);
      const key = pathKey(resolved);
      if (
        (outputRootKey && key === outputRootKey)
        || (libraryRootKey && key === libraryRootKey)
        || key === homeDirKey
        || key === desktopDirKey
        || path.parse(resolved).root === resolved
      ) {
        return true;
      }
      for (const root of [this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]) {
        const trimmed = String(root || "").trim();
        if (!trimmed) continue;
        const resolvedRoot = path.resolve(trimmed);
        if (pathKey(resolvedRoot) !== key && isPathInsideDir(resolvedRoot, resolved)) {
          return true;
        }
      }
      return false;
    };
    const isProtectedOrKnownDir = (dirPath: string): boolean => {
      if (this.isProtectedWorkspaceRoot(dirPath)) {
        return true;
      }
      const targetKey = pathKey(path.resolve(dirPath));
      for (const root of [this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]) {
        const trimmed = String(root || "").trim();
        if (!trimmed) continue;
        const resolvedRoot = path.resolve(trimmed);
        if (pathKey(resolvedRoot) === targetKey || isPathInsideDir(resolvedRoot, dirPath)) {
          return true;
        }
      }
      for (const pkg of Object.values(this.session.packages)) {
        for (const pkgDir of [pkg.outputDir, pkg.extractDir]) {
          if (!pkgDir) continue;
          const resolvedPkgDir = path.resolve(pkgDir);
          if (
            pathKey(resolvedPkgDir) === targetKey
            || isPathInsideDir(resolvedPkgDir, dirPath)
            || isPathInsideDir(dirPath, resolvedPkgDir)
          ) {
            return true;
          }
        }
      }
      return false;
    };
    const extractRoots = new Set<string>();
    if (this.settings.extractDir) {
      const resolvedExtractRoot = path.resolve(this.settings.extractDir);
      if (!isUnsafeExtractScanRoot(resolvedExtractRoot)) {
        extractRoots.add(resolvedExtractRoot);
      }
    }
    for (const pkg of packages) {
      if (!pkg.extractDir || this.isProtectedWorkspaceRoot(pkg.extractDir)) {
        continue;
      }
      const parentDir = path.resolve(path.dirname(pkg.extractDir));
      if (!isUnsafeExtractScanRoot(parentDir)) {
        extractRoots.add(parentDir);
      }
    }
    let stagingRemoved = 0;
    let remuxTempsRemoved = 0;
    let recoveryDirsRemoved = 0;
    let foldersRemoved = 0;
    const removeStaleRemuxTemps = async (dirPath: string, depth: number): Promise<void> => {
      if (depth > 6) return;
      let children: fs.Dirent[];
      try {
        children = await fs.promises.readdir(toWindowsLongPathIfNeeded(dirPath), { withFileTypes: true });
      } catch {
        return;
      }
      for (const child of children) {
        const full = path.join(dirPath, child.name);
        if (child.isDirectory()) {
          if (isExtractionStagingDirectoryName(child.name)) continue;
          await removeStaleRemuxTemps(full, depth + 1);
          continue;
        }
        if (!child.isFile() || !STALE_REMUX_TEMP_RE.test(child.name)) continue;
        try {
          const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(full));
          if (stat.mtimeMs >= startedAt) continue;
          await rmWithRetry(full, { force: true });
          remuxTempsRemoved += 1;
        } catch {
        }
      }
    };
    for (const extractRoot of extractRoots) {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(extractRoot), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const entryPath = path.join(extractRoot, entry.name);
        if (entry.isDirectory() && isExtractionStagingDirectoryName(entry.name)) {
          try {
            const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(entryPath));
            const createdAt = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
            if (createdAt >= startedAt) {
              continue;
            }
            await rmWithRetry(entryPath, { recursive: true, force: true });
            stagingRemoved += 1;
          } catch {
          }
          continue;
        }
        if (entry.isDirectory()) {
          await removeStaleRemuxTemps(entryPath, 1);
          if (!isProtectedOrKnownDir(entryPath) && !await this.directoryHasAnyFiles(entryPath)) {
            const removed = await this.removeEmptyDirectoryTree(entryPath, {
              shouldAbort: () => this.healthShuttingDown || isProtectedOrKnownDir(entryPath)
            });
            if (removed > 0) {
              foldersRemoved += 1;
            }
          }
        } else if (entry.isFile() && STALE_REMUX_TEMP_RE.test(entry.name)) {
          try {
            const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(entryPath));
            if (stat.mtimeMs < startedAt) {
              await rmWithRetry(entryPath, { force: true });
              remuxTempsRemoved += 1;
            }
          } catch {
          }
        }
      }
    }
    try {
      const tmpRoot = os.tmpdir();
      const tmpEntries = await fs.promises.readdir(tmpRoot, { withFileTypes: true });
      for (const tmpEntry of tmpEntries) {
        if (!tmpEntry.isDirectory() || !tmpEntry.name.startsWith("mdd-rar-recovery-")) continue;
        const recoveryDir = path.join(tmpRoot, tmpEntry.name);
        try {
          const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(recoveryDir));
          if (stat.mtimeMs >= startedAt) continue;
          await rmWithRetry(recoveryDir, { recursive: true, force: true });
          recoveryDirsRemoved += 1;
        } catch {
        }
      }
    } catch {
    }
    let markersRemoved = 0;
    let proxyPartsRemoved = 0;
    const staleProxyPartRe = /\.proxy-(\d+)-[a-f0-9-]+\.part$/i;
    const protectedOutputFolders = new Set(
      [this.settings.extractDir, this.settings.mkvLibraryDir]
        .map((dir) => String(dir || "").trim())
        .filter(Boolean)
        .map((dir) => pathKey(path.resolve(dir)))
    );
    const outputRoot = this.settings.outputDir ? path.resolve(this.settings.outputDir) : "";
    let outputEntries: fs.Dirent[] = [];
    if (outputRoot) {
      try {
        outputEntries = await fs.promises.readdir(toWindowsLongPathIfNeeded(outputRoot), { withFileTypes: true });
      } catch {
        outputEntries = [];
      }
    }
    for (const entry of outputEntries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const folder = path.join(outputRoot, entry.name);
      if (protectedOutputFolders.has(pathKey(folder))) {
        continue;
      }
      let files: fs.Dirent[];
      try {
        files = await fs.promises.readdir(toWindowsLongPathIfNeeded(folder), { withFileTypes: true });
      } catch {
        continue;
      }
      let removedProxyInFolder = 0;
      for (const file of files) {
        if (!file.isFile()) continue;
        const proxyMatch = staleProxyPartRe.exec(file.name);
        if (!proxyMatch || Number(proxyMatch[1]) === process.pid) continue;
        const full = path.join(folder, file.name);
        try {
          const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(full));
          if (stat.mtimeMs >= startedAt) continue;
          await rmWithRetry(full, { force: true });
          proxyPartsRemoved += 1;
          removedProxyInFolder += 1;
        } catch {
        }
      }
      if (knownOutputDirs.has(pathKey(folder))) {
        continue;
      }
      try {
        files = await fs.promises.readdir(toWindowsLongPathIfNeeded(folder), { withFileTypes: true });
      } catch {
        continue;
      }
      const staleMarkers = files.filter((file) => {
        const match = file.isFile() ? /^\.rd_extract_progress_(.+)\.json$/.exec(file.name) : null;
        return Boolean(match && !knownPackageIds.has(match[1]));
      });
      if (staleMarkers.length === 0) {
        if (removedProxyInFolder > 0 && files.length === 0) {
          try {
            await rmdirWithRetry(folder);
            foldersRemoved += 1;
          } catch {
          }
        }
        continue;
      }
      for (const marker of staleMarkers) {
        try {
          await rmWithRetry(path.join(folder, marker.name), { force: true });
          markersRemoved += 1;
        } catch {
        }
      }
      if (staleMarkers.length === files.length) {
        try {
          await rmdirWithRetry(folder);
          foldersRemoved += 1;
        } catch {
        }
      }
    }
    if (stagingRemoved > 0 || markersRemoved > 0 || foldersRemoved > 0 || remuxTempsRemoved > 0 || recoveryDirsRemoved > 0 || proxyPartsRemoved > 0) {
      logger.info(`Reste früherer Läufe entfernt: Entpack-Zwischenordner=${stagingRemoved}, Remux-Tempdateien=${remuxTempsRemoved}, RAR-Recovery-Ordner=${recoveryDirsRemoved}, Proxy-Partdateien=${proxyPartsRemoved}, Fortschrittsdateien=${markersRemoved}, leere Ordner=${foldersRemoved}`);
    }
  }

  private queueExtractedArchiveCleanup(packageId: string): void {
    if (this.settings.cleanupMode !== "delete") {
      return;
    }
    this.cleanupQueue = this.cleanupQueue
      .then(async () => {
        const pkg = this.session.packages[packageId];
        if (!pkg || pkg.cancelled || !pkg.outputDir || !pkg.extractDir) {
          return;
        }
        if (pathKey(pkg.outputDir) === pathKey(pkg.extractDir)) {
          return;
        }
        const targets = await this.collectExtractedArchiveSetTargets(pkg, new Map());
        let removed = 0;
        for (const targetPath of targets) {
          if (!isPathInsideDir(targetPath, pkg.outputDir) || !await this.existsAsync(targetPath)) {
            continue;
          }
          try {
            await fs.promises.rm(targetPath, { force: true });
            removed += 1;
          } catch {
          }
        }
        if (removed > 0) {
          logger.info(`Archive nach dem Entpacken entfernt: pkg=${pkg.name}, entfernt=${removed}`);
          this.logPackageForPackage(pkg, "INFO", "Archive nach dem Entpacken entfernt", { removed });
          this.retryDiskWaitingPackages(nowMs(), true);
          this.persistSoon();
        }
      })
      .catch((error) => {
        logger.warn(`Archive-Cleanup nach dem Entpacken fehlgeschlagen: ${compactErrorText(error)}`);
      });
  }

  private async cleanupExistingExtractedArchives(): Promise<void> {
    if (this.settings.cleanupMode === "none") {
      return;
    }

    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (pkg && !pkg.cancelled && pkg.status !== "completed") {
        this.queueExtractedArchiveCleanup(packageId);
      }
    }

    const extractDirUsage = new Map<string, number>();
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.extractDir) {
        continue;
      }
      const key = pathKey(pkg.extractDir);
      extractDirUsage.set(key, (extractDirUsage.get(key) || 0) + 1);
    }

    const cleanupTargetsByPackage = new Map<string, Set<string>>();
    const dirFilesCache = new Map<string, string[]>();
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || pkg.status !== "completed") {
        continue;
      }
      if (this.packagePostProcessTasks.has(packageId)) {
        continue;
      }

      const items = pkg.itemIds
        .map((itemId) => this.session.items[itemId])
        .filter(Boolean) as DownloadItem[];
      if (items.length === 0 || !items.every((item) => item.status === "completed")) {
        continue;
      }

      const hasExtractErrors = items.some((item) => isExtractErrorLabel(item.fullStatus || ""));
      if (hasExtractErrors) {
        this.queueExtractedArchiveCleanup(packageId);
        logger.info(`Nachträgliches Voll-Cleanup übersprungen (nur entpackte Sets bereinigt): pkg=${pkg.name}, reason=extract_error_present`);
        continue;
      }

      const hasExtractMarker = items.some((item) => isExtractedLabel(item.fullStatus));
      const extractDirIsUnique = (extractDirUsage.get(pathKey(pkg.extractDir)) || 0) === 1;
      const hasExtractedOutput = extractDirIsUnique && await this.directoryHasAnyFiles(pkg.extractDir);
      if (!hasExtractMarker && !hasExtractedOutput) {
        continue;
      }

      const packageTargets = cleanupTargetsByPackage.get(packageId) ?? new Set<string>();
      for (const item of items) {
        const rawTargetPath = String(item.targetPath || "").trim();
        const fallbackTargetPath = item.fileName ? path.join(pkg.outputDir, sanitizeFilename(item.fileName)) : "";
        const targetPath = rawTargetPath || fallbackTargetPath;
        if (!targetPath || !isArchiveLikePath(targetPath)) {
          continue;
        }
        const dir = path.dirname(targetPath);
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

        for (const cleanupTarget of collectArchiveCleanupTargets(targetPath, filesInDir)) {
          packageTargets.add(cleanupTarget);
        }
      }
      if (packageTargets.size > 0) {
        cleanupTargetsByPackage.set(packageId, packageTargets);
      }
    }

    if (cleanupTargetsByPackage.size === 0) {
      return;
    }

    this.cleanupQueue = this.cleanupQueue
      .then(async () => {
        for (const [packageId, targets] of cleanupTargetsByPackage.entries()) {
          const pkg = this.session.packages[packageId];
          if (!pkg) {
            continue;
          }

          logger.info(`Nachträgliches Cleanup geprüft: pkg=${pkg.name}, targets=${targets.size}, marker=${pkg.itemIds.some((id) => isExtractedLabel(this.session.items[id]?.fullStatus || ""))}`);

          let removed = 0;
          for (const targetPath of targets) {
            if (!await this.existsAsync(targetPath)) {
              continue;
            }
            try {
              await fs.promises.rm(targetPath, { force: true });
              removed += 1;
            } catch {
            }
          }

          if (removed > 0) {
            logger.info(`Nachträgliches Archive-Cleanup für ${pkg.name}: ${removed} Datei(en) gelöscht`);
            if (!await this.directoryHasAnyFiles(pkg.outputDir)) {
              const removedDirs = await this.removeEmptyDirectoryTree(pkg.outputDir);
              if (removedDirs > 0) {
                logger.info(`Nachträgliches Cleanup entfernte leere Download-Ordner für ${pkg.name}: ${removedDirs}`);
              }
            }
          } else {
            logger.info(`Nachträgliches Archive-Cleanup für ${pkg.name}: keine Dateien entfernt`);
          }
        }
      })
      .catch((error) => {
        logger.warn(`Nachträgliches Archive-Cleanup fehlgeschlagen: ${compactErrorText(error)}`);
      });
  }

  private async directoryHasAnyFiles(rootDir: string, options?: { deadlineMs?: number }): Promise<boolean> {
    if (!rootDir) {
      return false;
    }
    try {
      await fs.promises.access(toWindowsLongPathIfNeeded(rootDir));
    } catch {
      return false;
    }
    const deadlineMs = options?.deadlineMs ?? 750;
    const deadline = Number.isFinite(deadlineMs) && deadlineMs > 0 ? nowMs() + deadlineMs : Number.POSITIVE_INFINITY;
    let inspectedDirs = 0;
    const stack = [rootDir];
    while (stack.length > 0) {
      inspectedDirs += 1;
      if (inspectedDirs > 6000 || nowMs() > deadline) {
        return true;
      }
      const current = stack.pop() as string;
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.isFile() && !isIgnorableEmptyDirFileName(entry.name)) {
          return true;
        }
        if (entry.isDirectory() && !isExtractionStagingDirectoryName(entry.name)) {
          stack.push(path.join(current, entry.name));
        }
      }
    }
    return false;
  }

  private async collectPackageOutputSignatures(rootDir: string): Promise<Set<string>> {
    if (!rootDir) {
      return new Set();
    }
    const stack = [rootDir];
    const signatures = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop() as string;
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory() && !isExtractionStagingDirectoryName(entry.name)) {
          stack.push(fullPath);
        } else if (entry.isFile() && !isArchiveLikePath(fullPath) && !isIgnorableEmptyDirFileName(entry.name)) {
          try {
            const stat = await fs.promises.stat(fullPath);
            const relativeIdentity = path.relative(rootDir, fullPath).replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("de-DE");
            signatures.add(createHash("sha256").update(`${relativeIdentity}\0${stat.size}\0${Math.floor(stat.mtimeMs)}`).digest("hex"));
          } catch {
          }
        }
      }
    }
    return signatures;
  }

  private async capturePackageOutputBaseline(pkg: PackageEntry): Promise<void> {
    if (pkg.outputBaselineSignatures !== undefined) {
      return;
    }
    pkg.outputBaselineSignatures = [...await this.collectPackageOutputSignatures(pkg.extractDir)].sort();
  }

  private async refreshPackageOutputCount(pkg: PackageEntry): Promise<void> {
    await this.capturePackageOutputBaseline(pkg);
    const baseline = new Set(pkg.outputBaselineSignatures || []);
    const current = await this.collectPackageOutputSignatures(pkg.extractDir);
    const generationCount = [...current].filter((signature) => !baseline.has(signature)).length;
    pkg.outputCount = Math.max(pkg.outputCount || 0, generationCount);
  }

  private async removeEmptyDirectoryTree(
    rootDir: string,
    options: { keepRoot?: boolean | (() => boolean); shouldAbort?: () => boolean } = {}
  ): Promise<number> {
    if (!rootDir) {
      return 0;
    }
    try {
      await fs.promises.access(toWindowsLongPathIfNeeded(rootDir));
    } catch {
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

    const rootKey = pathKey(rootDir);
    const shouldKeepRoot = (): boolean => (typeof options.keepRoot === "function" ? options.keepRoot() : Boolean(options.keepRoot));
    dirs.sort((a, b) => b.length - a.length);
    let removed = 0;
    for (const dirPath of dirs) {
      if (options.shouldAbort?.()) {
        return removed;
      }
      const isRoot = pathKey(dirPath) === rootKey;
      try {
        const dirFs = toWindowsLongPathIfNeeded(dirPath);
        let entries = await fs.promises.readdir(dirFs, { withFileTypes: true });
        const hasRemainingOutput = entries.some((entry) => !entry.isFile() || !isIgnorableEmptyDirFileName(entry.name));
        for (const entry of entries) {
          if (!entry.isFile() || !isIgnorableEmptyDirFileName(entry.name)
            || (hasRemainingOutput && EXTRACTION_OUTPUT_METADATA_FILE_RE.test(entry.name))) {
            continue;
          }
          try {
            await rmWithRetry(path.join(dirPath, entry.name), { force: true, shouldAbort: options.shouldAbort });
          } catch {
          }
        }

        if (isRoot && shouldKeepRoot()) {
          continue;
        }
        entries = await fs.promises.readdir(dirFs, { withFileTypes: true });
        if (entries.length === 0) {
          if (options.shouldAbort?.() || (isRoot && shouldKeepRoot())) {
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

  private async collectFilesByExtensions(rootDir: string, extensions: Set<string>): Promise<string[]> {
    if (!rootDir || extensions.size === 0) {
      return [];
    }
    try {
      await fs.promises.access(toWindowsLongPathIfNeeded(rootDir));
    } catch {
      return [];
    }

    const normalizedExtensions = new Set<string>();
    for (const extension of extensions) {
      const normalized = String(extension || "").trim().toLowerCase();
      if (normalized) {
        normalizedExtensions.add(normalized);
      }
    }
    if (normalizedExtensions.size === 0) {
      return [];
    }

    const files: string[] = [];
    const stack = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          if (!isExtractionStagingDirectoryName(entry.name)) stack.push(fullPath);
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        // Never collect our own remux temp/orphan sidecars (~rd<token>.<ext>): a
        // partial file left by a crash mid-remux must not be swept into the library.
        if (entry.name.startsWith("~rd")) {
          continue;
        }
        const extension = path.extname(entry.name).toLowerCase();
        if (!normalizedExtensions.has(extension)) {
          continue;
        }
        files.push(fullPath);
      }
    }

    return files;
  }

  private async collectVideoFiles(rootDir: string): Promise<string[]> {
    return await this.collectFilesByExtensions(rootDir, SAMPLE_VIDEO_EXTENSIONS);
  }

  private async existsAsync(filePath: string): Promise<boolean> {
    try {
      await fs.promises.access(toWindowsLongPathIfNeeded(filePath));
      return true;
    } catch {
      return false;
    }
  }

  private logVerifiedRenameSync(label: string, sourcePath: string, targetPath: string, extraFields?: Record<string, unknown>): void {
    const v = verifyRename(sourcePath, targetPath);
    logDesktopRename(v.level, `${label}: ${verifyHeadline(v)}`, {
      ...(extraFields || {}),
      source: path.basename(sourcePath),
      requested: path.basename(targetPath),
      onDisk: v.onDiskName,
      targetDir: path.dirname(targetPath),
      sourceGone: v.sourceGone,
      sizeBytes: v.targetSize,
      ...(v.ok ? {} : { grund: v.reason })
    });
  }

  private async logVerifiedRenameAsync(label: string, sourcePath: string, targetPath: string, extraFields?: Record<string, unknown>): Promise<void> {
    const v = await verifyRenameAsync(sourcePath, targetPath);
    logDesktopRename(v.level, `${label}: ${verifyHeadline(v)}`, {
      ...(extraFields || {}),
      source: path.basename(sourcePath),
      requested: path.basename(targetPath),
      onDisk: v.onDiskName,
      targetDir: path.dirname(targetPath),
      sourceGone: v.sourceGone,
      sizeBytes: v.targetSize,
      ...(v.ok ? {} : { grund: v.reason })
    });
  }

  private async renamePathWithExdevFallback(sourcePath: string, targetPath: string, ctx?: { label?: string; fields?: Record<string, unknown> }): Promise<void> {
    const label = ctx?.label || "rename";
    try {
      await this.renamePathWithExdevFallbackRaw(sourcePath, targetPath);
    } catch (error) {
      logDesktopRename("ERROR", `${label}: Rename fehlgeschlagen`, {
        ...(ctx?.fields || {}),
        source: path.basename(sourcePath),
        sourceDir: path.dirname(sourcePath),
        target: path.basename(targetPath),
        error: compactErrorText(error)
      });
      throw error;
    }
    const v = await verifyRenameAsync(sourcePath, targetPath);
    logDesktopRename(v.level, `${label}: ${verifyHeadline(v)}`, {
      ...(ctx?.fields || {}),
      source: path.basename(sourcePath),
      requested: path.basename(targetPath),
      onDisk: v.onDiskName,
      targetDir: path.dirname(targetPath),
      sourceGone: v.sourceGone,
      sizeBytes: v.targetSize,
      ...(v.ok ? {} : { grund: v.reason })
    });
  }

  private async renamePathWithExdevFallbackRaw(sourcePath: string, targetPath: string): Promise<void> {
    const sourceFsPath = toWindowsLongPathIfNeeded(sourcePath);
    const targetFsPath = toWindowsLongPathIfNeeded(targetPath);
    const TRANSIENT_RENAME_ERROR_CODES = new Set(["EBUSY", "EACCES", "EPERM", "EEXIST"]);
    const RENAME_RETRY_DELAYS_MS = [200, 500, 1000];
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await fs.promises.rename(sourceFsPath, targetFsPath);
        if (attempt > 0) {
          logger.info(`Rename erfolgreich nach ${attempt} Retry(s): ${path.basename(sourcePath)}`);
        }
        return;
      } catch (error) {
        lastError = error;
        const code = error && typeof error === "object" && "code" in error
          ? String((error as NodeJS.ErrnoException).code || "")
          : "";
        if (code === "EXDEV") {
          break;
        }
        if (TRANSIENT_RENAME_ERROR_CODES.has(code) && attempt < RENAME_RETRY_DELAYS_MS.length) {
          const delay = RENAME_RETRY_DELAYS_MS[attempt];
          logger.info(`Rename ${code} (vermutlich Antivirus/Indexer/Player), Retry in ${delay}ms: ${path.basename(sourcePath)}`);
          await sleep(delay);
          continue;
        }
        throw error;
      }
    }

    const lastCode = lastError && typeof lastError === "object" && "code" in lastError
      ? String((lastError as NodeJS.ErrnoException).code || "")
      : "";
    if (lastCode !== "EXDEV") {
      throw lastError;
    }
    await fs.promises.copyFile(sourceFsPath, targetFsPath);
    await fs.promises.rm(sourceFsPath, { force: true });
  }

  private async renameCompanionFiles(
    sourceVideoPath: string,
    targetVideoPath: string,
    pkg?: PackageEntry
  ): Promise<void> {
    const COMPANION_EXTENSIONS = new Set([".srt", ".ass", ".ssa", ".sub", ".idx", ".vtt", ".smi", ".nfo"]);
    const sourceDir = path.dirname(sourceVideoPath);
    const targetDir = path.dirname(targetVideoPath);
    const sourceVideoBase = path.basename(sourceVideoPath, path.extname(sourceVideoPath));
    const targetVideoBase = path.basename(targetVideoPath, path.extname(targetVideoPath));
    if (!sourceVideoBase || !targetVideoBase || sourceVideoBase === targetVideoBase) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }
      const entryName = entry.name;
      const entryExt = path.extname(entryName).toLowerCase();
      if (!COMPANION_EXTENSIONS.has(entryExt)) {
        continue;
      }
      const entryBase = path.basename(entryName, path.extname(entryName));
      const isExactMatch = entryBase === sourceVideoBase;
      const isPrefixMatch = entryBase.startsWith(`${sourceVideoBase}.`);
      if (!isExactMatch && !isPrefixMatch) {
        continue;
      }
      const suffixAfterBase = isExactMatch ? "" : entryBase.slice(sourceVideoBase.length);
      const newCompanionName = `${targetVideoBase}${suffixAfterBase}${entryExt}`;
      const sourceCompanionPath = path.join(sourceDir, entryName);
      const targetCompanionPath = path.join(targetDir, newCompanionName);
      if (sourceCompanionPath === targetCompanionPath) {
        continue;
      }
      if (!await this.canPostProcessMediaFile(pkg, sourceCompanionPath)) continue;
      try {
        await this.renamePathWithExdevFallback(sourceCompanionPath, targetCompanionPath, { label: "companion" });
        await this.moveMediaOutputVerification(pkg, sourceCompanionPath, targetCompanionPath);
        logger.info(`Auto-Rename Companion: ${entryName} -> ${newCompanionName}`);
        if (pkg) {
          this.logPackageForPackage(pkg, "INFO", "Auto-Rename Companion umbenannt", {
            source: sourceCompanionPath,
            target: targetCompanionPath
          });
        }
      } catch (err) {
        logger.warn(`Auto-Rename Companion fehlgeschlagen: ${entryName} -> ${newCompanionName}: ${compactErrorText(err as Error)}`);
      }
    }
  }

  private async moveCompanionFiles(
    sourceVideoPath: string,
    targetVideoPath: string,
    pkg?: PackageEntry
  ): Promise<void> {
    const COMPANION_EXTENSIONS = new Set([".srt", ".ass", ".ssa", ".sub", ".idx", ".vtt", ".smi"]);
    const sourceDir = path.dirname(sourceVideoPath);
    const targetDir = path.dirname(targetVideoPath);
    const sourceVideoBase = path.basename(sourceVideoPath, path.extname(sourceVideoPath));
    const targetVideoBase = path.basename(targetVideoPath, path.extname(targetVideoPath));
    if (!sourceVideoBase || !targetVideoBase) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }
      const entryName = entry.name;
      const entryExt = path.extname(entryName).toLowerCase();
      if (!COMPANION_EXTENSIONS.has(entryExt)) {
        continue;
      }
      const entryBase = path.basename(entryName, path.extname(entryName));
      const isExactMatch = entryBase === sourceVideoBase;
      const isPrefixMatch = entryBase.startsWith(`${sourceVideoBase}.`);
      if (!isExactMatch && !isPrefixMatch) {
        continue;
      }
      const suffixAfterBase = isExactMatch ? "" : entryBase.slice(sourceVideoBase.length);
      const newCompanionName = `${targetVideoBase}${suffixAfterBase}${entryExt}`;
      const sourceCompanionPath = path.join(sourceDir, entryName);
      const targetCompanionPath = path.join(targetDir, newCompanionName);
      if (sourceCompanionPath === targetCompanionPath) {
        continue;
      }
      if (!await this.canPostProcessMediaFile(pkg, sourceCompanionPath)) continue;
      try {
        await this.moveFileWithExdevFallback(sourceCompanionPath, targetCompanionPath);
        if (pkg) await this.forgetMediaOutputVerification(pkg, sourceCompanionPath);
        logger.info(`MKV-Move Companion: ${entryName} -> ${newCompanionName}`);
        if (pkg) {
          this.logPackageForPackage(pkg, "INFO", "Companion mit-verschoben", {
            source: sourceCompanionPath,
            target: targetCompanionPath
          });
        }
      } catch (err) {
        logger.warn(`MKV-Move Companion fehlgeschlagen: ${entryName}: ${compactErrorText(err as Error)}`);
      }
    }
  }

  private isPathLengthRenameError(error: unknown): boolean {
    const code = error && typeof error === "object" && "code" in error
      ? String((error as NodeJS.ErrnoException).code || "")
      : "";
    if (code === "ENAMETOOLONG") {
      return true;
    }
    const text = String(error || "").toLowerCase();
    return text.includes("path too long")
      || text.includes("name too long")
      || text.includes("filename or extension is too long");
  }

  private buildSafeAutoRenameTargetPath(sourcePath: string, targetBaseName: string, sourceExt: string): string | null {
    const dirPath = path.dirname(sourcePath);
    const safeBaseName = sanitizeFilename(String(targetBaseName || "").trim());
    if (!safeBaseName) {
      return null;
    }
    const safeExt = String(sourceExt || "").trim();

    const candidatePath = path.join(dirPath, `${safeBaseName}${safeExt}`);
    if (process.platform !== "win32") {
      return candidatePath;
    }

    const fileName = path.basename(candidatePath);
    if (fileName.length > 255) {
      return null;
    }

    return candidatePath;
  }

  private buildShortPackageFallbackBaseName(folderCandidates: string[], sourceBaseName: string, targetBaseName: string): string | null {
    const normalizedCandidates = folderCandidates
      .map((value) => String(value || "").trim())
      .filter((value) => value.length > 0);
    const fallbackTemplate = [...normalizedCandidates].reverse().find((folderName) => {
      return hasSceneGroupSuffix(folderName) && Boolean(extractSeasonToken(folderName));
    }) || "";
    if (!fallbackTemplate) {
      return null;
    }

    const seasonMatch = fallbackTemplate.match(/^(.*?)(?:[._\-\s])s(\d{1,2})(?=[._\-\s]|$)/i);
    if (!seasonMatch?.[1] || !seasonMatch?.[2]) {
      return null;
    }

    const seasonNumber = Number(seasonMatch[2]);
    if (!Number.isFinite(seasonNumber) || seasonNumber < 0) {
      return null;
    }

    const shortRootName = String(seasonMatch[1]).replace(/[._\-\s]+$/g, "").trim();
    if (!shortRootName) {
      return null;
    }

    let fallback = `${shortRootName}.S${String(seasonNumber).padStart(2, "0")}`;
    const resolvedEpisode = resolveEpisodeTokenForAutoRename(sourceBaseName, normalizedCandidates);
    if (resolvedEpisode && new RegExp(`^S${String(seasonNumber).padStart(2, "0")}E\\d{2,3}$`, "i").test(resolvedEpisode.token)) {
      fallback = `${shortRootName}.${resolvedEpisode.token}`;
    }
    const hasRepackHint = sourceHasRpToken(sourceBaseName)
      || SCENE_REPACK_TOKEN_RE.test(sourceBaseName)
      || sourceHasRpToken(targetBaseName)
      || SCENE_REPACK_TOKEN_RE.test(targetBaseName)
      || folderCandidates.some((folderName) => sourceHasRpToken(folderName) || SCENE_REPACK_TOKEN_RE.test(folderName));
    if (hasRepackHint) {
      fallback = ensureRepackToken(removeRpTokens(fallback));
    }

    const normalized = sanitizeFilename(fallback);
    if (!normalized || normalized.toLowerCase() === String(targetBaseName || "").trim().toLowerCase()) {
      return null;
    }
    return normalized;
  }

  private buildVeryShortPackageFallbackBaseName(folderCandidates: string[], sourceBaseName: string, targetBaseName: string): string | null {
    const base = this.buildShortPackageFallbackBaseName(folderCandidates, sourceBaseName, targetBaseName);
    if (!base) {
      return null;
    }
    const match = base.match(/^(.+?)[._\-\s](S\d{2})(?:\b|[._\-\s])/i) || base.match(/^(.+?)\.(S\d{2})$/i);
    if (!match?.[1] || !match?.[2]) {
      return null;
    }
    const firstToken = match[1].split(/[._\-\s]+/).filter(Boolean)[0] || "";
    if (!firstToken) {
      return null;
    }
    const next = sanitizeFilename(`${firstToken}.${match[2].toUpperCase()}`);
    if (!next || next.toLowerCase() === String(targetBaseName || "").trim().toLowerCase()) {
      return null;
    }
    if (SCENE_REPACK_TOKEN_RE.test(base)) {
      return ensureRepackToken(next);
    }
    return next;
  }

  private chainPackageFileOp<T>(pkgId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.packageFileOpChain.get(pkgId);
    const result = (previous ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.packageFileOpChain.set(pkgId, result);
    return result.finally(() => {
      if (this.packageFileOpChain.get(pkgId) === result) {
        this.packageFileOpChain.delete(pkgId);
      }
      this.tryFinalizePackageResult(pkgId);
      this.applyPackageDoneCleanup(pkgId);
    });
  }

  private mediaExtractionRoot(pkg: PackageEntry | undefined, filePath: string): string | null {
    return pkg?.extractDir && isPathInsideDir(filePath, pkg.extractDir) ? pkg.extractDir : null;
  }

  private isCompletedDownloadOutput(pkg: PackageEntry, filePath: string): boolean {
    if (isArchiveLikePath(filePath)) return false;
    return pkg.itemIds.some((itemId) => {
      const item = this.session.items[itemId];
      return item?.status === "completed" && Boolean(item.targetPath)
        && pathKey(item.targetPath) === pathKey(filePath);
    });
  }

  private async canPostProcessMediaFile(pkg: PackageEntry | undefined, filePath: string): Promise<boolean> {
    const root = this.mediaExtractionRoot(pkg, filePath);
    if (!root || !pkg || this.isCompletedDownloadOutput(pkg, filePath)) return true;
    if (await isVerifiedExtractionOutput(root, filePath)) return true;
    const reason = "Entpackausgabe nicht verifiziert; Archiv erneut entpacken oder Datei manuell prüfen";
    if (pkg.status === "completed" || pkg.status === "failed") {
      this.recordPostProcessFailure(pkg, "postprocess", reason);
      pkg.status = "failed";
    }
    this.logPackageForPackage(pkg, "WARN", reason, { filePath });
    logger.warn(`${reason}: ${filePath}`);
    return false;
  }

  private async moveMediaOutputVerification(pkg: PackageEntry | undefined, sourcePath: string, targetPath: string): Promise<void> {
    const root = this.mediaExtractionRoot(pkg, sourcePath);
    if (!root || !pkg) return;
    try {
      if (this.isCompletedDownloadOutput(pkg, sourcePath)) {
        await recordVerifiedExtractionOutput(root, targetPath);
      } else {
        await moveVerifiedExtractionOutput(root, sourcePath, targetPath);
      }
    } catch (error) {
      this.recordPostProcessFailure(pkg, "postprocess", error);
      if (pkg.status === "completed") pkg.status = "failed";
      throw error;
    }
  }

  private async forgetMediaOutputVerification(pkg: PackageEntry, sourcePath: string): Promise<void> {
    const root = this.mediaExtractionRoot(pkg, sourcePath);
    if (!root) return;
    try {
      await forgetVerifiedExtractionOutput(root, sourcePath);
    } catch (error) {
      this.recordPostProcessFailure(pkg, "postprocess", error);
      if (pkg.status === "completed") pkg.status = "failed";
      throw error;
    }
  }

  private async autoRenameExtractedVideoFiles(
    extractDir: string,
    pkg?: PackageEntry,
    shouldAbort?: () => boolean,
    treatFilesAsStable = false
  ): Promise<number> {
    if (!pkg) {
      return this.autoRenameExtractedVideoFilesImpl(extractDir, undefined, shouldAbort, treatFilesAsStable);
    }
    return this.chainPackageFileOp(pkg.id, () =>
      this.autoRenameExtractedVideoFilesImpl(extractDir, pkg, shouldAbort, treatFilesAsStable)
    );
  }

  private async findAudioStripTargets(extractDir: string): Promise<string[]> {
    if (!this.settings.keepGermanAudioOnly || !extractDir) {
      return [];
    }
    const mkvLibraryDir = String(this.settings.mkvLibraryDir || "").trim();
    if (mkvLibraryDir && (isPathInsideDir(mkvLibraryDir, extractDir) || isPathInsideDir(extractDir, mkvLibraryDir))) {
      return [];
    }
    const videoFiles = await this.collectVideoFiles(extractDir);
    const sampleTokenRe = /(^|[._\-\s])sample([._\-\s]|$)/i;
    return videoFiles.filter((p) => {
      const name = path.basename(p);
      if (!isRemuxableVideoFile(name) || !hasDualLangMarker(name)) {
        return false;
      }
      if (sampleTokenRe.test(name) || ["sample", "samples"].includes(path.basename(path.dirname(p)).toLowerCase())) {
        return false;
      }
      return true;
    });
  }

  private audioCleanupDuringExtraction(pkg: PackageEntry): AudioCleanupDuringExtraction | undefined {
    if (!this.settings.keepGermanAudioOnly || !pkg.extractDir) {
      return undefined;
    }
    return {
      mode: this.settings.germanAudioMode === "first" ? "first" : "tag",
      resolveFinalName: (relativePath, size) => this.predictAudioStripFileName(pkg, relativePath, size),
      onCleaned: (video) => {
        this.audioCleanedDuringExtraction.set(audioCleanupKey(video), video);
        for (const oldest of this.audioCleanedDuringExtraction.keys()) {
          if (this.audioCleanedDuringExtraction.size <= AUDIO_CLEANED_FILES_LIMIT) break;
          this.audioCleanedDuringExtraction.delete(oldest);
        }
      }
    };
  }

  private predictAudioStripFileName(pkg: PackageEntry, relativePath: string, _size: number): string | null {
    const extractDir = pkg.extractDir;
    const mkvLibraryDir = String(this.settings.mkvLibraryDir || "").trim();
    if (mkvLibraryDir && (isPathInsideDir(mkvLibraryDir, extractDir) || isPathInsideDir(extractDir, mkvLibraryDir))) {
      return null;
    }
    const sourcePath = path.join(extractDir, relativePath);
    const sourceName = path.basename(sourcePath);
    const sourceExt = path.extname(sourceName);
    const sourceBaseName = path.basename(sourceName, sourceExt);
    const parentDirName = path.basename(path.dirname(sourcePath));
    if (SAMPLE_TOKEN_RE.test(sourceName) || /[._\-]s$/i.test(sourceBaseName) || ["sample", "samples"].includes(parentDirName.toLowerCase())) {
      return null;
    }
    if (!this.settings.autoRename4sf4sj || isBonusContent(sourcePath, extractDir, sourceBaseName)) {
      return sourceName;
    }
    const decision = decideAutoRenameBaseName(
      this.autoRenameFolderCandidates(sourcePath, extractDir, pkg),
      sourceName,
      sourceBaseName,
      parentDirName,
      path.basename(extractDir)
    );
    if (decision.kind === "skip") {
      return sourceName;
    }
    const targetPath = this.buildSafeAutoRenameTargetPath(sourcePath, decision.baseName, sourceExt);
    const targetName = targetPath ? path.basename(targetPath) : "";
    if (!targetName || SAMPLE_TOKEN_RE.test(targetName)) {
      return null;
    }
    return !hasDualLangMarker(sourceName) && stripDualLangMarker(targetName).toLowerCase() === sourceName.toLowerCase()
      ? sourceName
      : targetName;
  }

  private autoRenameFolderCandidates(sourcePath: string, extractDir: string, pkg?: PackageEntry): string[] {
    const folderCandidates: string[] = [];
    let currentDir = path.dirname(sourcePath);
    while (currentDir && isPathInsideDir(currentDir, extractDir)) {
      folderCandidates.push(path.basename(currentDir));
      const parent = path.dirname(currentDir);
      if (!parent || parent === currentDir) {
        break;
      }
      currentDir = parent;
    }
    const outputBase = path.basename(pkg?.outputDir || "");
    if (outputBase && !folderCandidates.some((candidate) => candidate.toLowerCase() === outputBase.toLowerCase())) {
      folderCandidates.push(outputBase);
    }
    return folderCandidates;
  }

  private async audioCleanedVideo(filePath: string): Promise<CleanedVideo | undefined> {
    if (this.audioCleanedDuringExtraction.size === 0) {
      return undefined;
    }
    const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(filePath), { bigint: true }).catch(() => null);
    return stat ? this.audioCleanedDuringExtraction.get(audioCleanupKey(stat)) : undefined;
  }

  private async needsAudioStripSlot(targets: string[]): Promise<boolean> {
    for (const target of targets) {
      if (!await this.audioCleanedVideo(target)) return true;
    }
    return false;
  }

  private async keepGermanAudioOnly(
    extractDir: string,
    pkg?: PackageEntry,
    shouldAbort?: () => boolean,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void,
    options?: { streamToLibrary?: boolean; deferFreshFiles?: boolean }
  ): Promise<number> {
    return this.keepGermanAudioOnlyImpl(extractDir, pkg, shouldAbort, signal, onProgress, options);
  }

  private async keepGermanAudioOnlyImpl(
    extractDir: string,
    pkg?: PackageEntry,
    shouldAbort?: () => boolean,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void,
    options?: { streamToLibrary?: boolean; deferFreshFiles?: boolean }
  ): Promise<number> {
    const pkgId = pkg?.id;
    const resolvedDir = extractDir ? path.resolve(extractDir) : "";
    const dirKey = resolvedDir ? pathKey(resolvedDir) : "";
    if (pkgId) {
      this.activeRemuxCountByPackage.set(pkgId, (this.activeRemuxCountByPackage.get(pkgId) || 0) + 1);
    }
    if (dirKey) {
      const existing = this.activeRemuxDirs.get(dirKey);
      this.activeRemuxDirs.set(dirKey, { dir: resolvedDir, count: (existing?.count || 0) + 1 });
    }
    try {
      return await this.keepGermanAudioOnlyCore(extractDir, pkg, shouldAbort, signal, onProgress, options);
    } finally {
      if (pkgId) {
        const next = (this.activeRemuxCountByPackage.get(pkgId) || 0) - 1;
        if (next <= 0) {
          this.activeRemuxCountByPackage.delete(pkgId);
        } else {
          this.activeRemuxCountByPackage.set(pkgId, next);
        }
      }
      if (dirKey) {
        const existing = this.activeRemuxDirs.get(dirKey);
        const nextDirCount = (existing?.count || 0) - 1;
        if (nextDirCount <= 0) {
          this.activeRemuxDirs.delete(dirKey);
        } else {
          this.activeRemuxDirs.set(dirKey, { dir: resolvedDir, count: nextDirCount });
        }
      }
    }
  }

  private async keepGermanAudioOnlyCore(
    extractDir: string,
    pkg?: PackageEntry,
    shouldAbort?: () => boolean,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void,
    options?: { streamToLibrary?: boolean; deferFreshFiles?: boolean }
  ): Promise<number> {
    if (!this.settings.keepGermanAudioOnly) {
      return 0;
    }
    const mkvLibraryDir = String(this.settings.mkvLibraryDir || "").trim();
    if (mkvLibraryDir && (isPathInsideDir(mkvLibraryDir, extractDir) || isPathInsideDir(extractDir, mkvLibraryDir))) {
      logger.warn(`Tonspur-Bereinigung ABGEBROCHEN: extractDir=${extractDir} ueberlappt mit mkvLibraryDir=${mkvLibraryDir}`);
      return 0;
    }

    const targets = await this.findAudioStripTargets(extractDir);
    if (targets.length === 0) {
      if (pkg) {
        this.failedAudioStripPathsByPackage.delete(pkg.id);
      }
      return 0;
    }
    logger.info(`Tonspur-Bereinigung: ${targets.length} .DL.-Datei(en) in ${extractDir}, Modus=${this.settings.germanAudioMode}`);
    if (pkg) {
      this.logRenameProcess(pkg, "INFO", "audio-strip", "Tonspur-Bereinigung gestartet", { extractDir, candidates: targets.length, mode: this.settings.germanAudioMode });
    }

    const summary: AudioStripSummary = {
      at: nowMs(),
      candidates: targets.length,
      remuxed: 0,
      keptSingle: 0,
      skippedNoGerman: 0,
      skippedNoTool: 0,
      failed: 0,
      files: []
    };
    const recordFile = (name: string, action: string, reason: string, languages?: string): void => {
      if (summary.files.length < 100) {
        summary.files.push({ name, action, reason, ...(languages ? { languages } : {}) });
      }
    };
    const writeSummary = (): void => {
      if (pkg) {
        pkg.audioStripSummary = summary;
        pkg.updatedAt = nowMs();
      }
    };

    // Resolve ffmpeg/ffprobe ONCE up front and log it loudly — a missing tool is
    // the single most common reason the whole step silently does nothing.
    const tooling = await resolveVideoTooling();
    if (!tooling) {
      logger.warn(`Tonspur-Bereinigung: ffmpeg/ffprobe NICHT gefunden — Schritt uebersprungen, ${targets.length} Datei(en) unangetastet. ffmpeg in den PATH legen oder RD_FFMPEG_BIN/RD_FFPROBE_BIN setzen.`);
      if (pkg) {
        this.logRenameProcess(pkg, "WARN", "audio-strip", "Tonspur-Bereinigung uebersprungen: ffmpeg/ffprobe nicht gefunden", { candidates: targets.length });
      }
      summary.skippedNoTool = targets.length;
      for (const p of targets) {
        recordFile(path.basename(p), "skipped-no-tool", "ffmpeg/ffprobe nicht gefunden");
      }
      if (pkg) {
        this.failedAudioStripPathsByPackage.delete(pkg.id);
      }
      writeSummary();
      return 0;
    }
    logger.info(`Tonspur-Bereinigung: ffmpeg=${tooling.ffmpeg} ffprobe=${tooling.ffprobe}`);

    const mode: GermanAudioMode = this.settings.germanAudioMode === "first" ? "first" : "tag";
    let processed = 0;
    let failed = 0;
    const failedPaths = new Set<string>();
    for (const [index, sourcePath] of targets.entries()) {
      if (shouldAbort?.() || signal?.aborted) {
        return processed;
      }
      const sourceFileKey = pathKey(sourcePath);
      if (this.activeRemuxFilePaths.has(sourceFileKey)) {
        continue;
      }
      if (!await this.existsAsync(sourcePath)) {
        continue;
      }
      onProgress?.(index + 1, targets.length);
      if (!await this.canPostProcessMediaFile(pkg, sourcePath)) continue;
      this.activeRemuxFilePaths.add(sourceFileKey);
      const sourceName = path.basename(sourcePath);
      const remuxStartedAt = nowMs();
      let result: VideoProcessResult | null = null;
      let remuxLease: DiskReservationLease | null = null;
      try {
        try {
          const sourceBytes = (await fs.promises.stat(sourcePath)).size;
          const cleaned = await this.audioCleanedVideo(sourcePath);
          if (cleaned) {
            result = {
              action: "remuxed",
              reason: `${cleaned.reason}, beim Entpacken`,
              keptTrackIndex: cleaned.keptTrackIndex,
              totalAudioTracks: cleaned.totalAudioTracks,
              audioLanguages: cleaned.audioLanguages
            };
          }
          const canWaitForDisk = this.session.running || this.hasAnyDeferredPostProcessPending();
          const maxDiskAttempts = cleaned ? 0 : canWaitForDisk ? 4 : 1;
          for (let diskAttempt = 1; diskAttempt <= maxDiskAttempts; diskAttempt += 1) {
            if (shouldAbort?.() || signal?.aborted) {
              result = { action: "aborted", reason: "aborted" };
              break;
            }
            try {
              remuxLease = await this.diskReservations.reserve({
                phase: "remux",
                ownerId: pkg?.id || sourcePath,
                targetPath: sourcePath,
                requiredBytes: sourceBytes
              });
              break;
            } catch (error) {
              if (error instanceof DiskCapacityError) {
                this.diskWaitEvents = [{
                  ...error.event,
                  ...(pkg ? { packageId: pkg.id } : {})
                }];
                if (diskAttempt >= maxDiskAttempts) {
                  result = { action: "skipped-no-space", reason: "zu wenig freier Speicher fuer Remux" };
                  break;
                }
                const waitMs = Math.max(10, Math.min(this.remuxDiskRetryDelayMs, Math.max(10, error.event.retryAt - nowMs())));
                const waitUntil = nowMs() + waitMs;
                while (nowMs() < waitUntil) {
                  if (shouldAbort?.() || signal?.aborted) {
                    result = { action: "aborted", reason: "aborted" };
                    break;
                  }
                  await sleep(Math.min(250, Math.max(5, waitUntil - nowMs())));
                }
                if (result) {
                  break;
                }
                continue;
              }
              throw error;
            }
          }
          if (!result) {
            result = await processVideoFile(sourcePath, { mode, cpuPriority: this.settings.extractCpuPriority, signal });
          }
        } catch (error) {
          result = { action: "error", reason: "exception", error: compactErrorText(error) };
        } finally {
          remuxLease?.release();
        }
        if (!result) {
          result = { action: "error", reason: "exception", error: "Unbekannter Remux-Status" };
        }
        if (result.action === "aborted") {
          if (pkg) {
            const completedAt = nowMs();
            this.upsertRemuxOperation(pkg, {
              id: uuidv4(),
              fileName: sourceName,
              startedAt: remuxStartedAt,
              completedAt,
              durationMs: Math.max(0, completedAt - remuxStartedAt),
              status: "cancelled",
              errorCategory: "aborted"
            });
          }
          return processed;
        }
        const langs = (result.audioLanguages || []).join(",");
        if (pkg) {
          const level = result.action === "error" ? "WARN" : "INFO";
          const resolved = this.inferItemForMediaLog(pkg, sourcePath, sourceName);
          this.logRenameProcess(pkg, level, "audio-strip", `Tonspur: ${result.action} (${result.reason})`, {
            sourceName,
            keptTrack: result.keptTrackIndex,
            audioTracks: result.totalAudioTracks,
            languages: langs || undefined,
            ...(result.error ? { error: result.error } : {})
          }, resolved.item, resolved.matchedBy);
        }
        recordFile(sourceName, result.action, result.error ? `${result.reason} — ${result.error}` : result.reason, langs || undefined);
        if (result.action === "error") {
          failed += 1;
          summary.failed += 1;
          failedPaths.add(pathKey(sourcePath));
          logger.warn(`Tonspur-Bereinigung FEHLER: ${sourceName} - ${result.reason}${result.error ? ` - ${result.error}` : ""} (Spuren: ${langs || "?"}, ${result.totalAudioTracks ?? "?"} Audio)`);
        } else if (result.action === "remuxed") {
          processed += 1;
          summary.remuxed += 1;
          logger.info(`Tonspur-Bereinigung OK: ${sourceName} - Spur ${result.keptTrackIndex} behalten (${langs || "?"})`);
        } else if (result.action === "kept-single") {
          summary.keptSingle += 1;
        } else if (result.action === "skipped-no-german") {
          summary.skippedNoGerman += 1;
          logger.info(`Tonspur-Bereinigung uebersprungen (kein Deutsch-Tag, Spuren: ${langs || "?"}): ${sourceName}`);
        } else if (result.action === "skipped-no-space") {
          summary.failed += 1;
          failedPaths.add(pathKey(sourcePath));
          logger.warn(`Tonspur-Bereinigung uebersprungen (zu wenig Speicher): ${sourceName}`);
        } else if (result.action === "skipped-no-tool") {
          summary.skippedNoTool += 1;
        } else {
          summary.failed += 1;
          failedPaths.add(pathKey(sourcePath));
        }
        if (result.action === "remuxed" || result.action === "kept-single") {
          const commitEpisode = async (): Promise<void> => {
            const root = this.mediaExtractionRoot(pkg, sourcePath);
            if (root) await recordVerifiedExtractionOutput(root, sourcePath);
            const renamedPath = await this.stripDualLangFromFileName(sourcePath, pkg);
            if (
              options?.streamToLibrary
              && pkg
              && this.settings.collectMkvToLibrary
              && !shouldAbort?.()
              && !signal?.aborted
              && (!hasDualLangMarker(path.basename(renamedPath)) || !isRemuxableVideoFile(path.basename(renamedPath)))
            ) {
              await this.streamSingleEpisodeToLibrary(pkg.id, pkg, renamedPath, extractDir, shouldAbort, Boolean(options.deferFreshFiles));
            }
          };
          if (pkg) {
            await this.chainPackageFileOp(pkg.id, commitEpisode);
          } else {
            await commitEpisode();
          }
        } else if (
          result.action === "skipped-no-german"
          && options?.streamToLibrary
          && !options.deferFreshFiles
          && pkg
          && this.settings.collectMkvToLibrary
          && !shouldAbort?.()
          && !signal?.aborted
        ) {
          await this.chainPackageFileOp(pkg.id, () =>
            this.streamSingleEpisodeToLibrary(pkg.id, pkg, sourcePath, extractDir, shouldAbort, false)
          );
        }
        if (pkg) {
          const completedAt = nowMs();
          const failedOperation = result.action === "error" || result.action === "skipped-no-space";
          const errorCategory = result.action === "skipped-no-space"
            ? projectPackageFailureCategory("remux", "disk_full")
            : failedOperation
              ? projectPackageFailureCategory("remux", result.error || result.reason)
              : "";
          this.upsertRemuxOperation(pkg, {
            id: uuidv4(),
            fileName: result.action === "remuxed" || result.action === "kept-single" ? stripDualLangMarker(sourceName) : sourceName,
            startedAt: remuxStartedAt,
            completedAt,
            durationMs: Math.max(0, completedAt - remuxStartedAt),
            status: failedOperation ? "failed" : "completed",
            errorCategory
          });
        }
      } finally {
        this.activeRemuxFilePaths.delete(sourceFileKey);
      }
    }
    if (pkg) {
      if (failedPaths.size > 0) {
        this.failedAudioStripPathsByPackage.set(pkg.id, failedPaths);
      } else {
        this.failedAudioStripPathsByPackage.delete(pkg.id);
      }
    }
    writeSummary();
    logger.info(`Tonspur-Bereinigung fertig: ${processed} verarbeitet, ${failed} Fehler von ${targets.length} Kandidaten in ${extractDir}`);
    if (pkg) {
      this.logRenameProcess(pkg, failed > 0 ? "WARN" : "INFO", "audio-strip", "Tonspur-Bereinigung fertig", { processed, failed, candidates: targets.length });
    }
    return processed;
  }

  private async stripDualLangFromFileName(sourcePath: string, pkg?: PackageEntry): Promise<string> {
    const dir = path.dirname(sourcePath);
    const name = path.basename(sourcePath);
    const newName = stripDualLangMarker(name);
    if (newName === name) {
      return sourcePath;
    }
    const targetPath = path.join(dir, newName);
    if (pathKey(targetPath) !== pathKey(sourcePath) && await this.existsAsync(targetPath)) {
      logger.warn(`.DL.-Strip uebersprungen (Ziel existiert): ${newName}`);
      return sourcePath;
    }
    try {
      await this.renamePathWithExdevFallback(sourcePath, targetPath, { label: "audio-strip" });
      await this.moveMediaOutputVerification(pkg, sourcePath, targetPath);
      await this.renameCompanionFiles(sourcePath, targetPath, pkg);
      if (pkg) {
        const resolved = this.inferItemForMediaLog(pkg, targetPath, path.basename(targetPath));
        this.logRenameProcess(pkg, "INFO", "audio-strip", ".DL. aus Dateiname entfernt", { sourcePath, targetPath }, resolved.item, resolved.matchedBy);
      }
      return targetPath;
    } catch (error) {
      logger.warn(`.DL.-Strip fehlgeschlagen (${name}): ${compactErrorText(error)}`);
      return sourcePath;
    }
  }

  private async autoRenameExtractedVideoFilesImpl(
    extractDir: string,
    pkg?: PackageEntry,
    shouldAbort?: () => boolean,
    treatFilesAsStable = false
  ): Promise<number> {
    if (!this.settings.autoRename4sf4sj) {
      return 0;
    }

    const mkvLibraryDir = String(this.settings.mkvLibraryDir || "").trim();
    if (mkvLibraryDir) {
      const sameOrLibraryInside = isPathInsideDir(mkvLibraryDir, extractDir);
      const extractInsideLibrary = isPathInsideDir(extractDir, mkvLibraryDir);
      if (sameOrLibraryInside || extractInsideLibrary) {
        logger.warn(`Auto-Rename ABGEBROCHEN: extractDir=${extractDir} ueberlappt mit mkvLibraryDir=${mkvLibraryDir} — Cross-Package Korruption verhindert`);
        if (pkg) {
          this.logPackageForPackage(pkg, "ERROR", "Auto-Rename abgebrochen: extractDir ueberlappt mit MKV-Bibliothek", {
            extractDir,
            mkvLibraryDir
          });
        }
        return 0;
      }
    }

    const videoFiles = await this.collectVideoFiles(extractDir);
    logger.info(`Auto-Rename: ${videoFiles.length} Video-Dateien gefunden in ${extractDir}`);
    if (pkg) {
      this.logPackageForPackage(pkg, "INFO", "Auto-Rename Scan gestartet", {
        extractDir,
        videoFiles: videoFiles.length
      });
      this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename Scan gestartet", {
        extractDir,
        videoFiles: videoFiles.length
      });
    }
    let renamed = 0;

    const sampleTokenRe = /(^|[._\-\s])sample([._\-\s]|$)/i;
    const sampleDirNames = new Set(["sample", "samples"]);
    const sampleSuffixRe = /[._\-]s$/i;
    const FILE_STABILIZE_MIN_AGE_MS = this.fileStabilizeMinAgeMs;
    for (const sourcePath of videoFiles) {
      if (shouldAbort?.()) {
        return renamed;
      }
      if (!await this.canPostProcessMediaFile(pkg, sourcePath)) continue;
      const sourceName = path.basename(sourcePath);
      const sourceExt = path.extname(sourceName);
      const sourceBaseName = path.basename(sourceName, sourceExt);
      const parentDirName = path.basename(path.dirname(sourcePath)).toLowerCase();

      let sourceStat: fs.Stats | null = null;
      try {
        sourceStat = await fs.promises.stat(sourcePath);
      } catch {
        continue;
      }
      const now = Date.now();
      const ageMs = now - sourceStat.mtimeMs;
      if (!treatFilesAsStable && ageMs >= 0 && ageMs < FILE_STABILIZE_MIN_AGE_MS) {
        logger.info(`Auto-Rename: ${sourceName} uebersprungen — Datei noch frisch (${Math.floor(ageMs)}ms), wird beim naechsten Scan behandelt`);
        continue;
      }

      const SAMPLE_MAX_BYTES = 150 * 1024 * 1024;
      const looksLikeSampleByName = sampleTokenRe.test(sourceBaseName) || sampleSuffixRe.test(sourceBaseName);
      const insideSampleDir = sampleDirNames.has(parentDirName);
      if (insideSampleDir) {
        continue;
      }
      if (looksLikeSampleByName) {
        if (sourceStat.size <= SAMPLE_MAX_BYTES) {
          continue;
        }
        logger.info(`Auto-Rename: ${sourceName} matcht Sample-Pattern, aber Groesse ${Math.round(sourceStat.size / (1024 * 1024))} MB > Schwelle — wird als echter Inhalt behandelt`);
      }
      if (isBonusContent(sourcePath, extractDir, sourceBaseName)) {
        continue;
      }
      const folderCandidates = this.autoRenameFolderCandidates(sourcePath, extractDir, pkg);
      const decision = decideAutoRenameBaseName(
        folderCandidates,
        sourceName,
        sourceBaseName,
        path.basename(path.dirname(sourcePath)),
        path.basename(extractDir)
      );
      let targetBaseName: string | null = decision.kind === "rename" ? decision.baseName : (decision.targetBaseName ?? null);
      const resolveRenameItem = (...extra: Array<string | null | undefined>): { item: DownloadItem | null; matchedBy: string | null } => {
        if (!pkg) {
          return { item: null, matchedBy: null };
        }
        return this.inferItemForMediaLog(pkg, sourcePath, sourceName, folderCandidates.join(" "), targetBaseName || "", ...extra);
      };
      if (decision.kind === "skip" && decision.reason === "source-better") {
        logger.info(`Auto-Rename uebersprungen: Source "${sourceBaseName}" ist bereits aussagekraeftiger als computed Target "${decision.targetBaseName}"`);
        if (pkg) {
          const resolved = resolveRenameItem();
          this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename uebersprungen: Source schon besser als computed Target", {
            sourcePath,
            sourceName,
            sourceBaseName,
            targetBaseName: decision.targetBaseName,
            folders: folderCandidates.join(", ")
          }, resolved.item, resolved.matchedBy);
        }
        continue;
      }
      if (decision.kind === "skip" && decision.reason === "token-loss") {
        logger.warn(`Auto-Rename Safety: Skipping rename - target wuerde Episode-Token verlieren (source=${sourceBaseName}, target=${decision.targetBaseName})`);
        if (pkg) {
          const resolved = resolveRenameItem();
          this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename uebersprungen: Episode-Token wuerde verloren gehen", {
            sourcePath,
            sourceName,
            sourceEpisodeToken: decision.sourceEpisodeToken,
            targetBaseName: decision.targetBaseName
          }, resolved.item, resolved.matchedBy);
        }
        continue;
      }
      if (decision.kind === "skip" && decision.reason === "token-mismatch") {
        logger.warn(`Auto-Rename Safety: Skipping rename - Episode-Token Mismatch (source=${decision.sourceEpisodeToken}, target=${decision.targetEpisodeToken})`);
        if (pkg) {
          const resolved = resolveRenameItem();
          this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename uebersprungen: Episode-Token Mismatch", {
            sourcePath,
            sourceName,
            sourceEpisodeToken: decision.sourceEpisodeToken,
            targetEpisodeToken: decision.targetEpisodeToken,
            targetBaseName: decision.targetBaseName
          }, resolved.item, resolved.matchedBy);
        }
        continue;
      }
      if (decision.kind === "rename" && decision.note === "token-inserted") {
        logger.info(`Auto-Rename Safety: Episode-Token in Target eingefuegt -> ${decision.baseName}`);
      } else if (decision.kind === "rename" && decision.note === "token-applyToken") {
        logger.info(`Auto-Rename Safety: Episode-Token via applyToken -> ${decision.baseName}`);
      } else if (decision.kind === "rename" && decision.note === "folder-override") {
        const parentFolderName = path.basename(path.dirname(sourcePath));
        logger.info(`Auto-Rename: source-Token ${decision.sourceEpisodeToken} ignoriert, Folder-Token ${decision.targetEpisodeToken} ist authoritativ (vermutlich obfuskierter Dateiname in ${parentFolderName})`);
        if (pkg) {
          const resolved = resolveRenameItem();
          this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename: Folder-Token uebersteuert obfuskierten Datei-Token", {
            sourcePath,
            sourceName,
            sourceEpisodeToken: decision.sourceEpisodeToken,
            targetEpisodeToken: decision.targetEpisodeToken,
            parentFolder: parentFolderName,
            targetBaseName: decision.baseName
          }, resolved.item, resolved.matchedBy);
        }
      }
      if (!targetBaseName) {
        if (pkg) {
          this.logPackageForPackage(pkg, "WARN", "Auto-Rename übersprungen: kein Zielname", {
            sourceName,
            sourceBaseName,
            folders: folderCandidates.join(", ")
          });
          const resolved = resolveRenameItem();
          this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename übersprungen: kein Zielname", {
            sourcePath,
            sourceName,
            sourceBaseName,
            folders: folderCandidates.join(", ")
          }, resolved.item, resolved.matchedBy);
        }
        logger.info(`Auto-Rename: kein Zielname für ${sourceName} (folders=${folderCandidates.join(", ")})`);
        continue;
      }

      if (
        this.settings.keepGermanAudioOnly
        && !hasDualLangMarker(sourceName)
        && hasDualLangMarker(targetBaseName)
        && stripDualLangMarker(targetBaseName).toLowerCase() === sourceBaseName.toLowerCase()
      ) {
        targetBaseName = stripDualLangMarker(targetBaseName);
      }

      let targetPath = this.buildSafeAutoRenameTargetPath(sourcePath, targetBaseName, sourceExt);
      if (!targetPath) {
        const fallbackBaseName = this.buildShortPackageFallbackBaseName(folderCandidates, sourceBaseName, targetBaseName);
        if (fallbackBaseName) {
          targetPath = this.buildSafeAutoRenameTargetPath(sourcePath, fallbackBaseName, sourceExt);
          if (targetPath) {
            logger.warn(`Auto-Rename Fallback wegen Pfadlänge: ${sourceName} -> ${path.basename(targetPath)}`);
            if (pkg) {
              const resolved = resolveRenameItem(targetPath, fallbackBaseName);
              this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename Fallback wegen Pfadlänge gewählt", {
                sourcePath,
                sourceName,
                targetPath,
                targetBaseName,
                fallbackBaseName
              }, resolved.item, resolved.matchedBy);
            }
          }
        }
        if (!targetPath) {
          const veryShortFallback = this.buildVeryShortPackageFallbackBaseName(folderCandidates, sourceBaseName, targetBaseName);
          if (veryShortFallback) {
            targetPath = this.buildSafeAutoRenameTargetPath(sourcePath, veryShortFallback, sourceExt);
            if (targetPath) {
              logger.warn(`Auto-Rename Kurz-Fallback wegen Pfadlänge: ${sourceName} -> ${path.basename(targetPath)}`);
              if (pkg) {
                const resolved = resolveRenameItem(targetPath, veryShortFallback);
                this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename Kurz-Fallback wegen Pfadlänge gewählt", {
                  sourcePath,
                  sourceName,
                  targetPath,
                  targetBaseName,
                  fallbackBaseName: veryShortFallback
                }, resolved.item, resolved.matchedBy);
              }
            }
          }
        }
      }
      if (!targetPath) {
        if (pkg) {
          this.logPackageForPackage(pkg, "WARN", "Auto-Rename übersprungen: Zielpfad ungültig", {
            sourceName,
            sourceBaseName,
            targetBaseName
          });
          const resolved = resolveRenameItem();
          this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename übersprungen: Zielpfad ungültig", {
            sourcePath,
            sourceName,
            sourceBaseName,
            targetBaseName
          }, resolved.item, resolved.matchedBy);
        }
        logger.warn(`Auto-Rename übersprungen (Zielpfad zu lang/ungültig): ${sourcePath}`);
        continue;
      }
      if (targetPath === sourcePath) {
        if (pkg) {
          const resolved = resolveRenameItem(targetPath);
          this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename übersprungen: Name bereits passend", {
            sourcePath,
            sourceName,
            targetPath,
            targetBaseName
          }, resolved.item, resolved.matchedBy);
        }
        continue;
      }
      if (pathKey(targetPath) === pathKey(sourcePath) && targetPath !== sourcePath) {
        try {
          await this.renamePathWithExdevFallback(sourcePath, targetPath, { label: "auto-rename (Schreibweise)" });
          await this.moveMediaOutputVerification(pkg, sourcePath, targetPath);
          renamed += 1;
          if (pkg) {
            const resolved = resolveRenameItem(targetPath);
            this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename (Casing korrigiert)", {
              sourcePath,
              sourceName,
              targetPath,
              targetBaseName
            }, resolved.item, resolved.matchedBy);
          }
          logger.info(`Auto-Rename Casing: ${sourcePath} -> ${targetPath}`);
        } catch (err) {
          logger.warn(`Auto-Rename Casing fehlgeschlagen: ${sourcePath} -> ${targetPath}: ${compactErrorText(err as Error)}`);
        }
        continue;
      }
      if (await this.existsAsync(targetPath)) {
        const targetDir = path.dirname(targetPath);
        const targetExt = path.extname(targetPath);
        const targetBase = path.basename(targetPath, targetExt);
        let resolvedTarget: string | null = null;
        for (let suffixN = 2; suffixN <= 99; suffixN += 1) {
          const candidate = path.join(targetDir, `${targetBase}.${suffixN}${targetExt}`);
          if (pathKey(candidate) === pathKey(sourcePath)) {
            continue;
          }
          if (!(await this.existsAsync(candidate))) {
            resolvedTarget = candidate;
            break;
          }
        }
        if (!resolvedTarget) {
          if (pkg) {
            this.logPackageForPackage(pkg, "WARN", "Auto-Rename übersprungen: Ziel existiert (>99 Varianten belegt)", {
              sourceName,
              targetPath
            });
            const resolved = resolveRenameItem(targetPath);
            this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename übersprungen: Ziel existiert", {
              sourcePath,
              sourceName,
              targetPath,
              targetBaseName
            }, resolved.item, resolved.matchedBy);
          }
          logger.warn(`Auto-Rename übersprungen (Ziel existiert, >99 Varianten belegt): ${targetPath}`);
          continue;
        }
        if (pkg) {
          this.logPackageForPackage(pkg, "INFO", "Auto-Rename mit Suffix (Ziel existierte)", {
            sourceName,
            originalTarget: targetPath,
            resolvedTarget
          });
        }
        logger.info(`Auto-Rename mit Suffix: Ziel ${path.basename(targetPath)} existierte → benutze ${path.basename(resolvedTarget)}`);
        targetPath = resolvedTarget;
      }

      try {
        await this.renamePathWithExdevFallback(sourcePath, targetPath, { label: "auto-rename" });
        await this.moveMediaOutputVerification(pkg, sourcePath, targetPath);
        if (pkg) {
          this.logPackageForPackage(pkg, "INFO", "Auto-Rename durchgeführt", {
            sourcePath,
            targetPath,
            sourceName
          });
          const resolved = resolveRenameItem(targetPath);
          this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename durchgeführt", {
            sourcePath,
            targetPath,
            sourceName,
            targetBaseName,
            folders: folderCandidates.join(", ")
          }, resolved.item, resolved.matchedBy);
        }
        logger.info(`Auto-Rename: ${sourceName} -> ${path.basename(targetPath)}`);
        renamed += 1;
        await this.renameCompanionFiles(sourcePath, targetPath, pkg);
      } catch (error) {
        if (this.isPathLengthRenameError(error)) {
          const fallbackCandidates = [
            this.buildShortPackageFallbackBaseName(folderCandidates, sourceBaseName, targetBaseName),
            this.buildVeryShortPackageFallbackBaseName(folderCandidates, sourceBaseName, targetBaseName)
          ].filter((value): value is string => Boolean(value));
          let fallbackRenamed = false;
          for (const fallbackBaseName of fallbackCandidates) {
            const fallbackPath = this.buildSafeAutoRenameTargetPath(sourcePath, fallbackBaseName, sourceExt);
            if (!fallbackPath || pathKey(fallbackPath) === pathKey(sourcePath)) {
              continue;
            }
            if (await this.existsAsync(fallbackPath)) {
              continue;
            }
            try {
              await this.renamePathWithExdevFallback(sourcePath, fallbackPath, { label: "auto-rename (Pfadlaenge-Fallback)" });
              await this.moveMediaOutputVerification(pkg, sourcePath, fallbackPath);
              logger.warn(`Auto-Rename Fallback wegen Pfadlänge: ${sourceName} -> ${path.basename(fallbackPath)}`);
              renamed += 1;
              if (pkg) {
                const resolved = resolveRenameItem(fallbackPath, fallbackBaseName);
                this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename Fallback durchgeführt", {
                  sourcePath,
                  sourceName,
                  targetPath: fallbackPath,
                  targetBaseName,
                  fallbackBaseName
                }, resolved.item, resolved.matchedBy);
              }
              fallbackRenamed = true;
              break;
            } catch {
            }
          }
          if (fallbackRenamed) {
            continue;
          }
        }
        logger.warn(`Auto-Rename fehlgeschlagen (${sourceName}): ${compactErrorText(error)}`);
        if (pkg) {
          this.logPackageForPackage(pkg, "WARN", "Auto-Rename fehlgeschlagen", {
            sourceName,
            error: compactErrorText(error)
          });
          const resolved = resolveRenameItem(targetPath);
          this.logRenameProcess(pkg, "WARN", "auto-rename", "Auto-Rename fehlgeschlagen", {
            sourcePath,
            sourceName,
            targetPath,
            targetBaseName,
            folders: folderCandidates.join(", "),
            error: compactErrorText(error)
          }, resolved.item, resolved.matchedBy);
        }
      }
    }

    if (renamed > 0) {
      logger.info(`Auto-Rename (Scene): ${renamed} Datei(en) umbenannt`);
      if (pkg) {
        this.logPackageForPackage(pkg, "INFO", "Auto-Rename abgeschlossen", {
          renamed
        });
        this.logRenameProcess(pkg, "INFO", "auto-rename", "Auto-Rename abgeschlossen", {
          extractDir,
          renamed
        });
      }
    }
    return renamed;
  }

  private async moveFileWithExdevFallback(sourcePath: string, targetPath: string): Promise<void> {
    await this.renamePathWithExdevFallback(sourcePath, targetPath, { label: "mkv-move" });
  }

  private async cleanupArchiveTargetFiles(
    targets: Iterable<string>,
    rootDir: string,
    mode: AppSettings["cleanupMode"],
    shouldAbort?: () => boolean
  ): Promise<number> {
    if (mode === "none" || !rootDir) {
      return 0;
    }
    let removed = 0;
    for (const targetPath of targets) {
      if (shouldAbort?.()) {
        return removed;
      }
      if (!isPathInsideDir(targetPath, rootDir) || !await this.existsAsync(targetPath)) {
        continue;
      }
      try {
        if (mode === "trash") {
          const parsed = path.parse(targetPath);
          const trashDir = path.join(parsed.dir, ".rd-trash");
          await fs.promises.mkdir(trashDir, { recursive: true });
          for (let index = 0; index <= 1000; index += 1) {
            const suffix = index === 0 ? "" : `-${index}`;
            const candidate = path.join(trashDir, `${parsed.base}.${Date.now()}${suffix}`);
            if (await this.existsAsync(candidate)) {
              continue;
            }
            await this.renamePathWithExdevFallback(targetPath, candidate, { label: "archive-trash" });
            removed += 1;
            break;
          }
          continue;
        }
        await rmWithRetry(targetPath, { force: true, shouldAbort });
        removed += 1;
      } catch {
      }
    }
    return removed;
  }

  private async cleanupNonMkvResidualFiles(
    rootDir: string,
    targetDir: string,
    allowSeparateExtractArchiveCleanup = false,
    options: {
      allowAuxiliaryArchiveCleanup?: boolean;
      removeStaleRemuxTemps?: boolean;
      shouldAbort?: () => boolean;
    } = {}
  ): Promise<number> {
    if (!rootDir || !await this.existsAsync(rootDir)) {
      return 0;
    }

    let removed = 0;
    const removedPaths: string[] = [];
    const stack = [rootDir];
    while (stack.length > 0) {
      if (options.shouldAbort?.()) {
        break;
      }
      const current = stack.pop() as string;
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(current), { withFileTypes: true });
      } catch {
        continue;
      }

      const fileNamesLower = allowSeparateExtractArchiveCleanup
        ? new Set(entries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase()))
        : null;

      for (const entry of entries) {
        if (options.shouldAbort?.()) {
          break;
        }
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (isExtractionStagingDirectoryName(entry.name) || isPathInsideDir(fullPath, targetDir)) {
            continue;
          }
          stack.push(fullPath);
          continue;
        }
        if (!entry.isFile() || EXTRACTION_OUTPUT_METADATA_FILE_RE.test(entry.name)) {
          continue;
        }
        const extension = path.extname(entry.name).toLowerCase();
        const isStaleRemuxTemp = Boolean(options.removeStaleRemuxTemps && STALE_REMUX_TEMP_RE.test(entry.name));
        if (SAMPLE_VIDEO_EXTENSIONS.has(extension) && !isStaleRemuxTemp) {
          continue;
        }
        if (isArchiveLikePath(fullPath)) {
          const allowAux = allowSeparateExtractArchiveCleanup || Boolean(options.allowAuxiliaryArchiveCleanup);
          const removableExtractArchive = (allowAux && isAuxiliaryArchivePath(fullPath, rootDir))
            || (allowSeparateExtractArchiveCleanup && isOrphanSplitArchiveFile(entry.name, fileNamesLower as Set<string>));
          if (!removableExtractArchive) {
            continue;
          }
        }
        try {
          await rmWithRetry(fullPath, { force: true, shouldAbort: options.shouldAbort });
          removed += 1;
          removedPaths.push(fullPath);
        } catch {
        }
      }
    }

    if (removedPaths.length > 0) {
      await forgetVerifiedExtractionOutputs(rootDir, removedPaths).catch(() => {});
    }

    return removed;
  }

  private async cleanupRemainingArchiveArtifacts(packageDir: string, shouldAbort?: () => boolean): Promise<number> {
    if (this.settings.cleanupMode === "none") {
      return 0;
    }
    if (shouldAbort?.()) {
      return 0;
    }
    const candidates = await findArchiveCandidates(packageDir);
    if (candidates.length === 0) {
      return 0;
    }

    let removed = 0;
    const dirFilesCache = new Map<string, string[]>();
    const targets = new Set<string>();
    for (const sourceFile of candidates) {
      if (shouldAbort?.()) {
        return removed;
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

    for (const targetPath of targets) {
      if (shouldAbort?.()) {
        return removed;
      }
      try {
        if (!await this.existsAsync(targetPath)) {
          continue;
        }
        if (this.settings.cleanupMode === "trash") {
          const parsed = path.parse(targetPath);
          const trashDir = path.join(parsed.dir, ".rd-trash");
          await fs.promises.mkdir(trashDir, { recursive: true });
          let moved = false;
          for (let index = 0; index <= 1000; index += 1) {
            const suffix = index === 0 ? "" : `-${index}`;
            const candidate = path.join(trashDir, `${parsed.base}.${Date.now()}${suffix}`);
            if (await this.existsAsync(candidate)) {
              continue;
            }
            await this.renamePathWithExdevFallback(targetPath, candidate, { label: "mkv-move (Konflikt-Aufloesung)" });
            moved = true;
            break;
          }
          if (moved) {
            removed += 1;
          }
          continue;
        }
        await rmWithRetry(targetPath, { force: true, shouldAbort });
        removed += 1;
      } catch {
      }
    }

    return removed;
  }

  private hasDeferredPostProcessPending(packageId: string): boolean {
    if ((this.packageDeferredPostProcessTasks.get(packageId)?.size || 0) > 0) {
      return true;
    }
    if ((this.packageHybridPostProcessTasks.get(packageId)?.size || 0) > 0) {
      return true;
    }
    const controller = this.packageDeferredPostProcessAbortControllers.get(packageId);
    if (controller && !controller.signal.aborted) {
      return true;
    }
    const hybridSet = this.packageHybridPostProcessControllers.get(packageId);
    if (hybridSet) {
      for (const c of hybridSet) {
        if (!c.signal.aborted) {
          return true;
        }
      }
    }
    return false;
  }

  private hasAnyDeferredPostProcessPending(): boolean {
    for (const tasks of this.packageDeferredPostProcessTasks.values()) {
      if (tasks.size > 0) return true;
    }
    for (const tasks of this.packageHybridPostProcessTasks.values()) {
      if (tasks.size > 0) return true;
    }
    for (const controller of this.packageDeferredPostProcessAbortControllers.values()) {
      if (!controller.signal.aborted) {
        return true;
      }
    }
    for (const hybridSet of this.packageHybridPostProcessControllers.values()) {
      for (const c of hybridSet) {
        if (!c.signal.aborted) {
          return true;
        }
      }
    }
    return false;
  }

  private buildCollectFolderCandidates(sourcePath: string, sourceRoot: string, pkg: PackageEntry): string[] {
    const folderCandidates: string[] = [];
    let currentDir = path.dirname(sourcePath);
    while (currentDir && isPathInsideDir(currentDir, sourceRoot)) {
      folderCandidates.push(path.basename(currentDir));
      const parent = path.dirname(currentDir);
      if (!parent || parent === currentDir) {
        break;
      }
      currentDir = parent;
    }
    const seen = new Set(folderCandidates.map((c) => c.toLowerCase()));
    const rootBase = path.basename(sourceRoot || "");
    if (rootBase && !seen.has(rootBase.toLowerCase())) {
      folderCandidates.push(rootBase);
      seen.add(rootBase.toLowerCase());
    }
    const outputBase = path.basename(pkg.outputDir || "");
    if (outputBase && !seen.has(outputBase.toLowerCase())) {
      folderCandidates.push(outputBase);
    }
    return folderCandidates;
  }

  private deriveCleanCollectFileName(sourcePath: string, sourceRoot: string, pkg: PackageEntry): string | null {
    if (!this.settings.autoRename4sf4sj) {
      return null;
    }
    const parsed = path.parse(path.basename(sourcePath));
    const sourceExt = parsed.ext || ".mkv";
    const folderCandidates = this.buildCollectFolderCandidates(sourcePath, sourceRoot, pkg);
    const decision = decideAutoRenameBaseName(
      folderCandidates,
      path.basename(sourcePath),
      parsed.name,
      path.basename(path.dirname(sourcePath)),
      path.basename(sourceRoot || "")
    );
    if (decision.kind !== "rename") {
      return null;
    }
    const cleanBase = sanitizeFilename(decision.baseName);
    if (!cleanBase) {
      return null;
    }
    // Safety net: collect derives names from folder tokens that may still carry
    // ".DL.". When German-audio-only is on, never reintroduce the marker the
    // audio step already stripped from the file.
    const cleanFileName = this.settings.keepGermanAudioOnly
      ? stripDualLangMarker(`${cleanBase}${sourceExt}`)
      : `${cleanBase}${sourceExt}`;
    if (cleanFileName.toLowerCase() === path.basename(sourcePath).toLowerCase()) {
      return null;
    }
    return cleanFileName;
  }

  private async buildUniqueFlattenTargetPath(targetDir: string, sourcePath: string, reserved: Set<string>, desiredFileName?: string): Promise<string> {
    const parsed = path.parse(desiredFileName && desiredFileName.trim() ? desiredFileName : path.basename(sourcePath));
    const extension = parsed.ext || ".mkv";
    const baseName = sanitizeFilename(parsed.name || "video");

    let index = 1;
    const MAX_ATTEMPTS = 10000;
    while (index <= MAX_ATTEMPTS) {
      const candidateName = index <= 1
        ? `${baseName}${extension}`
        : `${baseName} (${index})${extension}`;
      const candidatePath = path.join(targetDir, candidateName);
      const candidateKey = pathKey(candidatePath);
      if (reserved.has(candidateKey)) {
        index += 1;
        continue;
      }
      if (!await this.existsAsync(candidatePath)) {
        reserved.add(candidateKey);
        return candidatePath;
      }
      index += 1;
    }
    const fallbackName = `${baseName} (${Date.now()})${extension}`;
    const fallbackPath = path.join(targetDir, fallbackName);
    reserved.add(pathKey(fallbackPath));
    return fallbackPath;
  }

  private async moveSingleMkvFileToLibrary(
    packageId: string,
    pkg: PackageEntry,
    sourcePath: string,
    sourceRoot: string,
    targetDir: string,
    reservedTargets: Set<string>,
    options: {
      shouldAbort?: () => boolean;
      deferFreshFiles?: boolean;
      skipFreshCheck?: boolean;
    } = {}
  ): Promise<{ outcome: "moved" | "duplicate" | "skipped" | "failed"; sourceArtifactsChanged: boolean; sourceCleanupRelevant: boolean }> {
    const { shouldAbort, deferFreshFiles = false, skipFreshCheck = false } = options;
    if (shouldAbort?.()) {
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }
    if (!await this.canPostProcessMediaFile(pkg, sourcePath)) {
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }
    if (isPathInsideDir(sourcePath, targetDir)) {
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }

    let sourceSize = 0;
    let sourceMtimeMs = 0;
    try {
      const stat = await fs.promises.stat(sourcePath);
      sourceSize = stat.size;
      sourceMtimeMs = stat.mtimeMs;
    } catch {
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }
    if (!skipFreshCheck && deferFreshFiles && this.fileStabilizeMinAgeMs > 0) {
      const ageMs = Date.now() - sourceMtimeMs;
      if (ageMs >= 0 && ageMs < this.fileStabilizeMinAgeMs) {
        logger.info(`MKV-Sammelordner: ${path.basename(sourcePath)} uebersprungen — Datei noch frisch (${Math.floor(ageMs)}ms), wird nach Stabilisierung gesammelt`);
        return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
      }
    }
    if (this.settings.keepGermanAudioOnly) {
      const baseName = path.basename(sourcePath);
      if (isRemuxableVideoFile(baseName) && hasDualLangMarker(baseName)) {
        if (deferFreshFiles) {
          logger.info(`MKV-Sammelordner: ${baseName} uebersprungen - .DL. noch nicht tonspur-bereinigt (Race-Schutz), wird im finalen Durchlauf gesammelt`);
          return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
        }
        const failedAudioPaths = this.failedAudioStripPathsByPackage.get(packageId);
        const failedInMap = Boolean(failedAudioPaths?.has(pathKey(sourcePath)));
        const failedInSummary = Boolean(pkg.audioStripSummary?.files?.some((entry) =>
          entry.name.toLowerCase() === baseName.toLowerCase()
          && (entry.action === "error" || entry.action === "skipped-no-space")
        ));
        if (failedInMap || failedInSummary) {
          logger.warn(`MKV-Sammelordner: ${baseName} uebersprungen - Tonspur-Bereinigung fehlgeschlagen, unbereinigte .DL.-Datei verbleibt im Entpack-Ordner`);
          const resolved = this.inferItemForMediaLog(pkg, sourcePath, baseName, targetDir);
          this.logRenameProcess(pkg, "WARN", "mkv-move", "MKV uebersprungen: Tonspur-Bereinigung fehlgeschlagen", {
            sourcePath,
            targetDir
          }, resolved.item, resolved.matchedBy);
          return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
        }
      }
    }
    if (sourceSize === 0) {
      logger.warn(`MKV-Sammelordner: überspringe 0-Byte-Datei ${path.basename(sourcePath)}`);
      const resolved = this.inferItemForMediaLog(pkg, sourcePath, path.basename(sourcePath), targetDir);
      this.logRenameProcess(pkg, "WARN", "mkv-move", "MKV übersprungen: 0-Byte-Datei", {
        sourcePath,
        targetDir,
        sourceSize
      }, resolved.item, resolved.matchedBy);
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }

    const derivedFileName = this.deriveCleanCollectFileName(sourcePath, sourceRoot, pkg);
    const desiredFileName = derivedFileName || path.basename(sourcePath);
    if (derivedFileName) {
      const resolvedDerive = this.inferItemForMediaLog(pkg, sourcePath, path.basename(sourcePath), targetDir);
      this.logRenameProcess(pkg, "INFO", "mkv-move", "MKV-Name beim Sammeln aus Ordnerkontext abgeleitet (Auto-Rename hatte Datei nicht erfasst)", {
        sourcePath,
        rohName: path.basename(sourcePath),
        sauberName: derivedFileName
      }, resolvedDerive.item, resolvedDerive.matchedBy);
    }

    const idealTargetPath = path.join(targetDir, desiredFileName);
    try {
      const existingStat = await fs.promises.stat(idealTargetPath);
      if (existingStat.size === sourceSize && await filesHaveEqualContent(sourcePath, idealTargetPath, shouldAbort)) {
        logger.info(`MKV-Sammelordner: Duplikat übersprungen (identischer Inhalt, ${humanSize(sourceSize)}): ${path.basename(sourcePath)}`);
        const resolved = this.inferItemForMediaLog(pkg, sourcePath, path.basename(sourcePath), idealTargetPath);
        this.logRenameProcess(pkg, "INFO", "mkv-move", "MKV-Duplikat übersprungen", {
          sourcePath,
          targetPath: idealTargetPath,
          sourceSize
        }, resolved.item, resolved.matchedBy);
        let sourceArtifactsChanged = false;
        try {
          await unlinkWithRetry(sourcePath, { shouldAbort });
          await this.forgetMediaOutputVerification(pkg, sourcePath);
          sourceArtifactsChanged = true;
        } catch {
        }
        return { outcome: "duplicate", sourceArtifactsChanged, sourceCleanupRelevant: true };
      }
    } catch {
    }

    if (shouldAbort?.()) {
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }
    const targetPath = await this.buildUniqueFlattenTargetPath(targetDir, sourcePath, reservedTargets, desiredFileName);
    if (pathKey(sourcePath) === pathKey(targetPath)) {
      return { outcome: "skipped", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }

    try {
      await this.moveFileWithExdevFallback(sourcePath, targetPath);
      await this.forgetMediaOutputVerification(pkg, sourcePath);
      this.logPackageForPackage(pkg, "INFO", "MKV verschoben", {
        sourcePath,
        targetPath,
        sourceSize
      });
      const resolved = this.inferItemForMediaLog(pkg, sourcePath, path.basename(sourcePath), targetPath);
      this.logRenameProcess(pkg, "INFO", "mkv-move", "MKV verschoben", {
        sourcePath,
        targetPath,
        sourceSize
      }, resolved.item, resolved.matchedBy);
      await this.moveCompanionFiles(sourcePath, targetPath, pkg);
      return { outcome: "moved", sourceArtifactsChanged: true, sourceCleanupRelevant: true };
    } catch (error) {
      this.recordPostProcessFailure(pkg, "postprocess", error);
      logger.warn(`MKV verschieben fehlgeschlagen: ${sourcePath} -> ${targetPath} (${compactErrorText(error)})`);
      this.logPackageForPackage(pkg, "WARN", "MKV verschieben fehlgeschlagen", {
        sourcePath,
        targetPath,
        error: compactErrorText(error)
      });
      const resolved = this.inferItemForMediaLog(pkg, sourcePath, path.basename(sourcePath), targetPath);
      this.logRenameProcess(pkg, "WARN", "mkv-move", "MKV verschieben fehlgeschlagen", {
        sourcePath,
        targetPath,
        sourceSize,
        error: compactErrorText(error)
      }, resolved.item, resolved.matchedBy);
      return { outcome: "failed", sourceArtifactsChanged: false, sourceCleanupRelevant: false };
    }
  }

  private async streamSingleEpisodeToLibrary(
    packageId: string,
    pkg: PackageEntry,
    sourcePath: string,
    sourceRoot: string,
    shouldAbort?: () => boolean,
    deferFreshFiles = false
  ): Promise<boolean> {
    if (!this.settings.collectMkvToLibrary || shouldAbort?.()) {
      return false;
    }
    const targetDirRaw = String(this.settings.mkvLibraryDir || "").trim();
    if (!targetDirRaw || !sourceRoot) {
      return false;
    }
    const targetDir = path.resolve(targetDirRaw);
    if (isPathInsideDir(sourceRoot, targetDir) || isPathInsideDir(targetDir, sourceRoot)) {
      return false;
    }
    const ext = path.extname(sourcePath).toLowerCase();
    if (!SAMPLE_VIDEO_EXTENSIONS.has(ext)) {
      return false;
    }
    const parentDir = path.basename(path.dirname(sourcePath)).toLowerCase();
    const stem = path.parse(path.basename(sourcePath)).name;
    if (["sample", "samples"].includes(parentDir) || /(^|[._\-\s])sample([._\-\s]|$)/i.test(stem)) {
      return false;
    }
    if (isBonusContent(sourcePath, sourceRoot, stem)) {
      return false;
    }
    try {
      await fs.promises.mkdir(targetDir, { recursive: true });
    } catch {
      return false;
    }
    const res = await this.moveSingleMkvFileToLibrary(
      packageId,
      pkg,
      sourcePath,
      sourceRoot,
      targetDir,
      new Set<string>(),
      { shouldAbort, deferFreshFiles, skipFreshCheck: true }
    );
    if (res.outcome === "moved" || res.outcome === "duplicate") {
      const parent = path.dirname(sourcePath);
      if (pathKey(parent) !== pathKey(sourceRoot) && isPathInsideDir(parent, sourceRoot)) {
        await this.removeEmptyDirectoryTree(parent, {
          keepRoot: () => pathKey(parent) === pathKey(sourceRoot) || this.isProtectedWorkspaceRoot(parent),
          shouldAbort
        }).catch(() => 0);
      }
      return true;
    }
    return false;
  }

  private async streamNonDlMkvFilesToLibrary(
    packageId: string,
    pkg: PackageEntry,
    shouldAbort?: () => boolean,
    deferFreshFiles = false
  ): Promise<number> {
    if (!this.settings.collectMkvToLibrary || !pkg.extractDir || shouldAbort?.()) {
      return 0;
    }
    const targetDirRaw = String(this.settings.mkvLibraryDir || "").trim();
    if (!targetDirRaw) {
      return 0;
    }
    const targetDir = path.resolve(targetDirRaw);
    if (isPathInsideDir(pkg.extractDir, targetDir) || isPathInsideDir(targetDir, pkg.extractDir)) {
      return 0;
    }
    if (!await this.existsAsync(pkg.extractDir)) {
      return 0;
    }
    const filesInDir = await this.collectFilesByExtensions(pkg.extractDir, SAMPLE_VIDEO_EXTENSIONS);
    const sampleDirNames = new Set(["sample", "samples"]);
    const sampleTokenRe = /(^|[._\-\s])sample([._\-\s]|$)/i;
    const readyNonDl: string[] = [];
    for (const filePath of filesInDir) {
      if (shouldAbort?.()) {
        return 0;
      }
      const name = path.basename(filePath);
      if (this.settings.keepGermanAudioOnly && isRemuxableVideoFile(name) && hasDualLangMarker(name)) {
        continue;
      }
      const parentDir = path.basename(path.dirname(filePath)).toLowerCase();
      const stem = path.parse(name).name;
      if (sampleDirNames.has(parentDir) || sampleTokenRe.test(stem)) {
        continue;
      }
      if (isBonusContent(filePath, pkg.extractDir, stem)) {
        continue;
      }
      readyNonDl.push(filePath);
    }
    if (readyNonDl.length === 0) {
      return 0;
    }
    try {
      await fs.promises.mkdir(targetDir, { recursive: true });
    } catch {
      return 0;
    }
    const reservedTargets = new Set<string>();
    let streamed = 0;
    for (const sourcePath of readyNonDl) {
      if (shouldAbort?.()) {
        return streamed;
      }
      const res = await this.moveSingleMkvFileToLibrary(
        packageId,
        pkg,
        sourcePath,
        pkg.extractDir,
        targetDir,
        reservedTargets,
        { shouldAbort, deferFreshFiles, skipFreshCheck: !deferFreshFiles }
      );
      if (res.outcome === "moved" || res.outcome === "duplicate") {
        streamed += 1;
        const parent = path.dirname(sourcePath);
        if (pathKey(parent) !== pathKey(pkg.extractDir) && isPathInsideDir(parent, pkg.extractDir)) {
          await this.removeEmptyDirectoryTree(parent, {
            keepRoot: () => pathKey(parent) === pathKey(pkg.extractDir) || this.isProtectedWorkspaceRoot(parent),
            shouldAbort
          }).catch(() => 0);
        }
      }
    }
    return streamed;
  }

  private async collectMkvFilesToLibrary(
    packageId: string,
    pkg: PackageEntry,
    shouldAbort?: () => boolean,
    deferFreshFiles = false,
    options?: { skipFreshCheck?: boolean }
  ): Promise<void> {
    if (!this.settings.collectMkvToLibrary) {
      return;
    }

    const sourceDirCandidates: string[] = [];
    if (this.settings.autoExtract && pkg.extractDir) {
      sourceDirCandidates.push(pkg.extractDir);
    }
    if (pkg.outputDir) {
      sourceDirCandidates.push(pkg.outputDir);
    }
    const sourceDirSeen = new Set<string>();
    const sourceDirsAll: string[] = [];
    for (const dir of sourceDirCandidates) {
      const resolved = path.resolve(dir).toLowerCase();
      if (sourceDirSeen.has(resolved)) continue;
      sourceDirSeen.add(resolved);
      sourceDirsAll.push(dir);
    }

    const targetDirRaw = String(this.settings.mkvLibraryDir || "").trim();
    if (sourceDirsAll.length === 0 || !targetDirRaw) {
      logger.warn(`MKV-Sammelordner übersprungen: pkg=${pkg.name}, ungültiger Pfad`);
      return;
    }
    const targetDir = path.resolve(targetDirRaw);

    const sourceDirs: string[] = [];
    for (const dir of sourceDirsAll) {
      if (isPathInsideDir(dir, targetDir) || isPathInsideDir(targetDir, dir)) {
        logger.warn(`MKV-Sammelordner: Source uebersprungen (ueberlappt mit mkvLibraryDir): pkg=${pkg.name}, dir=${dir}, target=${targetDir}`);
        this.logPackageForPackage(pkg, "WARN", "MKV-Sammelordner: Source uebersprungen (ueberlappt mit MKV-Bibliothek)", {
          sourceDir: dir,
          targetDir
        });
        continue;
      }
      if (!await this.existsAsync(dir)) {
        continue;
      }
      sourceDirs.push(dir);
    }
    if (sourceDirs.length === 0) {
      logger.info(`MKV-Sammelordner: pkg=${pkg.name}, keine nutzbare Quelle (alle Source-Dirs fehlen oder ueberlappen mit Library)`);
      return;
    }

    const cleanupDirCandidate = this.settings.autoExtract ? pkg.extractDir : pkg.outputDir;
    const cleanupDir = (cleanupDirCandidate && sourceDirs.some(
      (d) => path.resolve(d).toLowerCase() === path.resolve(cleanupDirCandidate).toLowerCase()
    )) ? cleanupDirCandidate : null;
    const cleanupDirIsSeparate = Boolean(cleanupDir && pkg.outputDir && pathKey(cleanupDir) !== pathKey(pkg.outputDir));
    const runCleanupDirMaintenance = async (allowResidualArchiveCleanup: boolean): Promise<void> => {
      if (!cleanupDir || !await this.existsAsync(cleanupDir)) {
        return;
      }
      const removeStaleRemuxTemps = !deferFreshFiles && !this.hasActiveRemuxOverlappingDir(packageId, cleanupDir);
      const removedResidual = await this.cleanupNonMkvResidualFiles(
        cleanupDir,
        targetDir,
        allowResidualArchiveCleanup,
        {
          allowAuxiliaryArchiveCleanup: cleanupDirIsSeparate,
          removeStaleRemuxTemps,
          shouldAbort
        }
      );
      if (removedResidual > 0) {
        logger.info(`MKV-Sammelordner entfernte Restdateien: pkg=${pkg.name}, dir=${cleanupDir}, entfernt=${removedResidual}`);
      }
      await pruneVerifiedExtractionOutputs(cleanupDir).catch(() => {});
      const keepRoot = (): boolean => (
        this.isProtectedWorkspaceRoot(cleanupDir)
        || (deferFreshFiles && this.shouldKeepExtractRoot(packageId, pkg, cleanupDir, { excludeOwnHybridTask: true }))
      );
      const removedDirs = await this.removeEmptyDirectoryTree(cleanupDir, { keepRoot, shouldAbort });
      if (removedDirs > 0) {
        logger.info(`MKV-Sammelordner entfernte leere Ordner: pkg=${pkg.name}, dir=${cleanupDir}, entfernt=${removedDirs}`);
      }
      if (!deferFreshFiles && !this.isProtectedWorkspaceRoot(cleanupDir) && await this.existsAsync(cleanupDir)) {
        const blockers = await listBlockingPaths(cleanupDir, 3);
        const detail = blockers.length > 0 ? blockers.join(", ") : "unbekannt";
        logger.warn(`MKV-Sammelordner: Zielordner nach finaler Bereinigung weiterhin vorhanden: pkg=${pkg.name}, dir=${cleanupDir}, blockierend=[${detail}]`);
      }
    };

    try {
      await fs.promises.mkdir(targetDir, { recursive: true });
    } catch (error) {
      logger.warn(`MKV-Sammelordner konnte nicht erstellt werden: pkg=${pkg.name}, dir=${targetDir}, reason=${compactErrorText(error)}`);
      return;
    }

    const seenBasenames = new Set<string>();
    const collected: { filePath: string; sourceRoot: string }[] = [];
    for (const dir of sourceDirs) {
      const filesInDir = await this.collectFilesByExtensions(dir, SAMPLE_VIDEO_EXTENSIONS);
      for (const filePath of filesInDir) {
        if (!await this.canPostProcessMediaFile(pkg, filePath)) continue;
        const baseLower = path.basename(filePath).toLowerCase();
        if (seenBasenames.has(baseLower)) continue;
        seenBasenames.add(baseLower);
        collected.push({ filePath, sourceRoot: dir });
      }
    }
    if (collected.length === 0) {
      if (cleanupDir && cleanupDirIsSeparate) {
        const remainingVideos = await this.collectFilesByExtensions(cleanupDir, SAMPLE_VIDEO_EXTENSIONS);
        if (remainingVideos.length === 0) {
          await runCleanupDirMaintenance(!deferFreshFiles);
        }
      }
      logger.info(`MKV-Sammelordner: pkg=${pkg.name}, keine MKV gefunden`);
      return;
    }

    const sampleDirNames = new Set(["sample", "samples"]);
    const sampleTokenRe = /(^|[._\-\s])sample([._\-\s]|$)/i;
    const mkvFiles: { filePath: string; sourceRoot: string }[] = [];
    let sampleSkipped = 0;
    let bonusSkipped = 0;
    for (const { filePath, sourceRoot } of collected) {
      if (shouldAbort?.()) {
        return;
      }
      const parentDir = path.basename(path.dirname(filePath)).toLowerCase();
      const stem = path.parse(path.basename(filePath)).name;
      if (sampleDirNames.has(parentDir) || sampleTokenRe.test(stem)) {
        sampleSkipped += 1;
        continue;
      }
      if (isBonusContent(filePath, sourceRoot, stem)) {
        bonusSkipped += 1;
        logger.info(`MKV-Sammelordner: Bonus-Datei uebersprungen: ${path.basename(filePath)} (Pfad: ${path.relative(sourceRoot, filePath)})`);
        continue;
      }
      mkvFiles.push({ filePath, sourceRoot });
    }
    if (sampleSkipped > 0) {
      logger.info(`MKV-Sammelordner: pkg=${pkg.name}, ${sampleSkipped} Sample-MKV(s) übersprungen`);
    }
    if (bonusSkipped > 0) {
      logger.info(`MKV-Sammelordner: pkg=${pkg.name}, ${bonusSkipped} Bonus-MKV(s) übersprungen (Extras/Featurettes/etc.)`);
    }
    if (mkvFiles.length === 0) {
      if (cleanupDir && cleanupDirIsSeparate) {
        if (sampleSkipped > 0 && this.settings.removeSamplesAfterExtract) {
          const sampleCleanupOptions = deferFreshFiles
            ? { shouldAbort, shouldRemoveFile: (filePath: string) => this.canRemoveHybridArtifact(pkg, filePath) }
            : { shouldAbort };
          const removedSamples = await removeSampleArtifacts(cleanupDir, sampleCleanupOptions);
          if (removedSamples.files > 0 || removedSamples.dirs > 0) {
            logger.info(`MKV-Sammelordner entfernte Sample-Reste: pkg=${pkg.name}, files=${removedSamples.files}, dirs=${removedSamples.dirs}`);
          }
        }
        await runCleanupDirMaintenance(!deferFreshFiles);
      }
      logger.info(`MKV-Sammelordner: pkg=${pkg.name}, keine MKV nach Sample/Bonus-Filter`);
      return;
    }

    this.logRenameProcess(pkg, "INFO", "mkv-move", "MKV-Sammelordner Scan gestartet", {
      sourceDirs: sourceDirs.join(" | "),
      targetDir,
      mkvFiles: mkvFiles.length
    });

    const reservedTargets = new Set<string>();
    let moved = 0;
    let skipped = 0;
    let failed = 0;
    let sourceArtifactsChanged = false;
    let sourceCleanupRelevant = false;

    for (const { filePath: sourcePath, sourceRoot } of mkvFiles) {
      if (shouldAbort?.()) {
        return;
      }
      const res = await this.moveSingleMkvFileToLibrary(
        packageId,
        pkg,
        sourcePath,
        sourceRoot,
        targetDir,
        reservedTargets,
        { shouldAbort, deferFreshFiles, skipFreshCheck: options?.skipFreshCheck }
      );
      if (res.sourceArtifactsChanged) sourceArtifactsChanged = true;
      if (res.sourceCleanupRelevant) sourceCleanupRelevant = true;
      if (res.outcome === "moved") {
        moved += 1;
      } else if (res.outcome === "failed") {
        failed += 1;
      } else {
        skipped += 1;
      }
    }

    if ((sourceArtifactsChanged || sourceCleanupRelevant || (!deferFreshFiles && cleanupDirIsSeparate)) && cleanupDir && await this.existsAsync(cleanupDir)) {
      await runCleanupDirMaintenance(!deferFreshFiles && cleanupDirIsSeparate);
    }
    if (sourceArtifactsChanged && pkg.outputDir && (!cleanupDir || pathKey(pkg.outputDir) !== pathKey(cleanupDir))) {
      const protectedRoots = new Set([this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]
        .map((dir) => String(dir || "").trim())
        .filter(Boolean)
        .map((dir) => path.resolve(dir).toLowerCase()));
      if (!protectedRoots.has(path.resolve(pkg.outputDir).toLowerCase()) && await this.existsAsync(pkg.outputDir) && !await this.directoryHasAnyFiles(pkg.outputDir)) {
        const removedOutputDirs = await this.removeEmptyDirectoryTree(pkg.outputDir);
        if (removedOutputDirs > 0) {
          logger.info(`MKV-Sammelordner entfernte leeren Download-Ordner: pkg=${pkg.name}, dir=${pkg.outputDir}, entfernt=${removedOutputDirs}`);
        }
      }
    }

    logger.info(`MKV-Sammelordner: pkg=${pkg.name}, packageId=${packageId}, moved=${moved}, skipped=${skipped}, failed=${failed}, target=${targetDir}`);
    this.logRenameProcess(pkg, "INFO", "mkv-move", "MKV-Sammelordner abgeschlossen", {
      sourceDirs: sourceDirs.join(" | "),
      targetDir,
      moved,
      skipped,
      failed
    });
  }

  public removeOfflinePackages(packageIds: string[], scope: OfflineSkipScope = "archive"): number {
    const candidates = getPackagesWithOfflineLinks(packageIds, this.session.packages, this.session.items);
    const packagesToCancel: string[] = [];
    const itemsToRemove: string[] = [];
    for (const packageId of candidates) {
      if (scope === "package") {
        packagesToCancel.push(packageId);
        continue;
      }
      const items = this.session.packages[packageId].itemIds.map((id) => this.session.items[id]).filter(Boolean);
      const itemIds = new Set<string>();
      for (const item of items) {
        if (item.onlineStatus !== "offline") continue;
        itemIds.add(item.id);
        for (const related of resolveOfflineArchiveItemsFromList(item.fileName, items)) itemIds.add(related.id);
      }
      if (itemIds.size === items.length) {
        packagesToCancel.push(packageId);
      } else {
        this.abortPackagePostProcessing(packageId, "offline_cleanup");
        itemsToRemove.push(...itemIds);
      }
    }
    if (packagesToCancel.length > 0) this.cancelPackages(packagesToCancel, true);
    if (itemsToRemove.length > 0) this.removeItems(itemsToRemove, true);
    return candidates.length;
  }

  public cancelPackages(packageIds: readonly string[], preserveFiles = false): void {
    const cleanups: Array<{ packageName: string; outputDir: string }> = [];
    let changed = false;
    for (const packageId of new Set(packageIds)) {
      const pkg = this.session.packages[packageId];
      if (!pkg) {
        continue;
      }
      changed = true;
      this.logPackageForPackage(pkg, "WARN", "Paketabbruch angefordert", {
        itemCount: pkg.itemIds.length
      });
      pkg.cancelled = true;
      pkg.updatedAt = nowMs();
      const packageName = pkg.name;
      const outputDir = pkg.outputDir;
      const itemIds = [...pkg.itemIds];

      for (const itemId of itemIds) {
        const item = this.session.items[itemId];
        if (!item) {
          continue;
        }
        if (item.status !== "completed") {
          this.recordRunOutcome(itemId, "cancelled");
        }
        const active = this.activeTasks.get(itemId);
        if (active) {
          active.abortReason = preserveFiles ? "stop" : "cancel";
          active.abortController.abort(active.abortReason);
        }
      }

      this.abortPackagePostProcessing(packageId, "cancel");
      this.removePackageFromSession(packageId, itemIds);
      if (!preserveFiles) {
        cleanups.push({ packageName, outputDir });
      }
    }
    if (!changed) {
      return;
    }
    this.persistSoon();
    this.emitState(true);

    for (const { packageName, outputDir } of cleanups) {
      this.cleanupQueue = this.cleanupQueue
        .then(async () => {
          const removed = await cleanupCancelledPackageArtifactsAsync(outputDir, {
            shouldAbort: () => this.packageOutputDirInUse(outputDir)
          });
          logger.info(`Paket ${packageName} abgebrochen, ${removed} Artefakte gelöscht`);
        })
        .catch((error) => {
          logger.warn(`Cleanup für Paket ${packageName} fehlgeschlagen: ${compactErrorText(error)}`);
        });
    }
  }

  public cancelPackage(packageId: string, preserveFiles = false): void {
    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return;
    }
    this.logPackageForPackage(pkg, "WARN", "Paketabbruch angefordert", {
      itemCount: pkg.itemIds.length
    });
    pkg.cancelled = true;
    pkg.updatedAt = nowMs();
    const packageName = pkg.name;
    const outputDir = pkg.outputDir;
    const itemIds = [...pkg.itemIds];

    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      if (item.status !== "completed") {
        this.recordRunOutcome(itemId, "cancelled");
      }
      const active = this.activeTasks.get(itemId);
      if (active) {
        active.abortReason = preserveFiles ? "stop" : "cancel";
        active.abortController.abort(active.abortReason);
      }
    }

    this.abortPackagePostProcessing(packageId, "cancel");

    this.removePackageFromSession(packageId, itemIds);
    this.persistSoon();
    this.emitState(true);

    if (preserveFiles) return;

    this.cleanupQueue = this.cleanupQueue
      .then(async () => {
        const removed = await cleanupCancelledPackageArtifactsAsync(outputDir, {
          shouldAbort: () => this.packageOutputDirInUse(outputDir)
        });
        logger.info(`Paket ${packageName} abgebrochen, ${removed} Artefakte gelöscht`);
      })
      .catch((error) => {
        logger.warn(`Cleanup für Paket ${packageName} fehlgeschlagen: ${compactErrorText(error)}`);
      });
  }

  public async resetPackage(packageId: string): Promise<void> {
    const pkg = this.session.packages[packageId];
    if (!pkg) return;

    const itemIds = [...pkg.itemIds];
    const pathsToRemove: string[] = [];

    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item) continue;

      const active = this.activeTasks.get(itemId);
      if (active) {
        active.abortReason = "reset";
        active.abortController.abort("reset");
      }

      const targetPath = String(item.targetPath || "").trim();
      if (targetPath) {
        pathsToRemove.push(targetPath);
        this.releaseTargetPath(itemId);
      }

      this.dropItemContribution(itemId);
      this.runOutcomes.delete(itemId);
      this.runItemIds.delete(itemId);
      this.retryAfterByItem.delete(itemId);
      this.sourceAvailabilityRecheckAt.delete(itemId);
      this.sourcePageMissingByItem.delete(itemId);
      this.retryStateByItem.delete(itemId);

      item.status = "queued";
      item.downloadedBytes = 0;
      item.totalBytes = null;
      item.progressPercent = 0;
      item.speedBps = 0;
      item.attempts = 0;
      item.retries = 0;
      delete item.archiveRecoveryRedownloads;
      item.lastError = "";
      item.resumable = true;
      item.targetPath = "";
      item.provider = null;
      if (item.onlineStatus === "offline" || item.onlineStatus === "checking") {
        item.onlineStatus = undefined;
        item.onlineCheckedAt = undefined;
      }
      item.fullStatus = "Wartet";
      item.updatedAt = nowMs();
    }

    const postProcessTasks = this.abortPackagePostProcessing(packageId, "reset");
    this.runCompletedPackages.delete(packageId);
    this.failedAudioStripPathsByPackage.delete(packageId);

    pkg.status = "queued";
    pkg.cancelled = false;
    pkg.enabled = true;
    pkg.postProcessLabel = undefined;
    pkg.audioStripSummary = undefined;
    pkg.cleanedCompletedItemCount = 0;
    pkg.cleanedExtractedItemCount = 0;
    pkg.cleanedDownloadedBytes = 0;
    pkg.cleanedTotalBytes = 0;
    pkg.cleanedUrls = [];
    pkg.cleanedProviders = [];
    this.beginPackageResultGeneration(packageId, true);
    pkg.updatedAt = nowMs();
    this.historyRecordedPackages.delete(packageId);

    if (this.session.running) {
      for (const itemId of itemIds) {
        this.runItemIds.add(itemId);
      }
      this.runPackageIds.add(packageId);
      this.trackActiveRunPackage(packageId);
    }

    await Promise.allSettled([
      ...postProcessTasks,
      ...pathsToRemove.map((targetPath) => fs.promises.rm(targetPath, { force: true }))
    ]);
    if (pkg.outputDir) {
      await Promise.allSettled([
        clearExtractResumeState(pkg.outputDir, packageId),
        clearExtractResumeState(pkg.outputDir)
      ]);
    }
    logger.info(`Paket "${pkg.name}" zurückgesetzt (${itemIds.length} Items)`);
    this.persistSoon();
    this.emitState(true);
    if (this.session.running) {
      void this.ensureScheduler().catch((err) => logger.warn(`ensureScheduler Fehler (resetPackage): ${compactErrorText(err)}`));
    }
  }

  public async resetItems(itemIds: string[]): Promise<void> {
    const affectedPackageIds = new Set<string>();
    const postProcessTasks = new Set<Promise<void>>();
    const pathsToRemove: string[] = [];
    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item) continue;

      affectedPackageIds.add(item.packageId);

      const active = this.activeTasks.get(itemId);
      if (active) {
        active.abortReason = "reset";
        active.abortController.abort("reset");
      }

      const targetPath = String(item.targetPath || "").trim();
      if (targetPath) {
        pathsToRemove.push(targetPath);
        this.releaseTargetPath(itemId);
      }

      this.dropItemContribution(itemId);
      this.runOutcomes.delete(itemId);
      this.retryAfterByItem.delete(itemId);
      this.sourceAvailabilityRecheckAt.delete(itemId);
      this.sourcePageMissingByItem.delete(itemId);
      this.retryStateByItem.delete(itemId);

      item.status = "queued";
      item.downloadedBytes = 0;
      item.totalBytes = null;
      item.progressPercent = 0;
      item.speedBps = 0;
      item.attempts = 0;
      item.retries = 0;
      delete item.archiveRecoveryRedownloads;
      item.lastError = "";
      item.resumable = true;
      item.targetPath = "";
      item.provider = null;
      if (item.onlineStatus === "offline" || item.onlineStatus === "checking") {
        item.onlineStatus = undefined;
        item.onlineCheckedAt = undefined;
      }
      item.fullStatus = "Wartet";
      item.updatedAt = nowMs();

      if (this.session.running) {
        this.runItemIds.add(itemId);
      } else {
        this.runItemIds.delete(itemId);
      }
    }

    for (const pkgId of affectedPackageIds) {
      for (const task of this.abortPackagePostProcessing(pkgId, "reset")) postProcessTasks.add(task);
      this.runCompletedPackages.delete(pkgId);
      this.historyRecordedPackages.delete(pkgId);
      this.failedAudioStripPathsByPackage.delete(pkgId);

      const pkg = this.session.packages[pkgId];
      if (pkg) {
        pkg.cancelled = false;
        pkg.postProcessLabel = undefined;
        pkg.audioStripSummary = undefined;
        pkg.downloadCompletedAt = 0;
        this.beginPackageResultGeneration(pkgId, false, true);
        this.refreshPackageStatus(pkg);
        pkg.updatedAt = nowMs();
      }
      if (this.session.running) {
        this.runPackageIds.add(pkgId);
        this.trackActiveRunPackage(pkgId);
      }
    }

    await Promise.allSettled([
      ...postProcessTasks,
      ...pathsToRemove.map((targetPath) => fs.promises.rm(targetPath, { force: true }))
    ]);
    await Promise.allSettled([...affectedPackageIds].flatMap((pkgId) => {
      const pkg = this.session.packages[pkgId];
      return pkg?.outputDir ? [clearExtractResumeState(pkg.outputDir, pkgId)] : [];
    }));

    logger.info(`${itemIds.length} Item(s) zurückgesetzt`);
    this.persistSoon();
    this.emitState(true);
    if (this.session.running) {
      void this.ensureScheduler().catch((err) => logger.warn(`ensureScheduler Fehler (resetItems): ${compactErrorText(err)}`));
    }
  }

  public setPackagePriority(packageId: string, priority: PackagePriority): void {
    const pkg = this.session.packages[packageId];
    if (!pkg) return;
    if (priority !== "high" && priority !== "normal" && priority !== "low") return;
    if ((pkg.priority || "normal") === priority) return;
    pkg.priority = priority;
    pkg.updatedAt = nowMs();

    const order = this.session.packageOrder;
    const currentIndex = order.indexOf(packageId);
    if (currentIndex >= 0) {
      order.splice(currentIndex, 1);
      const priorityRank: Record<PackagePriority, number> = { high: 0, normal: 1, low: 2 };
      let insertAt = order.length;
      for (let index = 0; index < order.length; index += 1) {
        const other = this.session.packages[order[index]];
        const otherPriority = other?.priority || "normal";
        if (priorityRank[otherPriority] > priorityRank[priority]) {
          insertAt = index;
          break;
        }
      }
      order.splice(insertAt, 0, packageId);
    }

    this.persistSoon(true);
    this.markPackageDirty(packageId);
    this.emitState(true);
  }

  public skipItems(itemIds: string[]): void {
    const affectedPackageIds = new Set<string>();
    for (const itemId of itemIds) {
      const item = this.session.items[itemId];
      if (!item) continue;
      if (item.status !== "queued" && item.status !== "reconnect_wait") continue;
      item.status = "cancelled";
      item.fullStatus = "Übersprungen";
      item.speedBps = 0;
      item.updatedAt = nowMs();
      this.retryAfterByItem.delete(itemId);
      this.sourceAvailabilityRecheckAt.delete(itemId);
      this.sourcePageMissingByItem.delete(itemId);
      this.retryStateByItem.delete(itemId);
      this.releaseTargetPath(itemId);
      this.recordRunOutcome(itemId, "cancelled");
      affectedPackageIds.add(item.packageId);
    }
    for (const pkgId of affectedPackageIds) {
      const pkg = this.session.packages[pkgId];
      if (pkg) this.refreshPackageStatus(pkg);
    }
    // A skip can be the package's LAST terminal event; without this trigger the
    // post-processing terminal block (notify, history, cleanup policy) never runs
    // for it — earlier rounds returned while the skipped item was still pending.
    for (const pkgId of affectedPackageIds) {
      const pkg = this.session.packages[pkgId];
      if (!pkg || pkg.cancelled || this.packagePostProcessTasks.has(pkgId)) continue;
      const pkgItems = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
      const hasPending = pkgItems.some((i) => i.status !== "completed" && i.status !== "failed" && i.status !== "cancelled");
      if (hasPending) continue;
      const hasFailed = pkgItems.some((i) => i.status === "failed");
      const hasUnextracted = pkgItems.some((i) => i.status === "completed" && shouldAutoRetryExtraction(i.fullStatus || ""));
      if (this.settings.autoExtract && !hasFailed && hasUnextracted) {
        for (const it of pkgItems) {
          if (it.status === "completed" && shouldAutoRetryExtraction(it.fullStatus || "")) {
            it.fullStatus = "Entpacken - Ausstehend";
            it.updatedAt = nowMs();
          }
        }
      }
      void this.runPackagePostProcessing(pkgId).catch((err) => logger.warn(`Post-processing nach Skip: ${compactErrorText(err)}`));
    }
    this.persistSoon();
    this.emitState();
  }

  public async startPackages(packageIds: string[]): Promise<void> {
    this.beginHealthRun();
    this.ensureUsableDownloadAccount();
    const targetSet = new Set(packageIds);
    for (const packageId of this.packagePostProcessTasks.keys()) {
      if (targetSet.has(packageId)) {
        this.trackStandalonePackageResult(packageId);
      }
    }

    for (const pkgId of targetSet) {
      const pkg = this.session.packages[pkgId];
      if (pkg && !pkg.cancelled && !pkg.enabled) {
        pkg.enabled = true;
      }
    }

    for (const item of Object.values(this.session.items)) {
      if (!targetSet.has(item.packageId)) continue;
      if (item.status === "cancelled" && item.fullStatus === "Gestoppt") {
        const pkg = this.session.packages[item.packageId];
        if (pkg && !pkg.cancelled && pkg.enabled) {
          item.status = "queued";
          item.fullStatus = "Wartet";
          item.lastError = "";
          item.speedBps = 0;
          item.updatedAt = nowMs();
        }
      }
    }

    if (this.session.running) {
      for (const item of Object.values(this.session.items)) {
        if (!targetSet.has(item.packageId)) continue;
        if (item.status === "queued" || item.status === "reconnect_wait") {
          this.runItemIds.add(item.id);
          this.runPackageIds.add(item.packageId);
          this.beginPackageResultGeneration(item.packageId);
          this.trackActiveRunPackage(item.packageId);
        }
      }
      this.persistSoon();
      this.emitState(true);
      return;
    }

    await this.triggerPendingExtractionsAsync();
    const runItems = Object.values(this.session.items)
      .filter((item) => {
        if (!targetSet.has(item.packageId)) return false;
        if (item.status !== "queued" && item.status !== "reconnect_wait") return false;
        const pkg = this.session.packages[item.packageId];
        return Boolean(pkg && !pkg.cancelled && pkg.enabled);
      });
    if (runItems.length === 0) {
      this.persistSoon();
      this.emitState(true);
      return;
    }
    this.runItemIds = new Set(runItems.map((item) => item.id));
    this.runPackageIds = new Set(runItems.map((item) => item.packageId));
    this.runOutcomes.clear();
    this.runCompletedPackages.clear();
    this.retryAfterByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.retryStateByItem.clear();
    this.cachedDirectLinkByItem.clear();
    this.clearRealDebridPackageLocks();
    this.realDebridRecoveryAttemptsByItem.clear();
    this.realDebridFairUseLocksByItem.clear();
    resetRealDebridFairUseRuntimeState();
    this.itemContributedBytes.clear();
    this.reservedTargetPaths.clear();
    this.claimedTargetPathByItem.clear();
    this.session.running = true;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    setProxyWorkerSpeedLimit(this.getEffectiveProxyWorkerSpeedLimitBps());
    this.session.runStartedAt = nowMs();
    this.beginActiveRunContext(this.runPackageIds, this.session.runStartedAt);
    this.session.totalDownloadedBytes = 0;
    this.sessionCompletedFiles = 0;
    this.session.summaryText = "";
    this.session.reconnectUntil = 0;
    this.session.reconnectReason = "";
    this.speedEvents = [];
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.speedEventsHead = 0;
    this.lastGlobalProgressBytes = 0;
    this.lastGlobalProgressAt = nowMs();
    this.lastReconnectMarkAt = 0;
    this.consecutiveReconnects = 0;
    this.resetGlobalSpeedLimitState();
    this.summary = null;
    this.nonResumableActive = 0;
    this.persistSoon();
    this.emitState(true);
    logger.info(`Start (nur Pakete: ${packageIds.length}): ${runItems.length} Items`);
    void this.ensureScheduler().catch((error) => {
      logger.error(`Scheduler abgestürzt: ${compactErrorText(error)}`);
      this.session.running = false;
      this.session.paused = false;
      this.persistSoon();
      this.emitState(true);
    });
  }

  public async startItems(itemIds: string[]): Promise<void> {
    this.beginHealthRun();
    this.ensureUsableDownloadAccount();
    const targetSet = new Set(itemIds);

    const affectedPackageIds = new Set<string>();
    for (const itemId of targetSet) {
      const item = this.session.items[itemId];
      if (item) affectedPackageIds.add(item.packageId);
    }
    for (const packageId of this.packagePostProcessTasks.keys()) {
      if (affectedPackageIds.has(packageId)) {
        this.trackStandalonePackageResult(packageId);
      }
    }

    for (const pkgId of affectedPackageIds) {
      const pkg = this.session.packages[pkgId];
      if (pkg && !pkg.cancelled && !pkg.enabled) {
        pkg.enabled = true;
      }
    }

    for (const itemId of targetSet) {
      const item = this.session.items[itemId];
      if (!item) continue;
      if (item.status === "cancelled" && item.fullStatus === "Gestoppt") {
        const pkg = this.session.packages[item.packageId];
        if (pkg && !pkg.cancelled && pkg.enabled) {
          item.status = "queued";
          item.fullStatus = "Wartet";
          item.lastError = "";
          item.speedBps = 0;
          item.updatedAt = nowMs();
        }
      }
    }

    if (this.session.running) {
      for (const itemId of targetSet) {
        const item = this.session.items[itemId];
        if (!item) continue;
        const pkg = this.session.packages[item.packageId];
        if (!pkg || pkg.cancelled || !pkg.enabled) continue;
        if (item.status === "queued" || item.status === "reconnect_wait") {
          this.runItemIds.add(item.id);
          this.runPackageIds.add(item.packageId);
          this.beginPackageResultGeneration(item.packageId);
          this.trackActiveRunPackage(item.packageId);
        }
      }
      this.persistSoon();
      this.emitState(true);
      return;
    }

    await this.triggerPendingExtractionsAsync();
    const runItems = [...targetSet]
      .map((id) => this.session.items[id])
      .filter((item) => {
        if (!item) return false;
        if (item.status !== "queued" && item.status !== "reconnect_wait") return false;
        const pkg = this.session.packages[item.packageId];
        return Boolean(pkg && !pkg.cancelled && pkg.enabled);
      });
    if (runItems.length === 0) {
      this.persistSoon();
      this.emitState(true);
      return;
    }
    this.runItemIds = new Set(runItems.map((item) => item.id));
    this.runPackageIds = new Set(runItems.map((item) => item.packageId));
    this.runOutcomes.clear();
    this.runCompletedPackages.clear();
    this.retryAfterByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.retryStateByItem.clear();
    this.cachedDirectLinkByItem.clear();
    this.clearRealDebridPackageLocks();
    this.realDebridRecoveryAttemptsByItem.clear();
    this.realDebridFairUseLocksByItem.clear();
    resetRealDebridFairUseRuntimeState();
    this.itemContributedBytes.clear();
    this.reservedTargetPaths.clear();
    this.claimedTargetPathByItem.clear();
    this.session.running = true;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    setProxyWorkerSpeedLimit(this.getEffectiveProxyWorkerSpeedLimitBps());
    this.session.runStartedAt = nowMs();
    this.beginActiveRunContext(this.runPackageIds, this.session.runStartedAt);
    this.session.totalDownloadedBytes = 0;
    this.sessionCompletedFiles = 0;
    this.session.summaryText = "";
    this.session.reconnectUntil = 0;
    this.session.reconnectReason = "";
    this.speedEvents = [];
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.speedEventsHead = 0;
    this.lastGlobalProgressBytes = 0;
    this.lastGlobalProgressAt = nowMs();
    this.lastReconnectMarkAt = 0;
    this.consecutiveReconnects = 0;
    this.resetGlobalSpeedLimitState();
    this.summary = null;
    this.nonResumableActive = 0;
    this.persistSoon();
    this.emitState(true);
    logger.info(`Start (nur Items: ${itemIds.length}): ${runItems.length} Items`);
    void this.ensureScheduler().catch((error) => {
      logger.error(`Scheduler abgestürzt: ${compactErrorText(error)}`);
      this.session.running = false;
      this.session.paused = false;
      this.persistSoon();
      this.emitState(true);
    });
  }

  public async start(options?: { excludePackageIds?: ReadonlySet<string> }): Promise<void> {
    if (this.session.running) {
      return;
    }
    this.beginHealthRun();
    this.ensureUsableDownloadAccount();
    this.schedulerGeneration += 1;

    this.session.running = true;
    const recoveryRunPackageIds = new Set(this.session.packageOrder.filter((packageId) => {
      const pkg = this.session.packages[packageId];
      return Boolean(pkg && !pkg.cancelled && pkg.enabled && !options?.excludePackageIds?.has(packageId));
    }));
    for (const packageId of this.packagePostProcessTasks.keys()) {
      this.trackStandalonePackageResult(packageId);
    }

    const recoveredItems = await this.recoverRetryableItems("start", recoveryRunPackageIds);

    await sleep(0);

    let recoveredStoppedItems = 0;
    for (const item of Object.values(this.session.items)) {
      if (item.status !== "cancelled" || item.fullStatus !== "Gestoppt") {
        continue;
      }
      const pkg = this.session.packages[item.packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      item.status = "queued";
      item.fullStatus = "Wartet";
      item.lastError = "";
      item.speedBps = 0;
      item.updatedAt = nowMs();
      recoveredStoppedItems += 1;
    }

    if (recoveredItems > 0 || recoveredStoppedItems > 0) {
      this.persistSoon();
      this.emitState(true);
    }

    await this.triggerPendingExtractionsAsync();

    const runItems = Object.values(this.session.items)
      .filter((item) => {
        if (item.status !== "queued" && item.status !== "reconnect_wait") {
          return false;
        }
        if (options?.excludePackageIds?.has(item.packageId)) {
          return false;
        }
        const pkg = this.session.packages[item.packageId];
        return Boolean(pkg && !pkg.cancelled && pkg.enabled);
      });
    if (runItems.length === 0) {
      if (this.packagePostProcessTasks.size > 0) {
        this.runItemIds.clear();
        this.runPackageIds.clear();
        this.runOutcomes.clear();
        this.runCompletedPackages.clear();
        this.session.running = true;
        this.session.paused = false;
        this.session.runStartedAt = this.session.runStartedAt || nowMs();
        this.persistSoon();
        this.emitState(true);
        void this.ensureScheduler().catch((error) => {
          logger.error(`Scheduler abgestürzt: ${compactErrorText(error)}`);
          this.session.running = false;
          this.session.paused = false;
          this.persistSoon();
          this.emitState(true);
        });
        return;
      }
      this.runItemIds.clear();
      this.runPackageIds.clear();
      this.runOutcomes.clear();
      this.runCompletedPackages.clear();
      this.retryAfterByItem.clear();
      this.providerStartReservations.clear();
      this.pacedStartReservationByItem.clear();
      this.retryStateByItem.clear();
      this.reservedTargetPaths.clear();
      this.claimedTargetPathByItem.clear();
      this.session.running = false;
      this.session.paused = false;
      this.session.runStartedAt = 0;
      this.session.totalDownloadedBytes = 0;
      this.sessionCompletedFiles = 0;
      this.session.summaryText = "";
      this.session.reconnectUntil = 0;
      this.session.reconnectReason = "";
      this.speedEvents = [];
      this.speedBytesLastWindow = 0;
      this.speedBytesPerPackage.clear();
      this.speedBytesPerItem.clear();
      this.speedEventsHead = 0;
      this.lastGlobalProgressBytes = 0;
      this.lastGlobalProgressAt = nowMs();
      this.summary = null;
      this.nonResumableActive = 0;
      this.persistSoon();
      this.emitState(true);
      return;
    }
    this.runItemIds = new Set(runItems.map((item) => item.id));
    this.runPackageIds = new Set(runItems.map((item) => item.packageId));
    this.runOutcomes.clear();
    this.runCompletedPackages.clear();
    this.retryAfterByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.retryStateByItem.clear();
    this.http416FreshRestartByItem.clear();
    this.representationRelinksByItem.clear();
    this.itemContributedBytes.clear();
    this.reservedTargetPaths.clear();
    this.claimedTargetPathByItem.clear();
    if (options?.excludePackageIds) {
      for (const excluded of options.excludePackageIds) {
        this.runPackageIds.delete(excluded);
      }
    }

    this.session.running = true;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    setProxyWorkerSpeedLimit(this.getEffectiveProxyWorkerSpeedLimitBps());
    this.session.runStartedAt = nowMs();
    this.beginActiveRunContext(this.runPackageIds, this.session.runStartedAt);
    this.session.totalDownloadedBytes = 0;
    this.sessionCompletedFiles = 0;
    this.session.summaryText = "";
    this.session.reconnectUntil = 0;
    this.session.reconnectReason = "";
    this.lastReconnectMarkAt = 0;
    this.consecutiveReconnects = 0;
    this.speedEvents = [];
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.speedEventsHead = 0;
    this.lastGlobalProgressBytes = 0;
    this.lastGlobalProgressAt = nowMs();
    this.resetGlobalSpeedLimitState();
    this.summary = null;
    this.nonResumableActive = 0;
    this.persistSoon();
    this.emitState(true);
    void this.ensureScheduler().catch((error) => {
      logger.error(`Scheduler abgestürzt: ${compactErrorText(error)}`);
      this.session.running = false;
      this.session.paused = false;
      this.persistSoon();
      this.emitState(true);
    });
  }

  public stop(options?: { parkForRestart?: boolean }): void {
    const parkForRestart = options?.parkForRestart === true;
    this.healthManualStop = !parkForRestart;
    this.healthShuttingDown = parkForRestart;
    const abortReason: "stop" | "shutdown" = parkForRestart ? "shutdown" : "stop";
    const keepExtraction = this.settings.autoExtractWhenStopped;
    const wasRunning = this.session.running;
    const stoppedRunContext = wasRunning
      ? this.stopActiveRunContext(this.runPackageIds, this.session.runStartedAt)
      : null;
    this.suppressStandalonePackageResults();
    this.schedulerGeneration += 1;
    this.notifyScheduler();
    this.session.running = false;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    this.session.reconnectUntil = 0;
    this.session.reconnectReason = "";
    this.retryAfterByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.retryStateByItem.clear();
    this.cachedDirectLinkByItem.clear();
    this.clearRealDebridPackageLocks(parkForRestart);
    this.realDebridRecoveryAttemptsByItem.clear();
    this.realDebridFairUseLocksByItem.clear();
    this.lastGlobalProgressBytes = this.session.totalDownloadedBytes;
    this.lastGlobalProgressAt = nowMs();
    this.speedEvents = [];
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.speedEventsHead = 0;
    if (!keepExtraction) {
      this.abortPostProcessing("stop");
      for (const waiter of this.packagePostProcessWaiters) { waiter.resolve(); }
      this.packagePostProcessWaiters = [];
      this.packagePostProcessActive = 0;
    }
    for (const active of this.activeTasks.values()) {
      active.abortReason = abortReason;
      active.abortController.abort(abortReason);
    }
    for (const item of Object.values(this.session.items)) {
      if (!isFinishedStatus(item.status)) {
        item.status = "queued";
        item.speedBps = 0;
        const pkg = this.session.packages[item.packageId];
        item.fullStatus = pkg && !pkg.enabled ? "Paket gestoppt" : "Wartet";
        item.updatedAt = nowMs();
      }
    }
    for (const pkg of Object.values(this.session.packages)) {
      if (keepExtraction && (pkg.status === "extracting" || pkg.status === "integrity_check")) {
        continue;
      }
      if (pkg.status === "downloading" || pkg.status === "validating"
        || pkg.status === "extracting" || pkg.status === "integrity_check"
        || pkg.status === "paused" || pkg.status === "reconnect_wait") {
        pkg.status = "queued";
        pkg.updatedAt = nowMs();
      }
    }
    if (stoppedRunContext && !parkForRestart && this.settings.notifyOnRunFinished && this.runItemIds.size > 0) {
      const packageResults = [...stoppedRunContext.packageGenerations]
        .flatMap(([packageId, generation]) => {
          const result = this.finalizedPackageResults.get(this.packageResultKey(packageId, generation));
          return result ? [result] : [];
        });
      this.flushPackageSuccessDigest();
      this.queueNotificationEvent(buildRunNotificationEvent(buildRunResult({
        id: stoppedRunContext.id,
        stopped: true,
        startedAt: stoppedRunContext.startedAt,
        completedAt: nowMs(),
        packages: packageResults,
        totalPackages: stoppedRunContext.packageGenerations.size
      })));
    }
    this.runItemIds.clear();
    this.runPackageIds.clear();
    this.runOutcomes.clear();
    this.runCompletedPackages.clear();
    this.persistSoon(true);
    this.emitState(true);
  }

  public prepareForShutdown(): void {
    this.healthShuttingDown = true;
    this.shutdownPrepared = true;
    logger.info(`Shutdown-Vorbereitung gestartet: active=${this.activeTasks.size}, running=${this.session.running}, paused=${this.session.paused}`);
    this.updateStatisticsActivity(nowMs());
    this.rotationListenerActive = false;
    this.metadataChecksActive = false;
    this.stopBackgroundAvailabilityChecks();
    void shutdownDownloadWorkers();
    void shutdownProxyDownloadWorker();
    this.clearPersistTimer();
    if (this.stateEmitTimer) {
      clearTimeout(this.stateEmitTimer);
      this.stateEmitTimer = null;
    }
    this.session.running = false;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    this.session.reconnectUntil = 0;
    this.session.reconnectReason = "";
    this.lastGlobalProgressBytes = this.session.totalDownloadedBytes;
    this.lastGlobalProgressAt = nowMs();
    this.abortPostProcessing("shutdown");

    for (const item of Object.values(this.session.items)) {
      if (item.onlineStatus === "checking") item.onlineStatus = undefined;
    }

    let requeuedItems = 0;
    for (const active of this.activeTasks.values()) {
      const item = this.session.items[active.itemId];
      if (item && !isFinishedStatus(item.status)) {
        item.status = "queued";
        item.speedBps = 0;
        const pkg = this.session.packages[item.packageId];
        item.fullStatus = pkg && !pkg.enabled ? "Paket gestoppt" : "Wartet";
        item.updatedAt = nowMs();
        requeuedItems += 1;
      }
      active.abortReason = "shutdown";
      active.abortController.abort("shutdown");
    }

    for (const pkg of Object.values(this.session.packages)) {
      if (pkg.status === "downloading"
        || pkg.status === "validating"
        || pkg.status === "extracting"
        || pkg.status === "integrity_check"
        || pkg.status === "paused"
        || pkg.status === "reconnect_wait") {
        pkg.status = pkg.enabled ? "queued" : "paused";
        pkg.updatedAt = nowMs();
      }
    }

    for (const item of Object.values(this.session.items)) {
      if (item.status !== "completed") continue;
      const fullSt = item.fullStatus || "";
      if (/^Entpacken\b/i.test(fullSt) && !/Ausstehend/i.test(fullSt) && !/Warten/i.test(fullSt) && !isExtractedLabel(fullSt)) {
        item.fullStatus = "Entpacken abgebrochen (wird fortgesetzt)";
        item.updatedAt = nowMs();
        const pkg = this.session.packages[item.packageId];
        if (pkg) {
          pkg.status = pkg.enabled ? "queued" : "paused";
          pkg.updatedAt = nowMs();
        }
      }
    }

    this.speedEvents = [];
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.speedEventsHead = 0;
    this.runItemIds.clear();
    this.runPackageIds.clear();
    this.runOutcomes.clear();
    this.runCompletedPackages.clear();
    this.retryAfterByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.nonResumableActive = 0;
    this.session.summaryText = "";
    if (!this.skipShutdownPersist) {
      const pkgCount = Object.keys(this.session.packages).length;
      const itemCount = Object.keys(this.session.items).length;
      logger.info(`Shutdown-Save: ${pkgCount} Pakete, ${itemCount} Items`);
      this.foldRuntimeIntoSettings(nowMs());
      if (!this.guardBlocksSessionSave()) {
        saveSession(this.storagePaths, this.session);
      }
      saveSettings(this.storagePaths, this.settings);
      saveStatisticsLedger(this.storagePaths.statisticsFile, this.statisticsLedger);
    } else {
      logger.info(`Shutdown-Save übersprungen: skipShutdownPersist=${this.skipShutdownPersist}, blockAllPersistence=${this.blockAllPersistence}`);
    }
    this.emitState(true);
    logger.info(`Shutdown-Vorbereitung beendet: requeued=${requeuedItems}`);
  }

  public togglePause(): boolean {
    if (!this.session.running) {
      return false;
    }
    const wasPaused = this.session.paused;
    if (wasPaused) {
      this.ensureUsableDownloadAccount();
    }
    this.session.paused = !this.session.paused;
    setProxyWorkerDownloadPaused(Boolean(this.session.paused));

    if (!wasPaused && this.session.paused) {
      this.speedEvents = [];
      this.speedBytesLastWindow = 0;
      this.speedBytesPerPackage.clear();
      this.speedBytesPerItem.clear();
      this.speedEventsHead = 0;
    }

    if (wasPaused && !this.session.paused) {
      this.retryAfterByItem.clear();
      this.providerStartReservations.clear();
      this.pacedStartReservationByItem.clear();
      this.providerFailures.clear();

      const now = nowMs();
      for (const active of this.activeTasks.values()) {
        if (active.abortController.signal.aborted) {
          continue;
        }
        const item = this.session.items[active.itemId];
        if (!item) {
          continue;
        }
        const stuckSeconds = item.updatedAt > 0 ? (now - item.updatedAt) / 1000 : 0;
        const isStuckValidating = item.status === "validating" && stuckSeconds > 30;
        const isStuckDownloading = item.status === "downloading" && item.speedBps === 0 && stuckSeconds > 30;
        if (isStuckValidating || isStuckDownloading) {
          active.abortReason = "stall";
          active.abortController.abort("stall");
        }
      }

      void this.triggerPendingExtractionsAsync().catch((err) => {
        logger.warn(`triggerPendingExtractionsAsync Fehler (togglePause): ${compactErrorText(err)}`);
      });
    }

    this.persistSoon(true);
    this.emitState(true);
    return this.session.paused;
  }

  private normalizeSessionStatuses(): void {
    this.session.running = false;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    this.session.reconnectUntil = 0;
    this.session.reconnectReason = "";

    for (const item of Object.values(this.session.items)) {
      if (item.provider === "megadebrid") {
        item.provider = resolveMegaDebridProvider(this.settings, item.provider);
      }
      if (item.provider !== "realdebrid"
        && item.provider !== "megadebrid"
        && item.provider !== "megadebrid-api"
        && item.provider !== "megadebrid-web"
        && item.provider !== "bestdebrid"
        && item.provider !== "alldebrid"
        && item.provider !== "ddownload") {
        item.provider = null;
      }
      if (item.status === "cancelled" && item.fullStatus === "Gestoppt") {
        item.status = "queued";
        item.fullStatus = "Wartet";
        item.lastError = "";
        item.speedBps = 0;
        item.provider = null;
        item.updatedAt = nowMs();
        continue;
      }
      if (item.status === "extracting" || item.status === "integrity_check") {
        item.status = "completed";
        item.fullStatus = `Fertig (${humanSize(item.downloadedBytes)})`;
        item.speedBps = 0;
        item.updatedAt = nowMs();
      } else if (item.status === "downloading"
        || item.status === "validating"
        || item.status === "paused"
        || item.status === "reconnect_wait") {
        const preserveRecoveryStatus = shouldPreflightFinalizeItemFromDisk(item);
        item.status = "queued";
        if (preserveRecoveryStatus) {
          item.fullStatus = (item.fullStatus || "").trim() || "Wartet";
        } else {
          const itemPkg = this.session.packages[item.packageId];
          item.fullStatus = (itemPkg && itemPkg.enabled === false) ? "Paket gestoppt" : "Wartet";
        }
        item.speedBps = 0;
        item.updatedAt = nowMs();
      }
      if (item.status === "queued") {
        const statusText = (item.fullStatus || "").trim();
        if (statusText !== "Wartet"
          && statusText !== "Paket gestoppt"
          && statusText !== "Online"
          && !shouldPreflightFinalizeItemFromDisk(item)) {
          item.fullStatus = "Wartet";
        }
      }
      if (item.onlineStatus === "checking") {
        item.onlineStatus = undefined;
      }
      if (item.status === "completed") {
        const statusText = (item.fullStatus || "").trim();
        if (/^Entpacken\b/i.test(statusText) || isExtractErrorLabel(statusText) || isExtractedLabel(statusText) || /^Fertig\b/i.test(statusText)) {
        } else {
          item.fullStatus = this.settings.autoExtract
            ? "Entpacken - Ausstehend"
            : `Fertig (${humanSize(item.downloadedBytes)})`;
        }
      }
    }
    for (const pkg of Object.values(this.session.packages)) {
      if (pkg.enabled === undefined) {
        pkg.enabled = true;
      }
      if (!pkg.priority) {
        pkg.priority = "normal";
      }
      if (pkg.status === "downloading"
        || pkg.status === "validating"
        || pkg.status === "extracting"
        || pkg.status === "integrity_check"
        || pkg.status === "paused"
        || pkg.status === "reconnect_wait") {
        pkg.status = "queued";
      }

      const items = pkg.itemIds
        .map((itemId) => this.session.items[itemId])
        .filter(Boolean) as DownloadItem[];
      if (items.length === 0) {
        continue;
      }

      const hasPending = items.some((item) => (
        item.status === "queued"
        || item.status === "reconnect_wait"
      ));
      if (hasPending) {
        pkg.status = pkg.enabled ? "queued" : "paused";
        continue;
      }

      if ((pkg.terminalAt || 0) > 0 && (pkg.postProcessCompletedAt || 0) > 0 && this.areAllPackageItemRefsFinished(pkg)) {
        const result = finalizePackageResult({ package: pkg, items });
        pkg.status = result.status === "partial" || items.some((item) => isExtractErrorLabel(item.fullStatus || ""))
          ? "failed" : result.status;
        continue;
      }

      const success = items.filter((item) => item.status === "completed").length;
      const failed = items.filter((item) => item.status === "failed").length;
      const cancelled = items.filter((item) => item.status === "cancelled").length;

      const hasExtractError = items.some((item) => item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""));
      if (failed > 0 || hasExtractError) {
        pkg.status = "failed";
      } else if (cancelled > 0) {
        pkg.status = success > 0 ? "completed" : "cancelled";
      } else if (success > 0) {
        pkg.status = "completed";
      }
    }
    this.resetSessionTotalsIfQueueEmpty(true);
    this.persistSoon();
  }

  private applyOnStartCleanupPolicy(): void {
    if (this.settings.completedCleanupPolicy !== "on_start") {
      return;
    }
    logger.info(`applyOnStartCleanupPolicy: ${Object.keys(this.session.packages).length} Pakete, ${Object.keys(this.session.items).length} Items vor Bereinigung`);
    for (const pkgId of [...this.session.packageOrder]) {
      const pkg = this.session.packages[pkgId];
      if (!pkg) {
        continue;
      }
      if (!pkg.cancelled && pkg.enabled && pkg.status !== "failed" && !pkg.postProcessErrorCategory
        && this.hasPendingExtractedMediaSync(pkg, { ignoreStatus: true })) {
        logger.info(`applyOnStartCleanupPolicy: behalte Paket ${pkg.name} (ausstehende Medien-Nachbearbeitung in ${pkg.extractDir})`);
        continue;
      }
      const completedItemIds: string[] = [];
      pkg.itemIds = pkg.itemIds.filter((itemId) => {
        const item = this.session.items[itemId];
        if (!item) {
          return false;
        }
        if (item.status === "completed") {
          if (this.settings.autoExtract && !isListCleanupDoneLabel(item.fullStatus || "")) {
            return true;
          }
          completedItemIds.push(itemId);
          return false;
        }
        return true;
      });
      if (pkg.itemIds.length === 0) {
        logger.info(`applyOnStartCleanupPolicy: entferne Paket ${pkg.name} (${completedItemIds.length} completed Items)`);
        this.removePackageFromSession(pkgId, completedItemIds);
      } else {
        if (completedItemIds.length > 0) {
          logger.info(`applyOnStartCleanupPolicy: entferne ${completedItemIds.length} completed Items aus Paket ${pkg.name} (${pkg.itemIds.length} Items verbleiben)`);
        }
        for (const itemId of completedItemIds) {
          delete this.session.items[itemId];
          this.itemCount = Math.max(0, this.itemCount - 1);
        }
      }
    }
    logger.info(`applyOnStartCleanupPolicy: ${Object.keys(this.session.packages).length} Pakete, ${Object.keys(this.session.items).length} Items nach Bereinigung`);
  }

  private applyRetroactiveCleanupPolicy(): void {
    const policy = this.settings.completedCleanupPolicy;
    if (policy === "never") return;

    let removed = 0;
    for (const pkgId of [...this.session.packageOrder]) {
      const pkg = this.session.packages[pkgId];
      if (!pkg) continue;

      if (policy === "immediate") {
        if (this.hasPackageLifecycleWork(pkgId)) continue;
        const completedItemIds = pkg.itemIds.filter((itemId) => {
          const item = this.session.items[itemId];
          if (!item || item.status !== "completed") return false;
          if (this.settings.autoExtract) return isListCleanupDoneLabel(item.fullStatus || "");
          return true;
        });
        for (const itemId of completedItemIds) {
          pkg.itemIds = pkg.itemIds.filter((id) => id !== itemId);
          this.releaseTargetPath(itemId);
          this.dropItemContribution(itemId);
          this.retryAfterByItem.delete(itemId);
          this.retryStateByItem.delete(itemId);
          removed += 1;
        }
        if (pkg.itemIds.length === 0) {
          this.removePackageFromSession(pkgId, completedItemIds);
        } else {
          for (const itemId of completedItemIds) {
            delete this.session.items[itemId];
            this.itemCount = Math.max(0, this.itemCount - 1);
          }
        }
      } else if (policy === "package_done" || policy === "on_start") {
        if (this.hasPackageLifecycleWork(pkgId)) continue;
        const allCompleted = pkg.itemIds.every((id) => {
          const item = this.session.items[id];
          return !item || item.status === "completed" || item.status === "failed" || item.status === "cancelled";
        });
        if (!allCompleted) continue;
        if (this.settings.autoExtract) {
          const allExtracted = pkg.itemIds.every((id) => {
            const item = this.session.items[id];
            if (!item) return true;
            if (item.status === "failed" || item.status === "cancelled") return true;
            return isListCleanupDoneLabel(item.fullStatus || "");
          });
          if (!allExtracted) continue;
        }
        removed += pkg.itemIds.length;
        this.removePackageFromSession(pkgId, [...pkg.itemIds], "completed");
      }
    }
    if (removed > 0) {
      logger.info(`Retroaktive Bereinigung: ${removed} fertige Items entfernt (policy=${policy})`);
      this.persistSoon();
    }
  }

  public clearPersistTimer(): void {
    if (!this.persistTimer) {
      this.persistTimerUrgent = false;
      return;
    }
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.persistTimerUrgent = false;
  }

  private persistSoon(urgent = false): void {
    if (this.blockAllPersistence) {
      return;
    }
    if (this.persistTimer) {
      if (!urgent || this.persistTimerUrgent) {
        return;
      }
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }

    const itemCount = this.itemCount;
    const activeWork = (this.session.running && !this.session.paused)
      || this.packagePostProcessActive > 0
      || this.hasAnyDeferredPostProcessPending();
    const minGapMs = urgent
      ? 300
      : activeWork
        ? itemCount >= 1500
          ? 30_000
          : itemCount >= 700
            ? 4000
            : itemCount >= 250
              ? 2000
              : 800
        : 300;
    const sinceLastPersist = nowMs() - this.lastPersistAt;
    const delay = Math.max(120, minGapMs - sinceLastPersist);

    this.persistTimerUrgent = urgent;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistTimerUrgent = false;
      this.persistNow();
    }, delay);
  }

  private guardBlocksSessionSave(): boolean {
    if (!this.protectAgainstEmptyClobber) {
      return false;
    }
    const isEmpty = Object.keys(this.session.packages).length === 0 && Object.keys(this.session.items).length === 0;
    if (isEmpty) {
      if (!this.emptyClobberProtectionLogged) {
        logger.warn("Leere Session-Speicherung uebersprungen (Schutz nach unlesbarem Start) — vorhandene Datei bleibt unangetastet");
        this.emptyClobberProtectionLogged = true;
      }
      return true;
    }
    this.protectAgainstEmptyClobber = false;
    logger.info("Session-Schutz aufgehoben: nicht-leere Session wird wieder normal gespeichert");
    return false;
  }

  private persistNow(): void {
    const now = nowMs();
    this.lastPersistAt = now;
    if (!this.guardBlocksSessionSave()) {
      void saveSessionAsync(this.storagePaths, this.session).catch((err) => logger.warn(`saveSessionAsync Fehler: ${compactErrorText(err)}`));
    }
    if (now - this.lastSettingsPersistAt >= 60000) {
      this.foldRuntimeIntoSettings(now);
      this.lastSettingsPersistAt = now;
      void saveSettingsAsync(this.storagePaths, this.settings).catch((err) => logger.warn(`saveSettingsAsync Fehler: ${compactErrorText(err as Error)}`));
    }
    if (this.statisticsDirty && (this.statisticsUrgent || now - this.lastStatisticsPersistAt >= 30000)) {
      this.lastStatisticsPersistAt = now;
      this.statisticsDirty = false;
      this.statisticsUrgent = false;
      void saveStatisticsLedgerAsync(this.storagePaths.statisticsFile, this.statisticsLedger).catch((error) => {
        logger.warn(`Statistik konnte nicht gespeichert werden: ${compactErrorText(error)}`);
        if (this.healthShuttingDown) return;
        this.statisticsDirty = true;
        this.lastSettingsPersistAt = now;
        void saveSettingsAsync(this.storagePaths, this.settings).catch((settingsError) => {
          logger.warn(`Statistik-Fallback konnte nicht gespeichert werden: ${compactErrorText(settingsError)}`);
        });
      });
    }
  }

  public persistNowSync(): void {
    this.clearPersistTimer();
    const pkgCount = Object.keys(this.session.packages).length;
    const itemCount = Object.keys(this.session.items).length;
    logger.info(`Pre-Update Sync-Save: ${pkgCount} Pakete, ${itemCount} Items`);
    this.foldRuntimeIntoSettings(nowMs());
    if (!this.guardBlocksSessionSave()) {
      saveSession(this.storagePaths, this.session);
    }
    saveSettings(this.storagePaths, this.settings);
    saveStatisticsLedger(this.storagePaths.statisticsFile, this.statisticsLedger);
  }

  public refreshState(): void {
    this.emitState(true);
  }

  private emitState(force = false): void {
    const now = nowMs();
    const MIN_FORCE_GAP_MS = 120;
    if (force) {
      this.evaluateRemainingNotification();
      const sinceLastEmit = now - this.lastStateEmitAt;
      if (sinceLastEmit >= MIN_FORCE_GAP_MS) {
        if (this.stateEmitTimer) {
          clearTimeout(this.stateEmitTimer);
          this.stateEmitTimer = null;
        }
        this.lastStateEmitAt = now;
        this.emit("state", this.getSnapshotForEmit());
        return;
      }
      if (this.stateEmitTimer) {
        clearTimeout(this.stateEmitTimer);
        this.stateEmitTimer = null;
      }
      this.stateEmitTimer = setTimeout(() => {
        this.stateEmitTimer = null;
        this.lastStateEmitAt = nowMs();
        this.evaluateRemainingNotification();
        this.emit("state", this.getSnapshotForEmit());
      }, MIN_FORCE_GAP_MS - sinceLastEmit);
      return;
    }
    if (this.stateEmitTimer) {
      return;
    }
    const emitDelay = this.session.running
      ? DOWNLOAD_LIVE_UPDATE_INTERVAL_MS
      : (this.packagePostProcessTasks.size > 0 || this.hasAnyDeferredPostProcessPending())
        ? 400
        : 200;
    this.stateEmitTimer = setTimeout(() => {
      this.stateEmitTimer = null;
      this.lastStateEmitAt = nowMs();
      this.evaluateRemainingNotification();
      this.emit("state", this.getSnapshotForEmit());
    }, emitDelay);
  }

  private speedEventsHead = 0;
  private speedBytesPerPackage = new Map<string, number>();

  private pruneSpeedEvents(now: number): void {
    const cutoff = now - SPEED_WINDOW_SECONDS * 1000;
    while (this.speedEventsHead < this.speedEvents.length && this.speedEvents[this.speedEventsHead].at < cutoff) {
      const ev = this.speedEvents[this.speedEventsHead];
      this.speedBytesLastWindow = Math.max(0, this.speedBytesLastWindow - ev.bytes);
      const pkgBytes = (this.speedBytesPerPackage.get(ev.pid) ?? 0) - ev.bytes;
      if (pkgBytes <= 0) this.speedBytesPerPackage.delete(ev.pid);
      else this.speedBytesPerPackage.set(ev.pid, pkgBytes);
      const itemBytes = (this.speedBytesPerItem.get(ev.itemId) ?? 0) - ev.bytes;
      if (itemBytes <= 0) this.speedBytesPerItem.delete(ev.itemId);
      else this.speedBytesPerItem.set(ev.itemId, itemBytes);
      this.speedEventsHead += 1;
    }
    if (this.speedEventsHead > 200) {
      this.speedEvents = this.speedEvents.slice(this.speedEventsHead);
      this.speedEventsHead = 0;
    }
  }

  private lastSpeedPruneAt = 0;

  private recordSpeed(bytes: number, packageId: string = "", itemId: string = ""): void {
    const now = nowMs();
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return;
    }
    this.downloadProgressSequence += 1;
    this.lastPositiveByteAt = now;
    if (bytes > 0 && this.consecutiveReconnects > 0) {
      this.consecutiveReconnects = 0;
    }
    const bucket = now - (now % 120);
    const last = this.speedEvents[this.speedEvents.length - 1];
    if (last && last.at === bucket && last.pid === packageId && last.itemId === itemId) {
      last.bytes += bytes;
    } else {
      this.speedEvents.push({ at: bucket, bytes, pid: packageId, itemId });
    }
    this.speedBytesLastWindow += bytes;
    this.speedBytesPerPackage.set(packageId, (this.speedBytesPerPackage.get(packageId) ?? 0) + bytes);
    this.speedBytesPerItem.set(itemId, (this.speedBytesPerItem.get(itemId) ?? 0) + bytes);
    if (now - this.lastSpeedPruneAt >= 1500) {
      this.pruneSpeedEvents(now);
      this.lastSpeedPruneAt = now;
    }
  }

  private recordRunOutcome(itemId: string, status: "completed" | "failed" | "cancelled"): void {
    if (!this.runItemIds.has(itemId)) {
      return;
    }
    const previous = this.runOutcomes.get(itemId);
    this.runOutcomes.set(itemId, status);
    const item = this.session.items[itemId];
    const provider = item?.provider ? resolveMegaDebridProvider(this.settings, item.provider) : null;
    if ((status === "completed" || status === "failed") && previous !== status) {
      const accountId = item?.providerAccountId;
      const accountStatus = accountId ? this.settings.debridAccountStatuses[accountId] : undefined;
      const accountLabel = accountStatus?.username?.trim()
        || accountStatus?.email?.trim()
        || item?.providerAccountLabel;
      addStatisticsOutcomeInPlace(this.statisticsLedger, provider, status, nowMs(), accountId, accountLabel);
      this.statisticsLedgerRevision += 1;
      this.statisticsDirty = true;
      this.statisticsUrgent = true;
    }
    if (status === "completed" && previous !== "completed") {
      this.itemCompletionSequence += 1;
      this.sessionCompletedFiles += 1;
      this.settings.totalCompletedFilesAllTime = Math.max(0, Number(this.settings.totalCompletedFilesAllTime || 0)) + 1;
      this.invalidateStatsCache();
    }
  }

  private dropItemContribution(itemId: string): void {
    // NOTE: deliberately does NOT subtract from session.totalDownloadedBytes /
    // sessionDownloadedBytes. Those are cumulative-session counters and must stay
    // put when a completed item is removed from the queue (see the test "keeps
    // cumulative session totals when completed items are removed from the queue").
    // The retry path subtracts on its own because those bytes get re-downloaded.
    this.itemContributedBytes.delete(itemId);
    this.invalidateStatsCache();
  }

  private claimTargetPath(itemId: string, preferredPath: string, allowExistingFile = false): string {
    const preferredKey = pathKey(preferredPath);
    const existingClaim = this.claimedTargetPathByItem.get(itemId);
    if (existingClaim) {
      const existingKey = pathKey(existingClaim);
      const owner = this.reservedTargetPaths.get(existingKey);
      if (owner === itemId) {
        if (existingKey === preferredKey) {
          return existingClaim;
        }
        this.reservedTargetPaths.delete(existingKey);
      }
      this.claimedTargetPathByItem.delete(itemId);
    }

    const parsed = path.parse(preferredPath);
    const maxIndex = 10000;
    for (let index = 0; index <= maxIndex; index += 1) {
      const candidate = index === 0
        ? preferredPath
        : path.join(parsed.dir, `${parsed.name} (${index})${parsed.ext}`);
      const key = index === 0
        ? preferredKey
        : pathKey(candidate);
      const owner = this.reservedTargetPaths.get(key);
      const existsOnDisk = fs.existsSync(candidate);
      const allowExistingCandidate = allowExistingFile && index === 0;
      if ((!owner || owner === itemId) && (owner === itemId || !existsOnDisk || allowExistingCandidate)) {
        this.reservedTargetPaths.set(key, itemId);
        this.claimedTargetPathByItem.set(itemId, candidate);
        return candidate;
      }
    }
    logger.error(`claimTargetPath: Limit erreicht für ${preferredPath}`);
    const fallbackPath = path.join(parsed.dir, `${parsed.name} (${Date.now()})${parsed.ext}`);
    this.reservedTargetPaths.set(pathKey(fallbackPath), itemId);
    this.claimedTargetPathByItem.set(itemId, fallbackPath);
    return fallbackPath;
  }

  private async claimTargetPathAsync(itemId: string, preferredPath: string, allowExistingFile = false): Promise<string> {
    const preferredKey = pathKey(preferredPath);
    const existingClaim = this.claimedTargetPathByItem.get(itemId);
    if (existingClaim && pathKey(existingClaim) === preferredKey && this.reservedTargetPaths.get(preferredKey) === itemId) {
      return existingClaim;
    }
    const parsed = path.parse(preferredPath);
    let existingNames: Set<string> | null = null;
    try {
      const entries = await fs.promises.readdir(parsed.dir);
      existingNames = new Set(entries.map((entry) => process.platform === "win32" ? entry.toLowerCase() : entry));
    } catch {
      existingNames = null;
    }
    const previous = this.claimedTargetPathByItem.get(itemId);
    if (previous) {
      const prevKey = pathKey(previous);
      if (this.reservedTargetPaths.get(prevKey) === itemId) {
        this.reservedTargetPaths.delete(prevKey);
      }
      this.claimedTargetPathByItem.delete(itemId);
    }
    const maxIndex = 10000;
    for (let index = 0; index <= maxIndex; index += 1) {
      const fileName = index === 0 ? `${parsed.name}${parsed.ext}` : `${parsed.name} (${index})${parsed.ext}`;
      const candidate = index === 0 ? preferredPath : path.join(parsed.dir, fileName);
      const key = index === 0 ? preferredKey : pathKey(candidate);
      const owner = this.reservedTargetPaths.get(key);
      if (owner && owner !== itemId) {
        continue;
      }
      const allowExistingCandidate = allowExistingFile && index === 0;
      let existsOnDisk = false;
      if (owner !== itemId && !allowExistingCandidate) {
        if (existingNames !== null) {
          existsOnDisk = existingNames.has(process.platform === "win32" ? fileName.toLowerCase() : fileName);
        } else {
          existsOnDisk = await fs.promises.access(candidate).then(() => true, () => false);
        }
      }
      const ownerAfter = this.reservedTargetPaths.get(key);
      if ((!ownerAfter || ownerAfter === itemId) && (ownerAfter === itemId || !existsOnDisk || allowExistingCandidate)) {
        this.reservedTargetPaths.set(key, itemId);
        this.claimedTargetPathByItem.set(itemId, candidate);
        return candidate;
      }
    }
    logger.error(`claimTargetPathAsync: Limit erreicht für ${preferredPath}`);
    const fallbackPath = path.join(parsed.dir, `${parsed.name} (${Date.now()})${parsed.ext}`);
    this.reservedTargetPaths.set(pathKey(fallbackPath), itemId);
    this.claimedTargetPathByItem.set(itemId, fallbackPath);
    return fallbackPath;
  }

  private releaseTargetPath(itemId: string): void {
    const claimedPath = this.claimedTargetPathByItem.get(itemId);
    if (!claimedPath) {
      return;
    }
    const key = pathKey(claimedPath);
    const owner = this.reservedTargetPaths.get(key);
    if (owner === itemId) {
      this.reservedTargetPaths.delete(key);
    }
    this.claimedTargetPathByItem.delete(itemId);
  }

  private restoreTargetPathReservations(): void {
    let restored = 0;
    let droppedUnsafe = 0;
    for (const item of Object.values(this.session.items)) {
      const pkg = this.session.packages[item.packageId];
      if (!pkg) {
        continue;
      }
      const tp = String(item.targetPath || "").trim();
      if (!tp) continue;
      if (!isPathInsideDir(tp, pkg.outputDir)) {
        droppedUnsafe += 1;
        item.targetPath = "";
        continue;
      }
      const key = pathKey(tp);
      if (!this.reservedTargetPaths.has(key)) {
        this.reservedTargetPaths.set(key, item.id);
        this.claimedTargetPathByItem.set(item.id, tp);
        restored += 1;
      }
    }
    if (restored > 0) {
      logger.info(`restoreTargetPathReservations: ${restored} Pfade aus Session wiederhergestellt`);
    }
    if (droppedUnsafe > 0) {
      logger.warn(`restoreTargetPathReservations: ${droppedUnsafe} unsichere targetPath-Eintraege verworfen`);
    }
    this.reconcileDuplicateSuffixSessionItems();
    this.fixDuplicateSuffixFiles();
  }

  private reconcileDuplicateSuffixSessionItems(): void {
    let merged = 0;
    const touchedPackageIds = new Set<string>();

    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg) {
        continue;
      }

      for (const itemId of [...pkg.itemIds]) {
        const duplicateItem = this.session.items[itemId];
        if (!duplicateItem) {
          continue;
        }
        const duplicateTargetPath = String(duplicateItem.targetPath || "").trim();
        if (!duplicateTargetPath) {
          continue;
        }
        const duplicateBaseName = path.basename(duplicateTargetPath);
        if (!hasDuplicateSuffixBeforeExtension(duplicateBaseName)) {
          continue;
        }

        const canonicalBaseName = stripDuplicateSuffixBeforeExtension(duplicateBaseName);
        const canonicalPath = path.join(path.dirname(duplicateTargetPath), canonicalBaseName);
        const canonicalKey = pathKey(canonicalPath);
        let primaryItem = Object.values(this.session.items).find((candidate) =>
          candidate.packageId === packageId
          && candidate.id !== duplicateItem.id
          && (
            pathKey(String(candidate.targetPath || "")) === canonicalKey
            || (
              !candidate.targetPath
              && stripDuplicateSuffixBeforeExtension(candidate.fileName || "") === canonicalBaseName
            )
          )
        );
        if (!primaryItem) {
          continue;
        }

        const duplicateExists = fs.existsSync(duplicateTargetPath);
        let canonicalExists = fs.existsSync(canonicalPath);
        const primaryWins = startupDuplicateStateRank(primaryItem, canonicalExists) >= startupDuplicateStateRank(duplicateItem, duplicateExists);

        if (duplicateExists && !canonicalExists) {
          try {
            fs.renameSync(duplicateTargetPath, canonicalPath);
            canonicalExists = true;
            this.logVerifiedRenameSync("startup-dedup", duplicateTargetPath, canonicalPath);
            logger.info(`startupDuplicateMerge: ${path.basename(duplicateTargetPath)} → ${canonicalBaseName}`);
          } catch (err) {
            logDesktopRename("ERROR", "startup-dedup: Rename fehlgeschlagen", {
              source: path.basename(duplicateTargetPath),
              target: canonicalBaseName,
              error: compactErrorText(err)
            });
            logger.warn(`startupDuplicateMerge: Umbenennung fehlgeschlagen ${duplicateTargetPath}: ${compactErrorText(err)}`);
          }
        } else if (duplicateExists && canonicalExists && primaryWins) {
          try {
            fs.rmSync(duplicateTargetPath, { force: true });
          } catch {
          }
        } else if (duplicateExists && canonicalExists && !primaryWins && primaryItem.status !== "completed") {
          let canonicalSize = -1;
          let duplicateSize = -1;
          try { canonicalSize = fs.statSync(canonicalPath).size; } catch {  }
          try { duplicateSize = fs.statSync(duplicateTargetPath).size; } catch {  }
          if (canonicalSize >= 0 && duplicateSize >= 0 && canonicalSize >= duplicateSize) {
            try {
              fs.rmSync(duplicateTargetPath, { force: true });
            } catch {
            }
            logger.info(`startupDuplicateMerge: kanonische Datei behalten (${canonicalSize}B >= Duplikat ${duplicateSize}B), Duplikat verworfen: ${canonicalBaseName}`);
          } else {
            const dedupBackupPath = `${canonicalPath}.dedupbak`;
            try {
              fs.renameSync(canonicalPath, dedupBackupPath);
              try {
                fs.renameSync(duplicateTargetPath, canonicalPath);
                try { fs.rmSync(dedupBackupPath, { force: true }); } catch {  }
                canonicalExists = true;
                this.logVerifiedRenameSync("startup-dedup (Austausch)", duplicateTargetPath, canonicalPath);
                logger.info(`startupDuplicateMerge: ersetze verwaisten Originalpfad ${canonicalBaseName} durch ${path.basename(duplicateTargetPath)}`);
              } catch (swapErr) {
                try { fs.renameSync(dedupBackupPath, canonicalPath); } catch {  }
                throw swapErr;
              }
            } catch (err) {
              logDesktopRename("ERROR", "startup-dedup (Austausch): Rename fehlgeschlagen", {
                source: path.basename(duplicateTargetPath),
                target: canonicalBaseName,
                error: compactErrorText(err)
              });
              logger.warn(`startupDuplicateMerge: Austausch fehlgeschlagen ${canonicalPath}: ${compactErrorText(err)}`);
            }
          }
        }

        const duplicateShouldWin = !primaryWins || (duplicateItem.status === "completed" && primaryItem.status !== "completed");
        if (duplicateShouldWin) {
          primaryItem.status = duplicateItem.status;
          primaryItem.fullStatus = duplicateItem.fullStatus;
          primaryItem.lastError = duplicateItem.lastError;
          primaryItem.downloadedBytes = Math.max(Number(primaryItem.downloadedBytes || 0), Number(duplicateItem.downloadedBytes || 0));
          primaryItem.totalBytes = Math.max(Number(primaryItem.totalBytes || 0), Number(duplicateItem.totalBytes || 0)) || primaryItem.totalBytes;
          primaryItem.progressPercent = Math.max(Number(primaryItem.progressPercent || 0), Number(duplicateItem.progressPercent || 0));
        }

        if (canonicalExists) {
          try {
            const stat = fs.statSync(canonicalPath);
            primaryItem.downloadedBytes = Math.max(Number(primaryItem.downloadedBytes || 0), stat.size);
            if (!primaryItem.totalBytes || primaryItem.totalBytes < stat.size) {
              primaryItem.totalBytes = stat.size;
            }
            if (primaryItem.status === "completed") {
              primaryItem.progressPercent = 100;
            }
          } catch {
          }
        }

        primaryItem.fileName = canonicalBaseName;
        primaryItem.targetPath = canonicalPath;
        primaryItem.updatedAt = Math.max(Number(primaryItem.updatedAt || 0), Number(duplicateItem.updatedAt || 0), nowMs());
        this.claimedTargetPathByItem.set(primaryItem.id, canonicalPath);
        this.reservedTargetPaths.set(canonicalKey, primaryItem.id);

        this.retryAfterByItem.delete(duplicateItem.id);
        this.retryStateByItem.delete(duplicateItem.id);
        this.releaseTargetPath(duplicateItem.id);
        this.dropItemContribution(duplicateItem.id);
        delete this.session.items[duplicateItem.id];
        pkg.itemIds = pkg.itemIds.filter((candidateId) => candidateId !== duplicateItem.id);
        this.itemCount = Math.max(0, this.itemCount - 1);
        merged += 1;
        touchedPackageIds.add(packageId);
      }
    }

    if (merged > 0) {
      for (const packageId of touchedPackageIds) {
        const pkg = this.session.packages[packageId];
        if (pkg) {
          this.refreshPackageStatus(pkg);
        }
      }
      logger.info(`reconcileDuplicateSuffixSessionItems: ${merged} Duplikat-Items zusammengeführt`);
      this.persistSoon();
    }
  }

  private revalidateCompletedItems(): void {
    let fixed = 0;
    const touchedPackageIds = new Set<string>();
    for (const item of Object.values(this.session.items)) {
      if (item.status !== "completed") continue;
      if (isExtractedLabel(item.fullStatus || "")) continue;
      if (String(item.fullStatus || "").startsWith(DELETED_EXTRACT_FAILURE_PREFIX)) continue;
      const targetPath = String(item.targetPath || "").trim();
      const archiveLike = isArchiveLikePath(targetPath || item.fileName || "");
      if (archiveLike) {
        let statSize: number | null = null;
        if (targetPath) {
          try {
            statSize = fs.statSync(targetPath).size;
          } catch {
            statSize = null;
          }
        }
        const zeroByteArchive = statSize != null
          ? statSize <= 0
          : (item.downloadedBytes <= 0 && item.progressPercent >= 100) || /\b0\s*B\b/i.test(item.fullStatus || "");
        if (zeroByteArchive) {
          logger.warn(`revalidateCompleted: ${item.fileName} ist 0B/leer, setze auf queued`);
          this.queueItemForRetry(item, {
            hardReset: true,
            reason: "Wartet (Auto-Retry: 0B-Datei)"
          });
          fixed += 1;
          touchedPackageIds.add(item.packageId);
          continue;
        }
      }
      if (!targetPath || !item.totalBytes || item.totalBytes <= 0) continue;
      try {
        const stat = fs.statSync(targetPath);
        const expectedMinSize = expectedMinBytes(item.totalBytes, isLargeBinaryLikePath(item.fileName || targetPath));
        const persistedShortfall = item.downloadedBytes < expectedMinSize && stat.size >= expectedMinSize;
        if (stat.size < expectedMinSize) {
          logger.warn(`revalidateCompleted: ${item.fileName} ist nur ${humanSize(stat.size)} statt ${humanSize(item.totalBytes)}, setze auf queued`);
          item.status = "queued";
          item.fullStatus = "Wartet";
          item.downloadedBytes = stat.size;
          item.progressPercent = Math.floor((stat.size / item.totalBytes) * 100);
          item.speedBps = 0;
          fixed += 1;
          touchedPackageIds.add(item.packageId);
        } else if (persistedShortfall) {
          logger.warn(`revalidateCompleted: ${item.fileName} wirkt pre-alloc/unvollständig (stat=${humanSize(stat.size)}, bytes=${humanSize(item.downloadedBytes)}, total=${humanSize(item.totalBytes)}), setze auf queued`);
          item.status = "queued";
          item.fullStatus = "Wartet (Auto-Recovery: pre-alloc)";
          item.progressPercent = Math.max(0, Math.min(99, Math.floor((Math.max(0, item.downloadedBytes) / item.totalBytes) * 100)));
          item.speedBps = 0;
          fixed += 1;
          touchedPackageIds.add(item.packageId);
        }
      } catch {
        if (archiveLike && this.shouldPreserveMissingCompletedArchiveForStartupRecovery(item)) {
          logger.info(`revalidateCompleted: ${item.fileName} Quelle fehlt, belasse fuer Startup-Recovery`);
          continue;
        }
        logger.warn(`revalidateCompleted: ${item.fileName} Datei nicht gefunden, setze auf queued`);
        item.status = "queued";
        item.fullStatus = "Wartet";
        item.downloadedBytes = 0;
        item.progressPercent = 0;
        item.speedBps = 0;
        fixed += 1;
        touchedPackageIds.add(item.packageId);
      }
    }
    if (fixed > 0) {
      for (const packageId of touchedPackageIds) {
        const pkg = this.session.packages[packageId];
        if (pkg) {
          this.refreshPackageStatus(pkg);
        }
      }
      logger.info(`revalidateCompletedItems: ${fixed} Items korrigiert`);
      this.persistSoon();
    }
  }

  private shouldPreserveMissingCompletedArchiveForStartupRecovery(item: DownloadItem): boolean {
    if (!this.settings.autoExtract) {
      return false;
    }
    const pkg = this.session.packages[item.packageId];
    if (!pkg || pkg.cancelled || pkg.enabled === false) {
      return false;
    }
    const statusText = String(item.fullStatus || "").trim();
    if (isExtractedLabel(statusText) || isExtractErrorLabel(statusText)) {
      return false;
    }
    return /^Fertig\b/i.test(statusText)
      || shouldPreserveExtractionResumeLabel(statusText)
      || shouldAutoRetryExtraction(statusText);
  }

  private tryFinalizeItemFromDisk(
    pkg: PackageEntry,
    item: DownloadItem,
    source: string,
    errorText = ""
  ): boolean {
    return this.finalizeItemFromDiskState(pkg, item, source, errorText, inspectPackageItemDiskState(pkg, item));
  }

  private async tryFinalizeItemFromDiskAsync(
    pkg: PackageEntry,
    item: DownloadItem,
    source: string,
    errorText = ""
  ): Promise<boolean> {
    const statusBefore = item.status;
    const diskState = await inspectPackageItemDiskStateAsync(pkg, item);
    if (this.session.items[item.id] !== item || item.status !== statusBefore) {
      return false;
    }
    return this.finalizeItemFromDiskState(pkg, item, source, errorText, diskState);
  }

  private finalizeItemFromDiskState(
    pkg: PackageEntry,
    item: DownloadItem,
    source: string,
    errorText: string,
    diskState: PackageItemDiskState
  ): boolean {
    const normalizedError = compactErrorText(errorText).replace(/^Error:\s*/i, "");
    const knownShortfall = item.totalBytes != null && item.totalBytes > 0
      ? Math.max(0, item.totalBytes - diskState.size)
      : 0;
    const underflowIndicated = normalizedError.includes("download_underflow")
      || normalizedError.includes("resume_download_underflow");
    const archiveLikeTarget = String(item.fileName || diskState.diskPath || "").toLowerCase();
    const archiveLike = /(?:\.part\d+\.rar|\.rar|\.r\d{2,3}|\.zip(?:\.\d+)?|\.7z(?:\.\d+)?|\.(?:tar(?:\.(?:gz|bz2|xz))?|tgz|tbz2|txz)|\.\d{3})$/i.test(archiveLikeTarget);
    const expectedMinSize = expectedMinBytes(item.totalBytes, isLargeBinaryLikePath(item.fileName || diskState.diskPath || ""));
    const looksComplete = diskState.exists
      && diskState.fullOnDisk
      && (
        diskState.reason === "ok"
        || item.progressPercent >= 100
        || item.downloadedBytes >= diskState.minBytes
        || (item.totalBytes != null && item.totalBytes > 0 && diskState.size >= expectedMinSize)
      );
    if (!looksComplete || (knownShortfall > 0 && (underflowIndicated || archiveLike))) {
      return false;
    }

    logger.info(
      `${source}: ${item.fileName || item.id} ist bereits vollstaendig auf Disk ` +
      `(${humanSize(diskState.size)}, erwartet mind. ${humanSize(diskState.minBytes)})`
    );
    this.logPackageForItem(item, "INFO", `${source}: Datei bereits vollstaendig`, {
      fileSize: diskState.size,
      expectedMin: diskState.minBytes,
      diskReason: diskState.reason,
      error: errorText || undefined
    });

    item.status = "completed";
    item.fullStatus = this.settings.autoExtract
      ? "Entpacken - Ausstehend"
      : `Fertig (${humanSize(diskState.size)})`;
    item.downloadedBytes = diskState.size;
    if (!item.totalBytes || item.totalBytes < diskState.size) {
      item.totalBytes = diskState.size;
    }
    item.progressPercent = 100;
    item.speedBps = 0;
    const finalizedAt = nowMs();
    item.updatedAt = finalizedAt;
    this.notePackageDownloadCompleted(pkg, finalizedAt);
    pkg.updatedAt = finalizedAt;
    this.recordRunOutcome(item.id, "completed");

    if (this.session.running) {
      void this.runPackagePostProcessing(pkg.id).catch((err) => {
        logger.warn(`runPackagePostProcessing Fehler (${source}): ${compactErrorText(err)}`);
      }).finally(() => {
        this.applyCompletedCleanupPolicy(pkg.id, item.id);
        this.persistSoon();
        this.emitState();
      });
    }

    this.persistSoon();
    this.emitState();
    this.retryStateByItem.delete(item.id);
    return true;
  }

  private areAllPackageItemRefsFinished(pkg: PackageEntry): boolean {
    return pkg.itemIds.every((itemId) => {
      const item = this.session.items[itemId];
      return item != null && isFinishedStatus(item.status);
    });
  }

  private shouldCollapseQuickPostProcessRequeue(packageId: string): boolean {
    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return true;
    }
    return !this.areAllPackageItemRefsFinished(pkg);
  }

  private async findFullExtractArchiveSet(pkg: PackageEntry, completedItems: DownloadItem[]): Promise<Set<string>> {
    const relevant = new Set<string>();
    if (!pkg.outputDir || completedItems.length === 0) {
      return relevant;
    }

    const candidates = await findArchiveCandidates(pkg.outputDir);
    for (const candidate of candidates) {
      const archiveItems = resolveArchiveItemsFromList(path.basename(candidate), completedItems);
      if (archiveItems.length === 0) {
        continue;
      }
      const hasPendingExtract = archiveItems.some((item) => !isExtractedLabel(item.fullStatus || ""));
      if (!hasPendingExtract) {
        continue;
      }
      relevant.add(pathKey(candidate));
    }

    return relevant;
  }

  private clearHybridArchiveState(packageId: string, archiveKey?: string): void {
    if (!archiveKey) {
      this.hybridExtractedPaths.delete(packageId);
      this.hybridFailedArchives.delete(packageId);
      this.extractionDiskNeededBytesByPackage.delete(packageId);
      this.invalidateReadyOuterFloorCache();
      this.packageDiskRetryAfterByPackage.delete(packageId);
      for (const key of this.autoRecoveredForRedownload) {
        if (key.startsWith(`${packageId}::`)) this.autoRecoveredForRedownload.delete(key);
      }
      return;
    }

    const normalizedKey = pathKey(archiveKey);
    const attempted = this.hybridExtractedPaths.get(packageId);
    if (attempted) {
      attempted.delete(normalizedKey);
      if (attempted.size === 0) {
        this.hybridExtractedPaths.delete(packageId);
      }
    }

    const failed = this.hybridFailedArchives.get(packageId);
    if (failed) {
      failed.delete(normalizedKey);
      if (failed.size === 0) {
        this.hybridFailedArchives.delete(packageId);
      }
    }
  }

  private async buildHybridArchiveRetryMarker(pkg: PackageEntry, items: DownloadItem[], archiveKey: string): Promise<string> {
    const archiveName = path.basename(archiveKey);
    const archiveItems = resolveArchiveItemsFromList(archiveName, items)
      .slice()
      .sort((left, right) => {
        const leftName = (left.fileName || left.targetPath || left.id || "").toLowerCase();
        const rightName = (right.fileName || right.targetPath || right.id || "").toLowerCase();
        return leftName.localeCompare(rightName);
      });

    const itemStates = await Promise.all(archiveItems.map(async (item) => {
      const diskState = await inspectPackageItemDiskStateAsync(pkg, item);
      return [
        (item.fileName || item.id || "").toLowerCase(),
        item.status,
        item.downloadedBytes || 0,
        item.totalBytes || 0,
        diskState.reason,
        diskState.size
      ].join("|");
    }));

    return JSON.stringify({
      archiveName: archiveName.toLowerCase(),
      passwordList: String(this.settings.archivePasswordList || "").replace(/\r\n|\r/g, "\n").trim(),
      itemStates
    });
  }

  private async autoRecoverArchiveCrcFailure(
    pkg: PackageEntry,
    items: DownloadItem[],
    failure: ExtractArchiveFailureInfo,
    scope: "hybrid" | "full"
  ): Promise<number> {
    if (!failure.suggestRedownload || (failure.category !== "crc_error" && failure.category !== "wrong_password")) {
      return 0;
    }

    const archiveItems = resolveArchiveItemsFromList(failure.archiveName, items)
      .filter((item) => item.status === "completed");
    if (archiveItems.length === 0) {
      logger.warn(`Auto-Recovery (${scope}): Keine completed Items für ${failure.archiveName} gefunden, überspringe`);
      return 0;
    }

    const inspectedArchiveItems = await Promise.all(
      archiveItems.map(async (item) => ({ item, state: await inspectPackageItemDiskStateAsync(pkg, item) }))
    );
    const recoveryRedownloads = Math.max(
      0,
      ...archiveItems.map((item) => Math.max(0, Math.floor(Number(item.archiveRecoveryRedownloads) || 0)))
    );
    if (recoveryRedownloads >= 1) {
      logger.warn(
        `Auto-Recovery (${scope}): ${failure.archiveName} nicht erneut heruntergeladen - ` +
        `automatischer Archiv-Neudownload bereits versucht`
      );
      return 0;
    }

    const intactVolumes = new Set((failure.intactVolumes || []).map((name) => name.toLowerCase()));
    const suspectArchiveItems = inspectedArchiveItems.filter(({ state }) =>
      state.reason !== "ok" || !intactVolumes.has(path.basename(state.diskPath || "").toLowerCase()));
    const corruptArchiveItems = failure.category === "crc_error"
      ? [...(suspectArchiveItems.length > 0 ? suspectArchiveItems : inspectedArchiveItems)]
      : inspectedArchiveItems.filter(({ state }) => state.reason !== "ok");
    if (failure.category === "crc_error") {
      logger.warn(
        `Auto-Recovery (${scope}): ${failure.archiveName} meldet CRC-Fehler, ` +
        (corruptArchiveItems.length < archiveItems.length
          ? `erzwinge einmaligen Neu-Download von ${corruptArchiveItems.length} der ${archiveItems.length} Parts, die übrigen sind nachweislich unbeschädigt`
          : `erzwinge einmaligen Neu-Download aller ${archiveItems.length} Parts`)
      );
    }

    if (corruptArchiveItems.length === 0) {
      if (failure.category !== "crc_error") {
        const firstPart = inspectedArchiveItems.find(({ state }) => state.diskPath);
        let hasValidSignature = false;
        if (firstPart?.state.diskPath) {
          try {
            const fh = await fs.promises.open(toWindowsLongPathIfNeeded(firstPart.state.diskPath), "r");
            try {
              const header = Buffer.alloc(8);
              await fh.read(header, 0, 8, 0);
              hasValidSignature =
                (header[0] === 0x52 && header[1] === 0x61 && header[2] === 0x72 && header[3] === 0x21 && header[4] === 0x1a && header[5] === 0x07) ||
                (header[0] === 0x37 && header[1] === 0x7a && header[2] === 0xbc && header[3] === 0xaf) ||
                (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04);
            } finally {
              await fh.close();
            }
          } catch {  }
        }

        if (hasValidSignature) {
          logger.warn(
            `Auto-Recovery (${scope}): ${failure.archiveName} übersprungen - ` +
            `Dateien haben korrekte Größe und gültige Archiv-Signatur, ` +
            `wahrscheinlicher Passwort-/Extractor-Fall statt defektem Download`
          );
          return 0;
        }

        logger.warn(
          `Auto-Recovery (${scope}): ${failure.archiveName} - Dateien korrekte Größe aber ungültige Archiv-Signatur, ` +
          `erzwinge Neu-Download aller ${archiveItems.length} Parts`
        );
        corruptArchiveItems.push(...inspectedArchiveItems);
      }
    }

    const stagedArchives: Array<{ item: DownloadItem; originalPath: string; quarantinePath: string }> = [];
    let blockedPath = "";
    try {
      for (const { item, state } of corruptArchiveItems) {
        const originalPath = String(state.diskPath || item.targetPath || "").trim();
        if (!originalPath) continue;
        blockedPath = originalPath;
        if (!isPathInsideDir(originalPath, pkg.outputDir)) throw new Error("Archivpfad liegt außerhalb des Paketordners");
        const originalFsPath = toWindowsLongPathIfNeeded(originalPath);
        try {
          if (!(await fs.promises.lstat(originalFsPath)).isFile()) throw new Error("Archivpfad ist keine reguläre Datei");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const quarantinePath = `${originalPath}.crc-recovery-${uuidv4()}.quarantine`;
        const quarantineFsPath = toWindowsLongPathIfNeeded(quarantinePath);
        await retryFsOp(() => fs.promises.rename(originalFsPath, quarantineFsPath), { fsPath: originalFsPath });
        stagedArchives.push({ item, originalPath, quarantinePath });
      }
    } catch (error) {
      let rollbackFailed = false;
      for (const staged of [...stagedArchives].reverse()) {
        try {
          const originalFsPath = toWindowsLongPathIfNeeded(staged.originalPath);
          const quarantineFsPath = toWindowsLongPathIfNeeded(staged.quarantinePath);
          const targetExists = await fs.promises.lstat(originalFsPath).then(() => true, () => false);
          if (targetExists) throw new Error("Originalpfad ist bereits wieder belegt");
          await retryFsOp(() => fs.promises.rename(quarantineFsPath, originalFsPath), { fsPath: quarantineFsPath });
        } catch (rollbackError) {
          rollbackFailed = true;
          this.logPackageForItem(staged.item, "ERROR", "Archiv-Wiederherstellung blockiert; gesicherte Datei konnte nicht zurückverschoben werden", {
            originalPath: staged.originalPath,
            quarantinePath: staged.quarantinePath,
            error: compactErrorText(rollbackError)
          });
        }
      }
      const reason = `Automatischer Archiv-Neudownload blockiert: ${path.basename(blockedPath) || failure.archiveName} konnte nicht sicher ersetzt werden. ` +
        `${compactErrorText(error)}${rollbackFailed ? " Gesicherte Archivdateien sind erhalten; Pfade stehen im Item-Log." : " Archivdateien unverändert erhalten."}`;
      failure.errorText = reason;
      failure.suggestRedownload = false;
      for (const item of archiveItems) {
        item.lastError = reason;
        item.fullStatus = formatExtractFailureLabel(reason, failure.archiveName);
        item.updatedAt = nowMs();
        this.logPackageForItem(item, "ERROR", "Automatischer Archiv-Neudownload blockiert", { archiveName: failure.archiveName, blockedPath, reason });
      }
      this.persistSoon();
      return 0;
    }

    const queuedAt = nowMs();
    const reason = "Wartet (Auto-Recovery: Archiv beschädigt/unvollständig)";
    let changed = 0;
    for (const { item } of corruptArchiveItems) {
      this.releaseTargetPath(item.id);
      this.dropItemContribution(item.id);
      item.targetPath = "";
      item.status = "queued";
      item.attempts = 0;
      item.archiveRecoveryRedownloads = recoveryRedownloads + 1;
      item.downloadedBytes = 0;
      item.totalBytes = null;
      item.progressPercent = 0;
      item.speedBps = 0;
      item.provider = null;
      item.providerLabel = undefined;
      item.providerAccountId = undefined;
      item.providerAccountLabel = undefined;
      item.lastError = failure.errorText;
      item.fullStatus = reason;
      item.updatedAt = queuedAt;
      changed += 1;
    }
    this.includeRequeuedItemsInActiveRun(pkg, corruptArchiveItems.map(({ item }) => item.id));

    for (const staged of stagedArchives) {
      try {
        await rmWithRetry(staged.quarantinePath, { force: true });
      } catch (error) {
        this.logPackageForItem(staged.item, "WARN", "Beschädigte Archivdatei nach Neudownload-Vorbereitung weiterhin gesichert", {
          quarantinePath: staged.quarantinePath,
          error: compactErrorText(error)
        });
      }
    }

    if (changed > 0) {
      this.clearHybridArchiveState(pkg.id);
      pkg.status = (pkg.enabled && this.session.running && !this.session.paused) ? "downloading" : "queued";
      pkg.updatedAt = queuedAt;
      const evidence = corruptArchiveItems
        .slice(0, 3)
        .map(({ item, state }) => `${item.fileName}:${state.reason}`)
        .join(", ");
      const suffix = corruptArchiveItems.length > 3 ? ` (+${corruptArchiveItems.length - 3} weitere)` : "";
      logger.warn(
        `Auto-Recovery (${scope}): ${failure.archiveName} auf queued gesetzt (${changed} Items), ` +
        `evidence=${evidence}${suffix}, cause=${compactErrorText(failure.jvmFailureReason || failure.errorText)}`
      );
      this.persistSoon();
      this.emitState();
    }
    return changed;
  }

  private applyPackageExtractFailureStatuses(
    completedItems: DownloadItem[],
    resolveArchiveItems: (archiveName: string) => DownloadItem[],
    failedArchiveErrors: Map<string, string>,
    fallbackReason: string,
    previousStatuses: Map<string, string>,
    appliedAt = nowMs()
  ): void {
    const affectedItemIds = new Set<string>();

    for (const [archiveName, errorText] of failedArchiveErrors.entries()) {
      const reason = compactErrorText(errorText || fallbackReason || "Entpacken fehlgeschlagen");
      for (const entry of resolveArchiveItems(archiveName)) {
        if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) {
          continue;
        }
        entry.fullStatus = formatExtractFailureLabel(reason, archiveName);
        entry.updatedAt = appliedAt;
        affectedItemIds.add(entry.id);
      }
    }

    let appliedSpecificFailure = affectedItemIds.size > 0;
    for (const entry of completedItems) {
      if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) {
        continue;
      }
      if (affectedItemIds.has(entry.id)) {
        continue;
      }

      const currentStatus = String(entry.fullStatus || "").trim();
      if (currentStatus === "Entpacken - Error") {
        entry.fullStatus = formatExtractFailureLabel(fallbackReason);
        entry.updatedAt = appliedAt;
        appliedSpecificFailure = true;
        continue;
      }

      if (isTransientExtractStatus(currentStatus)) {
        const previousStatus = String(previousStatuses.get(entry.id) || "").trim();
        entry.fullStatus = isTransientExtractStatus(previousStatus)
          ? `Fertig (${humanSize(entry.downloadedBytes)})`
          : previousStatus || `Fertig (${humanSize(entry.downloadedBytes)})`;
        entry.updatedAt = appliedAt;
      }
    }

    if (appliedSpecificFailure) {
      return;
    }

    for (const entry of completedItems) {
      if (entry.status === "completed" && !isExtractedLabel(entry.fullStatus)) {
        entry.fullStatus = formatExtractFailureLabel(fallbackReason);
        entry.updatedAt = appliedAt;
      }
    }
  }

  private async deobfuscateArchiveFiles(
    pkg: PackageEntry,
    completedItems: DownloadItem[],
    signal?: AbortSignal
  ): Promise<number> {
    const KNOWN_ARCHIVE_EXTS = new Set([
      ".rar", ".zip", ".7z", ".gz", ".bz2", ".xz", ".tgz", ".tbz2", ".txz",
      ".tar", ".001", ".002", ".003", ".004", ".005", ".006", ".007", ".008", ".009",
    ]);
    const isArchiveExt = (ext: string): boolean => {
      const lower = ext.toLowerCase();
      if (KNOWN_ARCHIVE_EXTS.has(lower)) return true;
      if (/^\.r\d{2}$/.test(lower)) return true;
      if (/^\.part\d+\.rar$/.test(lower)) return true;
      return false;
    };

    const itemByPath = new Map<string, DownloadItem>();
    for (const item of completedItems) {
      if (item.targetPath) {
        itemByPath.set(item.targetPath.toLowerCase(), item);
      }
    }

    const referenceRars: string[] = [];
    const suspectFiles: Array<{ item: DownloadItem; filePath: string }> = [];

    for (const item of completedItems) {
      if (!item.targetPath || !item.fileName) continue;
      if (signal?.aborted) return 0;
      const ext = path.extname(item.fileName).toLowerCase();
      const doubleExt = item.fileName.match(/(\.\w+\.\w+)$/)?.[1]?.toLowerCase() || "";
      if (isArchiveExt(ext) || isArchiveExt(doubleExt)) {
        if (ext === ".rar") {
          referenceRars.push(item.targetPath);
        }
        continue;
      }
      suspectFiles.push({ item, filePath: item.targetPath });
    }

    if (suspectFiles.length === 0) return 0;

    let referenceBase = "";
    const partBaseRe = /^(.+?)\.part\d{1,3}\.rar$/i;
    for (const rarPath of referenceRars) {
      const match = path.basename(rarPath).match(partBaseRe);
      if (match) {
        referenceBase = match[1];
        break;
      }
    }

    let fixedCount = 0;
    const SIG_TO_EXT: Record<string, string> = { rar: ".rar", "7z": ".7z", zip: ".zip" };

    for (const { item, filePath } of suspectFiles) {
      if (signal?.aborted) break;
      try {
        const exists = await fs.promises.stat(filePath).then(() => true, () => false);
        if (!exists) continue;

        const sig = await detectArchiveSignature(filePath);
        if (!sig || !SIG_TO_EXT[sig]) continue;

        const correctExt = SIG_TO_EXT[sig];
        const oldName = path.basename(filePath);
        let newName: string;

        const partMatch = oldName.match(/[._-](?:[a-z]*?)part(\d{1,3})\b/i)
          || oldName.match(/[._-]r?part(\d{1,3})\b/i);
        const partNum = partMatch?.[1];

        if (referenceBase && partNum) {
          const paddedPart = partNum.padStart(2, "0");
          newName = `${referenceBase}.part${paddedPart}${correctExt}`;
        } else {
          const stem = oldName.replace(/\.[^.]+$/, "");
          newName = `${stem}${correctExt}`;
        }

        if (newName === oldName) continue;

        const newPath = path.join(path.dirname(filePath), newName);
        const targetExists = await fs.promises.stat(newPath).then(() => true, () => false);
        if (targetExists) {
          logger.warn(`Deobfuskation: Ziel existiert bereits, ueberspringe: ${newPath}`);
          continue;
        }

        await fs.promises.rename(filePath, newPath);
        await this.logVerifiedRenameAsync("deobfuskation", filePath, newPath, { paket: pkg.name, signatur: sig });
        item.fileName = newName;
        item.targetPath = newPath;
        this.releaseTargetPath(item.id);
        await this.claimTargetPathAsync(item.id, newPath, true);
        fixedCount += 1;
        logger.info(`Deobfuskation: ${oldName} -> ${newName} (${sig} erkannt)`);
        this.logPackageForPackage(pkg, "INFO", "Archiv-Deobfuskation", {
          oldName,
          newName,
          signature: sig
        });
      } catch (err) {
        logDesktopRename("ERROR", "deobfuskation: Rename fehlgeschlagen", {
          source: path.basename(filePath),
          paket: pkg.name,
          error: compactErrorText(err as Error)
        });
        logger.warn(`Deobfuskation fehlgeschlagen: ${filePath}: ${compactErrorText(err as Error)}`);
      }
    }

    if (fixedCount > 0) {
      logger.info(`Deobfuskation abgeschlossen: pkg=${pkg.name}, ${fixedCount} Datei(en) korrigiert`);
      this.persistSoon();
      this.emitState();
    }
    return fixedCount;
  }

  private async waitForCompletedArchiveFilesToSettle(
    pkg: PackageEntry,
    items: DownloadItem[],
    signal: AbortSignal | undefined,
    scope: "hybrid" | "full",
    referenceCompletionAt?: number
  ): Promise<void> {
    const archiveItems = items.filter((item) =>
      item.status === "completed"
      && !isExtractedLabel(item.fullStatus)
      && isArchiveLikePath(item.targetPath || item.fileName || "")
    );
    if (archiveItems.length === 0) {
      return;
    }

    const startedAt = nowMs();
    const newestCompletionAt = referenceCompletionAt !== undefined
      ? referenceCompletionAt
      : archiveItems.reduce((maxTs, item) => Math.max(maxTs, Number(item.updatedAt || 0)), 0);
    const minDelayMs = newestCompletionAt > 0
      ? Math.max(0, ARCHIVE_SETTLE_MIN_DELAY_MS - Math.max(0, startedAt - newestCompletionAt))
      : 0;

    if (minDelayMs > 0) {
      logger.info(
        `Extract-Settle (${scope}): warte ${minDelayMs}ms nach letztem Downloadabschluss ` +
        `vor Entpacken: pkg=${pkg.name}, archiveItems=${archiveItems.length}`
      );
      this.logPackageForPackage(pkg, "INFO", "Archiv-Stabilisierung wartet", {
        scope,
        waitMs: minDelayMs,
        archiveItems: archiveItems.length,
        reason: "recent_completion"
      });
      pkg.postProcessLabel = "Archive stabilisieren...";
      this.emitState();
      let remainingMs = minDelayMs;
      while (remainingMs > 0) {
        if (signal?.aborted) {
          return;
        }
        const sleepMs = Math.min(ARCHIVE_SETTLE_POLL_MS, remainingMs);
        await sleep(sleepMs);
        remainingMs -= sleepMs;
      }
    }

    const deadlineAt = nowMs() + ARCHIVE_SETTLE_MAX_WAIT_MS;
    let requiredStableRounds = minDelayMs > 0 ? 2 : 1;
    let stableRounds = 0;
    let lastSnapshot = "";
    let pollCount = 0;
    let lastPending = "";
    let hadPendingBefore = false;

    const inspectSettleItem = async (item: DownloadItem, pollNow: number, forceOpenCheck: boolean): Promise<{
      snapshotPart: string;
      pendingEntry: string | null;
      recentlyModified: boolean;
    }> => {
      const minBytes = itemExpectedMinBytes(item);
      const diskPath = resolvePackageItemDiskPath(pkg, item);
      const label = item.fileName || item.id;
      if (!diskPath) {
        return {
          snapshotPart: `${item.id}:missing_path:0`,
          pendingEntry: `${label}:missing_path`,
          recentlyModified: false
        };
      }
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(diskPath);
      } catch {
        return {
          snapshotPart: `${item.id}:missing_file:0`,
          pendingEntry: `${label}:missing_file`,
          recentlyModified: false
        };
      }
      const fullOnDisk = stat.size >= minBytes;
      const persistedBytesReady = item.downloadedBytes >= minBytes;
      const reason = !fullOnDisk
        ? "too_small"
        : !persistedBytesReady
          ? "persisted_shortfall"
          : "ok";
      const snapshotPart = `${item.id}:${reason}:${stat.size}`;
      if (reason !== "ok") {
        return {
          snapshotPart,
          pendingEntry: `${label}:${reason}`,
          recentlyModified: false
        };
      }
      const mtimeAgeMs = Math.max(0, pollNow - stat.mtimeMs);
      const recentlyModified = mtimeAgeMs <= ARCHIVE_SETTLE_MIN_DELAY_MS;
      const needsOpenCheck = forceOpenCheck
        || mtimeAgeMs <= ARCHIVE_SETTLE_OPEN_CHECK_MAX_AGE_MS
        || isPreferredArchiveEntryPointName(path.basename(diskPath));
      if (needsOpenCheck) {
        try {
          const fd = await fs.promises.open(diskPath, "r");
          await fd.close();
        } catch {
          return {
            snapshotPart,
            pendingEntry: `${label}:open_failed`,
            recentlyModified
          };
        }
      }
      return {
        snapshotPart,
        pendingEntry: null,
        recentlyModified
      };
    };

    while (stableRounds < requiredStableRounds && (pollCount === 0 || nowMs() < deadlineAt)) {
      if (signal?.aborted) {
        return;
      }

      const pollNow = nowMs();
      const results: Array<{ snapshotPart: string; pendingEntry: string | null; recentlyModified: boolean }> = new Array(archiveItems.length);
      let nextIndex = 0;
      const workerCount = Math.min(ARCHIVE_SETTLE_CONCURRENCY, archiveItems.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIndex < archiveItems.length) {
          if (signal?.aborted) {
            return;
          }
          const idx = nextIndex;
          nextIndex += 1;
          results[idx] = await inspectSettleItem(archiveItems[idx], pollNow, hadPendingBefore);
        }
      }));
      if (signal?.aborted) {
        return;
      }

      const snapshotParts: string[] = [];
      const pending: string[] = [];
      let anyRecentlyModified = false;
      for (const entry of results) {
        if (!entry) continue;
        snapshotParts.push(entry.snapshotPart);
        if (entry.pendingEntry) {
          pending.push(entry.pendingEntry);
        }
        if (entry.recentlyModified) {
          anyRecentlyModified = true;
        }
      }

      if (pollCount === 0 && !anyRecentlyModified && minDelayMs === 0) {
        requiredStableRounds = 1;
      }

      pollCount += 1;
      lastPending = pending.join(", ");
      const snapshot = snapshotParts.join("|");
      if (pending.length === 0) {
        stableRounds = snapshot === lastSnapshot ? stableRounds + 1 : 1;
      } else {
        hadPendingBefore = true;
        stableRounds = 0;
      }
      lastSnapshot = snapshot;

      if (stableRounds >= requiredStableRounds) {
        break;
      }

      if (pending.length === 0 && stableRounds >= 1 && nowMs() >= deadlineAt) {
        break;
      }

      await sleep(ARCHIVE_SETTLE_POLL_MS);
    }

    const settleMs = nowMs() - startedAt;
    if (stableRounds >= requiredStableRounds || (lastPending === "" && stableRounds >= 1)) {
      if (pollCount > 1 || minDelayMs > 0) {
        logger.info(
          `Extract-Settle (${scope}) abgeschlossen: pkg=${pkg.name}, archiveItems=${archiveItems.length}, ` +
          `waitMs=${settleMs}, polls=${pollCount}`
        );
        this.logPackageForPackage(pkg, "INFO", "Archiv-Stabilisierung abgeschlossen", {
          scope,
          archiveItems: archiveItems.length,
          waitMs: settleMs,
          polls: pollCount
        });
      }
      return;
    }

    logger.warn(
      `Extract-Settle (${scope}) Timeout: pkg=${pkg.name}, archiveItems=${archiveItems.length}, ` +
      `waitMs=${settleMs}, pending=${lastPending || "none"}`
    );
    this.logPackageForPackage(pkg, "WARN", "Archiv-Stabilisierung Timeout", {
      scope,
      archiveItems: archiveItems.length,
      waitMs: settleMs,
      pending: lastPending || "none"
    });
  }

  private fixDuplicateSuffixFiles(): void {
    const SUFFIX_RE = /^(.+) \(\d+\)(\.[^.]+)$/;
    let fixed = 0;
    for (const item of Object.values(this.session.items)) {
      const tp = String(item.targetPath || "").trim();
      if (!tp) continue;
      const parsed = path.parse(tp);
      const fullName = parsed.name + parsed.ext;
      const match = SUFFIX_RE.exec(fullName);
      if (!match) continue;
      const originalName = match[1] + match[2];
      const originalPath = path.join(parsed.dir, originalName);
      const originalKey = pathKey(originalPath);
      const originalOwner = this.reservedTargetPaths.get(originalKey);
      if (originalOwner && originalOwner !== item.id) continue;
      if (!originalOwner && fs.existsSync(originalPath)) continue;
      if (!fs.existsSync(tp)) {
        this.reservedTargetPaths.delete(pathKey(tp));
        this.reservedTargetPaths.set(originalKey, item.id);
        this.claimedTargetPathByItem.set(item.id, originalPath);
        item.targetPath = originalPath;
        item.fileName = originalName;
        fixed += 1;
        continue;
      }
      try {
        fs.renameSync(tp, originalPath);
        this.logVerifiedRenameSync("suffix-fix", tp, originalPath);
        this.reservedTargetPaths.delete(pathKey(tp));
        this.reservedTargetPaths.set(originalKey, item.id);
        this.claimedTargetPathByItem.set(item.id, originalPath);
        item.targetPath = originalPath;
        item.fileName = originalName;
        fixed += 1;
        logger.info(`fixDuplicateSuffix: ${path.basename(tp)} → ${originalName}`);
      } catch (err) {
        logDesktopRename("ERROR", "suffix-fix: Rename fehlgeschlagen", {
          source: path.basename(tp),
          target: originalName,
          error: compactErrorText(err)
        });
        logger.warn(`fixDuplicateSuffix: Umbenennung fehlgeschlagen ${tp}: ${compactErrorText(err)}`);
      }
    }
    if (fixed > 0) {
      logger.info(`fixDuplicateSuffixFiles: ${fixed} Dateien korrigiert`);
      this.persistSoon();
    }
  }

  private assignItemTargetPath(item: DownloadItem, targetPath: string): string {
    const rawTargetPath = String(targetPath || "").trim();
    if (!rawTargetPath) {
      this.releaseTargetPath(item.id);
      item.targetPath = "";
      return "";
    }
    const normalizedTargetPath = path.resolve(rawTargetPath);
    const claimed = this.claimTargetPath(item.id, normalizedTargetPath);
    item.targetPath = claimed;
    return claimed;
  }

  private async assignItemTargetPathAsync(item: DownloadItem, targetPath: string): Promise<string> {
    const rawTargetPath = String(targetPath || "").trim();
    if (!rawTargetPath) {
      this.releaseTargetPath(item.id);
      item.targetPath = "";
      return "";
    }
    const normalizedTargetPath = path.resolve(rawTargetPath);
    const claimed = await this.claimTargetPathAsync(item.id, normalizedTargetPath);
    item.targetPath = claimed;
    return claimed;
  }

  private abortPostProcessing(reason: string): void {
    for (const [packageId, controller] of this.packagePostProcessAbortControllers.entries()) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }

      const pkg = this.session.packages[packageId];
      if (!pkg) {
        continue;
      }

      if (pkg.status === "extracting" || pkg.status === "integrity_check") {
        pkg.status = (pkg.enabled && !this.session.paused) ? "queued" : "paused";
        pkg.updatedAt = nowMs();
      }

      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item || item.status !== "completed") {
          continue;
        }
        const ft = (item.fullStatus || "").trim();
        if (/^Entpacken/i.test(ft)) {
          if (ft !== "Entpacken - Ausstehend" && ft !== "Entpacken - Warten auf Parts") {
            item.fullStatus = "Entpacken abgebrochen (wird fortgesetzt)";
            item.updatedAt = nowMs();
          }
        }
      }
    }

    for (const controller of this.packageDeferredPostProcessAbortControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
    for (const hybridSet of this.packageHybridPostProcessControllers.values()) {
      for (const controller of hybridSet) {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      }
    }
  }

  private getPostProcessBacklogCounts(): { waitingExtractDonePackages: number; waitingAudioStrip: number } {
    let waitingExtractDonePackages = 0;
    for (const waiter of this.packagePostProcessWaiters) {
      const pkg = this.session.packages[waiter.packageId];
      if (pkg && this.areAllPackageItemRefsFinished(pkg)) {
        waitingExtractDonePackages += 1;
      }
    }
    const waitingAudioStrip = this.settings.keepGermanAudioOnly
      ? this.deferredAudioStripLimiter.snapshot().waiting
      : 0;
    return { waitingExtractDonePackages, waitingAudioStrip };
  }

  private isPostProcessBackpressureActive(): boolean {
    const { waitingExtractDonePackages, waitingAudioStrip } = this.getPostProcessBacklogCounts();
    return waitingExtractDonePackages >= 4 || (waitingAudioStrip >= 6 && waitingExtractDonePackages >= 2);
  }

  private effectivePostProcessConcurrency(): number {
    const configured = Math.max(1, Math.min(8, this.settings.maxParallelExtract || 1));
    if (this.settings.keepGermanAudioOnly && this.deferredAudioStripLimiter.snapshot().waiting >= 6) {
      return 0;
    }
    return configured;
  }

  private drainPostProcessWaiters(): void {
    const maxConcurrent = this.effectivePostProcessConcurrency();
    while (this.packagePostProcessActive < maxConcurrent && this.packagePostProcessWaiters.length > 0) {
      const order = this.session.packageOrder;
      const waiterScore = (packageId: string): { allDone: number; prio: number; pos: number } => {
        const pkg = this.session.packages[packageId];
        const allDone = pkg && this.areAllPackageItemRefsFinished(pkg) ? 1 : 0;
        const prio = pkg?.priority === "high" ? 2 : pkg?.priority === "low" ? 0 : 1;
        const rawPos = order.indexOf(packageId);
        return { allDone, prio, pos: rawPos === -1 ? Infinity : rawPos };
      };
      let bestIdx = 0;
      let best = waiterScore(this.packagePostProcessWaiters[0].packageId);
      for (let i = 1; i < this.packagePostProcessWaiters.length; i++) {
        const cand = waiterScore(this.packagePostProcessWaiters[i].packageId);
        if (
          cand.allDone > best.allDone
          || (cand.allDone === best.allDone && cand.prio > best.prio)
          || (cand.allDone === best.allDone && cand.prio === best.prio && cand.pos < best.pos)
        ) {
          best = cand;
          bestIdx = i;
        }
      }
      const [next] = this.packagePostProcessWaiters.splice(bestIdx, 1);
      this.packagePostProcessActive += 1;
      next.resolve();
    }
  }

  private async acquirePostProcessSlot(packageId: string): Promise<void> {
    const maxConcurrent = this.effectivePostProcessConcurrency();
    if (this.packagePostProcessActive < maxConcurrent) {
      this.packagePostProcessActive += 1;
      return;
    }
    const waitingPackage = this.session.packages[packageId];
    if (waitingPackage && this.areAllPackageItemRefsFinished(waitingPackage) && !waitingPackage.postProcessLabel) {
      waitingPackage.postProcessLabel = "Entpacken (Warteschlange)";
      waitingPackage.updatedAt = nowMs();
      this.markPackageDirty(packageId);
      this.emitState();
    }
    await new Promise<void>((resolve) => {
      this.packagePostProcessWaiters.push({ packageId, resolve });
    });
  }

  private releasePostProcessSlot(): void {
    if (this.packagePostProcessActive > 0) {
      this.packagePostProcessActive -= 1;
    }
    this.drainPostProcessWaiters();
    this.notifyScheduler();
  }

  private runPackagePostProcessing(packageId: string): Promise<void> {
    this.trackPackagePostProcessResult(packageId);
    const existing = this.packagePostProcessTasks.get(packageId);
    if (existing) {
      this.hybridExtractRequeue.add(packageId);
      if (this.packagePostProcessWaiters.some((waiter) => waiter.packageId === packageId)) {
        const waitingPackage = this.session.packages[packageId];
        if (waitingPackage && this.areAllPackageItemRefsFinished(waitingPackage) && !waitingPackage.postProcessLabel) {
          waitingPackage.postProcessLabel = "Entpacken (Warteschlange)";
          waitingPackage.updatedAt = nowMs();
          this.markPackageDirty(packageId);
          this.emitState();
        }
      }
      return existing;
    }

    const abortController = new AbortController();
    this.packagePostProcessAbortControllers.set(packageId, abortController);
    const queuedPackage = this.session.packages[packageId];
    if (queuedPackage) {
      queuedPackage.postProcessQueuedAt = queuedPackage.postProcessQueuedAt || nowMs();
      queuedPackage.updatedAt = nowMs();
    }

    // Holder so the task's own finally can identity-check itself (the task Promise
    // cannot reference its own const inside its initializer). Assigned right after.
    const handle: { task?: Promise<void> } = {};
    const task = (async () => {
      const slotWaitStart = nowMs();
      await this.acquirePostProcessSlot(packageId);
      const startedPackage = this.session.packages[packageId];
      if (startedPackage) {
        await this.capturePackageOutputBaseline(startedPackage);
        startedPackage.postProcessStartedAt = startedPackage.postProcessStartedAt || nowMs();
        startedPackage.updatedAt = nowMs();
      }
      const slotWaitMs = nowMs() - slotWaitStart;
      if (slotWaitMs > 100) {
        logger.info(`Post-Process Slot erhalten nach ${(slotWaitMs / 1000).toFixed(1)}s Wartezeit: pkg=${packageId.slice(0, 8)}`);
        const pkg = this.session.packages[packageId];
        if (pkg) {
          this.logPackageForPackage(pkg, "INFO", "Post-Process-Slot erhalten", {
            slotWaitMs
          });
        }
      }
      try {
        let round = 0;
        do {
          round += 1;
          const hadRequeue = this.hybridExtractRequeue.has(packageId);
          this.hybridExtractRequeue.delete(packageId);
          const roundStart = nowMs();
          try {
            await this.handlePackagePostProcessing(packageId, abortController.signal);
          } catch (error) {
            const failedPackage = this.session.packages[packageId];
            const reason = compactErrorText(error);
            if (failedPackage && !reason.includes("aborted:") && reason !== "reset" && reason !== "cancel" && reason !== "package_toggle") {
              this.recordPostProcessFailure(failedPackage, "postprocess", error);
            }
            logger.warn(`Post-Processing für Paket fehlgeschlagen: ${compactErrorText(error)}`);
          }
          const roundMs = nowMs() - roundStart;
          logger.info(`Post-Process Runde ${round} fertig in ${(roundMs / 1000).toFixed(1)}s (requeue=${hadRequeue}, nextRequeue=${this.hybridExtractRequeue.has(packageId)}): pkg=${packageId.slice(0, 8)}`);
          const pkg = this.session.packages[packageId];
          if (pkg) {
            this.logPackageForPackage(pkg, "INFO", "Post-Process-Runde abgeschlossen", {
              round,
              roundMs,
              hadRequeue,
              nextRequeue: this.hybridExtractRequeue.has(packageId)
            });
          }
          this.persistSoon();
          this.emitState();
          if (roundMs < 2000 && this.hybridExtractRequeue.has(packageId)) {
            if (this.shouldCollapseQuickPostProcessRequeue(packageId)) {
              this.hybridExtractRequeue.delete(packageId);
            }
          }
        } while (this.hybridExtractRequeue.has(packageId));
      } finally {
        const finalizingPackage = this.session.packages[packageId];
        if (finalizingPackage) {
          this.finalizeActiveArchiveOperations(finalizingPackage);
        }
        this.releasePostProcessSlot();
        // Identity guard: only clear the map entries if they still point to THIS
        // task/controller. After an abort deletes our handle a new run can install
        // a fresh task+controller for the same packageId; a blind delete here would
        // orphan that newer task (uncancellable) and allow a duplicate concurrent run.
        if (this.packagePostProcessTasks.get(packageId) === handle.task) {
          this.packagePostProcessTasks.delete(packageId);
        }
        if (this.packagePostProcessAbortControllers.get(packageId) === abortController) {
          this.packagePostProcessAbortControllers.delete(packageId);
        }
        this.persistSoon();
        this.emitState();
        if (this.hybridExtractRequeue.delete(packageId)) {
          void this.runPackagePostProcessing(packageId).catch((err) =>
            logger.warn(`runPackagePostProcessing Fehler (hybridRequeue): ${compactErrorText(err)}`)
          );
        } else {
          this.tryFinalizePackageResult(packageId);
          this.applyPackageDoneCleanup(packageId);
          this.cleanupIdleHybridExtractRoot(packageId);
        }
      }
    })();

    handle.task = task;
    this.packagePostProcessTasks.set(packageId, task);
    return task;
  }

  private hasPendingExtractedMediaSync(pkg: PackageEntry, options?: { ignoreStatus?: boolean }): boolean {
    if (!this.settings.autoExtract || (!options?.ignoreStatus && pkg.status !== "completed") || !pkg.extractDir) {
      return false;
    }
    if (this.isProtectedWorkspaceRoot(pkg.extractDir)) {
      return false;
    }
    const mkvDir = String(this.settings.mkvLibraryDir || "").trim();
    const shouldMoveToLibrary = Boolean(
      this.settings.collectMkvToLibrary
      && mkvDir
      && pathKey(pkg.extractDir) !== pathKey(mkvDir)
    );
    const shouldStripAudio = Boolean(this.settings.keepGermanAudioOnly);
    if (!shouldMoveToLibrary && !shouldStripAudio) {
      return false;
    }
    const sampleTokenRe = /(^|[._\-\s])sample([._\-\s]|$)/i;
    const scan = (dirPath: string, depth: number): boolean => {
      if (depth > 4) return false;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(toWindowsLongPathIfNeeded(dirPath), { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (isExtractionStagingDirectoryName(entry.name)) continue;
          if (["sample", "samples"].includes(entry.name.toLowerCase())) continue;
          if (scan(path.join(dirPath, entry.name), depth + 1)) return true;
          continue;
        }
        if (!entry.isFile()) continue;
        if (STALE_REMUX_TEMP_RE.test(entry.name) || sampleTokenRe.test(entry.name)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const canMove = shouldMoveToLibrary && SAMPLE_VIDEO_EXTENSIONS.has(ext);
        const canStrip = shouldStripAudio && isRemuxableVideoFile(entry.name) && hasDualLangMarker(entry.name);
        if (!canMove && !canStrip) continue;
        const fullPath = path.join(dirPath, entry.name);
        const stem = path.parse(entry.name).name;
        if (isBonusContent(fullPath, pkg.extractDir, stem)) continue;
        try {
          const stat = fs.statSync(toWindowsLongPathIfNeeded(fullPath));
          if (stat.size <= 0) continue;
        } catch {
          continue;
        }
        return true;
      }
      return false;
    };
    return scan(pkg.extractDir, 0);
  }

  private async hasPendingExtractedMediaAsync(pkg: PackageEntry, options?: { ignoreStatus?: boolean }): Promise<boolean> {
    if (!this.settings.autoExtract || (!options?.ignoreStatus && pkg.status !== "completed") || !pkg.extractDir) {
      return false;
    }
    if (this.isProtectedWorkspaceRoot(pkg.extractDir)) {
      return false;
    }
    const mkvDir = String(this.settings.mkvLibraryDir || "").trim();
    const shouldMoveToLibrary = Boolean(
      this.settings.collectMkvToLibrary
      && mkvDir
      && pathKey(pkg.extractDir) !== pathKey(mkvDir)
    );
    const shouldStripAudio = Boolean(this.settings.keepGermanAudioOnly);
    if (!shouldMoveToLibrary && !shouldStripAudio) {
      return false;
    }
    const sampleTokenRe = /(^|[._\-\s])sample([._\-\s]|$)/i;
    const scan = async (dirPath: string, depth: number): Promise<boolean> => {
      if (depth > 4) return false;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(dirPath), { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (isExtractionStagingDirectoryName(entry.name)) continue;
          if (["sample", "samples"].includes(entry.name.toLowerCase())) continue;
          if (await scan(path.join(dirPath, entry.name), depth + 1)) return true;
          continue;
        }
        if (!entry.isFile()) continue;
        if (STALE_REMUX_TEMP_RE.test(entry.name) || sampleTokenRe.test(entry.name)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const canMove = shouldMoveToLibrary && SAMPLE_VIDEO_EXTENSIONS.has(ext);
        const canStrip = shouldStripAudio && isRemuxableVideoFile(entry.name) && hasDualLangMarker(entry.name);
        if (!canMove && !canStrip) continue;
        const fullPath = path.join(dirPath, entry.name);
        const stem = path.parse(entry.name).name;
        if (isBonusContent(fullPath, pkg.extractDir, stem)) continue;
        try {
          const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(fullPath));
          if (stat.size <= 0) continue;
        } catch {
          continue;
        }
        return true;
      }
      return false;
    };
    return scan(pkg.extractDir, 0);
  }

  private shouldRecoverDeferredPostProcessingOnStartup(pkg: PackageEntry, items: DownloadItem[]): boolean {
    if (!this.settings.autoExtract) {
      return false;
    }
    if (this.packagePostProcessTasks.has(pkg.id) || this.hasDeferredPostProcessPending(pkg.id)) {
      return false;
    }
    const hasExtractedCompletedItem = items.some((item) =>
      item.status === "completed" && isExtractedLabel(item.fullStatus || "")
    );
    if (!hasExtractedCompletedItem) {
      return false;
    }
    return this.settings.autoRename4sf4sj
      || this.settings.keepGermanAudioOnly
      || this.settings.collectMkvToLibrary
      || this.settings.removeLinkFilesAfterExtract
      || this.settings.removeSamplesAfterExtract
      || this.settings.cleanupMode !== "none"
      || this.settings.completedCleanupPolicy === "package_done"
      || this.settings.completedCleanupPolicy === "immediate";
  }

  private recoverStuckExtractErrorItemsSync(pkg: PackageEntry, items: DownloadItem[]): boolean {
    if (!this.settings.autoExtract || !pkg.outputDir) {
      return false;
    }
    let recovered = 0;
    const now = nowMs();
    for (const item of items) {
      if (item.status !== "completed" || !isRecoverableBareExtractError(item)) {
        continue;
      }
      const diskPath = resolvePackageItemDiskPath(pkg, item);
      if (!diskPath || !fs.existsSync(diskPath)) {
        continue;
      }
      item.fullStatus = "Entpacken - Ausstehend";
      item.lastError = "";
      item.updatedAt = now;
      this.markItemDirty(item.id, pkg.id);
      recovered += 1;
    }
    if (recovered > 0) {
      logger.info(`Entpack-Recovery: ${recovered} gespeicherte(s) Item(s) mit vorübergehendem Entpack-Fehler zurückgesetzt: pkg=${pkg.name}`);
      this.logPackageForPackage(pkg, "INFO", "Vorübergehende Entpack-Fehler zurückgesetzt", { recovered });
      return true;
    }
    return false;
  }

  private async recoverStuckExtractErrorItemsAsync(pkg: PackageEntry, items: DownloadItem[]): Promise<boolean> {
    if (!this.settings.autoExtract || !pkg.outputDir) {
      return false;
    }
    const candidates = items.filter((item) => item.status === "completed" && isRecoverableBareExtractError(item));
    if (candidates.length === 0) {
      return false;
    }
    let recovered = 0;
    const now = nowMs();
    for (const item of candidates) {
      const diskPath = resolvePackageItemDiskPath(pkg, item);
      if (!diskPath) continue;
      const exists = await fs.promises.access(diskPath).then(() => true, () => false);
      if (!exists || item.status !== "completed" || !isRecoverableBareExtractError(item)) {
        continue;
      }
      item.fullStatus = "Entpacken - Ausstehend";
      item.lastError = "";
      item.updatedAt = now;
      this.markItemDirty(item.id, pkg.id);
      recovered += 1;
    }
    if (recovered > 0) {
      logger.info(`Entpack-Recovery: ${recovered} gespeicherte(s) Item(s) mit vorübergehendem Entpack-Fehler zurückgesetzt: pkg=${pkg.name}`);
      this.logPackageForPackage(pkg, "INFO", "Vorübergehende Entpack-Fehler zurückgesetzt", { recovered });
      return true;
    }
    return false;
  }

  private reconcilePackageStaleExtractionItemsSync(
    pkg: PackageEntry,
    items: DownloadItem[],
    allowDuringActiveTask = false
  ): boolean {
    if (!this.settings.autoExtract || !pkg.outputDir || this.isProtectedWorkspaceRoot(pkg.outputDir)) {
      return false;
    }
    const hasActiveExtraction = !allowDuringActiveTask && this.packagePostProcessTasks.has(pkg.id);
    const result = reconcileStaleExtractionItemsSync(items, pkg.outputDir, pkg.extractDir, {
      hasActiveExtraction,
      now: nowMs()
    });
    const totalChanged = result.markedDoneIds.length + result.resetToPendingIds.length;
    if (totalChanged === 0) {
      return false;
    }
    for (const id of result.markedDoneIds) {
      this.markItemDirty(id, pkg.id);
    }
    for (const id of result.resetToPendingIds) {
      this.markItemDirty(id, pkg.id);
    }
    logger.info(
      `Entpack-Status-Abgleich: pkg=${pkg.name}, als_fertig=${result.markedDoneIds.length}, ` +
      `zurueckgesetzt=${result.resetToPendingIds.length}`
    );
    this.persistSoon();
    return true;
  }

  private async reconcilePackageStaleExtractionItemsAsync(
    pkg: PackageEntry,
    items: DownloadItem[],
    allowDuringActiveTask = false
  ): Promise<boolean> {
    if (!this.settings.autoExtract || !pkg.outputDir || this.isProtectedWorkspaceRoot(pkg.outputDir)) {
      return false;
    }
    const hasActiveExtraction = !allowDuringActiveTask && this.packagePostProcessTasks.has(pkg.id);
    const result = await reconcileStaleExtractionItemsAsync(items, pkg.outputDir, pkg.extractDir, {
      hasActiveExtraction,
      now: nowMs()
    });
    const totalChanged = result.markedDoneIds.length + result.resetToPendingIds.length;
    if (totalChanged === 0) {
      return false;
    }
    for (const id of result.markedDoneIds) {
      this.markItemDirty(id, pkg.id);
    }
    for (const id of result.resetToPendingIds) {
      this.markItemDirty(id, pkg.id);
    }
    logger.info(
      `Entpack-Status-Abgleich: pkg=${pkg.name}, als_fertig=${result.markedDoneIds.length}, ` +
      `zurueckgesetzt=${result.resetToPendingIds.length}`
    );
    this.persistSoon();
    return true;
  }

  private hasPendingNestedArchivesSync(pkg: PackageEntry): boolean {
    if (!this.settings.autoExtract || !pkg.extractDir || this.isProtectedWorkspaceRoot(pkg.extractDir)) {
      return false;
    }
    const scan = (dirPath: string, depth: number): boolean => {
      if (depth > 4) return false;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(toWindowsLongPathIfNeeded(dirPath), { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (isExtractionStagingDirectoryName(entry.name)) continue;
          if (["sample", "samples"].includes(entry.name.toLowerCase())) continue;
          if (scan(path.join(dirPath, entry.name), depth + 1)) return true;
          continue;
        }
        if (!entry.isFile()) continue;
        const fullPath = path.join(dirPath, entry.name);
        if (!isArchiveLikePath(fullPath) || isAuxiliaryArchivePath(fullPath, pkg.extractDir)) {
          continue;
        }
        if (/\.part0*1\.rar$/i.test(entry.name)
          || (/\.rar$/i.test(entry.name) && !/\.part\d+\.rar$/i.test(entry.name))
          || /\.(?:zip|7z)(?:\.001)?$/i.test(entry.name)
          || /\.001$/i.test(entry.name)) {
          return true;
        }
      }
      return false;
    };
    return scan(pkg.extractDir, 0);
  }

  private async hasPendingNestedArchivesAsync(pkg: PackageEntry): Promise<boolean> {
    if (!this.settings.autoExtract || !pkg.extractDir || this.isProtectedWorkspaceRoot(pkg.extractDir)) {
      return false;
    }
    const scan = async (dirPath: string, depth: number): Promise<boolean> => {
      if (depth > 4) return false;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(dirPath), { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (isExtractionStagingDirectoryName(entry.name)) continue;
          if (["sample", "samples"].includes(entry.name.toLowerCase())) continue;
          if (await scan(path.join(dirPath, entry.name), depth + 1)) return true;
          continue;
        }
        if (!entry.isFile()) continue;
        const fullPath = path.join(dirPath, entry.name);
        if (!isArchiveLikePath(fullPath) || isAuxiliaryArchivePath(fullPath, pkg.extractDir)) {
          continue;
        }
        if (/\.part0*1\.rar$/i.test(entry.name)
          || (/\.rar$/i.test(entry.name) && !/\.part\d+\.rar$/i.test(entry.name))
          || /\.(?:zip|7z)(?:\.001)?$/i.test(entry.name)
          || /\.001$/i.test(entry.name)) {
          return true;
        }
      }
      return false;
    };
    return scan(pkg.extractDir, 0);
  }

  private async recoverPostProcessingOnStartupAsync(): Promise<void> {
    const packageIds = [...this.session.packageOrder];
    if (packageIds.length === 0) {
      return;
    }

    let changed = false;
    for (const packageId of packageIds) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }

      const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
      if (items.length === 0) {
        continue;
      }

      const success = items.filter((item) => item.status === "completed").length;
      const failed = items.filter((item) => item.status === "failed").length;
      const cancelled = items.filter((item) => item.status === "cancelled").length;
      if (this.settings.autoExtract && failed === 0 && success > 0) {
        if (await this.recoverStuckExtractErrorItemsAsync(pkg, items)) {
          changed = true;
        }
        if (await this.reconcilePackageStaleExtractionItemsAsync(pkg, items)) {
          changed = true;
        }
      }
      if (this.session.packages[packageId] !== pkg) {
        continue;
      }
      const allDone = this.areAllPackageItemRefsFinished(pkg);
      const hasPendingMedia = allDone && pkg.status === "completed" && await this.hasPendingExtractedMediaAsync(pkg);
      const hasPendingNested = this.settings.autoExtract && failed === 0 && success > 0 && await this.hasPendingNestedArchivesAsync(pkg);
      if (allDone && (pkg.terminalAt || 0) > 0 && (pkg.postProcessCompletedAt || 0) > 0
        && (pkg.status === "completed" || pkg.status === "failed")
        && !hasPendingMedia
        && !hasPendingNested
        && !items.some((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus))) {
        continue;
      }

      if (!allDone && this.settings.autoExtract && this.settings.hybridExtract && success > 0 && failed === 0) {
        const needsExtraction = items.some((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus));
        if (needsExtraction || hasPendingNested) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              if (!shouldPreserveExtractionResumeLabel(item.fullStatus)) {
                item.fullStatus = "Entpacken - Ausstehend";
              }
              item.updatedAt = nowMs();
            }
          }
          changed = true;
        }
      }

      if (!allDone) {
        continue;
      }

      if (this.settings.autoExtract && failed === 0 && success > 0) {
        const needsExtraction = items.some((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus));
        if (needsExtraction) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              if (!shouldPreserveExtractionResumeLabel(item.fullStatus)) {
                item.fullStatus = "Entpacken - Ausstehend";
              }
              item.updatedAt = nowMs();
            }
          }
          changed = true;
          void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (recoverPostProcessingAsync): ${compactErrorText(err)}`));
        } else {
          const targetStatus = items.some((item) => item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""))
            ? "failed"
            : "completed";
          if (pkg.status !== targetStatus) {
            pkg.status = targetStatus;
            pkg.updatedAt = nowMs();
            changed = true;
          }
        }
        if (!needsExtraction && this.shouldRecoverDeferredPostProcessingOnStartup(pkg, items)) {
          logger.info(`Deferred Post-Processing via Startup ausgelöst: pkg=${pkg.name}`);
          void this.runDeferredPostExtraction(packageId, pkg, success, failed, true, 0).catch((err) =>
            logger.warn(`runDeferredPostExtraction Fehler (recoverPostProcessingAsync): ${compactErrorText(err)}`)
          );
        }
        continue;
      }

      const hasExtractError = items.some((item) => item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""));
      const targetStatus = (failed > 0 || hasExtractError)
        ? "failed"
        : cancelled > 0
          ? (success > 0 ? "completed" : "cancelled")
          : "completed";
      if (pkg.status !== targetStatus) {
        pkg.status = targetStatus;
        pkg.updatedAt = nowMs();
        changed = true;
      }
      if (this.shouldRecoverDeferredPostProcessingOnStartup(pkg, items)) {
        logger.info(`Deferred Post-Processing via Startup ausgelöst: pkg=${pkg.name}`);
        void this.runDeferredPostExtraction(packageId, pkg, success, failed, true, 0).catch((err) =>
          logger.warn(`runDeferredPostExtraction Fehler (recoverPostProcessingAsync): ${compactErrorText(err)}`)
        );
      }
    }

    if (changed) {
      this.persistSoon();
      this.emitState();
    }
  }

  private recoverPostProcessingOnStartup(): void {
    const packageIds = [...this.session.packageOrder];
    if (packageIds.length === 0) {
      return;
    }

    let changed = false;
    for (const packageId of packageIds) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }

      const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
      if (items.length === 0) {
        continue;
      }

      const success = items.filter((item) => item.status === "completed").length;
      const failed = items.filter((item) => item.status === "failed").length;
      const cancelled = items.filter((item) => item.status === "cancelled").length;
      if (this.settings.autoExtract && failed === 0 && success > 0) {
        if (this.recoverStuckExtractErrorItemsSync(pkg, items)) {
          changed = true;
        }
        if (this.reconcilePackageStaleExtractionItemsSync(pkg, items)) {
          changed = true;
        }
      }
      const allDone = this.areAllPackageItemRefsFinished(pkg);
      const hasPendingMedia = allDone && pkg.status === "completed" && this.hasPendingExtractedMediaSync(pkg);
      const hasPendingNested = this.settings.autoExtract && failed === 0 && success > 0 && this.hasPendingNestedArchivesSync(pkg);
      if (allDone && (pkg.terminalAt || 0) > 0 && (pkg.postProcessCompletedAt || 0) > 0
        && (pkg.status === "completed" || pkg.status === "failed")
        && !hasPendingMedia
        && !hasPendingNested
        && !items.some((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus))) {
        continue;
      }
      if (!allDone && success + failed + cancelled >= items.length) {
        logger.warn(
          `Post-Processing wartet trotz gefiltert fertiger Items: ` +
          `pkg=${pkg.name}, tracked=${pkg.itemIds.length}, resolved=${items.length}, ` +
          `success=${success}, failed=${failed}, cancelled=${cancelled}`
        );
      }

      if (!allDone && this.settings.autoExtract && this.settings.hybridExtract && success > 0 && failed === 0) {
        const needsExtraction = items.some((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus));
        if (needsExtraction || hasPendingNested) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              if (!shouldPreserveExtractionResumeLabel(item.fullStatus)) {
                item.fullStatus = "Entpacken - Ausstehend";
              }
              item.updatedAt = nowMs();
            }
          }
          changed = true;
        }
      }

      if (!allDone) {
        continue;
      }

      if (this.settings.autoExtract && failed === 0 && success > 0) {
        const needsExtraction = items.some((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus));
        if (needsExtraction) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              if (!shouldPreserveExtractionResumeLabel(item.fullStatus)) {
                item.fullStatus = "Entpacken - Ausstehend";
              }
              item.updatedAt = nowMs();
            }
          }
          changed = true;
          void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (recoverPostProcessing): ${compactErrorText(err)}`));
        } else {
          const targetStatus = items.some((item) => item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""))
            ? "failed"
            : "completed";
          if (pkg.status !== targetStatus) {
            pkg.status = targetStatus;
            pkg.updatedAt = nowMs();
            changed = true;
          }
        }
        if (!needsExtraction && this.shouldRecoverDeferredPostProcessingOnStartup(pkg, items)) {
          logger.info(`Deferred Post-Processing via Startup ausgelöst: pkg=${pkg.name}`);
          void this.runDeferredPostExtraction(packageId, pkg, success, failed, true, 0).catch((err) =>
            logger.warn(`runDeferredPostExtraction Fehler (recoverPostProcessing): ${compactErrorText(err)}`)
          );
        }
        continue;
      }

      const hasExtractError = items.some((item) => item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""));
      const targetStatus = (failed > 0 || hasExtractError)
        ? "failed"
        : cancelled > 0
          ? (success > 0 ? "completed" : "cancelled")
          : "completed";
      if (pkg.status !== targetStatus) {
        pkg.status = targetStatus;
        pkg.updatedAt = nowMs();
        changed = true;
      }
      if (this.shouldRecoverDeferredPostProcessingOnStartup(pkg, items)) {
        logger.info(`Deferred Post-Processing via Startup ausgelöst: pkg=${pkg.name}`);
        void this.runDeferredPostExtraction(packageId, pkg, success, failed, true, 0).catch((err) =>
          logger.warn(`runDeferredPostExtraction Fehler (recoverPostProcessing): ${compactErrorText(err)}`)
        );
      }
    }

    if (changed) {
      this.persistSoon();
      this.emitState();
    }
  }

  private downloadDiskBlockedUntil = 0;
  private downloadDiskTightUntil = 0;
  private lastDiskReserveProbeAt = 0;
  private lastDiskReserveTight = false;
  private diskReserveProbeInFlight = false;
  private downloadDiskHoldSince = 0;
  private downloadDiskHoldLogged = false;
  private lastDownloadDiskHoldLogAt = 0;

  private isDownloadDiskPressureActive(now = nowMs()): boolean {
    return this.lastDiskReserveTight || now < this.downloadDiskTightUntil || now < this.downloadDiskBlockedUntil;
  }

  private packageHasUnfinishedDiskWork(pkg: PackageEntry): boolean {
    for (const itemId of pkg.itemIds) {
      if (this.activeTasks.has(itemId)) {
        return true;
      }
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      if (item.status === "completed") {
        return true;
      }
      if ((item.status === "queued" || item.status === "reconnect_wait") && (item.downloadedBytes || 0) > 0) {
        return true;
      }
    }
    return false;
  }

  private getPackageProgressInfo(pkg: PackageEntry): {
    hasPendingOrActive: boolean;
    hasProgress: boolean;
    hasActiveWork: boolean;
    activeCount: number;
    completionRatio: number;
  } {
    let totalCount = 0;
    let completedCount = 0;
    let partialCount = 0;
    let partialRatioSum = 0;
    let activeCount = 0;
    let hasPendingOrActive = false;
    for (const itemId of pkg.itemIds) {
      const isActive = this.activeTasks.has(itemId);
      if (isActive) {
        activeCount += 1;
        hasPendingOrActive = true;
      }
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      if (item.status !== "cancelled") {
        totalCount += 1;
      }
      if (item.status === "completed") {
        completedCount += 1;
      } else {
        if (item.status === "queued" || item.status === "reconnect_wait" || item.status === "downloading") {
          hasPendingOrActive = true;
        }
        const downloaded = Math.max(0, Number(item.downloadedBytes) || 0);
        if (downloaded > 0) {
          partialCount += 1;
          const total = Number(item.totalBytes) || 0;
          partialRatioSum += total > 0 ? Math.min(0.99, downloaded / total) : 0.05;
        }
      }
    }
    return {
      hasPendingOrActive,
      hasProgress: completedCount > 0 || partialCount > 0,
      hasActiveWork: activeCount > 0 || this.packagePostProcessTasks.has(pkg.id),
      activeCount,
      completionRatio: totalCount > 0 ? (completedCount + partialRatioSum) / totalCount : 0
    };
  }

  private notifyScheduler(): void {
    const resolve = this.schedulerWakeResolve;
    if (resolve) {
      this.schedulerWakeResolve = null;
      resolve();
    }
  }

  private sleepScheduler(ms: number): Promise<void> {
    const delay = Math.max(10, Math.floor(ms));
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.schedulerWakeResolve === done) {
          this.schedulerWakeResolve = null;
        }
        resolve();
      };
      const timer = setTimeout(done, delay);
      timer.unref?.();
      this.schedulerWakeResolve = done;
    });
  }

  private releaseStartedPackageRealDebridParks(now = nowMs()): number {
    if (!this.hadRealDebridFairUseOrCooldown) {
      return 0;
    }
    if (now - this.lastRealDebridRecoveryReleaseAt < 15_000) {
      return 0;
    }
    const rdParkPattern = /^(?:Real-Debrid: (?:Tageslimit aller Accounts erreicht|alle Accounts pausiert|Datei derzeit nicht freigegeben)|Provider-Cooldown)/i;
    const startedPackages: Array<{ pkg: PackageEntry; prio: number; ratio: number; orderIndex: number }> = [];
    let anyParkedAnywhere = false;
    for (let orderIndex = 0; orderIndex < this.session.packageOrder.length; orderIndex += 1) {
      const packageId = this.session.packageOrder[orderIndex];
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) continue;
      if (this.runPackageIds.size > 0 && !this.runPackageIds.has(packageId)) continue;
      const progress = this.getPackageProgressInfo(pkg);
      let pkgHasParked = false;
      for (const itemId of pkg.itemIds) {
        const retryAt = this.retryAfterByItem.get(itemId) || 0;
        if (retryAt <= now) continue;
        const item = this.session.items[itemId];
        if (!item || (item.status !== "queued" && item.status !== "reconnect_wait")) continue;
        if (rdParkPattern.test(item.fullStatus || "")) {
          anyParkedAnywhere = true;
          pkgHasParked = true;
          break;
        }
      }
      if (pkgHasParked && progress.hasProgress) {
        const prio = pkg.priority === "high" ? 2 : pkg.priority === "low" ? 0 : 1;
        startedPackages.push({ pkg, prio, ratio: progress.completionRatio, orderIndex });
      }
    }
    if (!anyParkedAnywhere) {
      this.hadRealDebridFairUseOrCooldown = false;
      return 0;
    }
    startedPackages.sort((a, b) => {
      if (b.prio !== a.prio) return b.prio - a.prio;
      if (b.ratio !== a.ratio) return b.ratio - a.ratio;
      return a.orderIndex - b.orderIndex;
    });
    const maxRelease = 2;
    let released = 0;
    for (const entry of startedPackages) {
      for (const itemId of entry.pkg.itemIds) {
        if (released >= maxRelease) break;
        if (this.activeTasks.has(itemId)) continue;
        const retryAt = this.retryAfterByItem.get(itemId) || 0;
        if (retryAt <= now) continue;
        const item = this.session.items[itemId];
        if (!item || (item.status !== "queued" && item.status !== "reconnect_wait")) continue;
        if (!rdParkPattern.test(item.fullStatus || "")) continue;
        const prevProbe = this.realDebridRecoveryAttemptsByItem.get(itemId);
        if (prevProbe) {
          const probeCooldownMs = Math.min(30 * 60_000, 5 * 60_000 * (2 ** Math.max(0, prevProbe.count - 1)));
          if (now - prevProbe.lastReleasedAt < probeCooldownMs) continue;
        }
        this.realDebridRecoveryAttemptsByItem.set(itemId, { count: (prevProbe?.count || 0) + 1, lastReleasedAt: now });
        this.retryAfterByItem.delete(itemId);
        item.status = "queued";
        item.fullStatus = "Wartet";
        item.lastError = "";
        item.updatedAt = now;
        this.markItemDirty(item.id, entry.pkg.id);
        released += 1;
      }
      if (released >= maxRelease) break;
    }
    if (released > 0) {
      this.lastRealDebridRecoveryReleaseAt = now;
      logger.info(`Real-Debrid Recovery: ${released} geparkte(s) Item(s) angefangener Pakete freigegeben`);
      this.notifyScheduler();
    }
    return released;
  }

  private getVolumeKeyForPath(targetPath?: string): string {
    const raw = String(targetPath || "").trim();
    if (!raw) {
      return "";
    }
    try {
      return path.parse(path.resolve(raw)).root.toLowerCase();
    } catch {
      return "";
    }
  }

  private getArchiveSetStemKey(fileName: string): string {
    const base = path.basename(String(fileName || "").trim());
    if (!base) {
      return "";
    }
    const partRar = base.match(/^(.*)\.part\d+\.rar$/i);
    if (partRar) {
      return `part-rar:${canonicalizeArchiveStem(partRar[1]) || partRar[1].toLowerCase()}`;
    }
    const oldRar = base.match(/^(.*)\.r(?:\d{2,3}|ar)$/i);
    if (oldRar) {
      return `old-rar:${canonicalizeArchiveStem(oldRar[1]) || oldRar[1].toLowerCase()}`;
    }
    const zipMatch = base.match(/^(.*)\.z(?:\d{2,3}|ip)$/i);
    if (zipMatch) {
      return `zip:${canonicalizeArchiveStem(zipMatch[1]) || zipMatch[1].toLowerCase()}`;
    }
    const splitArc = base.match(/^(.*)\.(?:zip|7z)\.\d{3}$/i);
    if (splitArc) {
      return `split-arc:${canonicalizeArchiveStem(splitArc[1]) || splitArc[1].toLowerCase()}`;
    }
    const splitNum = base.match(/^(.*)\.\d{3}$/i);
    if (splitNum) {
      return `split-num:${canonicalizeArchiveStem(splitNum[1]) || splitNum[1].toLowerCase()}`;
    }
    const singleArc = base.match(/^(.*)\.(?:7z|tar|gz|bz2|xz|tgz|tbz2|txz)$/i);
    if (singleArc) {
      return `single:${canonicalizeArchiveStem(singleArc[1]) || singleArc[1].toLowerCase()}`;
    }
    return "";
  }

  private estimatePackageReadyOuterArchiveFloorBytesSync(pkg: PackageEntry): number {
    if (!this.settings.autoExtract || !pkg || pkg.cancelled || !pkg.enabled || !pkg.outputDir) {
      return 0;
    }
    const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
    if (items.length === 0) {
      return 0;
    }
    if (items.some((item) => item.status === "failed")) {
      return 0;
    }
    const allDone = this.areAllPackageItemRefsFinished(pkg);
    if (!allDone && !this.settings.hybridExtract) {
      return 0;
    }

    const KNOWN_EXT_RE = /\.(?:rar|r\d{2,3}|zip|z\d{2,3}|7z|\d{3}|rev|sfv|nfo|txt|mkv|mp4|avi|mov|wmv|m4v|ts|iso|srt|sub|idx)$/i;
    const hasUnresolvedPendingItem = !allDone && items.some((item) => {
      if (item.status === "completed") return false;
      const candidateName = path.basename(item.targetPath || item.fileName || "");
      return !candidateName || looksLikeOpaqueFilename(candidateName) || !KNOWN_EXT_RE.test(candidateName);
    });

    const sets = new Map<string, {
      hasPending: boolean;
      hasError: boolean;
      hasUnextracted: boolean;
      completedCount: number;
      completedBytes: number;
      isNumberedMultipart: boolean;
      diskPaths: string[];
    }>();

    for (const item of items) {
      const candidateName = path.basename(item.targetPath || item.fileName || "");
      const stemKey = this.getArchiveSetStemKey(candidateName);
      if (!stemKey) {
        continue;
      }
      let entry = sets.get(stemKey);
      if (!entry) {
        entry = {
          hasPending: false,
          hasError: false,
          hasUnextracted: false,
          completedCount: 0,
          completedBytes: 0,
          isNumberedMultipart: false,
          diskPaths: []
        };
        sets.set(stemKey, entry);
      }
      if (/\.part\d+\.rar$/i.test(candidateName) || /\.(?:zip|7z)?\.\d{3}$/i.test(candidateName)) {
        entry.isNumberedMultipart = true;
      }
      if (item.status !== "completed") {
        entry.hasPending = true;
        continue;
      }
      entry.completedCount += 1;
      const itemBytes = Math.max(0, Number(item.downloadedBytes) || Number(item.totalBytes) || 0);
      entry.completedBytes += itemBytes;
      if (isExtractErrorLabel(item.fullStatus)) {
        entry.hasError = true;
      }
      if (!isExtractedLabel(item.fullStatus)) {
        entry.hasUnextracted = true;
      }
      const diskPath = item.targetPath || (item.fileName ? path.join(pkg.outputDir, item.fileName) : "");
      if (diskPath) {
        entry.diskPaths.push(diskPath);
      }
    }

    const triedPaths = this.hybridExtractedPaths.get(pkg.id);
    const failedPaths = this.hybridFailedArchives.get(pkg.id);
    let minRequiredBytes = Number.POSITIVE_INFINITY;

    for (const entry of sets.values()) {
      if (entry.completedCount === 0 || entry.hasPending || entry.hasError || !entry.hasUnextracted || entry.completedBytes <= 0) {
        continue;
      }
      if (!allDone && entry.isNumberedMultipart && (entry.completedCount < 2 || hasUnresolvedPendingItem)) {
        continue;
      }
      if (triedPaths && entry.diskPaths.some((p) => triedPaths.has(pathKey(p)))) {
        continue;
      }
      if (failedPaths && entry.diskPaths.some((p) => {
        const prev = failedPaths.get(pathKey(p));
        return Boolean(prev && !isDiskSpaceExtractError(prev.lastError));
      })) {
        continue;
      }
      const hasExistingFile = entry.diskPaths.length > 0 && entry.diskPaths.some((p) => {
        try {
          return fs.existsSync(toWindowsLongPathIfNeeded(p));
        } catch {
          return false;
        }
      });
      if (!hasExistingFile) {
        continue;
      }
      const requiredBytes = computeOuterExtractRequiredBytes(entry.completedBytes);
      if (requiredBytes > 0 && requiredBytes < minRequiredBytes) {
        minRequiredBytes = requiredBytes;
      }
    }

    return Number.isFinite(minRequiredBytes) ? minRequiredBytes : 0;
  }

  private readyOuterFloorCache = new Map<string, { value: number; expiresAt: number }>();
  private readyOuterFloorInFlight = new Map<string, Promise<number>>();
  private diskWaitingNestedChecksInFlight = new Set<string>();

  private invalidateReadyOuterFloorCache(): void {
    this.readyOuterFloorCache.clear();
  }

  private async estimatePackageReadyOuterArchiveFloorBytesAsync(pkg: PackageEntry): Promise<number> {
    if (!this.settings.autoExtract || !pkg || pkg.cancelled || !pkg.enabled || !pkg.outputDir) {
      return 0;
    }
    const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
    if (items.length === 0) {
      return 0;
    }
    if (items.some((item) => item.status === "failed")) {
      return 0;
    }
    const allDone = this.areAllPackageItemRefsFinished(pkg);
    if (!allDone && !this.settings.hybridExtract) {
      return 0;
    }

    const KNOWN_EXT_RE = /\.(?:rar|r\d{2,3}|zip|z\d{2,3}|7z|\d{3}|rev|sfv|nfo|txt|mkv|mp4|avi|mov|wmv|m4v|ts|iso|srt|sub|idx)$/i;
    const hasUnresolvedPendingItem = !allDone && items.some((item) => {
      if (item.status === "completed") return false;
      const candidateName = path.basename(item.targetPath || item.fileName || "");
      return !candidateName || looksLikeOpaqueFilename(candidateName) || !KNOWN_EXT_RE.test(candidateName);
    });

    const sets = new Map<string, {
      hasPending: boolean;
      hasError: boolean;
      hasUnextracted: boolean;
      completedCount: number;
      completedBytes: number;
      isNumberedMultipart: boolean;
      diskPaths: string[];
    }>();

    for (const item of items) {
      const candidateName = path.basename(item.targetPath || item.fileName || "");
      const stemKey = this.getArchiveSetStemKey(candidateName);
      if (!stemKey) {
        continue;
      }
      let entry = sets.get(stemKey);
      if (!entry) {
        entry = {
          hasPending: false,
          hasError: false,
          hasUnextracted: false,
          completedCount: 0,
          completedBytes: 0,
          isNumberedMultipart: false,
          diskPaths: []
        };
        sets.set(stemKey, entry);
      }
      if (/\.part\d+\.rar$/i.test(candidateName) || /\.(?:zip|7z)?\.\d{3}$/i.test(candidateName)) {
        entry.isNumberedMultipart = true;
      }
      if (item.status !== "completed") {
        entry.hasPending = true;
        continue;
      }
      entry.completedCount += 1;
      const itemBytes = Math.max(0, Number(item.downloadedBytes) || Number(item.totalBytes) || 0);
      entry.completedBytes += itemBytes;
      if (isExtractErrorLabel(item.fullStatus)) {
        entry.hasError = true;
      }
      if (!isExtractedLabel(item.fullStatus)) {
        entry.hasUnextracted = true;
      }
      const diskPath = item.targetPath || (item.fileName ? path.join(pkg.outputDir, item.fileName) : "");
      if (diskPath) {
        entry.diskPaths.push(diskPath);
      }
    }

    const triedPaths = this.hybridExtractedPaths.get(pkg.id);
    const failedPaths = this.hybridFailedArchives.get(pkg.id);
    const eligibleEntries = [...sets.values()].filter((entry) => {
      if (entry.completedCount === 0 || entry.hasPending || entry.hasError || !entry.hasUnextracted || entry.completedBytes <= 0) {
        return false;
      }
      if (!allDone && entry.isNumberedMultipart && (entry.completedCount < 2 || hasUnresolvedPendingItem)) {
        return false;
      }
      if (triedPaths && entry.diskPaths.some((p) => triedPaths.has(pathKey(p)))) {
        return false;
      }
      if (failedPaths && entry.diskPaths.some((p) => {
        const prev = failedPaths.get(pathKey(p));
        return Boolean(prev && !isDiskSpaceExtractError(prev.lastError));
      })) {
        return false;
      }
      return entry.diskPaths.length > 0;
    });
    if (eligibleEntries.length === 0) {
      return 0;
    }

    const outputDirKey = pathKey(pkg.outputDir);
    let outputDirFiles: Set<string> | null = null;
    try {
      const names = await fs.promises.readdir(toWindowsLongPathIfNeeded(pkg.outputDir));
      outputDirFiles = new Set(names.map((name) => process.platform === "win32" ? name.toLowerCase() : name));
    } catch {
      outputDirFiles = new Set();
    }

    let minRequiredBytes = Number.POSITIVE_INFINITY;
    for (const entry of eligibleEntries) {
      let hasExistingFile = false;
      for (const p of entry.diskPaths) {
        if (outputDirFiles && pathKey(path.dirname(p)) === outputDirKey) {
          const base = path.basename(p);
          if (outputDirFiles.has(process.platform === "win32" ? base.toLowerCase() : base)) {
            hasExistingFile = true;
            break;
          }
        } else {
          const exists = await fs.promises.access(toWindowsLongPathIfNeeded(p)).then(() => true, () => false);
          if (exists) {
            hasExistingFile = true;
            break;
          }
        }
      }
      if (!hasExistingFile) {
        continue;
      }
      const requiredBytes = computeOuterExtractRequiredBytes(entry.completedBytes);
      if (requiredBytes > 0 && requiredBytes < minRequiredBytes) {
        minRequiredBytes = requiredBytes;
      }
    }

    return Number.isFinite(minRequiredBytes) ? minRequiredBytes : 0;
  }

  private estimateReadyOuterArchiveFloorBytesSync(targetVolumeKey?: string): number {
    if (!this.settings.autoExtract) {
      return 0;
    }
    const cacheKey = targetVolumeKey || "*";
    const now = nowMs();
    const cached = this.readyOuterFloorCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    let maxNeeded = 0;
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      if (targetVolumeKey) {
        const extractVol = this.getVolumeKeyForPath(pkg.extractDir || pkg.outputDir);
        if (extractVol && extractVol !== targetVolumeKey) {
          continue;
        }
      }
      const needed = this.estimatePackageReadyOuterArchiveFloorBytesSync(pkg);
      if (needed > maxNeeded) {
        maxNeeded = needed;
      }
    }
    this.readyOuterFloorCache.set(cacheKey, { value: maxNeeded, expiresAt: now + 5000 });
    return maxNeeded;
  }

  private estimateReadyOuterArchiveFloorBytesAsync(targetVolumeKey?: string): Promise<number> {
    if (!this.settings.autoExtract) {
      return Promise.resolve(0);
    }
    const cacheKey = targetVolumeKey || "*";
    const now = nowMs();
    const cached = this.readyOuterFloorCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return Promise.resolve(cached.value);
    }
    const existing = this.readyOuterFloorInFlight.get(cacheKey);
    if (existing) {
      return existing;
    }
    const task = (async () => {
      let maxNeeded = 0;
      for (const packageId of [...this.session.packageOrder]) {
        const pkg = this.session.packages[packageId];
        if (!pkg || pkg.cancelled || !pkg.enabled) {
          continue;
        }
        if (targetVolumeKey) {
          const extractVol = this.getVolumeKeyForPath(pkg.extractDir || pkg.outputDir);
          if (extractVol && extractVol !== targetVolumeKey) {
            continue;
          }
        }
        const needed = await this.estimatePackageReadyOuterArchiveFloorBytesAsync(pkg);
        if (needed > maxNeeded) {
          maxNeeded = needed;
        }
      }
      this.readyOuterFloorCache.set(cacheKey, { value: maxNeeded, expiresAt: nowMs() + 5000 });
      return maxNeeded;
    })().finally(() => {
      if (this.readyOuterFloorInFlight.get(cacheKey) === task) {
        this.readyOuterFloorInFlight.delete(cacheKey);
      }
    });
    this.readyOuterFloorInFlight.set(cacheKey, task);
    return task;
  }

  private refreshExtractionDiskFloorForPackage(packageId: string, pkg: PackageEntry): number {
    this.invalidateReadyOuterFloorCache();
    const remaining = this.estimatePackageReadyOuterArchiveFloorBytesSync(pkg);
    if (remaining > 0) {
      this.extractionDiskNeededBytesByPackage.set(packageId, remaining);
      return remaining;
    }
    this.extractionDiskNeededBytesByPackage.delete(packageId);
    return 0;
  }

  private async refreshExtractionDiskFloorForPackageAsync(packageId: string, pkg: PackageEntry): Promise<number> {
    this.invalidateReadyOuterFloorCache();
    const remaining = await this.estimatePackageReadyOuterArchiveFloorBytesAsync(pkg);
    if (remaining > 0) {
      this.extractionDiskNeededBytesByPackage.set(packageId, remaining);
      return remaining;
    }
    this.extractionDiskNeededBytesByPackage.delete(packageId);
    return 0;
  }

  private estimateDownloadReservationBytes(pkg: PackageEntry, item: DownloadItem): number {
    if (item.totalBytes != null && item.totalBytes > 0) {
      return Math.max(1, Math.floor(item.totalBytes) - Math.max(0, Math.floor(item.downloadedBytes || 0)));
    }
    const knownSizes: number[] = [];
    for (const itemId of pkg.itemIds) {
      const sibling = this.session.items[itemId];
      if (!sibling) continue;
      const size = Math.max(Number(sibling.totalBytes) || 0, Number(sibling.downloadedBytes) || 0);
      if (size > 0) {
        knownSizes.push(size);
      }
    }
    if (knownSizes.length > 0) {
      knownSizes.sort((a, b) => a - b);
      const median = knownSizes[Math.floor(knownSizes.length / 2)];
      return Math.max(1, Math.floor(median) - Math.max(0, Math.floor(item.downloadedBytes || 0)));
    }
    return 1;
  }

  private collectExplicitExtractionDiskFloorBytes(targetVolumeKey: string): number {
    let maxNeeded = 0;
    for (const [packageId, neededBytes] of [...this.extractionDiskNeededBytesByPackage.entries()]) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        this.extractionDiskNeededBytesByPackage.delete(packageId);
        this.invalidateReadyOuterFloorCache();
        continue;
      }
      if (targetVolumeKey) {
        const extractVol = this.getVolumeKeyForPath(pkg.extractDir || pkg.outputDir);
        if (extractVol && extractVol !== targetVolumeKey) {
          continue;
        }
      }
      if (neededBytes > maxNeeded) {
        maxNeeded = neededBytes;
      }
    }
    return maxNeeded;
  }

  private getExtractionDiskFloorBytes(targetPath?: string): number {
    const targetVolumeKey = this.getVolumeKeyForPath(targetPath || this.settings.outputDir);
    const maxNeeded = this.collectExplicitExtractionDiskFloorBytes(targetVolumeKey);
    const syncNeeded = this.estimateReadyOuterArchiveFloorBytesSync(targetVolumeKey || undefined);
    return Math.max(maxNeeded, syncNeeded);
  }

  private async getExtractionDiskFloorBytesAsync(targetPath?: string): Promise<number> {
    const targetVolumeKey = this.getVolumeKeyForPath(targetPath || this.settings.outputDir);
    const maxNeeded = this.collectExplicitExtractionDiskFloorBytes(targetVolumeKey);
    const asyncNeeded = await this.estimateReadyOuterArchiveFloorBytesAsync(targetVolumeKey || undefined);
    return Math.max(maxNeeded, asyncNeeded);
  }

  private getEffectiveDownloadDiskHeadroomBytes(targetPath?: string): number {
    const configured = Math.max(0, Number(this.settings.downloadDiskReserveGb) || 0) * 1024 * 1024 * 1024;
    const extractionFloor = this.getExtractionDiskFloorBytes(targetPath);
    if (extractionFloor <= 0) {
      return configured;
    }
    return configured + extractionFloor;
  }

  private async getEffectiveDownloadDiskHeadroomBytesAsync(targetPath?: string): Promise<number> {
    const configured = Math.max(0, Number(this.settings.downloadDiskReserveGb) || 0) * 1024 * 1024 * 1024;
    const extractionFloor = await this.getExtractionDiskFloorBytesAsync(targetPath);
    if (extractionFloor <= 0) {
      return configured;
    }
    return configured + extractionFloor;
  }

  private async hasPendingMkvOrNestedWorkAsync(): Promise<boolean> {
    if (this.packagePostProcessTasks.size > 0
      || this.packageDiskRetryAfterByPackage.size > 0
      || this.extractionDiskNeededBytesByPackage.size > 0) {
      return true;
    }
    const mkvDir = String(this.settings.mkvLibraryDir || "").trim();
    if (this.settings.collectMkvToLibrary && mkvDir) {
      try {
        const entries = await fs.promises.readdir(toWindowsLongPathIfNeeded(mkvDir), { withFileTypes: true });
        if (entries.some((entry) => entry.isFile() && SAMPLE_VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))) {
          return true;
        }
      } catch {
      }
    }
    return false;
  }

  private noteExtractionNeedsDiskSpace(packageId: string, pkg: PackageEntry, requiredBytes: number, errorText?: string): void {
    const now = nowMs();
    const parsedBytes = parseRequiredDiskBytesFromExtractError(errorText || "");
    const configuredReserveBytes = Math.max(0, Number(this.settings.downloadDiskReserveGb) || 0) * 1024 * 1024 * 1024;
    const fallbackBytes = Math.max(configuredReserveBytes + 15 * 1024 * 1024 * 1024, LOW_DISK_EXTRACTION_GUARD_FLOOR_BYTES);
    const neededBytes = Math.max(requiredBytes || 0, parsedBytes || 0) || fallbackBytes;
    this.extractionDiskNeededBytesByPackage.set(packageId, neededBytes);
    this.packageDiskRetryAfterByPackage.set(packageId, now + HYBRID_DISK_RETRY_DELAY_MS);
    this.downloadDiskBlockedUntil = Math.max(this.downloadDiskBlockedUntil, now + 10_000);
    if (this.downloadDiskHoldSince === 0) {
      this.downloadDiskHoldSince = now;
    }
    if (now - this.lastDownloadDiskHoldLogAt >= 60_000) {
      this.lastDownloadDiskHoldLogAt = now;
      this.downloadDiskHoldLogged = true;
      logger.warn(`Download-Pause wegen Entpack-Speicherbedarf: pkg=${pkg.name}, benötigt=${(neededBytes / 1024 ** 3).toFixed(1)} GB, neue Downloads warten bis Speicher frei ist`);
    }
  }

  private async computeMinOuterArchiveRequiredBytes(readyArchives: Set<string>, dirFiles?: string[]): Promise<number> {
    let minBytes = Number.POSITIVE_INFINITY;
    for (const archiveKey of readyArchives) {
      const targets = collectArchiveCleanupTargets(archiveKey, dirFiles);
      const uniqueTargets = targets.length > 0 ? targets : [archiveKey];
      const sizes = await Promise.all(uniqueTargets.map(async (filePath) => {
        try {
          return (await fs.promises.stat(filePath)).size;
        } catch {
          return 0;
        }
      }));
      const total = sizes.reduce((sum, size) => sum + Math.max(0, size), 0);
      if (total > 0 && total < minBytes) {
        minBytes = total;
      }
    }
    if (!Number.isFinite(minBytes) || minBytes <= 0) {
      return 0;
    }
    return computeOuterExtractRequiredBytes(minBytes);
  }

  private async syncCleanupExtractedOuterArchive(
    packageId: string,
    pkg: PackageEntry,
    archivePath: string,
    signal?: AbortSignal
  ): Promise<number> {
    if (this.settings.cleanupMode !== "delete") {
      return 0;
    }
    const shouldAbortCleanup = (): boolean => Boolean(signal?.aborted || this.session.packages[packageId] !== pkg);
    if (shouldAbortCleanup() || !pkg.outputDir || !pkg.extractDir) {
      return 0;
    }
    if (pathKey(pkg.outputDir) === pathKey(pkg.extractDir)) {
      return 0;
    }
    const dirFiles = await fs.promises.readdir(pkg.outputDir, { withFileTypes: true })
      .then((entries) => entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
      .catch(() => undefined as string[] | undefined);
    const targets = collectArchiveCleanupTargets(archivePath, dirFiles);
    const removed = await this.cleanupArchiveTargetFiles(targets, pkg.outputDir, "delete", shouldAbortCleanup);
    if (removed > 0) {
      logger.info(`Outer-Archive synchron entfernt: pkg=${pkg.name}, archive=${path.basename(archivePath)}, entfernt=${removed}`);
      this.logPackageForPackage(pkg, "INFO", "Outer-Archive synchron nach Entpacken entfernt", {
        archive: path.basename(archivePath),
        removed
      });
      await this.refreshExtractionDiskFloorForPackageAsync(packageId, pkg);
      const remainingGlobalFloor = await this.getExtractionDiskFloorBytesAsync(pkg.outputDir || this.settings.outputDir);
      this.retryDiskWaitingPackages(nowMs(), true, { releaseDownloadBlock: remainingGlobalFloor === 0 });
      this.lastDiskReserveProbeAt = 0;
      this.probeDownloadDiskHeadroom(nowMs());
      this.persistSoon();
    }
    return removed;
  }

  private probeDownloadDiskHeadroom(now = nowMs()): void {
    const reserveGb = Math.max(0, Number(this.settings.downloadDiskReserveGb) || 0);
    if (reserveGb === 0) {
      this.lastDiskReserveTight = false;
    }
    if (!this.settings.outputDir) {
      this.lastDiskReserveTight = false;
      return;
    }
    if (this.diskReserveProbeInFlight || now - this.lastDiskReserveProbeAt < 5000) {
      return;
    }
    this.lastDiskReserveProbeAt = now;
    this.diskReserveProbeInFlight = true;
    const reserveBytes = reserveGb * 1024 * 1024 * 1024;
    const tightThresholdBytes = reserveBytes + 25 * 1024 * 1024 * 1024;
    const tightUntilAtProbe = this.downloadDiskTightUntil;
    const blockedUntilAtProbe = this.downloadDiskBlockedUntil;
    const outputDir = this.settings.outputDir;
    const volumeKey = path.parse(path.resolve(outputDir)).root.toLowerCase();
    void (async () => {
      try {
        const extractionFloorBytes = await this.getExtractionDiskFloorBytesAsync(outputDir);
        const hasPendingExtractionWork = extractionFloorBytes > 0
          || this.packagePostProcessTasks.size > 0
          || this.packageDiskRetryAfterByPackage.size > 0;
        if (reserveGb === 0 && now >= tightUntilAtProbe && !hasPendingExtractionWork) {
          this.lastDiskReserveTight = false;
          return;
        }
        const info = await fs.promises.statfs(outputDir);
        const freeBytes = Number(info.bavail) * Number(info.bsize);
        if (!Number.isFinite(freeBytes)) {
          return;
        }
        const totalBytes = Number(info.blocks) * Number(info.bsize);
        const currentExtractionFloor = await this.getExtractionDiskFloorBytesAsync(outputDir);
        const lowDiskSafetyFloor = reserveGb === 0
          && currentExtractionFloor === 0
          && Number.isFinite(totalBytes)
          && totalBytes >= LOW_DISK_EXTRACTION_GUARD_MIN_VOLUME_BYTES
          && await this.hasPendingMkvOrNestedWorkAsync()
          ? LOW_DISK_EXTRACTION_GUARD_FLOOR_BYTES
          : 0;
        const activeGuardFloor = Math.max(currentExtractionFloor, lowDiskSafetyFloor);
        const effectiveReserveBytes = currentExtractionFloor > 0
          ? reserveBytes + currentExtractionFloor
          : Math.max(reserveBytes, lowDiskSafetyFloor);
        const effectiveTightThresholdBytes = Math.max(tightThresholdBytes, effectiveReserveBytes);
        const effectiveResumeThresholdBytes = effectiveReserveBytes + 2 * 1024 * 1024 * 1024;

        this.lastDiskReserveTight = reserveGb > 0 && freeBytes <= effectiveTightThresholdBytes;
        const unreservedBytes = freeBytes - (this.diskReservations.getReservedBytesByVolume().get(volumeKey) || 0);
        if (activeGuardFloor > 0 && freeBytes < effectiveReserveBytes) {
          this.downloadDiskBlockedUntil = Math.max(this.downloadDiskBlockedUntil, nowMs() + 6_000);
          if (this.downloadDiskHoldSince === 0) {
            this.downloadDiskHoldSince = nowMs();
          }
          if (nowMs() - this.lastDownloadDiskHoldLogAt >= 60_000) {
            this.lastDownloadDiskHoldLogAt = nowMs();
            this.downloadDiskHoldLogged = true;
            logger.warn(`Download-Pause (Speicherschutz): ${(freeBytes / 1024 ** 3).toFixed(1)} GB frei, Download-Untergrenze ${(effectiveReserveBytes / 1024 ** 3).toFixed(1)} GB (Entpackbedarf ${(activeGuardFloor / 1024 ** 3).toFixed(1)} GB)`);
          }
        }
        if (currentExtractionFloor > 0 && freeBytes >= currentExtractionFloor) {
          this.retryDiskWaitingPackages(nowMs(), true, { releaseDownloadBlock: unreservedBytes >= effectiveResumeThresholdBytes });
        }
        if (unreservedBytes > effectiveTightThresholdBytes
          && this.downloadDiskTightUntil > nowMs()
          && this.downloadDiskTightUntil === tightUntilAtProbe) {
          this.downloadDiskTightUntil = 0;
          this.downloadDiskBlockedUntil = 0;
          logger.info(`Festplatte wieder frei: ${(freeBytes / 1024 ** 3).toFixed(1)} GB, neue Downloads freigegeben`);
          this.notifyScheduler();
        }
        if (unreservedBytes >= effectiveResumeThresholdBytes
          && this.downloadDiskBlockedUntil > nowMs()
          && this.downloadDiskBlockedUntil === blockedUntilAtProbe) {
          this.downloadDiskBlockedUntil = 0;
          this.notifyScheduler();
        }
      } catch {
      } finally {
        this.diskReserveProbeInFlight = false;
      }
    })();
  }

  private registerDownloadDiskCapacityBlock(error: DiskCapacityError, item: DownloadItem, pkg: PackageEntry, active: ActiveTask): void {
    const now = nowMs();
    const blockUntil = Math.min(error.event.retryAt, now + 10_000);
    if (this.downloadDiskHoldSince === 0) {
      this.downloadDiskHoldSince = now;
      if (now - this.lastDownloadDiskHoldLogAt >= 60_000) {
        this.lastDownloadDiskHoldLogAt = now;
        this.downloadDiskHoldLogged = true;
        logger.warn(`Festplatte knapp: Reserve ${(error.event.safetyBytes / 1024 ** 3).toFixed(1)} GB, es fehlen mindestens ${(error.event.deficitBytes / 1024 ** 3).toFixed(1)} GB, neue Downloads warten auf Speicherplatz`);
      }
    }
    this.downloadDiskBlockedUntil = Math.max(this.downloadDiskBlockedUntil, blockUntil);
    this.downloadDiskTightUntil = Math.max(this.downloadDiskTightUntil, now + 5 * 60_000);
    this.diskWaitEvents = [{
      ...error.event,
      retryAt: blockUntil,
      itemId: item.id,
      packageId: pkg.id
    }];
    this.queueRetry(item, active, Math.max(1000, blockUntil - now), "Warte auf Festplatte");
  }

  private noteDownloadDiskAdmitted(now = nowMs()): void {
    if (this.downloadDiskHoldSince === 0) {
      return;
    }
    if (this.downloadDiskHoldLogged) {
      logger.info(`Downloads laufen weiter nach ${Math.round((now - this.downloadDiskHoldSince) / 1000)} s Wartezeit auf Speicherplatz`);
    }
    this.downloadDiskHoldSince = 0;
    this.downloadDiskHoldLogged = false;
  }

  private async refreshDownloadDiskLeases(): Promise<void> {
    await Promise.all([...this.activeTasks.keys()].map(async (itemId) => {
      const lease = this.diskLeasesByOwner.get(itemId);
      const item = this.session.items[itemId];
      if (!lease || lease.released || !item || !item.totalBytes || item.status !== "downloading") {
        return;
      }
      try {
        await lease.update({ requiredBytes: item.totalBytes, alreadyPresentBytes: item.downloadedBytes || 0 });
      } catch (error) {
        if (!(error instanceof DiskCapacityError)) {
          logger.warn(`Speicherreservierung nicht aktualisiert: ${compactErrorText(error)}`);
        }
      }
    }));
  }

  private retryDiskWaitingPackages(now = nowMs(), immediate = false, options?: { releaseDownloadBlock?: boolean }): void {
    const releaseDownloadBlock = options?.releaseDownloadBlock ?? immediate;
    if (releaseDownloadBlock) {
      this.downloadDiskBlockedUntil = 0;
      this.notifyScheduler();
    }
    if (!this.settings.autoExtract || this.packageDiskRetryAfterByPackage.size === 0) {
      return;
    }
    let changed = false;
    for (const [packageId, retryAt] of [...this.packageDiskRetryAfterByPackage.entries()]) {
      if (!immediate && now < retryAt) {
        continue;
      }
      this.packageDiskRetryAfterByPackage.delete(packageId);
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      if (this.packagePostProcessTasks.has(packageId)) {
        continue;
      }
      const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
      const completedWaiting = items.filter((item) => item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus));
      if (completedWaiting.length === 0) {
        if (!this.diskWaitingNestedChecksInFlight.has(packageId)) {
          this.diskWaitingNestedChecksInFlight.add(packageId);
          void this.checkDiskWaitingNestedAndFloorAsync(packageId, pkg, now).finally(() => {
            this.diskWaitingNestedChecksInFlight.delete(packageId);
          });
        }
        continue;
      }
      for (const item of completedWaiting) {
        if (isDiskSpaceWaitLabel(item.fullStatus)) {
          item.fullStatus = "Entpacken - Ausstehend";
          item.lastError = "";
          item.updatedAt = now;
        }
      }
      pkg.updatedAt = now;
      changed = true;
      logger.info(`Entpacken nach Festplatten-Wartezeit erneut gestartet: pkg=${pkg.name}`);
      this.trackPackagePostProcessResult(packageId);
      void this.runPackagePostProcessing(packageId).catch((err) =>
        logger.warn(`runPackagePostProcessing Fehler (diskRetry): ${compactErrorText(err)}`)
      );
    }
    if (changed) {
      this.persistSoon();
      this.emitState();
    }
  }

  private async checkDiskWaitingNestedAndFloorAsync(packageId: string, pkg: PackageEntry, now: number): Promise<void> {
    const hasNestedPending = await this.hasPendingNestedArchivesAsync(pkg);
    if (this.session.packages[packageId] !== pkg || pkg.cancelled || !pkg.enabled || this.packagePostProcessTasks.has(packageId)) {
      return;
    }
    if (!hasNestedPending) {
      await this.refreshExtractionDiskFloorForPackageAsync(packageId, pkg);
      return;
    }
    pkg.updatedAt = now;
    logger.info(`Entpacken nach Festplatten-Wartezeit erneut gestartet: pkg=${pkg.name}`);
    this.trackPackagePostProcessResult(packageId);
    this.persistSoon();
    this.emitState();
    void this.runPackagePostProcessing(packageId).catch((err) =>
      logger.warn(`runPackagePostProcessing Fehler (diskRetryNested): ${compactErrorText(err)}`)
    );
  }

  private async triggerPendingExtractionsAsync(): Promise<void> {
    if (!this.settings.autoExtract) {
      return;
    }
    for (const packageId of [...this.session.packageOrder]) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      if (this.packagePostProcessTasks.has(packageId)) {
        continue;
      }
      const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
      if (items.length === 0) {
        continue;
      }
      const success = items.filter((item) => item.status === "completed").length;
      const failed = items.filter((item) => item.status === "failed").length;
      const cancelled = items.filter((item) => item.status === "cancelled").length;
      if (failed === 0 && success > 0) {
        await this.recoverStuckExtractErrorItemsAsync(pkg, items);
        if (await this.reconcilePackageStaleExtractionItemsAsync(pkg, items)) {
          this.emitState();
        }
      }
      if (this.session.packages[packageId] !== pkg || pkg.cancelled || !pkg.enabled || this.packagePostProcessTasks.has(packageId)) {
        continue;
      }
      const allDone = this.areAllPackageItemRefsFinished(pkg);
      if (!allDone && success + failed + cancelled >= items.length) {
        logger.warn(
          `Post-Processing wartet trotz gefiltert fertiger Items: ` +
          `pkg=${pkg.name}, tracked=${pkg.itemIds.length}, resolved=${items.length}, ` +
          `success=${success}, failed=${failed}, cancelled=${cancelled}`
        );
      }

      if (allDone && failed === 0 && success > 0) {
        const needsExtraction = items.some((item) =>
          item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)
        );
        if (needsExtraction) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              item.fullStatus = "Entpacken - Ausstehend";
              item.updatedAt = nowMs();
            }
          }
          logger.info(`Entpacken via Start ausgelöst: pkg=${pkg.name}`);
          this.trackPackagePostProcessResult(packageId);
          void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (triggerPending): ${compactErrorText(err)}`));
        } else if (this.interruptedDeferredPackages.has(packageId) && this.shouldRecoverDeferredPostProcessingOnStartup(pkg, items)) {
          logger.info(`Unterbrochene Nachbearbeitung wird fortgesetzt: pkg=${pkg.name}`);
          void this.runDeferredPostExtraction(packageId, pkg, success, failed, true, 0).catch((err) =>
            logger.warn(`runDeferredPostExtraction Fehler (triggerPending): ${compactErrorText(err)}`)
          );
        }
        continue;
      }

      if (!allDone && this.settings.hybridExtract && success > 0 && failed === 0) {
        const needsExtraction = items.some((item) =>
          item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)
        );
        const hasPendingNested = await this.hasPendingNestedArchivesAsync(pkg);
        if (this.session.packages[packageId] !== pkg || pkg.cancelled || !pkg.enabled || this.packagePostProcessTasks.has(packageId)) {
          continue;
        }
        if (needsExtraction || hasPendingNested) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              item.fullStatus = "Entpacken - Ausstehend";
              item.updatedAt = nowMs();
            }
          }
          logger.info(`Hybrid-Entpacken via Start ausgelöst: pkg=${pkg.name}, completed=${success}/${items.length}${hasPendingNested ? ", nestedPending=true" : ""}`);
          this.trackPackagePostProcessResult(packageId);
          void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (triggerPendingHybrid): ${compactErrorText(err)}`));
        }
      }
    }
  }

  private triggerPendingExtractions(): void {
    if (!this.settings.autoExtract) {
      return;
    }
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      if (this.packagePostProcessTasks.has(packageId)) {
        continue;
      }
      const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
      if (items.length === 0) {
        continue;
      }
      const success = items.filter((item) => item.status === "completed").length;
      const failed = items.filter((item) => item.status === "failed").length;
      const cancelled = items.filter((item) => item.status === "cancelled").length;
      if (failed === 0 && success > 0) {
        this.recoverStuckExtractErrorItemsSync(pkg, items);
        if (this.reconcilePackageStaleExtractionItemsSync(pkg, items)) {
          this.emitState();
        }
      }
      const allDone = this.areAllPackageItemRefsFinished(pkg);
      if (!allDone && success + failed + cancelled >= items.length) {
        logger.warn(
          `Post-Processing wartet trotz gefiltert fertiger Items: ` +
          `pkg=${pkg.name}, tracked=${pkg.itemIds.length}, resolved=${items.length}, ` +
          `success=${success}, failed=${failed}, cancelled=${cancelled}`
        );
      }

      if (allDone && failed === 0 && success > 0) {
        const needsExtraction = items.some((item) =>
          item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)
        );
        if (needsExtraction) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              item.fullStatus = "Entpacken - Ausstehend";
              item.updatedAt = nowMs();
            }
          }
          logger.info(`Entpacken via Start ausgelöst: pkg=${pkg.name}`);
          this.trackPackagePostProcessResult(packageId);
          void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (triggerPending): ${compactErrorText(err)}`));
        } else if (this.interruptedDeferredPackages.has(packageId) && this.shouldRecoverDeferredPostProcessingOnStartup(pkg, items)) {
          logger.info(`Unterbrochene Nachbearbeitung wird fortgesetzt: pkg=${pkg.name}`);
          void this.runDeferredPostExtraction(packageId, pkg, success, failed, true, 0).catch((err) =>
            logger.warn(`runDeferredPostExtraction Fehler (triggerPending): ${compactErrorText(err)}`)
          );
        }
        continue;
      }

      if (!allDone && this.settings.hybridExtract && success > 0 && failed === 0) {
        const needsExtraction = items.some((item) =>
          item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)
        );
        const hasPendingNested = this.hasPendingNestedArchivesSync(pkg);
        if (needsExtraction || hasPendingNested) {
          pkg.status = "queued";
          pkg.updatedAt = nowMs();
          for (const item of items) {
            if (item.status === "completed" && shouldAutoRetryExtraction(item.fullStatus)) {
              item.fullStatus = "Entpacken - Ausstehend";
              item.updatedAt = nowMs();
            }
          }
          logger.info(`Hybrid-Entpacken via Start ausgelöst: pkg=${pkg.name}, completed=${success}/${items.length}${hasPendingNested ? ", nestedPending=true" : ""}`);
          this.trackPackagePostProcessResult(packageId);
          void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (triggerPendingHybrid): ${compactErrorText(err)}`));
        }
      }
    }
  }

  public retryExtraction(packageId: string): void {
    const pkg = this.session.packages[packageId];
    if (!pkg) return;
    if (this.packagePostProcessTasks.has(packageId)) return;
    this.clearHybridArchiveState(packageId);
    const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
    const completedItems = items.filter((item) => item.status === "completed");
    const targetItems = completedItems.filter((item) => !isExtractedLabel(item.fullStatus));
    if (targetItems.length === 0) return;
    pkg.status = "queued";
    pkg.updatedAt = nowMs();
    for (const item of targetItems) {
      if (!isExtractedLabel(item.fullStatus)) {
        item.fullStatus = "Entpacken - Ausstehend";
        item.updatedAt = nowMs();
      }
    }
    logger.info(`Extraktion manuell wiederholt: pkg=${pkg.name}`);
    this.logPackageForPackage(pkg, "INFO", "Extraktion manuell wiederholt", {
      completedItems: completedItems.length,
      targetedItems: targetItems.length
    });
    this.beginPackageResultGeneration(packageId, false, true);
    this.reactivateStandalonePackageResult(packageId);
    this.persistSoon();
    this.emitState(true);
    void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (retryExtraction): ${compactErrorText(err)}`));
  }

  public extractNow(packageId: string): void {
    const pkg = this.session.packages[packageId];
    if (!pkg || pkg.cancelled) return;
    if (this.packagePostProcessTasks.has(packageId)) return;
    this.clearHybridArchiveState(packageId);
    if (!pkg.enabled) {
      pkg.enabled = true;
    }
    const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];
    const completedItems = items.filter((item) => item.status === "completed");
    const targetItems = completedItems.filter((item) => !isExtractedLabel(item.fullStatus));
    if (targetItems.length === 0) return;
    pkg.status = "queued";
    pkg.updatedAt = nowMs();
    for (const item of targetItems) {
      item.fullStatus = "Entpacken - Ausstehend";
      item.updatedAt = nowMs();
    }
    logger.info(`Jetzt entpacken: pkg=${pkg.name}, completed=${completedItems.length}, targeted=${targetItems.length}`);
    this.logPackageForPackage(pkg, "INFO", "Jetzt entpacken ausgelöst", {
      completedItems: completedItems.length,
      targetedItems: targetItems.length
    });
    this.beginPackageResultGeneration(packageId, false, true);
    this.reactivateStandalonePackageResult(packageId);
    this.persistSoon();
    this.emitState(true);
    void this.runPackagePostProcessing(packageId).catch((err) => logger.warn(`runPackagePostProcessing Fehler (extractNow): ${compactErrorText(err)}`));
  }

  private notePackageDownloadStarted(pkg: PackageEntry, startedAt = nowMs()): void {
    if ((pkg.downloadStartedAt || 0) <= 0) {
      pkg.downloadStartedAt = startedAt;
    }
  }

  private notePackageDownloadCompleted(pkg: PackageEntry, completedAt = nowMs()): void {
    this.notePackageDownloadStarted(pkg, completedAt);
    pkg.downloadCompletedAt = Math.max(pkg.downloadCompletedAt || 0, completedAt);
    if (pkg.itemIds.every((itemId) => {
      const item = this.session.items[itemId];
      return !item || isFinishedStatus(item.status);
    })) {
      pkg.downloadEndedAt = Math.max(pkg.downloadEndedAt || 0, completedAt);
    }
  }

  private getPackageHistoryDurationSeconds(pkg: PackageEntry): number {
    const startedAt = (pkg.downloadStartedAt || 0) > 0 ? (pkg.downloadStartedAt || 0) : pkg.createdAt;
    const finishedAtCandidate = (pkg.downloadCompletedAt || 0) > 0 ? (pkg.downloadCompletedAt || 0) : nowMs();
    const finishedAt = Math.max(startedAt || 0, finishedAtCandidate || 0);
    if (startedAt <= 0 || finishedAt <= 0) {
      return 1;
    }
    return Math.max(1, Math.floor((finishedAt - startedAt) / 1000));
  }

  private recordPackageHistory(packageId: string, pkg: PackageEntry, items: DownloadItem[]): void {
    if (!this.onHistoryEntryCallback || this.historyRecordedPackages.has(packageId)) {
      return;
    }
    const completedItems = items.filter(item => item.status === "completed");
    const cleanedCount = Math.max(0, Number(pkg.cleanedCompletedItemCount || 0));
    if (completedItems.length + cleanedCount === 0) {
      return;
    }
    this.historyRecordedPackages.add(packageId);
    const totalBytes = Math.max(0, Number(pkg.cleanedDownloadedBytes || 0))
      + completedItems.reduce((sum, item) => sum + (item.downloadedBytes || 0), 0);
    const durationSeconds = this.getPackageHistoryDurationSeconds(pkg);
    const providers = new Set([
      ...(pkg.cleanedProviders || []),
      ...completedItems.map(item => item.provider).filter(Boolean)
    ]);
    const provider = providers.size === 1 ? [...providers][0] : null;
    const entry: HistoryEntry = {
      id: generateHistoryId(),
      name: pkg.name,
      totalBytes,
      downloadedBytes: totalBytes,
      fileCount: cleanedCount + completedItems.length,
      provider,
      completedAt: nowMs(),
      durationSeconds,
      status: "completed",
      outputDir: pkg.outputDir,
      urls: [...new Set([...(pkg.cleanedUrls || []), ...completedItems.map(item => item.url).filter(Boolean)])],
    };
    this.onHistoryEntryCallback(entry);
  }

  private removePackageFromSession(packageId: string, itemIds: string[], reason: "completed" | "deleted" = "deleted"): void {
    const pkg = this.session.packages[packageId];
    if (pkg) {
      this.logPackageForPackage(pkg, "INFO", "Paket aus Session entfernt", {
        reason,
        removedItemCount: itemIds.length
      });
    }
    if (pkg && this.onHistoryEntryCallback && reason === "deleted" && !this.historyRecordedPackages.has(packageId)) {
      const allItems = itemIds.map(id => this.session.items[id]).filter(Boolean) as DownloadItem[];
      const completedItems = allItems.filter(item => item.status === "completed");
      const cleanedCount = Math.max(0, Number(pkg.cleanedCompletedItemCount || 0));
      const completedCount = cleanedCount + completedItems.length;
      if (completedCount > 0) {
        const totalBytes = Math.max(0, Number(pkg.cleanedDownloadedBytes || 0))
          + completedItems.reduce((sum, item) => sum + (item.downloadedBytes || 0), 0);
        const durationSeconds = this.getPackageHistoryDurationSeconds(pkg);
        const providers = new Set([
          ...(pkg.cleanedProviders || []),
          ...completedItems.map(item => item.provider).filter(Boolean)
        ]);
        const provider = providers.size === 1 ? [...providers][0] : null;
        const entry: HistoryEntry = {
          id: generateHistoryId(),
          name: pkg.name,
          totalBytes,
          downloadedBytes: totalBytes,
          fileCount: completedCount,
          provider,
          completedAt: nowMs(),
          durationSeconds,
          status: "deleted",
          outputDir: pkg.outputDir,
          urls: [...new Set([...(pkg.cleanedUrls || []), ...completedItems.map(item => item.url).filter(Boolean)])],
        };
        this.onHistoryEntryCallback(entry);
      }
    }
    this.historyRecordedPackages.delete(packageId);
    this.abortPackagePostProcessing(packageId, "package_removed");
    this.latestDeferredRunByPackage.delete(packageId);
    this.clearRealDebridPackageLock(packageId);
    this.interruptedDeferredPackages.delete(packageId);
    for (const itemId of itemIds) {
      this.cleanupItemRuntimeMaps(itemId);
      this.releaseTargetPath(itemId);
      this.dropItemContribution(itemId);
      delete this.session.items[itemId];
      this.itemCount = Math.max(0, this.itemCount - 1);
    }
    delete this.session.packages[packageId];
    this.packagePostProcessVersions.delete(packageId);
    this.hybridExtractedPaths.delete(packageId);
    this.hybridFailedArchives.delete(packageId);
    this.packageDiskRetryAfterByPackage.delete(packageId);
    this.extractionDiskNeededBytesByPackage.delete(packageId);
    this.lastEmittedPackageVersions.delete(packageId);
    const pkgOpPrefix = `${packageId}:`;
    for (const cacheKey of this.archiveOperationIdCache.keys()) {
      if (cacheKey.startsWith(pkgOpPrefix)) {
        this.archiveOperationIdCache.delete(cacheKey);
      }
    }
    this.runTotalsCache = null;
    this.healthFingerprintCache = null;
    for (const [id, active] of this.activeArchiveOperations) {
      if (active.packageId === packageId) {
        this.activeArchiveOperations.delete(id);
      }
    }
    this.session.packageOrder = this.session.packageOrder.filter((id) => id !== packageId);
    this.runCompletedPackages.delete(packageId);
    this.failedAudioStripPathsByPackage.delete(packageId);
    this.resetSessionTotalsIfQueueEmpty();
  }

  private recordProviderFailure(provider: string): void {
    const key = String(provider || "").trim() || "unknown";
    const now = nowMs();
    const entry = this.providerFailures.get(key) || { count: 0, lastFailAt: 0, cooldownUntil: 0 };
    if (entry.lastFailAt > 0 && now - entry.lastFailAt > 120000) {
      entry.count = 0;
    }
    if (entry.lastFailAt > 0 && now - entry.lastFailAt < 2000) {
      entry.lastFailAt = now;
      this.providerFailures.set(key, entry);
      return;
    }
    entry.count += 1;
    entry.lastFailAt = now;
    if (entry.count >= 20) {
      const tier = entry.count >= 80 ? 3 : entry.count >= 50 ? 2 : entry.count >= 35 ? 1 : 0;
      const cooldownMs = [30000, 60000, 120000, 300000][tier];
      entry.cooldownUntil = now + cooldownMs;
      logger.warn(`Provider Circuit-Breaker: ${key} ${entry.count} konsekutive Fehler, Cooldown ${cooldownMs / 1000}s`);
      if ((key === "megadebrid" || key === "megadebrid-api" || key === "megadebrid-web") && this.invalidateMegaSessionFn) {
        try {
          this.invalidateMegaSessionFn();
        } catch {  }
      }
    }
    this.providerFailures.set(key, entry);
  }

  private recordProviderSuccess(provider: string): void {
    const key = String(provider || "").trim() || "unknown";
    if (this.providerFailures.has(key)) {
      this.providerFailures.delete(key);
    }
  }

  private applyProviderBusyBackoff(provider: string, cooldownMs: number): void {
    const key = String(provider || "").trim() || "unknown";
    const now = nowMs();
    const entry = this.providerFailures.get(key) || { count: 0, lastFailAt: 0, cooldownUntil: 0 };
    entry.lastFailAt = now;
    entry.cooldownUntil = Math.max(entry.cooldownUntil, now + Math.max(0, Math.floor(cooldownMs)));
    this.providerFailures.set(key, entry);
  }

  private getProviderCooldownRemaining(provider: string): number {
    const key = String(provider || "").trim() || "unknown";
    const entry = this.providerFailures.get(key);
    if (!entry || entry.cooldownUntil <= 0) {
      return 0;
    }
    const remaining = entry.cooldownUntil - nowMs();
    if (remaining <= 0) {
      entry.count = 0;
      entry.cooldownUntil = 0;
      return 0;
    }
    return remaining;
  }

  private ensureProviderDailyUsageFresh(now = nowMs(), persist = false): void {
    const currentDay = this.getCachedUsageDayKey(now);
    if (this.settings.providerDailyUsageDay === currentDay) {
      return;
    }
    this.settings.providerDailyUsageDay = currentDay;
    this.settings.providerDailyUsageBytes = {};
    this.settings.debridLinkApiKeyDailyUsageBytes = {};
    this.settings.megaDebridAccountDailyUsageBytes = {};
    this.settings.realDebridAccountDailyUsageBytes = {};
    this.statsCache = null;
    this.statsCacheAt = 0;
    this.invalidateSettingsSnapshotCache();
    if (persist) {
      this.lastSettingsPersistAt = now;
      void saveSettingsAsync(this.storagePaths, this.settings).catch((err) => logger.warn(`saveSettingsAsync Fehler: ${compactErrorText(err as Error)}`));
    }
  }

  private recordProviderDownloadedBytes(
    provider: DownloadItem["provider"],
    byteDelta: number,
    providerAccountId?: string,
    providerAccountLabel?: string
  ): void {
    if (!provider) {
      return;
    }
    const increment = Number.isFinite(byteDelta) && byteDelta > 0 ? Math.floor(byteDelta) : 0;
    const recordedAt = nowMs();
    const effectiveProvider = resolveMegaDebridProvider(this.settings, provider) || provider;
    const accountStatus = providerAccountId ? this.settings.debridAccountStatuses[providerAccountId] : undefined;
    const statisticsAccountLabel = accountStatus?.username?.trim()
      || accountStatus?.email?.trim()
      || providerAccountLabel;
    addStatisticsBytesInPlace(
      this.statisticsLedger,
      effectiveProvider,
      byteDelta,
      recordedAt,
      providerAccountId,
      statisticsAccountLabel
    );
    this.rollingAccountStatistics.record(
      effectiveProvider,
      byteDelta,
      providerAccountId,
      statisticsAccountLabel,
      recordedAt
    );
    this.statisticsLedgerRevision += 1;
    this.statisticsDirty = true;
    this.ensureProviderDailyUsageFresh(recordedAt);
    if (increment <= 0) {
      return;
    }
    const dailyMap = this.settings.providerDailyUsageBytes || (this.settings.providerDailyUsageBytes = {});
    dailyMap[effectiveProvider] = (Number(dailyMap[effectiveProvider]) || 0) + increment;
    const totalMap = this.settings.providerTotalUsageBytes || (this.settings.providerTotalUsageBytes = {});
    totalMap[effectiveProvider] = (Number(totalMap[effectiveProvider]) || 0) + increment;
    if (effectiveProvider === "debridlink" && providerAccountId) {
      const keyDaily = this.settings.debridLinkApiKeyDailyUsageBytes || (this.settings.debridLinkApiKeyDailyUsageBytes = {});
      keyDaily[providerAccountId] = (Number(keyDaily[providerAccountId]) || 0) + increment;
      const keyTotal = this.settings.debridLinkApiKeyTotalUsageBytes || (this.settings.debridLinkApiKeyTotalUsageBytes = {});
      keyTotal[providerAccountId] = (Number(keyTotal[providerAccountId]) || 0) + increment;
    }
    if ((effectiveProvider === "megadebrid-api" || effectiveProvider === "megadebrid-web") && providerAccountId) {
      const acctDaily = this.settings.megaDebridAccountDailyUsageBytes || (this.settings.megaDebridAccountDailyUsageBytes = {});
      acctDaily[providerAccountId] = (Number(acctDaily[providerAccountId]) || 0) + increment;
      const acctTotal = this.settings.megaDebridAccountTotalUsageBytes || (this.settings.megaDebridAccountTotalUsageBytes = {});
      acctTotal[providerAccountId] = (Number(acctTotal[providerAccountId]) || 0) + increment;
    }
    if (effectiveProvider === "realdebrid" && providerAccountId && this.getCachedRealDebridAccountIds().has(providerAccountId)) {
      const rdDaily = this.settings.realDebridAccountDailyUsageBytes || (this.settings.realDebridAccountDailyUsageBytes = {});
      rdDaily[providerAccountId] = (Number(rdDaily[providerAccountId]) || 0) + increment;
      const rdTotal = this.settings.realDebridAccountTotalUsageBytes || (this.settings.realDebridAccountTotalUsageBytes = {});
      rdTotal[providerAccountId] = (Number(rdTotal[providerAccountId]) || 0) + increment;
    }
    this.settingsUsageDirty = true;
  }

  private isProviderConfigured(provider: DebridProvider): boolean {
    this.ensureProviderDailyUsageFresh(nowMs());
    const effectiveProvider = resolveMegaDebridProvider(this.settings, provider) || provider;
    if ((this.settings.disabledProviders || []).includes(provider) || (this.settings.disabledProviders || []).includes(effectiveProvider)) {
      return false;
    }
    if (isProviderDailyLimitReached(this.settings, effectiveProvider)) {
      return false;
    }
    if (effectiveProvider === "realdebrid") {
      const configuredAccounts = getRealDebridAccounts(this.settings);
      return configuredAccounts.length > 0
        ? configuredAccounts.some((account) => account.enabled
          && !isRealDebridAccountDailyLimitReached(this.settings, account.id)
          && !isRealDebridAccountBlockedForStart(account.id))
        : Boolean(this.settings.realDebridUseWebLogin || this.settings.token.trim());
    }
    if (effectiveProvider === "megadebrid-api") {
      const hasMegaCreds = getAvailableMegaDebridAccounts(this.settings, "api").length > 0;
      return Boolean(hasMegaCreds && (resolveMegaDebridProvider(this.settings, "megadebrid") === "megadebrid-api" || this.settings.megaDebridApiEnabled));
    }
    if (effectiveProvider === "megadebrid-web") {
      const hasMegaCreds = getAvailableMegaDebridAccounts(this.settings, "web").length > 0;
      return Boolean(hasMegaCreds && (resolveMegaDebridProvider(this.settings, "megadebrid") === "megadebrid-web" || this.settings.megaDebridWebEnabled));
    }
    if (effectiveProvider === "bestdebrid") {
      return Boolean(this.settings.bestDebridUseWebLogin || this.settings.bestToken.trim());
    }
    if (effectiveProvider === "alldebrid") {
      return Boolean(this.settings.allDebridUseWebLogin || this.settings.allDebridToken.trim());
    }
    if (effectiveProvider === "deepbrid") {
      return Boolean(this.settings.deepbridApiKey.trim());
    }
    if (effectiveProvider === "ddownload") {
      return Boolean(this.settings.ddownloadLogin.trim() && this.settings.ddownloadPassword.trim());
    }
    if (effectiveProvider === "onefichier") {
      return Boolean(this.settings.oneFichierApiKey.trim());
    }
    if (effectiveProvider === "debridlink") {
      const configuredKeys = parseDebridLinkApiKeys(this.settings.debridLinkApiKeys);
      return configuredKeys.length > 0 && getAvailableDebridLinkApiKeys(this.settings).length > 0;
    }
    if (provider === "linksnappy") {
      return Boolean(this.settings.linkSnappyLogin.trim() && this.settings.linkSnappyPassword.trim());
    }
    return false;
  }

  public async flushNotificationsForShutdown(): Promise<void> {
    this.notificationsShuttingDown = true;
    this.flushPackageSuccessDigest();
    await this.notificationEnqueueChain;
  }

  private updateStatisticsActivity(now: number): void {
    if (this.statisticsActivityAt > 0 && this.statisticsActivityWasActive && now > this.statisticsActivityAt) {
      addStatisticsActiveIntervalInPlace(this.statisticsLedger, this.statisticsActivityAt, now);
      this.statisticsLedgerRevision += 1;
      this.statisticsDirty = true;
    }
    this.statisticsActivityAt = now;
    let anyDownloading = false;
    if (this.session.running && !this.session.paused) {
      for (const task of this.activeTasks.values()) {
        if (this.session.items[task.itemId]?.status === "downloading") {
          anyDownloading = true;
          break;
        }
      }
    }
    this.statisticsActivityWasActive = anyDownloading;
  }

  private hasUsableDownloadAccount(): boolean {
    const now = nowMs();
    const dayKey = this.getCachedUsageDayKey(now);
    const cached = this.usableAccountCache;
    if (
      cached
      && cached.version === this.settingsSnapshotVersion
      && cached.dayKey === dayKey
      && now - cached.checkedAt < 1000
    ) {
      return cached.value;
    }
    const value = DOWNLOAD_ACCOUNT_PROVIDERS.some((provider) => this.isProviderConfigured(provider));
    this.usableAccountCache = {
      version: this.settingsSnapshotVersion,
      dayKey,
      value,
      checkedAt: now
    };
    return value;
  }

  private ensureUsableDownloadAccount(): void {
    if (!this.hasUsableDownloadAccount()) {
      throw new Error("Kein aktiver Download-Account verfügbar");
    }
  }

  public onDdownloadSessionUpdated(): void {
    this.debridService.clearDdownloadSessionCache();
    for (const key of [...this.providerFailures.keys()]) {
      if (key === "ddownload" || key.startsWith("ddownload:")) {
        this.providerFailures.delete(key);
      }
    }
    for (const [itemId, cached] of [...this.cachedDirectLinkByItem.entries()]) {
      if (isDdownloadLink(cached.url)) {
        this.cachedDirectLinkByItem.delete(itemId);
      }
    }
  }

  private checkExistingDdownloadLinks(): void {
    const uncheckedIds: string[] = [];
    for (const item of Object.values(this.session.items)) {
      if (item.status !== "queued" && item.status !== "reconnect_wait" && item.status !== "completed" && item.status !== "failed") continue;
      if (!isDdownloadLink(item.url) || item.onlineStatus === "offline") continue;
      const unresolvedFileName = looksLikeOpaqueFilename(item.fileName)
        || (!filenameFromDdownloadUrlPath(item.url) && item.fileName === filenameFromUrl(item.url));
      if (item.onlineStatus === "online" && item.totalBytes !== null && item.totalBytes > 0 && !unresolvedFileName) continue;
      uncheckedIds.push(item.id);
    }
    if (uncheckedIds.length > 0) {
      void this.checkDdownloadItems(uncheckedIds).catch((err) => logger.warn(`checkDdownloadItems Fehler (startup): ${compactErrorText(err)}`));
    }
  }

  private checkExistingOneFichierLinks(): void {
    const uncheckedIds: string[] = [];
    for (const item of Object.values(this.session.items)) {
      if (item.status !== "queued" && item.status !== "reconnect_wait" && item.status !== "completed") continue;
      if (!isOneFichierLink(item.url) || item.onlineStatus === "offline") continue;
      if (item.onlineStatus === "online" && !looksLikeOpaqueFilename(item.fileName) && item.totalBytes !== null && item.totalBytes > 0) continue;
      uncheckedIds.push(item.id);
    }
    if (uncheckedIds.length > 0) {
      void this.checkOneFichierItems(uncheckedIds).catch((err) => logger.warn(`checkOneFichierItems Fehler (startup): ${compactErrorText(err)}`));
    }
  }

  private getProviderOrder(): DebridProvider[] {
    if (this.settings.providerOrder && this.settings.providerOrder.length > 0) {
      return [...this.settings.providerOrder];
    }
    return [
      this.settings.providerPrimary,
      this.settings.providerSecondary !== "none" ? this.settings.providerSecondary : null,
      this.settings.providerTertiary !== "none" ? this.settings.providerTertiary : null
    ].filter(Boolean) as DebridProvider[];
  }

  private findFallbackProviderNotInCooldown(item: DownloadItem): DebridProvider | null {
    const hosterKey = extractHosterKey(item.url);
    if (isOneFichierLink(item.url) && this.isProviderConfigured("onefichier") && this.getProviderCooldownRemaining("onefichier") === 0) {
      return "onefichier";
    }
    if (isDdownloadLink(item.url) && this.isProviderConfigured("ddownload") && this.getProviderCooldownRemaining("ddownload") === 0) {
      return "ddownload";
    }
    for (const provider of this.getProviderOrder()) {
      if (!this.isProviderConfigured(provider)) continue;
      const key = hosterKey && provider === "alldebrid" ? `${provider}:${hosterKey}` : provider;
      if (this.getProviderCooldownRemaining(key) === 0) return provider;
    }
    return null;
  }

  private getExpectedProviderForItem(item: DownloadItem): DebridProvider | null {
    if (item.provider) {
      const resolvedProvider = resolveMegaDebridProvider(this.settings, item.provider);
      if (resolvedProvider && this.isProviderConfigured(resolvedProvider)) {
        return resolvedProvider;
      }
    }

    const hosterKey = extractHosterKey(item.url);
    const routing = this.settings.hosterRouting || {};
    const routedProvider = hosterKey ? routing[hosterKey] : undefined;
    if (routedProvider && this.isProviderConfigured(routedProvider)) {
      return routedProvider;
    }

    if (isOneFichierLink(item.url) && this.isProviderConfigured("onefichier")) {
      return "onefichier";
    }
    if (isDdownloadLink(item.url) && this.isProviderConfigured("ddownload")) {
      return "ddownload";
    }

    const seen = new Set<DebridProvider>();
    for (const provider of this.getProviderOrder()) {
      if (seen.has(provider)) {
        continue;
      }
      seen.add(provider);
      if (this.isProviderConfigured(provider)) {
        return provider;
      }
    }

    return null;
  }

  private getProviderFailureKeyForItem(item: DownloadItem, providerOverride?: DebridProvider | string | null): string {
    const provider = String(providerOverride || item.provider || this.getExpectedProviderForItem(item) || "unknown").trim() || "unknown";
    const hosterKey = extractHosterKey(item.url);
    if (provider === "alldebrid" && hosterKey) {
      return `${provider}:${hosterKey}`;
    }
    return provider;
  }

  private getActiveTaskCountForFailureKey(failureKey: string, excludeItemId?: string): number {
    let count = 0;
    for (const active of this.activeTasks.values()) {
      if (excludeItemId && active.itemId === excludeItemId) {
        continue;
      }
      const activeItem = this.session.items[active.itemId];
      if (!activeItem) {
        continue;
      }
      if (this.getProviderFailureKeyForItem(activeItem) === failureKey) {
        count += 1;
      }
    }
    return count;
  }

  private getProviderActiveTaskCount(provider: DebridProvider): number {
    let count = 0;
    for (const active of this.activeTasks.values()) {
      const activeItem = this.session.items[active.itemId];
      if (!activeItem) {
        continue;
      }
      if (this.getExpectedProviderForItem(activeItem) === provider) {
        count += 1;
      }
    }
    return count;
  }

  private getPacedStartKeyForItem(item: DownloadItem): string | null {
    const provider = this.getExpectedProviderForItem(item);
    if (provider !== "alldebrid") {
      return null;
    }
    return provider;
  }

  private countFuturePacedStarts(paceKey: string, now: number, excludeItemId?: string): number {
    let count = 0;
    for (const [itemId, reservedAt] of this.pacedStartReservationByItem.entries()) {
      if (excludeItemId && itemId === excludeItemId) {
        continue;
      }
      if (reservedAt <= now) {
        continue;
      }
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      if (this.getPacedStartKeyForItem(item) !== paceKey) {
        continue;
      }
      if (item.status !== "queued" && item.status !== "reconnect_wait") {
        continue;
      }
      count += 1;
    }
    return count;
  }

  private getProviderValidatingTaskCount(provider: DebridProvider, excludeItemId?: string): number {
    let count = 0;
    for (const active of this.activeTasks.values()) {
      if (excludeItemId && active.itemId === excludeItemId) {
        continue;
      }
      const activeItem = this.session.items[active.itemId];
      if (!activeItem || activeItem.status !== "validating") {
        continue;
      }
      const expectedProvider = resolveMegaDebridProvider(this.settings, this.getExpectedProviderForItem(activeItem));
      if (expectedProvider === provider) {
        count += 1;
      }
    }
    return count;
  }

  private describeSlotOccupancy(): string {
    let converting = 0;
    let downloading = 0;
    for (const active of this.activeTasks.values()) {
      const activeItem = this.session.items[active.itemId];
      if (!activeItem) {
        continue;
      }
      if (activeItem.status === "validating") {
        converting += 1;
      } else if (activeItem.status === "downloading") {
        downloading += 1;
      }
    }
    return `conv${converting}/dl${downloading}/active${this.activeTasks.size}/max${this.settings.maxParallel}`;
  }

  private getSerializedValidatingLimit(provider: DebridProvider | null): number {
    if (provider === "megadebrid-web" || provider === "megadebrid-api") {
      const mode = provider === "megadebrid-web" ? "web" : "api";
      const usableAccounts = getAvailableMegaDebridAccounts(this.settings, mode)
        .filter((account) => !getMegaDebridAccountCooldownState(`${account.id}:${mode}`))
        .length;
      return Math.max(1, usableAccounts);
    }
    return Number.MAX_SAFE_INTEGER;
  }

  private delayPacedStartForItem(item: DownloadItem, now: number): boolean {
    const paceKey = this.getPacedStartKeyForItem(item);
    if (!paceKey) {
      return false;
    }

    const existingReadyAt = this.retryAfterByItem.get(item.id) || 0;
    const existingPacedAt = this.pacedStartReservationByItem.get(item.id) || 0;
    if (existingPacedAt > 0 && existingPacedAt <= now) {
      this.pacedStartReservationByItem.delete(item.id);
      return false;
    }
    if (existingPacedAt > now) {
      const scheduledAt = Math.max(existingReadyAt, existingPacedAt);
      this.retryAfterByItem.set(item.id, scheduledAt);
      item.status = "queued";
      item.speedBps = 0;
      item.fullStatus = `AllDebrid Start in ${Math.max(1, Math.ceil((scheduledAt - now) / 1000))}s`;
      item.updatedAt = now;
      return true;
    }

    const failureKey = this.getProviderFailureKeyForItem(item, "alldebrid");
    const startLimit = this.getAllDebridStartLimit(extractHosterKey(item.url));
    const activeProviderTasks = this.activeTasks.size;
    const activeHosterTasks = this.getActiveTaskCountForFailureKey(failureKey);
    const futureReservations = this.countFuturePacedStarts(paceKey, now, item.id);
    const remainingGlobalSlots = Math.max(0, Math.max(1, Number(this.settings.maxParallel) || 1) - activeProviderTasks - futureReservations);
    const remainingHosterSlots = Number.isFinite(startLimit)
      ? Math.max(0, startLimit - activeHosterTasks - futureReservations)
      : Number.MAX_SAFE_INTEGER;
    const availableReservationSlots = Math.min(remainingGlobalSlots, remainingHosterSlots);
    if (availableReservationSlots <= 0) {
      this.pacedStartReservationByItem.delete(item.id);
      if ((item.fullStatus || "").startsWith("AllDebrid Start in ")) {
        item.fullStatus = "Wartet";
        item.updatedAt = now;
      }
      return true;
    }

    const scheduledAt = Math.max(existingReadyAt, now + ALLDEBRID_START_STAGGER_MS);
    if (scheduledAt <= now) {
      this.pacedStartReservationByItem.delete(item.id);
      return false;
    }
    this.retryAfterByItem.set(item.id, scheduledAt);
    this.pacedStartReservationByItem.set(item.id, scheduledAt);
    item.status = "queued";
    item.speedBps = 0;
    item.fullStatus = `AllDebrid Start in ${Math.max(1, Math.ceil((scheduledAt - now) / 1000))}s`;
    item.updatedAt = now;
    return true;
  }

  private notePacedStartForItem(item: DownloadItem, now: number): void {
    const paceKey = this.getPacedStartKeyForItem(item);
    if (!paceKey) {
      return;
    }

    const reservedAt = this.pacedStartReservationByItem.get(item.id) || 0;
    if (reservedAt > 0) {
      this.pacedStartReservationByItem.delete(item.id);
    }
    if (this.countFuturePacedStarts(paceKey, now) <= 0) {
      this.providerStartReservations.delete(paceKey);
    }
  }

  private getConfiguredAllDebridStartLimit(): number {
    const configured = Math.floor(Number(this.settings.maxParallel || 1));
    if (Number.isFinite(configured) && configured > 0) {
      return configured;
    }
    return 1;
  }

  private getAllDebridStartLimit(hosterKey: string): number {
    if (hosterKey !== "rapidgator") {
      return Number.MAX_SAFE_INTEGER;
    }
    const configuredLimit = this.getConfiguredAllDebridStartLimit();
    const cached = this.allDebridHostInfoCache.get(hosterKey);
    const apiLimit = cached?.info.limitSimuDl;
    if (Number.isFinite(apiLimit) && (apiLimit as number) > 0) {
      return Math.max(1, Math.min(configuredLimit, Math.floor(apiLimit as number)));
    }
    return configuredLimit;
  }

  private shouldDelayStartForItem(item: DownloadItem): boolean {
    const provider = resolveMegaDebridProvider(this.settings, this.getExpectedProviderForItem(item));
    const serializedValidatingLimit = this.getSerializedValidatingLimit(provider);
    if (provider && Number.isFinite(serializedValidatingLimit) && serializedValidatingLimit < Number.MAX_SAFE_INTEGER) {
      const validating = this.getProviderValidatingTaskCount(provider, item.id);
      if (provider === "megadebrid-api") {
        const webInFlight = getMegaDebridInFlightCountForMode("web");
        const overlapAllowance = Math.min(serializedValidatingLimit, webInFlight);
        return validating >= serializedValidatingLimit + overlapAllowance;
      }
      return validating >= serializedValidatingLimit;
    }
    if (provider !== "alldebrid") {
      return false;
    }
    const hosterKey = extractHosterKey(item.url);
    if (hosterKey !== "rapidgator") {
      return false;
    }
    const failureKey = this.getProviderFailureKeyForItem(item, provider);
    const startLimit = this.getAllDebridStartLimit(hosterKey);
    return this.getActiveTaskCountForFailureKey(failureKey) >= startLimit;
  }

  private async getAllDebridHostInfoCached(hosterKey: string, signal?: AbortSignal, forceRefresh = false): Promise<AllDebridHostInfo | null> {
    const normalizedHost = String(hosterKey || "").trim().toLowerCase();
    if (!normalizedHost || this.settings.allDebridUseWebLogin) {
      return null;
    }
    const token = this.settings.allDebridToken.trim();
    if (!token) {
      return null;
    }

    const cached = this.allDebridHostInfoCache.get(normalizedHost);
    if (!forceRefresh && cached && nowMs() - cached.cachedAt <= ALLDEBRID_HOST_INFO_TTL_MS) {
      return cached.info;
    }

    try {
      const info = await fetchAllDebridHostInfo(token, normalizedHost, signal);
      this.allDebridHostInfoCache.set(normalizedHost, { info, cachedAt: nowMs() });
      return info;
    } catch (error) {
      const errorText = compactErrorText(error);
      logger.warn(`AllDebrid Host-Info Fehler für ${normalizedHost}: ${errorText}`);
      return cached?.info || null;
    }
  }

  private async maybeApplyAllDebridRapidgatorBackoff(item: DownloadItem, active: ActiveTask): Promise<boolean> {
    const provider = this.getExpectedProviderForItem(item);
    if (provider !== "alldebrid") {
      return false;
    }

    const hosterKey = extractHosterKey(item.url);
    if (hosterKey !== "rapidgator") {
      return false;
    }

    const failureKey = this.getProviderFailureKeyForItem(item, provider);
    const activePeers = this.getActiveTaskCountForFailureKey(failureKey, item.id);
    const info = await this.getAllDebridHostInfoCached(hosterKey, active.abortController.signal, activePeers <= 0);
    const startLimit = this.getAllDebridStartLimit(hosterKey);

    if (activePeers >= startLimit) {
      const delayMs = Math.min(45000, 5000 + activePeers * 3000);
      this.queueRetry(item, active, delayMs, `AllDebrid ${hosterKey}: Slot belegt (${activePeers}/${startLimit})`);
      return true;
    }

    if (!info) {
      return false;
    }

    if (info.state === "down") {
      const delayMs = 60000;
      this.applyProviderBusyBackoff(failureKey, delayMs);
      this.queueRetry(item, active, delayMs + 1000, `AllDebrid ${info.host}: ${info.statusLabel}`);
      return true;
    }

    if (info.limitSimuDl !== null && info.limitSimuDl <= 0) {
      const delayMs = 45000;
      this.applyProviderBusyBackoff(failureKey, delayMs);
      this.queueRetry(item, active, delayMs + 1000, `AllDebrid ${info.host}: keine freien Slots`);
      return true;
    }

    if (info.quota !== null && info.quota <= 0) {
      const delayMs = 120000;
      this.applyProviderBusyBackoff(failureKey, delayMs);
      this.queueRetry(item, active, delayMs + 1000, `AllDebrid ${info.host}: Quota aufgebraucht`);
      return true;
    }

    return false;
  }

  private resetStaleRetryState(): void {
    const now = nowMs();
    for (const [itemId, retryState] of this.retryStateByItem) {
      const item = this.session.items[itemId];
      if (!item || item.status !== "queued") {
        continue;
      }
      if (this.activeTasks.has(itemId)) {
        continue;
      }
      const retryAfter = this.retryAfterByItem.get(itemId) || 0;
      if (retryAfter > now) {
        continue;
      }
      const staleMs = now - item.updatedAt;
      if (staleMs > 600000) {
        retryState.stallRetries = 0;
        retryState.unrestrictRetries = 0;
        retryState.genericErrorRetries = 0;
        retryState.freshRetryUsed = false;
        retryState.resumeHardResetUsed = false;
        logger.info(`Soft-Reset: Retry-Counter zurückgesetzt für ${item.fileName || itemId} (${Math.floor(staleMs / 60000)} min stale)`);
      }
    }
    for (const [provider, entry] of this.providerFailures) {
      if (now - entry.lastFailAt > 900000) {
        this.providerFailures.delete(provider);
        logger.info(`Soft-Reset: Provider-Failures zurückgesetzt für ${provider}`);
      }
    }
    let allDebridPruned = 0;
    for (const [host, entry] of this.allDebridHostInfoCache) {
      if (now - entry.cachedAt > 5 * 60 * 1000) {
        this.allDebridHostInfoCache.delete(host);
        allDebridPruned += 1;
      }
    }
    const dlPruned = pruneExpiredDebridLinkRuntimeState(now);
    const mdPruned = pruneExpiredMegaDebridRuntimeState(now);
    const rdPruned = pruneExpiredRealDebridRuntimeState(now);
    if (allDebridPruned > 0 || dlPruned > 0 || mdPruned > 0 || rdPruned > 0) {
      logger.info(`Soft-Reset: pruned ${allDebridPruned} AllDebrid host entries, ${dlPruned} Debrid-Link entries, ${mdPruned} Mega-Debrid entries, ${rdPruned} Real-Debrid entries`);
    }
  }

  private async ensureScheduler(): Promise<void> {
    if (this.scheduleRunning) {
      return;
    }
    this.scheduleRunning = true;
    const myGeneration = this.schedulerGeneration;
    this.downloadDiskHoldSince = 0;
    this.downloadDiskHoldLogged = false;
    logger.info(`Scheduler gestartet (gen=${myGeneration})`);
    try {
      while (this.session.running && this.schedulerGeneration === myGeneration) {
        const now = nowMs();
        this.lastSchedulerTickAt = now;
        this.checkRealDebridDailyResetRollover(now);
        this.updateStatisticsActivity(now);
        if (now - this.lastSchedulerHeartbeatAt >= 60000) {
          this.lastSchedulerHeartbeatAt = now;
          logger.info(`Scheduler Heartbeat: active=${this.activeTasks.size}, queued=${this.countQueuedItems()}, reconnect=${this.reconnectActive()}, paused=${this.session.paused}, postProcess=${this.packagePostProcessTasks.size}`);
        }
        if (now - this.lastStaleResetAt >= 600000) {
          this.lastStaleResetAt = now;
          this.resetStaleRetryState();
        }
        if (now - this.lastDiskWaitPackageCheckAt >= 2000) {
          this.lastDiskWaitPackageCheckAt = now;
          this.retryDiskWaitingPackages(now);
          void this.refreshDownloadDiskLeases();
        }
        this.probeDownloadDiskHeadroom(now);

        if (this.session.paused) {
          await sleep(120);
          continue;
        }

        if (this.reconnectActive()) {
          const markNow = nowMs();
          if (markNow - this.lastReconnectMarkAt >= 900) {
            this.lastReconnectMarkAt = markNow;
            const changed = this.markQueuedAsReconnectWait();
            if (!changed) {
              this.emitState();
            }
          }
          await sleep(220);
          continue;
        }

        const maxParallel = Math.max(1, this.settings.maxParallel);
        let startedThisTick = 0;
        while (this.activeTasks.size < maxParallel) {
          const next = this.findNextQueuedItem();
          if (!next) {
            break;
          }
          this.startItem(next.packageId, next.itemId);
          startedThisTick += 1;
        }

        this.updateStatisticsActivity(nowMs());

        this.runGlobalStallWatchdog(now);
        this.switchSlowDownloadsFromPausedAccounts(now);

        const queuePresence = this.activeTasks.size === 0 ? this.getQueuePresence(now) : { hasImmediate: true, hasDelayed: false };
        const downloadsComplete = this.activeTasks.size === 0 && !queuePresence.hasImmediate && !queuePresence.hasDelayed;
        const postProcessComplete = this.packagePostProcessTasks.size === 0
          && !this.hasAnyDeferredPostProcessPending()
          && this.packageDiskRetryAfterByPackage.size === 0;
        if (downloadsComplete && postProcessComplete) {
          this.finishRun();
          break;
        }

        const wakeNow = nowMs();
        let schedulerSleepMs = 250;
        if (this.activeTasks.size < maxParallel && startedThisTick === 0) {
          const blockedWake = this.lastSchedulerBlockedWakeAt > wakeNow
            ? this.lastSchedulerBlockedWakeAt - wakeNow
            : 1000;
          schedulerSleepMs = Math.max(500, Math.min(2000, blockedWake));
        } else if (this.activeTasks.size < maxParallel) {
          schedulerSleepMs = 120;
        }
        await this.sleepScheduler(schedulerSleepMs);
      }
    } finally {
      this.updateStatisticsActivity(nowMs());
      this.scheduleRunning = false;
      logger.info(`Scheduler beendet (gen=${myGeneration})`);
      // Stop->Start race: a new run can begin while this loop sleeps (start()'s
      // ensureScheduler early-returns on scheduleRunning, then this loop exits on
      // the generation mismatch). Without a respawn the run sits leaderless
      // forever: running=true, but nothing schedules and finishRun never comes.
      if (this.session.running && this.schedulerGeneration !== myGeneration) {
        logger.warn(`Scheduler-Respawn: Run aktiv, alte Generation ${myGeneration} beendet (Stop->Start-Race)`);
        void this.ensureScheduler().catch((error) => logger.error(`Scheduler-Respawn fehlgeschlagen: ${compactErrorText(error)}`));
      }
    }
  }

  private reconnectActive(): boolean {
    if (this.session.reconnectUntil <= 0) {
      return false;
    }
    const now = nowMs();
    const maxWaitMs = this.settings.reconnectWaitSeconds * 2 * 1000;
    if (this.session.reconnectUntil - now > maxWaitMs) {
      this.session.reconnectUntil = now + maxWaitMs;
    }
    return this.session.reconnectUntil > now;
  }

  private runGlobalStallWatchdog(now: number): void {
    const timeoutMs = getGlobalStallWatchdogTimeoutMs();
    if (timeoutMs <= 0) {
      return;
    }

    if (!this.session.running || this.session.paused || this.reconnectActive() || now < this.downloadDiskBlockedUntil) {
      this.lastGlobalProgressBytes = this.session.totalDownloadedBytes;
      this.lastGlobalProgressAt = now;
      return;
    }

    const VALIDATING_STUCK_GRACE_MS = 15000;
    const VALIDATING_STUCK_MS = getUnrestrictTimeoutMs() + VALIDATING_STUCK_GRACE_MS;
    for (const active of this.activeTasks.values()) {
      if (active.abortController.signal.aborted) {
        continue;
      }
      const item = this.session.items[active.itemId];
      if (!item || item.status !== "validating") {
        continue;
      }
      const ageBaseAt = Math.max(Number(item.updatedAt || 0), Number(active.phaseStartedAt || 0));
      const ageMs = ageBaseAt > 0 ? Math.max(0, now - ageBaseAt) : 0;
      const deadlineAt = Number(active.phaseDeadlineAt || 0);
      const stuckExceeded = deadlineAt > 0
        ? now > Math.max(deadlineAt + VALIDATING_STUCK_GRACE_MS, ageBaseAt + VALIDATING_STUCK_MS)
        : ageMs > VALIDATING_STUCK_MS;
      if (stuckExceeded) {
        logger.warn(`Validating-Stuck erkannt: item=${item.fileName || active.itemId}, ${Math.floor(ageMs / 1000)}s ohne Fortschritt`);
        active.abortReason = "stall";
        active.abortController.abort("stall");
      }
    }

    if (this.session.totalDownloadedBytes !== this.lastGlobalProgressBytes) {
      this.lastGlobalProgressBytes = this.session.totalDownloadedBytes;
      this.lastGlobalProgressAt = now;
      return;
    }

    if (now - this.lastGlobalProgressAt < timeoutMs) {
      return;
    }

    const stalledTasks: ActiveTask[] = [];
    let youngDownloadingCount = 0;
    let diskBlockedCount = 0;
    let originBackoffCount = 0;
    for (const active of this.activeTasks.values()) {
      if (active.abortController.signal.aborted) {
        continue;
      }
      if (active.blockedOnDiskWrite) {
        diskBlockedCount += 1;
        continue;
      }
      if (active.waitingOnOriginBackoff) {
        originBackoffCount += 1;
        continue;
      }
      const item = this.session.items[active.itemId];
      if (item && item.status === "downloading") {
        const taskActivityAt = Math.max(Number(active.phaseStartedAt || 0), Number(active.lastProgressAt || 0));
        if (taskActivityAt > 0 && now - taskActivityAt < timeoutMs) {
          youngDownloadingCount += 1;
          continue;
        }
        stalledTasks.push(active);
      }
    }
    if (stalledTasks.length === 0) {
      if (youngDownloadingCount === 0 && originBackoffCount === 0) {
        this.lastGlobalProgressAt = now;
      }
      return;
    }

    logger.warn(`Globaler Download-Stall erkannt (${Math.floor((now - this.lastGlobalProgressAt) / 1000)}s ohne Fortschritt), ${stalledTasks.length} Task(s) neu starten, diskBlocked=${diskBlockedCount}, originBackoff=${originBackoffCount}`);
    this.technicalRecoveryCount += 1;
    for (const active of stalledTasks) {
      if (active.abortController.signal.aborted) {
        continue;
      }
      active.abortReason = "stall";
      active.abortController.abort("stall");
    }
    this.lastGlobalProgressAt = now;
  }

  private requestReconnect(reason: string): void {
    if (!this.settings.autoReconnect) {
      return;
    }

    if (this.session.reconnectUntil <= nowMs()) {
      this.consecutiveReconnects += 1;
    }
    const backoffMultiplier = Math.min(this.consecutiveReconnects, 5);
    const waitMs = this.settings.reconnectWaitSeconds * 1000 * backoffMultiplier;
    const maxWaitMs = this.settings.reconnectWaitSeconds * 2 * 1000;
    const cappedWaitMs = Math.min(waitMs, maxWaitMs);
    const until = nowMs() + cappedWaitMs;
    this.session.reconnectUntil = Math.max(this.session.reconnectUntil, until);
    const absoluteMax = nowMs() + maxWaitMs;
    if (this.session.reconnectUntil > absoluteMax) {
      this.session.reconnectUntil = absoluteMax;
    }
    this.session.reconnectReason = reason;
    this.lastReconnectMarkAt = 0;

    for (const active of this.activeTasks.values()) {
      active.abortReason = "reconnect";
      active.abortController.abort("reconnect");
    }

    logger.warn(`Reconnect angefordert: ${reason} (consecutive=${this.consecutiveReconnects}, wait=${Math.ceil(cappedWaitMs / 1000)}s)`);
    this.emitState();
  }

  private markQueuedAsReconnectWait(): boolean {
    let changed = false;
    const waitSeconds = Math.max(0, Math.ceil((this.session.reconnectUntil - nowMs()) / 1000));
    const waitText = `Reconnect-Wait (${waitSeconds}s)`;
    const updateItem = (itemId: string): void => {
      const item = this.session.items[itemId];
      if (!item) return;
      const pkg = this.session.packages[item.packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) return;
      if (item.status === "queued") {
        item.status = "reconnect_wait";
        item.fullStatus = waitText;
        item.updatedAt = nowMs();
        changed = true;
      }
    };
    if (this.runItemIds.size > 0) {
      for (const itemId of this.runItemIds) updateItem(itemId);
    } else {
      for (const itemId in this.session.items) updateItem(itemId);
    }
    if (changed) {
      this.emitState();
    }
    return changed;
  }

  private findNextQueuedItem(): { packageId: string; itemId: string } | null {
    const now = nowMs();
    this.lastSchedulerBlockedWakeAt = 0;
    if (now < this.downloadDiskBlockedUntil) {
      this.lastSchedulerBlockedWakeAt = this.downloadDiskBlockedUntil;
      return null;
    }

    const noteWakeAt = (at: number): void => {
      if (at > now && (this.lastSchedulerBlockedWakeAt === 0 || at < this.lastSchedulerBlockedWakeAt)) {
        this.lastSchedulerBlockedWakeAt = at;
      }
    };

    const providerOrder = this.getProviderOrder();
    const rdPoolStatus = getRealDebridPoolLimitStatus(this.settings, now);
    const hasRoutingRules = Object.keys(this.settings.hosterRouting || {}).length > 0;
    const providerConfiguredCache = new Map<DebridProvider, boolean>();
    const isProviderUsableNow = (provider: DebridProvider): boolean => {
      const cached = providerConfiguredCache.get(provider);
      if (cached !== undefined) return cached;
      const usable = this.isProviderConfigured(provider);
      providerConfiguredCache.set(provider, usable);
      return usable;
    };

    let defaultOrderedProvider: DebridProvider | null = null;
    const seenProviders = new Set<DebridProvider>();
    for (const provider of providerOrder) {
      if (seenProviders.has(provider)) continue;
      seenProviders.add(provider);
      if (isProviderUsableNow(provider)) {
        defaultOrderedProvider = provider;
        break;
      }
    }

    const providerBlockedCache = new Map<string, { blocked: boolean; retryAt: number }>();
    const isFallbackAvailable = (excludeProvider: DebridProvider | null, hosterKey: string): boolean => {
      if (!this.settings.autoProviderFallback) return false;
      for (const candidate of providerOrder) {
        if (candidate === excludeProvider) continue;
        if (!isProviderUsableNow(candidate)) continue;
        if (candidate === "realdebrid" && rdPoolStatus.blocked) continue;
        const eff = resolveMegaDebridProvider(this.settings, candidate) || candidate;
        if (isProviderDailyLimitReached(this.settings, eff, now)) continue;
        const key = candidate === "alldebrid" && hosterKey ? `${candidate}:${hosterKey}` : candidate;
        if (this.getProviderCooldownRemaining(key) === 0) {
          return true;
        }
      }
      return false;
    };

    const checkItemProviderBlocked = (item: DownloadItem): { blocked: boolean; retryAt: number } => {
      let expectedProvider: DebridProvider | null = null;
      let hosterKey = "";
      if (item.provider) {
        const resolved = resolveMegaDebridProvider(this.settings, item.provider);
        if (resolved && isProviderUsableNow(resolved)) {
          expectedProvider = resolved;
        }
      }
      if (!expectedProvider && hasRoutingRules) {
        hosterKey = extractHosterKey(item.url);
        const routed = hosterKey ? this.settings.hosterRouting?.[hosterKey] : undefined;
        if (routed && isProviderUsableNow(routed)) {
          expectedProvider = routed;
        }
      }
      if (!expectedProvider && isOneFichierLink(item.url) && isProviderUsableNow("onefichier")) {
        expectedProvider = "onefichier";
      }
      if (!expectedProvider && isDdownloadLink(item.url) && isProviderUsableNow("ddownload")) {
        expectedProvider = "ddownload";
      }
      if (!expectedProvider) {
        expectedProvider = defaultOrderedProvider;
      }
      if (!expectedProvider) {
        if (rdPoolStatus.blocked && providerOrder.includes("realdebrid")) {
          const retryAt = now + Math.max(1000, rdPoolStatus.retryMs);
          return { blocked: true, retryAt };
        }
        return { blocked: false, retryAt: 0 };
      }
      if (expectedProvider === "alldebrid" && !hosterKey) {
        hosterKey = extractHosterKey(item.url);
      }
      const cacheKey = expectedProvider === "alldebrid" && hosterKey ? `${expectedProvider}:${hosterKey}` : expectedProvider;
      const cached = providerBlockedCache.get(cacheKey);
      if (cached) return cached;

      let blockedUntil = 0;
      const cooldownRem = this.getProviderCooldownRemaining(cacheKey);
      if (cooldownRem > 0) {
        blockedUntil = Math.max(blockedUntil, now + cooldownRem);
      }
      if (expectedProvider === "realdebrid" && rdPoolStatus.blocked) {
        blockedUntil = Math.max(blockedUntil, now + Math.max(1000, rdPoolStatus.retryMs));
      }
      const eff = resolveMegaDebridProvider(this.settings, expectedProvider) || expectedProvider;
      if (isProviderDailyLimitReached(this.settings, eff, now)) {
        blockedUntil = Math.max(blockedUntil, now + msUntilNextLocalMidnight(now));
      }
      const result = blockedUntil > now && !isFallbackAvailable(expectedProvider, hosterKey)
        ? { blocked: true, retryAt: blockedUntil }
        : { blocked: false, retryAt: 0 };
      providerBlockedCache.set(cacheKey, result);
      return result;
    };

    const diskPressure = this.isDownloadDiskPressureActive(now);
    const spread = this.settings.spreadDownloadsAcrossPackages;
    const maxParallel = Math.max(1, Number(this.settings.maxParallel) || 1);
    const maxActivePackages = diskPressure || !spread
      ? 1
      : (maxParallel >= 8 ? 3 : Math.min(maxParallel, 2));
    const activePackageIds = new Set<string>();
    for (const task of this.activeTasks.values()) {
      activePackageIds.add(task.packageId);
    }

    let hasActiveStartedWork = false;
    const candidates: Array<PackageFocusCandidate<{ packageId: string; itemId: string }>> = [];

    const findEligibleItemId = (pkg: PackageEntry): string => {
      let eligibleItemId = "";
      let eligibleLocks = Number.POSITIVE_INFINITY;
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) continue;
        if (item.status !== "queued" && item.status !== "reconnect_wait") continue;
        if (this.activeTasks.has(itemId)) continue;
        const fairUseLocks = this.realDebridFairUseLocksByItem.get(itemId) || 0;
        if (fairUseLocks >= eligibleLocks) continue;
        const retryAfter = this.retryAfterByItem.get(itemId) || 0;
        if (retryAfter > now) {
          noteWakeAt(retryAfter);
          continue;
        }
        const providerBlock = checkItemProviderBlocked(item);
        if (providerBlock.blocked) {
          noteWakeAt(providerBlock.retryAt);
          continue;
        }
        if (this.delayPacedStartForItem(item, now)) continue;
        if (this.shouldDelayStartForItem(item)) continue;

        eligibleItemId = itemId;
        eligibleLocks = fairUseLocks;
        if (eligibleLocks === 0) break;
      }
      return eligibleItemId;
    };
    const setAsidePackages: Array<{ packageId: string; until: number }> = [];

    for (let orderIndex = 0; orderIndex < this.session.packageOrder.length; orderIndex += 1) {
      const packageId = this.session.packageOrder[orderIndex];
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) continue;
      if (this.runPackageIds.size > 0 && !this.runPackageIds.has(packageId)) continue;

      const progress = this.getPackageProgressInfo(pkg);
      if (!progress.hasPendingOrActive) {
        continue;
      }
      const pkgFairUseDeferUntil = this.realDebridPackageDeferUntil.get(packageId) || 0;
      if (pkgFairUseDeferUntil > now) {
        noteWakeAt(pkgFairUseDeferUntil);
        setAsidePackages.push({ packageId, until: pkgFairUseDeferUntil });
        continue;
      }
      if (pkgFairUseDeferUntil > 0) {
        this.realDebridPackageDeferUntil.delete(packageId);
      }
      if ((progress.hasProgress || progress.activeCount > 0) && progress.hasActiveWork) {
        hasActiveStartedWork = true;
      }
      if (this.isRealDebridProbeLimitReached(packageId, now)) continue;

      const priorityRank = pkg.priority === "high" ? 2 : pkg.priority === "low" ? 0 : 1;
      const eligibleItemId = findEligibleItemId(pkg);
      if (eligibleItemId) {
        candidates.push({
          packageId,
          item: { packageId, itemId: eligibleItemId },
          priorityRank,
          hasProgress: progress.hasProgress,
          completionRatio: progress.completionRatio,
          activeCount: progress.activeCount,
          orderIndex
        });
      }
    }

    if (candidates.length === 0 && !diskPressure && ![...this.activeTasks.values()].some((task) => this.session.items[task.itemId]?.status === "validating")) {
      setAsidePackages.sort((a, b) => a.until - b.until);
      for (const { packageId } of setAsidePackages) {
        const itemId = findEligibleItemId(this.session.packages[packageId]);
        if (!itemId) continue;
        this.retryAfterByItem.delete(itemId);
        return { packageId, itemId };
      }
    }

    const postProcessBackpressure = this.isPostProcessBackpressureActive();
    let chosenCandidate: PackageFocusCandidate<{ packageId: string; itemId: string }> | null = null;
    if (postProcessBackpressure) {
      const startedCandidates = candidates.filter((candidate) => candidate.hasProgress || candidate.activeCount > 0);
      if (startedCandidates.length > 0) {
        chosenCandidate = chooseFocusedPackageCandidate(startedCandidates, {
          spread: false,
          maxActivePackages: 1,
          activePackageIds
        });
      } else if (diskPressure) {
        noteWakeAt(now + 2000);
        return null;
      } else {
        chosenCandidate = chooseFocusedPackageCandidate(candidates, {
          spread: false,
          maxActivePackages: 1,
          activePackageIds
        });
      }
    } else if (diskPressure) {
      const startedCandidates = candidates.filter((candidate) => candidate.hasProgress || candidate.activeCount > 0);
      if (startedCandidates.length > 0) {
        chosenCandidate = chooseFocusedPackageCandidate(startedCandidates, {
          spread: false,
          maxActivePackages: 1,
          activePackageIds
        });
      } else if (!hasActiveStartedWork) {
        chosenCandidate = chooseFocusedPackageCandidate(candidates, {
          spread: false,
          maxActivePackages: 1,
          activePackageIds
        });
      }
    } else {
      chosenCandidate = chooseFocusedPackageCandidate(candidates, {
        spread,
        maxActivePackages,
        activePackageIds
      });
    }

    const chosen = chosenCandidate?.item || null;
    if (chosen) {
      const retryAfter = this.retryAfterByItem.get(chosen.itemId) || 0;
      if (retryAfter > 0) this.retryAfterByItem.delete(chosen.itemId);
    }
    return chosen;
  }

  private getQueuePresence(now = nowMs()): { hasImmediate: boolean; hasDelayed: boolean } {
    let hasImmediate = false;
    let hasDelayed = false;
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) continue;
      if (this.runPackageIds.size > 0 && !this.runPackageIds.has(packageId)) continue;
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) continue;
        if (item.status !== "queued" && item.status !== "reconnect_wait") continue;
        const retryAfter = this.retryAfterByItem.get(itemId) || 0;
        if (retryAfter > now) {
          hasDelayed = true;
        } else {
          hasImmediate = true;
        }
        if (hasImmediate && hasDelayed) return { hasImmediate, hasDelayed };
      }
    }
    return { hasImmediate, hasDelayed };
  }

  private hasQueuedItems(): boolean {
    return this.getQueuePresence().hasImmediate;
  }

  private hasDelayedQueuedItems(): boolean {
    return this.getQueuePresence().hasDelayed;
  }

  private countQueuedItems(): number {
    let count = 0;
    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      if (this.runPackageIds.size > 0 && !this.runPackageIds.has(packageId)) {
        continue;
      }
      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item) {
          continue;
        }
        if (item.status === "queued" || item.status === "reconnect_wait") {
          count += 1;
        }
      }
    }
    return count;
  }

  private queueRetry(item: DownloadItem, active: ActiveTask, delayMs: number, statusText: string): void {
    const waitMs = Math.max(0, Math.floor(delayMs));
    item.status = "queued";
    item.speedBps = 0;
    item.fullStatus = statusText;
    item.updatedAt = nowMs();
    item.attempts = 0;
    active.abortController = new AbortController();
    active.abortReason = "none";
    this.retryStateByItem.set(item.id, {
      freshRetryUsed: Boolean(active.freshRetryUsed),
      resumeHardResetUsed: Boolean(active.resumeHardResetUsed),
      stallRetries: Number(active.stallRetries || 0),
      genericErrorRetries: Number(active.genericErrorRetries || 0),
      unrestrictRetries: Number(active.unrestrictRetries || 0)
    });
    this.logPackageForItem(item, "WARN", "Retry eingeplant", {
      delayMs: waitMs,
      statusText,
      stallRetries: Number(active.stallRetries || 0),
      unrestrictRetries: Number(active.unrestrictRetries || 0),
      genericRetries: Number(active.genericErrorRetries || 0),
      freshRetryUsed: Boolean(active.freshRetryUsed),
      resumeHardResetUsed: Boolean(active.resumeHardResetUsed)
    });
    this.retryAfterByItem.set(item.id, nowMs() + waitMs);
    this.markItemDirty(item.id, item.packageId);
    const pkg = this.session.packages[item.packageId];
    if (pkg) this.refreshPackageStatus(pkg);
  }

  private async scheduleHttp416Retry(
    item: DownloadItem,
    active: ActiveTask,
    retryDisplayLimit: string,
    errorText: string,
    claimedTargetPath: string
  ): Promise<void> {
    active.genericErrorRetries = Number(active.genericErrorRetries || 0) + 1;
    item.retries += 1;
    if (claimedTargetPath) {
      await fs.promises.rm(claimedTargetPath, { force: true }).catch(() => {});
    }
    this.releaseTargetPath(item.id);
    this.dropItemContribution(item.id);
    item.lastError = errorText;
    item.downloadedBytes = 0;
    item.totalBytes = null;
    item.progressPercent = 0;
    item.speedBps = 0;
    const delayMs = retryDelayWithJitter(active.genericErrorRetries, 200);
    logger.warn(
      `HTTP 416 erkannt: item=${item.fileName || item.id}, ` +
      `retry=${active.genericErrorRetries}/${retryDisplayLimit}, error=${errorText}, provider=${item.provider || "?"}`
    );
    this.queueRetry(item, active, delayMs, `HTTP 416 erkannt, Retry ${active.genericErrorRetries}/${retryDisplayLimit}`);
  }

  private async escalateHttp416OrFail(item: DownloadItem, active: ActiveTask, claimedTargetPath: string, errorText: string): Promise<void> {
    const freshRestarts = this.http416FreshRestartByItem.get(item.id) || 0;
    if (freshRestarts < MAX_HTTP416_FRESH_RESTARTS) {
      this.http416FreshRestartByItem.set(item.id, freshRestarts + 1);
      const resetTargetPath = claimedTargetPath || String(item.targetPath || "").trim();
      if (resetTargetPath) {
        await fs.promises.rm(resetTargetPath, { force: true }).catch(() => {});
      }
      this.releaseTargetPath(item.id);
      this.dropItemContribution(item.id);
      item.retries += 1;
      item.downloadedBytes = 0;
      item.totalBytes = null;
      item.progressPercent = 0;
      item.speedBps = 0;
      item.lastError = "";
      active.genericErrorRetries = 0;
      active.freshRetryUsed = false;
      active.resumeHardResetUsed = false;
      logger.warn(
        `HTTP 416 Budget erschöpft: item=${item.fileName || item.id}, ` +
        `kompletter Neu-Download ${freshRestarts + 1}/${MAX_HTTP416_FRESH_RESTARTS} (Partial verworfen, kein Resume), provider=${item.provider || "?"}`
      );
      this.queueRetry(item, active, getHttp416FreshRestartDelayMs(), `Range-Konflikt (HTTP 416): Neu-Download ${freshRestarts + 1}/${MAX_HTTP416_FRESH_RESTARTS}`);
      this.persistSoon();
      this.emitState();
      return;
    }
    this.http416FreshRestartByItem.delete(item.id);
    item.status = "failed";
    this.recordRunOutcome(item.id, "failed");
    item.lastError = errorText;
    item.fullStatus = `Fehler: ${item.lastError}`;
    item.speedBps = 0;
    item.updatedAt = nowMs();
    const failPkg = this.session.packages[item.packageId];
    if (failPkg) {
      this.refreshPackageStatus(failPkg);
    }
    this.persistSoon();
    this.emitState();
    this.retryStateByItem.delete(item.id);
  }

  private startItem(packageId: string, itemId: string): void {
    const item = this.session.items[itemId];
    const pkg = this.session.packages[packageId];
    if (!item || !pkg || pkg.cancelled || !pkg.enabled) {
      return;
    }
    if (item.status !== "queued" && item.status !== "reconnect_wait") {
      return;
    }
    if (this.activeTasks.has(itemId)) {
      return;
    }
    const maxParallel = Math.max(1, Number(this.settings.maxParallel) || 1);
    if (this.activeTasks.size >= maxParallel) {
      logger.warn(`startItem übersprungen (Parallel-Limit): active=${this.activeTasks.size}, max=${maxParallel}, item=${item.fileName || item.id}`);
      return;
    }

    this.retryAfterByItem.delete(itemId);

    this.notePackageDownloadStarted(pkg);
    item.status = "validating";
    item.fullStatus = "Link wird umgewandelt";
    item.speedBps = 0;
    if (item.downloadedBytes === 0) {
      item.progressPercent = 0;
    }
    item.updatedAt = nowMs();
    pkg.status = "downloading";
    pkg.updatedAt = nowMs();
    this.logPackageForItem(item, "INFO", "Download-Slot gestartet", {
      packageId,
      maxParallel: Math.max(1, Number(this.settings.maxParallel) || 1)
    });

    const active: ActiveTask = {
      itemId,
      packageId,
      abortController: new AbortController(),
      abortReason: "none",
      resumable: true,
      nonResumableCounted: false,
      blockedOnDiskWrite: false,
      blockedOnDiskSince: 0,
      blockedOnThrottleUntil: 0,
      phase: "validating",
      phaseStartedAt: item.updatedAt,
      phaseDeadlineAt: item.updatedAt + getUnrestrictTimeoutMs() + 15_000
    };
    this.activeTasks.set(itemId, active);
    this.notePacedStartForItem(item, nowMs());
    this.markItemDirty(itemId, packageId);
    this.emitState();

    void this.processItem(active).catch((err) => {
      logger.warn(`processItem unbehandelt (${itemId}): ${compactErrorText(err)}`);
    }).finally(() => {
      this.diskLeasesByOwner.get(itemId)?.release();
      this.diskLeasesByOwner.delete(itemId);
      if (!this.retryAfterByItem.has(item.id)) {
        this.releaseTargetPath(item.id);
      }
      if (active.nonResumableCounted) {
        this.nonResumableActive = Math.max(0, this.nonResumableActive - 1);
      }
      this.activeTasks.delete(itemId);
      this.markItemDirty(itemId, packageId);
      this.notifyScheduler();
      this.tryFinalizePackageResult(packageId);
      this.applyPackageDoneCleanup(packageId);
      this.persistSoon();
      this.emitState();
    });
  }

  private async processItem(active: ActiveTask): Promise<void> {
    const item = this.session.items[active.itemId];
    const pkg = this.session.packages[active.packageId];
    if (!item || !pkg) {
      return;
    }

    const retryState = this.retryStateByItem.get(item.id) || {
      freshRetryUsed: false,
      resumeHardResetUsed: false,
      stallRetries: 0,
      genericErrorRetries: 0,
      unrestrictRetries: 0
    };
    this.retryStateByItem.set(item.id, retryState);
    active.freshRetryUsed = retryState.freshRetryUsed;
    active.resumeHardResetUsed = retryState.resumeHardResetUsed;
    active.stallRetries = retryState.stallRetries;
    active.genericErrorRetries = retryState.genericErrorRetries;
    active.unrestrictRetries = retryState.unrestrictRetries;
    const configuredRetryLimit = normalizeRetryLimit(this.settings.retryLimit);
    const retryDisplayLimit = retryLimitLabel(configuredRetryLimit);
    const maxItemRetries = retryLimitToMaxRetries(configuredRetryLimit);
    const maxItemAttempts = configuredRetryLimit <= 0 ? Number.MAX_SAFE_INTEGER : maxItemRetries + 1;
    const maxGenericErrorRetries = maxItemRetries;
    const maxUnrestrictRetries = maxItemRetries;
    const maxStallRetries = maxItemRetries;
    const maxHttp416Retries = configuredRetryLimit <= 0 ? 3 : Math.max(1, Math.min(maxItemRetries, 3));
    let transferStartedAt = 0;
    while (true) {
      try {
        const preflightReason = `${item.fullStatus || ""} ${item.lastError || ""}`.trim();
        if (shouldPreflightFinalizeItemFromDisk(item)
          && await this.tryFinalizeItemFromDiskAsync(pkg, item, "Process-Preflight", preflightReason)) {
          this.retryStateByItem.delete(item.id);
          return;
        }
        this.logPackageForItem(item, "INFO", "Link-Umwandlung gestartet", {
          url: item.url,
          retryLimit: retryDisplayLimit
        });
        while (this.session.paused && this.session.running && !active.abortController.signal.aborted) {
          item.status = "paused";
          item.fullStatus = "Pausiert";
          item.speedBps = 0;
          this.emitState();
          await sleep(120);
        }
        if (active.abortController.signal.aborted) {
          throw new Error(`aborted:${active.abortReason}`);
        }
        const cooldownProvider = this.getProviderFailureKeyForItem(item);
        const cooldownMs = this.getProviderCooldownRemaining(cooldownProvider);
        let preferredLeadProvider: DebridProvider | null = null;
        if (cooldownMs > 0) {
          if (this.settings.autoProviderFallback) {
            const fallback = this.findFallbackProviderNotInCooldown(item);
            if (fallback) {
              logger.info(`Provider-Cooldown: ${cooldownProvider} noch ${Math.ceil(cooldownMs / 1000)}s, wechsle zu ${fallback} für ${item.fileName || item.url}`);
              this.logPackageForItem(item, "WARN", "Provider-Cooldown erkannt, Fallback gewählt", {
                provider: cooldownProvider,
                remainingMs: cooldownMs,
                fallback
              });
              item.provider = null;
              preferredLeadProvider = fallback;
            } else {
              this.logPackageForItem(item, "WARN", "Provider-Cooldown blockiert Unrestrict", {
                provider: cooldownProvider,
                remainingMs: cooldownMs
              });
              const delayMs = Math.min(cooldownMs + 1000, 2 * 60 * 60 * 1000);
              this.queueRetry(item, active, delayMs, `Provider-Cooldown (${Math.ceil(delayMs / 1000)}s)`);
              this.persistSoon();
              this.emitState();
              return;
            }
          } else {
            this.logPackageForItem(item, "WARN", "Provider-Cooldown blockiert Unrestrict", {
              provider: cooldownProvider,
              remainingMs: cooldownMs
            });
            const delayMs = Math.min(cooldownMs + 1000, 2 * 60 * 60 * 1000);
            this.queueRetry(item, active, delayMs, `Provider-Cooldown (${Math.ceil(delayMs / 1000)}s)`);
            this.persistSoon();
            this.emitState();
            return;
          }
        }
        if (await this.maybeApplyAllDebridRapidgatorBackoff(item, active)) {
          this.persistSoon();
          this.emitState();
          return;
        }
        const targetDirForHeadroom = pkg.outputDir || this.settings.outputDir;
        const effectivePreHeadroomBytes = await this.getEffectiveDownloadDiskHeadroomBytesAsync(targetDirForHeadroom);
        if (effectivePreHeadroomBytes > 0) {
          try {
            const precheckBytes = this.estimateDownloadReservationBytes(pkg, item);
            const preLease = await this.diskReservations.reserve({
              phase: "download",
              ownerId: item.id,
              targetPath: targetDirForHeadroom,
              requiredBytes: precheckBytes,
              alreadyPresentBytes: 0,
              headroomBytes: effectivePreHeadroomBytes
            });
            this.diskLeasesByOwner.get(item.id)?.release();
            this.diskLeasesByOwner.set(item.id, preLease);
            this.noteDownloadDiskAdmitted();
          } catch (error) {
            if (error instanceof DiskCapacityError) {
              this.registerDownloadDiskCapacityBlock(error, item, pkg, active);
              this.persistSoon();
              this.emitState();
              return;
            }
            throw error;
          }
        }
        const reusedCached = this.getReusableCachedDirectLink(item);
        let unrestricted: Awaited<ReturnType<DebridService["unrestrictLink"]>>;
        let usedCachedDirectLink = false;
        if (reusedCached) {
          unrestricted = reusedCached.unrestricted;
          usedCachedDirectLink = true;
          this.logPackageForItem(item, "INFO", "Direktlink aus Cache wiederverwendet", {
            provider: unrestricted.provider,
            accountId: unrestricted.sourceAccountId || "",
            accountLabel: unrestricted.sourceAccountLabel || "",
            reuseCount: reusedCached.reuseCount,
            directUrl: unrestricted.directUrl
          });
        } else {
          const unrestrictTimeoutMs = resolveUnrestrictTimeoutBudgetMs(
            getUnrestrictTimeoutMs(),
            preferredLeadProvider,
            this.settings,
            item.url
          );
          active.phase = "validating";
          active.phaseStartedAt = nowMs();
          active.phaseDeadlineAt = active.phaseStartedAt + unrestrictTimeoutMs;
          const unrestrictTimeoutSignal = AbortSignal.timeout(unrestrictTimeoutMs);
          const unrestrictedSignal = AbortSignal.any([active.abortController.signal, unrestrictTimeoutSignal]);
          try {
            unrestricted = await runWithConversionTrace(
              {
                itemId: item.id,
                itemName: item.fileName || item.id,
                link: item.url,
                providerOrder: (this.settings.providerOrder || []).join(",") || String(this.getExpectedProviderForItem(item) || "?")
              },
              async () => {
                traceConversionNote("slots", this.describeSlotOccupancy());
                traceConversionNote("retry", Number(active.unrestrictRetries || 0));
                try {
                  return await this.debridService.unrestrictLink(item.url, unrestrictedSignal, undefined, preferredLeadProvider);
                } catch (innerError) {
                  if (!active.abortController.signal.aborted && unrestrictTimeoutSignal.aborted) {
                    traceConversionPhase({
                      phase: "caller-timeout",
                      outcome: "timeout",
                      detail: `Caller-Budget ${Math.ceil(unrestrictTimeoutMs / 1000)}s erschoepft (siehe letzte Phase fuer in-flight Provider/Account)`
                    });
                  }
                  throw innerError;
                }
              }
            );
          } catch (unrestrictError) {
            if (!active.abortController.signal.aborted && unrestrictTimeoutSignal.aborted) {
              this.recordProviderFailure(cooldownProvider);
              throw new Error(`Unrestrict Timeout nach ${Math.ceil(unrestrictTimeoutMs / 1000)}s`);
            }
            const errText = compactErrorText(unrestrictError);
            const offlineConfirmation = await this.confirmSourceOfflineAfterFailure(item, errText, active.abortController.signal);
            if (offlineConfirmation) {
              throw new Error(`source_link_offline:${offlineConfirmation}:${errText}`);
            }
            if (this.countsAsProviderFailure(errText) && !isHosterUnavailableError(errText) && !parseRealDebridFileCooldownRetry(errText)) {
              this.recordProviderFailure(cooldownProvider);
              const backoffKind = classifyProviderUnrestrictBackoff(errText);
              if (backoffKind) {
                const busyCooldownMs = backoffKind === "temporary"
                  ? Math.min(180000, 20000 + Number(active.unrestrictRetries || 0) * 10000)
                  : Math.min(60000, 12000 + Number(active.unrestrictRetries || 0) * 3000);
                this.applyProviderBusyBackoff(cooldownProvider, busyCooldownMs);
              }
            }
            throw unrestrictError;
          }
          if (unrestricted.directUrl) {
            this.cachedDirectLinkByItem.set(item.id, {
              unrestricted,
              cachedAt: nowMs(),
              url: item.url,
              reuseCount: 0
            });
          }
        }
        if (active.abortController.signal.aborted) {
          throw new Error(`aborted:${active.abortReason}`);
        }
        const prepareStartedAt = nowMs();
        item.updatedAt = prepareStartedAt;
        active.phaseStartedAt = prepareStartedAt;
        active.phaseDeadlineAt = Math.max(active.phaseDeadlineAt || 0, prepareStartedAt + getUnrestrictTimeoutMs());
        if (unrestricted.provider) {
          this.recordProviderSuccess(this.getProviderFailureKeyForItem(item, unrestricted.provider));
        }
        if (unrestricted.provider === "realdebrid") {
          this.clearRealDebridPackageLock(item.packageId);
          this.realDebridRecoveryAttemptsByItem.delete(item.id);
          this.realDebridFairUseLocksByItem.delete(item.id);
          this.sourcePageMissingByItem.delete(item.id);
          if (unrestricted.unlockedFromFairUse) {
            this.clearRealDebridPackageLocks();
            this.realDebridRecoveryAttemptsByItem.clear();
            this.hadRealDebridFairUseOrCooldown = false;
            this.releaseRealDebridCooldownParks("Real-Debrid Fair-Use-Aufhebung");
          } else {
            this.releaseStartedPackageRealDebridParks(prepareStartedAt);
          }
        }
        item.provider = unrestricted.provider;
        item.providerLabel = unrestricted.providerLabel;
        item.providerAccountId = unrestricted.sourceAccountId;
        item.providerAccountLabel = unrestricted.sourceAccountLabel;
        if (!usedCachedDirectLink) {
          item.retries += unrestricted.retriesUsed;
        }
        const fileNameCandidates = [
          unrestricted.fileName || "",
          unrestricted.directUrl ? filenameFromUrl(unrestricted.directUrl) : ""
        ];
        for (const candidate of fileNameCandidates) {
          if (shouldReplaceItemFileName(item.fileName || "", candidate, item.url)) {
            item.fileName = sanitizeFilename(candidate);
            break;
          }
        }
        if (!item.fileName) {
          item.fileName = sanitizeFilename(filenameFromUrl(item.url));
        }
        let directHost = "";
        try {
          directHost = new URL(unrestricted.directUrl).host;
        } catch {
          directHost = "";
        }
        try {
          await fs.promises.mkdir(pkg.outputDir, { recursive: true });
        } catch (mkdirError) {
          throw new Error(`Zielordner kann nicht erstellt werden: ${compactErrorText(mkdirError)}`);
        }
        const existingTargetPath = String(item.targetPath || "").trim();
        const canReuseExistingTarget = existingTargetPath
          && isPathInsideDir(existingTargetPath, pkg.outputDir)
          && (item.downloadedBytes > 0 || await fs.promises.access(existingTargetPath).then(() => true, () => false));
        const preferredTargetPath = canReuseExistingTarget
          ? existingTargetPath
          : path.join(pkg.outputDir, item.fileName);
        item.targetPath = await this.claimTargetPathAsync(item.id, preferredTargetPath, Boolean(canReuseExistingTarget));
        item.totalBytes = mergeKnownTotalBytes(item.totalBytes, unrestricted.fileSize);
        if (active.abortController.signal.aborted) {
          this.diskLeasesByOwner.get(item.id)?.release();
          this.diskLeasesByOwner.delete(item.id);
          this.releaseTargetPath(item.id);
          throw new Error(`aborted:${active.abortReason}`);
        }
        try {
          this.diskLeasesByOwner.get(item.id)?.release();
          this.diskLeasesByOwner.delete(item.id);
          const effectiveHeadroomBytes = await this.getEffectiveDownloadDiskHeadroomBytesAsync(item.targetPath || pkg.outputDir || this.settings.outputDir);
          const hasKnownTotal = item.totalBytes != null && item.totalBytes > 0;
          const reserveRequiredBytes = hasKnownTotal
            ? item.totalBytes
            : (effectiveHeadroomBytes > 0 ? this.estimateDownloadReservationBytes(pkg, item) : item.totalBytes);
          const reservePresentBytes = hasKnownTotal ? item.downloadedBytes : 0;
          const diskLease = await this.diskReservations.reserve({
            phase: "download",
            ownerId: item.id,
            targetPath: item.targetPath,
            requiredBytes: reserveRequiredBytes,
            alreadyPresentBytes: reservePresentBytes,
            headroomBytes: effectiveHeadroomBytes
          });
          this.diskLeasesByOwner.get(item.id)?.release();
          this.diskLeasesByOwner.set(item.id, diskLease);
          this.noteDownloadDiskAdmitted();
        } catch (error) {
          if (error instanceof DiskCapacityError) {
            this.releaseTargetPath(item.id);
            this.registerDownloadDiskCapacityBlock(error, item, pkg, active);
            this.persistSoon();
            this.emitState();
            return;
          }
          throw error;
        }
        if (active.abortController.signal.aborted) {
          this.diskLeasesByOwner.get(item.id)?.release();
          this.diskLeasesByOwner.delete(item.id);
          this.releaseTargetPath(item.id);
          throw new Error(`aborted:${active.abortReason}`);
        }
        const downloadStartedAt = nowMs();
        item.status = "downloading";
        active.phase = "downloading";
        active.phaseStartedAt = downloadStartedAt;
        active.lastProgressAt = downloadStartedAt;
        active.phaseDeadlineAt = 0;
        const pLabel = unrestricted.providerLabel;
        item.fullStatus = "Starte...";
        item.updatedAt = nowMs();
        this.emitState();
        logger.info(`Download Start: ${item.fileName} (${humanSize(unrestricted.fileSize || 0)}) via ${pLabel}, pkg=${pkg.name}`);
        this.logPackageForItem(item, "INFO", "Link umgewandelt", {
          provider: unrestricted.provider || "direct",
          providerLabel: unrestricted.providerLabel || "",
          accountId: unrestricted.sourceAccountId || "",
          accountLabel: unrestricted.sourceAccountLabel || "",
          sizeBytes: unrestricted.fileSize,
          targetPath: item.targetPath,
          directHost,
          directUrl: unrestricted.directUrl,
          resumableHint: unrestricted.retriesUsed >= 0
        });

        const maxAttempts = maxItemAttempts;
        let done = false;
        while (!done && item.attempts < maxAttempts) {
          item.attempts += 1;
          this.logPackageForItem(item, "INFO", "Download-Versuch startet", {
            attempt: item.attempts,
            maxAttempts: maxAttempts === Number.MAX_SAFE_INTEGER ? "infinite" : maxAttempts,
            provider: unrestricted.provider,
            targetPath: item.targetPath,
            existingBytes: item.downloadedBytes,
            totalBytes: item.totalBytes
          });
          if (item.status !== "downloading") {
            item.status = "downloading";
            item.fullStatus = "Download läuft";
            item.updatedAt = nowMs();
            this.emitState();
          }
          transferStartedAt = nowMs();
          const result = await this.downloadToFile(active, unrestricted.directUrl, item.targetPath, item.totalBytes, unrestricted.skipTlsVerify, pLabel, Boolean(unrestricted.bypassProxySegments));
          active.resumable = result.resumable;
          if (!active.resumable && !active.nonResumableCounted) {
            active.nonResumableCounted = true;
            this.nonResumableActive += 1;
          }

          if (active.abortController.signal.aborted) {
            throw new Error(`aborted:${active.abortReason}`);
          }

          if (this.settings.enableIntegrityCheck) {
            item.status = "integrity_check";
            item.fullStatus = "CRC-Check läuft";
            item.updatedAt = nowMs();
            this.emitState();

            const integrityStartedAt = nowMs();
            const integrityBytes = Math.max(0, Number(item.downloadedBytes || item.totalBytes || 0));
            const integrityBudgetMs = Math.max(
              120_000,
              Math.min(30 * 60 * 1000, 60_000 + Math.ceil(integrityBytes / (25 * 1024 * 1024)) * 1000)
            );
            active.phase = "integrity_check";
            active.phaseStartedAt = integrityStartedAt;
            active.phaseDeadlineAt = integrityStartedAt + integrityBudgetMs;
            const validation = await validateFileAgainstManifest(item.targetPath, pkg.outputDir);
            if (active.abortController.signal.aborted) {
              throw new Error(`aborted:${active.abortReason}`);
            }
            const integrityElapsedMs = nowMs() - integrityStartedAt;
            if (!validation.ok) {
              item.lastError = validation.message;
              item.fullStatus = `${validation.message}, Neuversuch`;
              this.logPackageForItem(item, "WARN", "Integritätsprüfung fehlgeschlagen", {
                result: validation.message,
                elapsedMs: integrityElapsedMs,
                willRetry: item.attempts < maxAttempts
              });
              await fs.promises.rm(item.targetPath, { force: true }).catch((rmErr) => {
                logger.debug(`Integrity-Cleanup rm fehlgeschlagen (${item.fileName}): ${String(rmErr)}`);
              });
              if (item.attempts < maxAttempts) {
                item.status = "integrity_check";
                item.progressPercent = 0;
                item.downloadedBytes = 0;
                item.totalBytes = mergeKnownTotalBytes(item.totalBytes, unrestricted.fileSize);
                this.emitState();
                await sleep(300);
                active.phase = "downloading";
                active.phaseStartedAt = nowMs();
                active.phaseDeadlineAt = 0;
                continue;
              }
              throw new Error(`Integritätsprüfung fehlgeschlagen (${validation.message})`);
            }
            if (validation.checked) {
              this.logPackageForItem(item, "INFO", "Integritätsprüfung bestanden", {
                result: validation.message,
                elapsedMs: integrityElapsedMs
              });
            } else {
              this.logPackageForItem(item, "INFO", "Integritätsprüfung nicht ausgeführt", {
                reason: validation.message,
                elapsedMs: integrityElapsedMs
              });
            }
          }

          if (active.abortController.signal.aborted) {
            throw new Error(`aborted:${active.abortReason}`);
          }

          const finalTargetPath = String(item.targetPath || "").trim();
          let fileSizeOnDisk = item.downloadedBytes;
          if (finalTargetPath) {
            try {
              const stat = await fs.promises.stat(finalTargetPath);
              fileSizeOnDisk = stat.size;
            } catch {
            }
          }
          const tooSmall = shouldRejectSuspiciousSmallDownload(
            finalTargetPath,
            item.fileName,
            fileSizeOnDisk,
            item.totalBytes
          );
          if (tooSmall) {
            await fs.promises.rm(finalTargetPath, { force: true }).catch(() => {});
            this.releaseTargetPath(item.id);
            item.downloadedBytes = 0;
            item.progressPercent = 0;
            item.totalBytes = (item.totalBytes || 0) > 0 ? item.totalBytes : null;
            item.speedBps = 0;
            item.updatedAt = nowMs();
            throw new Error(`Datei zu klein (${humanSize(fileSizeOnDisk)}, erwartet ${item.totalBytes ? humanSize(item.totalBytes) : ">= 100 KB"})`);
          }

          done = true;
        }

        if (active.abortController.signal.aborted) {
          throw new Error(`aborted:${active.abortReason}`);
        }

        if (isOneFichierLink(item.url) || isDdownloadLink(item.url)) {
          await this.finalizeResolvedMetadataTargetPathAsync(item);
        }

        const completedAt = nowMs();
        item.status = "completed";
        if (isOneFichierLink(item.url) || isDdownloadLink(item.url)) item.onlineStatus = "online";
        item.fullStatus = this.settings.autoExtract
          ? "Entpacken - Ausstehend"
          : `Fertig (${humanSize(item.downloadedBytes)})`;
        item.progressPercent = 100;
        item.speedBps = 0;
        item.updatedAt = completedAt;
        this.notePackageDownloadCompleted(pkg, completedAt);
        pkg.updatedAt = completedAt;
        this.diskLeasesByOwner.get(item.id)?.release();
        this.diskLeasesByOwner.delete(item.id);
        this.recordRunOutcome(item.id, "completed");
        this.representationRelinksByItem.delete(item.id);
        this.markItemDirty(item.id, pkg.id);
        this.evaluateRemainingNotification();
        if (item.provider === "realdebrid" && item.providerAccountId) {
          noteRealDebridDownloadSuccess(item.providerAccountId, item.url, transferStartedAt);
        }
        logger.info(`Download fertig: ${item.fileName} (${humanSize(item.downloadedBytes)}), pkg=${pkg.name}`);
        this.logPackageForItem(item, "INFO", "Download abgeschlossen", {
          downloadedBytes: item.downloadedBytes,
          totalBytes: item.totalBytes,
          autoExtract: this.settings.autoExtract
        });

        if (this.session.running && !active.abortController.signal.aborted) {
          void this.runPackagePostProcessing(pkg.id).catch((err) => {
            logger.warn(`runPackagePostProcessing Fehler (processItem): ${compactErrorText(err)}`);
          }).finally(() => {
            this.applyCompletedCleanupPolicy(pkg.id, item.id);
            this.persistSoon();
            this.emitState();
          });
        }
        this.persistSoon();
        this.emitState();
        this.retryStateByItem.delete(item.id);
        this.cachedDirectLinkByItem.delete(item.id);
        return;
      } catch (error) {
        if (this.session.items[item.id] !== item) {
          if (active.abortReason === "cancel") {
            const orphanClaimedPath = this.claimedTargetPathByItem.get(item.id) || item.targetPath || "";
            if (orphanClaimedPath) {
              await fs.promises.rm(orphanClaimedPath, { force: true }).catch(() => {});
            }
          }
          return;
        }
        const reason = active.abortReason;
        const claimedTargetPath = this.claimedTargetPathByItem.get(item.id) || "";
        if (reason === "cancel") {
          this.logPackageForItem(item, "WARN", "Download abgebrochen durch Entfernen", {
            reason
          });
          item.status = "cancelled";
          item.fullStatus = "Entfernt";
          this.recordRunOutcome(item.id, "cancelled");
          if (claimedTargetPath) {
            await fs.promises.rm(claimedTargetPath, { force: true }).catch(() => {});
          }
          item.downloadedBytes = 0;
          item.progressPercent = 0;
          item.totalBytes = null;
          this.dropItemContribution(item.id);
          this.retryStateByItem.delete(item.id);
          this.cachedDirectLinkByItem.delete(item.id);
        } else if (reason === "stop") {
          this.logPackageForItem(item, "WARN", "Download gestoppt", {
            reason
          });
          if (!this.session.running) {
            item.status = "cancelled";
            item.fullStatus = "Gestoppt";
            this.recordRunOutcome(item.id, "cancelled");
          }
          if (!active.resumable && claimedTargetPath && !(await fs.promises.access(claimedTargetPath).then(() => true, () => false))) {
            item.downloadedBytes = 0;
            item.progressPercent = 0;
            item.totalBytes = null;
            this.dropItemContribution(item.id);
          }
          this.retryStateByItem.delete(item.id);
        } else if (reason === "shutdown") {
          this.logPackageForItem(item, "WARN", "Download für Shutdown geparkt", {
            reason
          });
          item.status = "queued";
          item.speedBps = 0;
          const activePkg = this.session.packages[item.packageId];
          item.fullStatus = activePkg && !activePkg.enabled ? "Paket gestoppt" : "Wartet";
          this.retryStateByItem.delete(item.id);
        } else if (reason === "reconnect") {
          this.logPackageForItem(item, "WARN", "Download wartet auf Reconnect", {
            reason
          });
          item.status = "queued";
          item.speedBps = 0;
          item.fullStatus = "Wartet auf Reconnect";
          this.retryStateByItem.set(item.id, {
            freshRetryUsed: Boolean(active.freshRetryUsed),
            resumeHardResetUsed: Boolean(active.resumeHardResetUsed),
            stallRetries: Number(active.stallRetries || 0),
            genericErrorRetries: Number(active.genericErrorRetries || 0),
            unrestrictRetries: Number(active.unrestrictRetries || 0)
          });
        } else if (reason === "reset") {
          this.retryStateByItem.delete(item.id);
        } else if (reason === "account_switch") {
          this.logPackageForItem(item, "WARN", "Download wechselt das Real-Debrid-Konto", {
            previousAccount: item.providerAccountLabel || "",
            downloadedBytes: item.downloadedBytes
          });
          const partialPath = this.claimedTargetPathByItem.get(item.id) || String(item.targetPath || "").trim();
          if (partialPath) {
            await fs.promises.rm(partialPath, { force: true }).catch(() => {});
          }
          this.releaseTargetPath(item.id);
          item.downloadedBytes = 0;
          item.progressPercent = 0;
          item.totalBytes = null;
          this.dropItemContribution(item.id);
          this.queueRetry(item, active, 0, "Anderes Real-Debrid-Konto, Download startet neu");
          this.persistSoon();
          this.emitState();
          return;
        } else if (reason === "offline_skip") {
          this.logPackageForItem(item, "WARN", "Download wegen Offline-Link im Zusammenhang übersprungen", {
            reason
          });
          item.status = "cancelled";
          item.speedBps = 0;
          if (!/Übersprungen/.test(item.fullStatus || "")) {
            item.fullStatus = "Übersprungen (Offline-Link im Zusammenhang)";
          }
          item.updatedAt = nowMs();
          this.retryAfterByItem.delete(item.id);
          this.retryStateByItem.delete(item.id);
          this.recordRunOutcome(item.id, "cancelled");
        } else if (reason === "package_toggle") {
          this.logPackageForItem(item, "WARN", "Download wegen Paket-Toggle pausiert", {
            reason
          });
          item.status = "queued";
          item.speedBps = 0;
          item.fullStatus = "Paket gestoppt";
          this.retryStateByItem.set(item.id, {
            freshRetryUsed: Boolean(active.freshRetryUsed),
            resumeHardResetUsed: Boolean(active.resumeHardResetUsed),
            stallRetries: Number(active.stallRetries || 0),
            genericErrorRetries: Number(active.genericErrorRetries || 0),
            unrestrictRetries: Number(active.unrestrictRetries || 0)
          });
        } else if (reason === "stall") {
          const stallErrorText = compactErrorText(error);
          this.logPackageForItem(item, "WARN", "Stall erkannt", {
            error: stallErrorText,
            downloadedBytes: item.downloadedBytes
          });
          const isSlowThroughput = stallErrorText.includes("slow_throughput");
          const wasValidating = item.status === "validating";
          if (!wasValidating && item.downloadedBytes <= 0 && item.provider === "realdebrid") {
            noteRealDebridDownloadWithoutData(item.providerAccountId || "", item.url);
            if (this.hasOtherRealDebridAccount(item, item.providerAccountId || "")) this.cachedDirectLinkByItem.delete(item.id);
          }
          active.stallRetries += 1;
          logger.warn(`Stall erkannt: item=${item.fileName || item.id}, phase=${wasValidating ? "validating" : "downloading"}, retry=${active.stallRetries}/${retryDisplayLimit}, bytes=${item.downloadedBytes}, error=${stallErrorText || "none"}, provider=${item.provider || "?"}`);
          const totalFailures = (active.stallRetries || 0) + (active.unrestrictRetries || 0) + (active.genericErrorRetries || 0);
          if (totalFailures >= 15) {
            item.retries += 1;
            if (configuredRetryLimit > 0 && item.retries >= configuredRetryLimit) {
              item.status = "failed";
              item.lastError = stallErrorText || "Wiederholt fehlgeschlagen";
              item.fullStatus = `Fehler: ${item.lastError}`;
              item.speedBps = 0;
              item.updatedAt = nowMs();
              this.recordRunOutcome(item.id, "failed");
              this.retryStateByItem.delete(item.id);
              const shelveFailPkgStall = this.session.packages[item.packageId];
              if (shelveFailPkgStall) this.refreshPackageStatus(shelveFailPkgStall);
              this.persistSoon();
              this.emitState();
              return;
            }
            active.stallRetries = Math.floor((active.stallRetries || 0) / 2);
            active.unrestrictRetries = Math.floor((active.unrestrictRetries || 0) / 2);
            active.genericErrorRetries = Math.floor((active.genericErrorRetries || 0) / 2);
            const oldProvider = item.provider;
            item.provider = null;
            this.cachedDirectLinkByItem.delete(item.id);
            if (oldProvider) {
              this.providerFailures.delete(oldProvider);
            }
            const shelveDurationMs = 90000;
            logger.warn(`Item shelved: ${item.fileName || item.id}, totalFailures=${totalFailures}, oldProvider=${oldProvider || "?"}, provider+circuit-breaker reset, pause=${shelveDurationMs}ms`);
            this.queueRetry(item, active, shelveDurationMs, `Viele Fehler (${totalFailures}x), Pause ${Math.ceil(shelveDurationMs / 1000)}s`);
            item.lastError = stallErrorText;
            this.persistSoon();
            this.emitState();
            return;
          }
          if (active.stallRetries <= maxStallRetries) {
            item.retries += 1;
            if (item.downloadedBytes > 0) {
              const targetFile = this.claimedTargetPathByItem.get(item.id) || String(item.targetPath || "").trim();
              if (await this.tryFinalizeItemFromDiskAsync(pkg, item, "Stall-Recovery", stallErrorText)) {
                return;
              }
              let preservedForResume = false;
              if (active.resumable && !active.resumeHardResetUsed && targetFile) {
                try {
                  const stat = await fs.promises.stat(targetFile);
                  if (stat.size > 0) {
                    const rewindTarget = Math.max(0, Math.min(stat.size, item.downloadedBytes) - RESUME_REWIND_BYTES);
                    await fs.promises.truncate(targetFile, rewindTarget);
                    const delta = rewindTarget - item.downloadedBytes;
                    if (delta < 0) {
                      this.session.totalDownloadedBytes = Math.max(0, this.session.totalDownloadedBytes + delta);
                      this.sessionDownloadedBytes = Math.max(0, this.sessionDownloadedBytes + delta);
                      this.itemContributedBytes.set(item.id, Math.max(0, (this.itemContributedBytes.get(item.id) || 0) + delta));
                    }
                    item.downloadedBytes = rewindTarget;
                    item.progressPercent = item.totalBytes && item.totalBytes > 0
                      ? Math.max(0, Math.min(99, Math.floor((rewindTarget / item.totalBytes) * 100)))
                      : 0;
                    preservedForResume = true;
                  }
                } catch {
                  preservedForResume = false;
                }
              }
              if (!preservedForResume) {
                if (targetFile) {
                  await fs.promises.rm(targetFile, { force: true }).catch(() => {});
                }
                this.releaseTargetPath(item.id);
                item.downloadedBytes = 0;
                item.progressPercent = 0;
                item.totalBytes = null;
                this.dropItemContribution(item.id);
              }
            }
            let stallDelayMs = Math.max(2000, retryDelayWithJitter(active.stallRetries, 2000));
            const providerCooldownKey = this.getProviderFailureKeyForItem(item);
            const providerCooldown = this.getProviderCooldownRemaining(providerCooldownKey);
            if (providerCooldown > stallDelayMs) {
              stallDelayMs = providerCooldown + 1000;
            }
            const retryText = wasValidating
              ? `Link-Umwandlung hing, Retry ${active.stallRetries}/${retryDisplayLimit}`
              : isSlowThroughput
                ? `Zu wenig Datenfluss, Retry ${active.stallRetries}/${retryDisplayLimit}`
                : `Keine Daten empfangen, Retry ${active.stallRetries}/${retryDisplayLimit}`;
            this.queueRetry(item, active, stallDelayMs, retryText);
            item.lastError = "";
            this.persistSoon();
            this.emitState();
            return;
          }
          item.status = "failed";
          item.lastError = wasValidating ? "Link-Umwandlung hing wiederholt" : "Download hing wiederholt";
          item.fullStatus = `Fehler: ${item.lastError}`;
          this.recordRunOutcome(item.id, "failed");
          this.retryStateByItem.delete(item.id);
        } else {
          const errorText = compactErrorText(error);
          if (await this.tryFinalizeItemFromDiskAsync(pkg, item, "Error-Recovery", errorText)) {
            return;
          }
          const diskWaitReason = getDiskWriteWaitReason(error);
          if (diskWaitReason) {
            this.queueRetry(item, active, 2000, "Warte auf Festplatte");
            item.lastError = diskWaitReason;
            this.persistSoon();
            this.emitState();
            return;
          }
          this.logPackageForItem(item, "WARN", "Download-Fehlerpfad erreicht", {
            error: errorText,
            abortReason: reason || "none"
          });
          if (this.shouldInvalidateCachedDirectLinkOnError(error, errorText)) {
            this.cachedDirectLinkByItem.delete(item.id);
          }
          if (error instanceof RealDebridRepresentationChangedError) {
            item.lastError = error.message;
            item.retries += 1;
            this.queueRetry(item, active, 2000, "Datei auf dem Downloadserver geändert, neuer Link in 2s");
            this.persistSoon();
            this.emitState();
            return;
          }
          if (error instanceof RealDebridDownloadBackoffError) {
            item.lastError = error.message;
            const accountPauseMs = noteRealDebridDownloadRejection(item.providerAccountId || "", item.url, transferStartedAt);
            if (accountPauseMs > 0) {
              logger.warn(`Real-Debrid ${item.providerAccountLabel || "Account"}: Downloadserver lehnt Downloads ab (HTTP ${error.status}), andere Accounts werden ${Math.round(accountPauseMs / 60_000)} min bevorzugt`);
            }
            const replacesLink = this.shouldReplaceRealDebridLink(item, item.providerAccountId);
            if (replacesLink) {
              this.cachedDirectLinkByItem.delete(item.id);
            }
            if (active.genericErrorRetries < maxGenericErrorRetries) {
              active.genericErrorRetries += 1;
              item.retries += 1;
              const delayMs = getRealDebridDownloadRetryDelay(error, replacesLink ? 1 : active.genericErrorRetries);
              const keepsCachedLink = this.cachedDirectLinkByItem.has(item.id);
              this.logPackageForItem(item, "WARN", "Real-Debrid-Downloadfehler: nur diese Datei wird wiederholt", {
                status: error.status,
                delayMs,
                retryAfterMs: error.retryAfterMs,
                retry: active.genericErrorRetries,
                reusedCachedLink: keepsCachedLink,
                globalReconnect: false
              });
              this.queueRetry(
                item,
                active,
                delayMs,
                keepsCachedLink
                  ? `Downloadserver HTTP ${error.status}, erneuter Versuch in ${Math.ceil(delayMs / 1000)}s`
                  : `Downloadserver HTTP ${error.status}, neuer Link in ${Math.ceil(delayMs / 1000)}s`
              );
            } else {
              item.status = "failed";
              item.fullStatus = `Fehler: ${item.lastError}`;
              item.speedBps = 0;
              item.updatedAt = nowMs();
              this.recordRunOutcome(item.id, "failed");
              this.retryStateByItem.delete(item.id);
              this.cachedDirectLinkByItem.delete(item.id);
              this.refreshPackageStatus(pkg);
            }
            this.persistSoon();
            this.emitState();
            return;
          }
          const directLinkRetryMatch = errorText.match(/^(?:Error:\s*)?direct_link_retry_exhausted:(.+)$/);
          if (directLinkRetryMatch) {
            const exhaustedReason = compactErrorText(directLinkRetryMatch[1] || errorText).replace(/^Error:\s*/i, "");
            if (item.provider === "debridlink") {
              await sleep(450);
              if (await this.tryFinalizeItemFromDiskAsync(pkg, item, "DebridLink-Settle-Recovery", exhaustedReason)) {
                return;
              }
            }
            if (isHttp416Text(exhaustedReason)) {
              if (active.genericErrorRetries < maxHttp416Retries) {
                await this.scheduleHttp416Retry(item, active, retryDisplayLimit, exhaustedReason, claimedTargetPath);
                this.persistSoon();
                this.emitState();
                return;
              }
              await this.escalateHttp416OrFail(item, active, claimedTargetPath, exhaustedReason);
              return;
            }
            if (isResumeHardResetReason(exhaustedReason) && !active.resumeHardResetUsed) {
              active.resumeHardResetUsed = true;
              item.retries += 1;
              logger.warn(`Resume-Neustart: item=${item.fileName || item.id}, error=${exhaustedReason}, provider=${item.provider || "?"}`);
              const resetTargetPath = claimedTargetPath || String(item.targetPath || "").trim();
              if (resetTargetPath) {
                await fs.promises.rm(resetTargetPath, { force: true }).catch(() => {});
              }
              this.releaseTargetPath(item.id);
              this.dropItemContribution(item.id);
              item.lastError = exhaustedReason;
              item.downloadedBytes = 0;
              item.totalBytes = null;
              item.progressPercent = 0;
              this.queueRetry(item, active, 300, "Resume-Fehler erkannt, kompletter Neuversuch");
              this.persistSoon();
              this.emitState();
              return;
            }
          }
          if (directLinkRetryMatch && active.genericErrorRetries < maxGenericErrorRetries) {
            active.genericErrorRetries += 1;
            item.retries += 1;
            const exhaustedReason = compactErrorText(directLinkRetryMatch[1] || errorText).replace(/^Error:\s*/i, "");
            const refreshDelayMs = retryDelayWithJitter(active.genericErrorRetries, 200);
            logger.warn(
              `Direktlink erschöpft: item=${item.fileName || item.id}, ` +
              `retry=${active.genericErrorRetries}/${retryDisplayLimit}, error=${exhaustedReason}, provider=${item.provider || "?"}`
            );
            this.queueRetry(
              item,
              active,
              refreshDelayMs,
              exhaustedReason.startsWith("range_ignored_on_resume:")
                ? `Resume-Link erneuern, Retry ${active.genericErrorRetries}/${retryDisplayLimit}`
                : `Direktlink erneuern, Retry ${active.genericErrorRetries}/${retryDisplayLimit}`
            );
            item.lastError = exhaustedReason;
            this.persistSoon();
            this.emitState();
            return;
          }
          const shouldFreshRetry = !active.freshRetryUsed && isFetchFailure(errorText);
          const isHttp416 = isHttp416Text(errorText);
          if (isHttp416) {
            if (active.genericErrorRetries < maxHttp416Retries) {
              await this.scheduleHttp416Retry(item, active, retryDisplayLimit, errorText, claimedTargetPath);
              this.persistSoon();
              this.emitState();
              return;
            }
            await this.escalateHttp416OrFail(item, active, claimedTargetPath, errorText);
            return;
          }
          if (shouldFreshRetry) {
            active.freshRetryUsed = true;
            item.retries += 1;
            const resumeTargetPath = claimedTargetPath || String(item.targetPath || "").trim();
            let preservedForResume = false;
            if (active.resumable && item.downloadedBytes > 0 && resumeTargetPath) {
              try {
                const stat = await fs.promises.stat(resumeTargetPath);
                if (stat.size > 0) {
                  const rewindTarget = Math.max(0, Math.min(stat.size, item.downloadedBytes) - RESUME_REWIND_BYTES);
                  await fs.promises.truncate(resumeTargetPath, rewindTarget);
                  const delta = rewindTarget - item.downloadedBytes;
                  if (delta < 0) {
                    this.session.totalDownloadedBytes = Math.max(0, this.session.totalDownloadedBytes + delta);
                    this.sessionDownloadedBytes = Math.max(0, this.sessionDownloadedBytes + delta);
                    this.itemContributedBytes.set(item.id, Math.max(0, (this.itemContributedBytes.get(item.id) || 0) + delta));
                  }
                  item.downloadedBytes = rewindTarget;
                  item.progressPercent = item.totalBytes && item.totalBytes > 0
                    ? Math.max(0, Math.min(99, Math.floor((rewindTarget / item.totalBytes) * 100)))
                    : 0;
                  preservedForResume = true;
                }
              } catch {
                preservedForResume = false;
              }
            }
            if (preservedForResume) {
              const resumeDelayMs = Math.max(2000, retryDelayWithJitter(Math.max(1, (active.genericErrorRetries || 0) + 1), 2000));
              logger.warn(`Netzwerkfehler: item=${item.fileName || item.id}, Resume nach Rewind in ${resumeDelayMs}ms, error=${errorText}, provider=${item.provider || "?"}`);
              this.queueRetry(item, active, resumeDelayMs, `Netzwerkfehler erkannt, Resume in ${Math.ceil(resumeDelayMs / 1000)}s`);
              item.lastError = "";
              this.persistSoon();
              this.emitState();
              return;
            }
            logger.warn(`Netzwerkfehler: item=${item.fileName || item.id}, fresh retry, error=${errorText}, provider=${item.provider || "?"}`);
            if (claimedTargetPath) {
              await fs.promises.rm(claimedTargetPath, { force: true }).catch(() => {});
            }
            this.releaseTargetPath(item.id);
            this.dropItemContribution(item.id);
            this.queueRetry(item, active, 300, "Netzwerkfehler erkannt, frischer Retry");
            item.lastError = "";
            item.downloadedBytes = 0;
            item.totalBytes = null;
            item.progressPercent = 0;
            this.persistSoon();
            this.emitState();
            return;
          }

          if (isPermanentLinkError(errorText)) {
            logger.error(`Link permanent ungültig: item=${item.fileName || item.id}, error=${errorText}, link=${item.url.slice(0, 80)}`);
            const confirmedBy = /source_link_offline:hoster:/i.test(errorText) ? "hoster" : "provider";
            this.markItemOfflineAndSkipRelated(pkg, item, errorText, confirmedBy);
            this.persistSoon();
            this.emitState();
            return;
          }

          const totalNonStallFailures = (active.stallRetries || 0) + (active.unrestrictRetries || 0) + (active.genericErrorRetries || 0);
          if (totalNonStallFailures >= 15) {
            item.retries += 1;
            if (configuredRetryLimit > 0 && item.retries >= configuredRetryLimit) {
              item.status = "failed";
              item.lastError = errorText || "Wiederholt fehlgeschlagen";
              item.fullStatus = `Fehler: ${item.lastError}`;
              item.speedBps = 0;
              item.updatedAt = nowMs();
              this.recordRunOutcome(item.id, "failed");
              this.retryStateByItem.delete(item.id);
              const shelveFailPkgErr = this.session.packages[item.packageId];
              if (shelveFailPkgErr) this.refreshPackageStatus(shelveFailPkgErr);
              this.persistSoon();
              this.emitState();
              return;
            }
            active.stallRetries = Math.floor((active.stallRetries || 0) / 2);
            active.unrestrictRetries = Math.floor((active.unrestrictRetries || 0) / 2);
            active.genericErrorRetries = Math.floor((active.genericErrorRetries || 0) / 2);
            const oldProvider = item.provider;
            item.provider = null;
            this.cachedDirectLinkByItem.delete(item.id);
            if (oldProvider) {
              this.providerFailures.delete(oldProvider);
            }
            const shelveDurationMs = 90000;
            logger.warn(`Item shelved (error path): ${item.fileName || item.id}, totalFailures=${totalNonStallFailures}, error=${errorText}, oldProvider=${oldProvider || "?"}, provider+circuit-breaker reset, pause=${shelveDurationMs}ms`);
            this.queueRetry(item, active, shelveDurationMs, `Viele Fehler (${totalNonStallFailures}x), Pause ${Math.ceil(shelveDurationMs / 1000)}s`);
            item.lastError = errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          if (isHosterUnavailableError(errorText) && active.unrestrictRetries < maxUnrestrictRetries) {
            active.unrestrictRetries += 1;
            item.retries += 1;
            item.provider = null;
            const hosterDelayMs = Math.min(30000, Math.floor(5000 * Math.pow(1.5, Math.min(active.unrestrictRetries - 1, 5))));
            logger.warn(`Hoster nicht verfügbar: item=${item.fileName || item.id}, retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${hosterDelayMs}ms, link=${item.url.slice(0, 80)}`);
            if (item.downloadedBytes > 0) {
              const targetFile = this.claimedTargetPathByItem.get(item.id) || "";
              if (targetFile) {
                await fs.promises.rm(targetFile, { force: true }).catch(() => {});
              }
              this.releaseTargetPath(item.id);
              item.downloadedBytes = 0;
              item.progressPercent = 0;
              item.totalBytes = null;
              this.dropItemContribution(item.id);
            }
            this.queueRetry(item, active, hosterDelayMs, `Hoster nicht verfügbar, Retry ${active.unrestrictRetries}/${retryDisplayLimit} (${Math.ceil(hosterDelayMs / 1000)}s)`);
            item.lastError = errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          const debridLinkTerminalFailure = parseDebridLinkTerminalFailure(errorText);
          if (debridLinkTerminalFailure) {
            item.status = "failed";
            this.recordRunOutcome(item.id, "failed");
            item.lastError = debridLinkTerminalFailure.detail;
            item.fullStatus = `Debrid-Link: ${debridLinkTerminalFailure.detail}`;
            item.speedBps = 0;
            item.updatedAt = nowMs();
            this.retryStateByItem.delete(item.id);
            const failPkgDl = this.session.packages[item.packageId];
            if (failPkgDl) this.refreshPackageStatus(failPkgDl);
            this.persistSoon();
            this.emitState();
            return;
          }

          const megaRawError = error instanceof Error ? String(error.message || "") : String(error || "");
          const realDebridFilePark = parseRealDebridFileCooldownRetry(megaRawError);
          if (realDebridFilePark) {
            const parkNow = nowMs();
            this.hadRealDebridFairUseOrCooldown = true;
            this.noteRealDebridItemFairUseLock(item.id);
            this.noteRealDebridPackageFairUseFailure(item.packageId, parkNow);
            const effectiveDelayMs = Math.min(realDebridFilePark.delayMs, msUntilNextRealDebridDailyReset(parkNow));
            const detail = realDebridFilePark.detail || "Real-Debrid: Datei derzeit nicht freigegeben";
            const resumeClock = new Date(parkNow + effectiveDelayMs).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this.queueRetry(item, active, effectiveDelayMs + 1000, `${detail}, neuer Versuch um ${resumeClock}`);
            item.lastError = detail;
            this.persistSoon();
            this.emitState();
            return;
          }
          const realDebridCooldown = parseRealDebridCooldownRetry(megaRawError);
          if (realDebridCooldown) {
            this.hadRealDebridFairUseOrCooldown = true;
            const resumeAt = nowMs() + realDebridCooldown.delayMs;
            this.applyProviderBusyBackoff(this.getProviderFailureKeyForItem(item, "realdebrid"), realDebridCooldown.delayMs);
            if (Math.abs(resumeAt - this.realDebridCooldownLoggedUntil) > 60_000) {
              this.realDebridCooldownLoggedUntil = resumeAt;
              logger.warn(`${realDebridCooldown.detail || "Real-Debrid pausiert"}: neuer Versuch in ${Math.ceil(realDebridCooldown.delayMs / 60_000)} min`);
            }
            const resumeClock = new Date(resumeAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this.queueRetry(
              item,
              active,
              realDebridCooldown.delayMs + 1000,
              `${realDebridCooldown.detail || "Real-Debrid pausiert"}, neuer Versuch um ${resumeClock}`
            );
            item.lastError = realDebridCooldown.detail || errorText;
            this.persistSoon();
            this.emitState();
            return;
          }
          if (isProviderDailyLimitError(megaRawError)) {
            const failureProvider = this.getProviderFailureKeyForItem(item);
            const delayMs = Math.min(msUntilNextLocalMidnight(nowMs()), 2 * 60 * 60 * 1000);
            if (failureProvider === "realdebrid") {
              this.hadRealDebridFairUseOrCooldown = true;
            }
            this.applyProviderBusyBackoff(failureProvider, delayMs);
            const resumeClock = new Date(nowMs() + delayMs).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this.queueRetry(item, active, delayMs + 1000, `${errorText}, neuer Versuch um ${resumeClock}`);
            item.lastError = errorText;
            this.persistSoon();
            this.emitState();
            return;
          }
          const megaSlowLinkRetry = parseMegaDebridSlowLinkRetry(megaRawError);
          if (megaSlowLinkRetry && active.unrestrictRetries < maxUnrestrictRetries) {
            active.unrestrictRetries += 1;
            item.retries += 1;
            item.provider = null;
            logger.warn(`Mega-Debrid Link langsam (Timeout): item=${item.fileName || item.id}, retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${megaSlowLinkRetry.delayMs}ms, link=${item.url.slice(0, 80)}`);
            this.queueRetry(
              item,
              active,
              megaSlowLinkRetry.delayMs,
              `Mega-Debrid: Link zu langsam, Einzel-Retry in ${Math.ceil(megaSlowLinkRetry.delayMs / 1000)}s`
            );
            item.lastError = megaSlowLinkRetry.detail || errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          const megaCooldownRetry = parseMegaDebridCooldownRetry(megaRawError);
          if (megaCooldownRetry && active.unrestrictRetries < maxUnrestrictRetries) {
            active.unrestrictRetries += 1;
            item.retries += 1;
            logger.warn(`Mega-Debrid Account-Cooldown: item=${item.fileName || item.id}, retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${megaCooldownRetry.delayMs}ms, link=${item.url.slice(0, 80)}`);
            this.queueRetry(
              item,
              active,
              megaCooldownRetry.delayMs,
              `Mega-Debrid Cooldown, neuer Versuch in ${Math.ceil(megaCooldownRetry.delayMs / 1000)}s`
            );
            item.lastError = megaCooldownRetry.detail || errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          const megaResetPark = parseMegaDebridResetPark(megaRawError);
          if (megaResetPark && active.unrestrictRetries < maxUnrestrictRetries) {
            active.unrestrictRetries += 1;
            item.retries += 1;
            logger.warn(`Mega-Debrid bis Tagesreset gesperrt: item=${item.fileName || item.id}, retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${megaResetPark.delayMs}ms, link=${item.url.slice(0, 80)}`);
            this.queueRetry(
              item,
              active,
              megaResetPark.delayMs,
              `Mega-Debrid bis Tagesreset gesperrt, Pause ${Math.ceil(megaResetPark.delayMs / 1000)}s`
            );
            item.lastError = megaResetPark.detail || errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          if (isMegaDebridTransientResolveFailure(errorText) && active.unrestrictRetries < maxUnrestrictRetries) {
            active.unrestrictRetries += 1;
            item.retries += 1;
            const transientDelayMs = transientResolveRetryDelayMs(active.unrestrictRetries);
            const transientReason = germanMegaDebridResolveReason(errorText);
            logger.warn(`Transienter Mega-Debrid-Resolve-Fehler: item=${item.fileName || item.id}, retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${transientDelayMs}ms, error=${errorText}, link=${item.url.slice(0, 80)}`);
            if (item.downloadedBytes > 0) {
              const targetFile = this.claimedTargetPathByItem.get(item.id) || "";
              if (targetFile) {
                await fs.promises.rm(targetFile, { force: true }).catch(() => {});
              }
              this.releaseTargetPath(item.id);
              item.downloadedBytes = 0;
              item.progressPercent = 0;
              item.totalBytes = null;
              this.dropItemContribution(item.id);
            }
            this.queueRetry(
              item,
              active,
              transientDelayMs,
              `${transientReason} — neuer Versuch ${active.unrestrictRetries}/${retryDisplayLimit} (${Math.ceil(transientDelayMs / 1000)}s)`
            );
            item.lastError = transientReason;
            this.persistSoon();
            this.emitState();
            return;
          }

          if (isProviderUnrestrictFailure(errorText) && active.unrestrictRetries < maxUnrestrictRetries) {
            const debridLinkCooldown = parseDebridLinkCooldownRetry(errorText);
            if (debridLinkCooldown) {
              active.unrestrictRetries += 1;
              item.retries += 1;
              logger.warn(
                `Debrid-Link-Cooldown: item=${item.fileName || item.id}, ` +
                `retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${debridLinkCooldown.delayMs}ms, ` +
                `detail=${debridLinkCooldown.detail || errorText}, link=${item.url.slice(0, 80)}`
              );
              this.queueRetry(
                item,
                active,
                debridLinkCooldown.delayMs,
                `Debrid-Link Cooldown, Retry ${active.unrestrictRetries}/${retryDisplayLimit} (${Math.ceil(debridLinkCooldown.delayMs / 1000)}s)`
              );
              item.lastError = debridLinkCooldown.detail || errorText;
              this.persistSoon();
              this.emitState();
              return;
            }

            active.unrestrictRetries += 1;
            item.retries += 1;
            const failureProvider = this.getProviderFailureKeyForItem(item);
            const isDebridLinkError = /debrid-link|debrid_link/i.test(errorText) || failureProvider === "debridlink";
            if (!isDebridLinkError && this.countsAsProviderFailure(errorText)) {
              this.recordProviderFailure(failureProvider);
              if (isProviderBusyUnrestrictError(errorText) || isTemporaryUnrestrictError(errorText)) {
                const busyCooldownMs = isTemporaryUnrestrictError(errorText)
                  ? Math.min(180000, 20000 + Number(active.unrestrictRetries || 0) * 10000)
                  : Math.min(60000, 12000 + Number(active.unrestrictRetries || 0) * 3000);
                this.applyProviderBusyBackoff(failureProvider, busyCooldownMs);
              }
            }
            let unrestrictDelayMs = Math.min(120000, Math.floor(5000 * Math.pow(1.5, active.unrestrictRetries - 1)));
            const providerCooldown = this.getProviderCooldownRemaining(failureProvider);
            if (providerCooldown > unrestrictDelayMs) {
              unrestrictDelayMs = providerCooldown + 1000;
            }
            logger.warn(`Unrestrict-Fehler: item=${item.fileName || item.id}, retry=${active.unrestrictRetries}/${retryDisplayLimit}, delay=${unrestrictDelayMs}ms, error=${errorText}, link=${item.url.slice(0, 80)}`);
            if (item.downloadedBytes > 0) {
              const targetFile = this.claimedTargetPathByItem.get(item.id) || "";
              if (targetFile) {
                await fs.promises.rm(targetFile, { force: true }).catch(() => {});
              }
              this.releaseTargetPath(item.id);
              item.downloadedBytes = 0;
              item.progressPercent = 0;
              item.totalBytes = null;
              this.dropItemContribution(item.id);
            }
            this.queueRetry(
              item,
              active,
              unrestrictDelayMs,
              `Link-Umwandlung erneut, Versuch ${active.unrestrictRetries}/${retryDisplayLimit} (${Math.ceil(unrestrictDelayMs / 1000)}s)`
            );
            item.lastError = errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          if (active.genericErrorRetries < maxGenericErrorRetries) {
            active.genericErrorRetries += 1;
            item.retries += 1;
            const genericDelayMs = retryDelayWithJitter(active.genericErrorRetries, 250);
            logger.warn(`Generic-Fehler: item=${item.fileName || item.id}, retry=${active.genericErrorRetries}/${retryDisplayLimit}, error=${errorText}, provider=${item.provider || "?"}`);
            this.queueRetry(item, active, genericDelayMs, `Fehler erkannt, Auto-Retry ${active.genericErrorRetries}/${retryDisplayLimit}`);
            item.lastError = errorText;
            this.persistSoon();
            this.emitState();
            return;
          }

          item.status = "failed";
          this.recordRunOutcome(item.id, "failed");
          item.lastError = errorText;
          item.fullStatus = `Fehler: ${item.lastError}`;
          logger.error(`Item endgültig fehlgeschlagen: item=${item.fileName || item.id}, error=${errorText}, provider=${item.provider || "?"}, stallRetries=${active.stallRetries}, unrestrictRetries=${active.unrestrictRetries}, genericRetries=${active.genericErrorRetries}`);
          this.retryStateByItem.delete(item.id);
        }
        item.speedBps = 0;
        item.updatedAt = nowMs();
        const failPkg = this.session.packages[item.packageId];
        if (failPkg) this.refreshPackageStatus(failPkg);
        this.persistSoon();
        this.emitState();
        return;
      }
    }
  }

  private async downloadToFile(
    active: ActiveTask,
    directUrl: string,
    targetPath: string,
    knownTotal: number | null,
    skipTlsVerify?: boolean,
    _pLabel?: string,
    bypassProxySegments = false
  ): Promise<{ resumable: boolean }> {
    const item = this.session.items[active.itemId];
    if (!item) {
      throw new Error("Download-Item fehlt");
    }
    const logAttemptEvent = (level: "INFO" | "WARN" | "ERROR", message: string, fields?: Record<string, unknown>): void => {
      this.logPackageForItem(item, level, message, fields);
    };

    const configuredRetryLimit = normalizeRetryLimit(this.settings.retryLimit);
    const retryDisplayLimit = retryLimitLabel(configuredRetryLimit);
    const maxAttemptsBySetting = configuredRetryLimit <= 0 ? Number.MAX_SAFE_INTEGER : configuredRetryLimit + 1;
    const maxAttempts = Math.max(1, Math.min(MAX_SAME_DIRECT_URL_ATTEMPTS, maxAttemptsBySetting));

    let lastError = "";
    let effectiveTargetPath = targetPath;
    let resumeRewindBytesNextAttempt = 0;
    let proxyAttempted = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let existingBytes = 0;
      try {
        const stat = await fs.promises.stat(effectiveTargetPath);
        existingBytes = stat.size;
      } catch {
      }
      if (existingBytes > 0 && resumeRewindBytesNextAttempt > 0) {
        const previousBytes = existingBytes;
        const rewindBytes = Math.min(existingBytes, resumeRewindBytesNextAttempt);
        const resumeStart = Math.max(0, existingBytes - rewindBytes);
        try {
          await fs.promises.truncate(effectiveTargetPath, resumeStart);
          existingBytes = resumeStart;
          item.downloadedBytes = Math.min(item.downloadedBytes, existingBytes);
          resumeRewindBytesNextAttempt = 0;
          logAttemptEvent("WARN", "Resume-Schutz aktiv: Teil-Datei vor Retry zurueckgespult", {
            attempt,
            previousBytes,
            rewindBytes,
            resumeStart
          });
        } catch (rewindError) {
          logAttemptEvent("WARN", "Resume-Schutz: Rueckspulen der Teil-Datei fehlgeschlagen", {
            attempt,
            previousBytes,
            rewindBytes,
            error: compactErrorText(rewindError)
          });
        }
      } else if (resumeRewindBytesNextAttempt > 0) {
        resumeRewindBytesNextAttempt = 0;
      }
      const persistedBytes = Math.max(0, Math.floor(Number(item.downloadedBytes) || 0));
      const preallocMismatchThreshold = resolvePreallocResumeMismatchThreshold(item.fileName || effectiveTargetPath || "");
      if (existingBytes > 0 && existingBytes > persistedBytes + preallocMismatchThreshold) {
        try {
          const previousBytes = existingBytes;
          await fs.promises.truncate(effectiveTargetPath, persistedBytes);
          existingBytes = persistedBytes;
          logAttemptEvent("WARN", "Pre-alloc-Rest erkannt, Teil-Datei auf persistierte Bytes gekuerzt", {
            attempt,
            previousBytes,
            persistedBytes
          });
        } catch {
          if (persistedBytes === 0) {
            try {
              await fs.promises.rm(effectiveTargetPath, { force: true });
              existingBytes = 0;
            } catch {
            }
          }
        }
      }
      const suspiciousResumeFootprint = existingBytes > 0
        && existingBytes > persistedBytes + preallocMismatchThreshold;
      if (existingBytes > 0 && !expectsHtmlFile(item.fileName || effectiveTargetPath)) {
        try {
          const fh = await fs.promises.open(effectiveTargetPath, "r");
          try {
            const headBuf = Buffer.alloc(Math.min(512, existingBytes));
            const readRes = await fh.read(headBuf, 0, headBuf.length, 0);
            if (looksLikeHtmlDownloadPrefix(headBuf.subarray(0, readRes.bytesRead))) {
              await fh.close();
              await fs.promises.rm(effectiveTargetPath, { force: true });
              this.dropItemContribution(active.itemId);
              existingBytes = 0;
              item.downloadedBytes = 0;
              item.progressPercent = 0;
              logAttemptEvent("WARN", "HTML-Teil-Datei vor Resume verworfen", {
                attempt,
                targetPath: effectiveTargetPath
              });
            }
          } finally {
            await fh.close().catch(() => undefined);
          }
        } catch {
        }
      }
      const headers: Record<string, string> = {};
      if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
      }
      if (bypassProxySegments) {
        headers["User-Agent"] = DIRECT_HTTP_USER_AGENT;
      }
      logAttemptEvent("INFO", "HTTP-Download-Versuch vorbereitet", {
        attempt,
        maxAttempts: maxAttempts === Number.MAX_SAFE_INTEGER ? "infinite" : maxAttempts,
        directUrl,
        targetPath: effectiveTargetPath,
        knownTotal,
        existingBytes,
        rangeHeader: headers.Range || ""
      });

      while (this.reconnectActive()) {
        if (active.abortController.signal.aborted) {
          throw new Error(`aborted:${active.abortReason}`);
        }
        await sleep(250);
      }

      if (!bypassProxySegments && !proxyAttempted && attempt === 1 && existingBytes === 0 && this.settings.proxyDownloadEnabled) {
        proxyAttempted = true;
        const proxyReasonLabels: Record<ProxyFallbackReason, string> = {
          proxy_file_unavailable: "Proxy-Liste nicht verfügbar",
          no_valid_proxies: "Keine gültigen Proxys in der Liste",
          range_unsupported: "Server unterstützt keine Byte-Bereiche",
          file_too_small: "Datei ist für mehrere Segmente zu klein",
          not_enough_proxies: "Zu wenige Proxys neben dem reservierten API-Proxy",
          proxy_unavailable: "Proxys nicht erreichbar",
          origin_http_error: "Downloadserver hat die Segmentanfrage abgelehnt",
          segment_failed: "Proxy-Segmente konnten nicht vollständig geladen werden"
        };
        let lastProxyUiEmitAt = 0;
        item.fullStatus = `Proxy-Download startet (Gesamtlimit ${this.settings.proxyConnectionsPerDownload})`;
        item.updatedAt = nowMs();
        this.emitState();
        logAttemptEvent("INFO", "Proxy-Segmentdownload startet", {
          attempt,
          totalConnectionLimit: this.settings.proxyConnectionsPerDownload,
          proxyListConfigured: Boolean(this.settings.proxyListPath)
        });
        let limitWindowBytes = 0;
        let limitWindowStarted = nowMs();
        const announcedTotalBytes = Math.max(0, Number(item.totalBytes) || 0);
        let pendingProxyTrafficBytes = 0;
        let lastProxyTrafficFlushAt = nowMs();
        const PROXY_TRAFFIC_BATCH_BYTES = 256 * 1024;
        const PROXY_TRAFFIC_BATCH_INTERVAL_MS = 250;
        const flushProxyTraffic = (force = false): void => {
          if (pendingProxyTrafficBytes <= 0) return;
          const nowTick = nowMs();
          if (!force && pendingProxyTrafficBytes < PROXY_TRAFFIC_BATCH_BYTES && nowTick - lastProxyTrafficFlushAt < PROXY_TRAFFIC_BATCH_INTERVAL_MS) {
            return;
          }
          const delta = pendingProxyTrafficBytes;
          pendingProxyTrafficBytes = 0;
          lastProxyTrafficFlushAt = nowTick;
          this.recordProviderDownloadedBytes(
            item.provider,
            delta,
            item.providerAccountId,
            item.providerAccountLabel
          );
          this.recordSpeed(delta, item.packageId, active.itemId);
        };
        let proxyResult: Awaited<ReturnType<typeof downloadWithProxySegmentsInWorker>>;
        try {
          proxyResult = await downloadWithProxySegmentsInWorker({
          directUrl,
          targetPath: effectiveTargetPath,
          proxyListPath: this.settings.proxyListPath,
          connections: this.settings.proxyConnectionsPerDownload,
          totalConnectionLimit: this.settings.proxyConnectionsPerDownload,
          downloadId: active.itemId,
          announcedTotalBytes: announcedTotalBytes || undefined,
          reservedProxyIndex: this.settings.proxyApiProxyIndex,
          signal: active.abortController.signal,
          skipTlsVerify,
          speedLimitBps: this.getEffectiveProxyWorkerSpeedLimitBps(),
          paused: Boolean(this.session.paused),
          onDiskActivity: (blocked) => {
            const wasBlocked = Boolean(active.blockedOnDiskWrite);
            active.blockedOnDiskWrite = blocked;
            active.blockedOnDiskSince = blocked ? nowMs() : 0;
            if (!blocked && wasBlocked) {
              active.lastProgressAt = nowMs();
            }
          },
          onWaitingOnOriginBackoff: (waiting) => {
            const wasWaiting = Boolean(active.waitingOnOriginBackoff);
            active.waitingOnOriginBackoff = waiting;
            if (!waiting && wasWaiting) {
              active.lastProgressAt = nowMs();
            }
          },
          waitWhilePaused: async () => {
            while (this.session.paused && this.session.running && !active.abortController.signal.aborted) {
              item.status = "paused";
              item.fullStatus = "Pausiert";
              item.updatedAt = nowMs();
              this.emitState();
              await sleep(120);
            }
            if (active.abortController.signal.aborted) {
              throw new Error(`aborted:${active.abortReason}`);
            }
          },
          isSpeedLimited: () => Boolean(this.settings.speedLimitEnabled && Number(this.settings.speedLimitKbps || 0) > 0),
          throttle: async (bytes) => {
            await this.applySpeedLimit(bytes, limitWindowBytes, limitWindowStarted, active);
            limitWindowBytes += bytes;
            if (nowMs() - limitWindowStarted >= 500) {
              limitWindowStarted = nowMs();
              limitWindowBytes = 0;
            }
          },
          onTrafficBytes: (bytes) => {
            if (bytes > 0) {
              pendingProxyTrafficBytes += bytes;
              flushProxyTraffic(false);
            }
          },
          onProgress: (deltaBytes, downloadedBytes, totalBytes) => {
            this.session.totalDownloadedBytes = Math.max(0, this.session.totalDownloadedBytes + deltaBytes);
            this.sessionDownloadedBytes = Math.max(0, this.sessionDownloadedBytes + deltaBytes);
            this.settings.totalDownloadedAllTime = Math.max(0, Number(this.settings.totalDownloadedAllTime || 0) + deltaBytes);
            this.itemContributedBytes.set(
              active.itemId,
              Math.max(0, (this.itemContributedBytes.get(active.itemId) || 0) + deltaBytes)
            );
            const nowTick = nowMs();
            if (deltaBytes > 0) {
              active.lastProgressAt = nowTick;
            }
            item.status = this.session.paused ? "paused" : "downloading";
            item.downloadedBytes = downloadedBytes;
            item.totalBytes = totalBytes;
            item.progressPercent = Math.max(0, Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100)));
            item.speedBps = this.session.paused
              ? 0
              : Math.floor((this.speedBytesPerItem.get(active.itemId) ?? 0) / SPEED_WINDOW_SECONDS);
            item.fullStatus = this.session.paused
              ? "Pausiert"
              : `Proxy-Download läuft (Gesamtlimit ${this.settings.proxyConnectionsPerDownload})`;
            if (nowTick - lastProxyUiEmitAt >= DOWNLOAD_LIVE_UPDATE_INTERVAL_MS || deltaBytes < 0) {
              item.updatedAt = nowTick;
              this.markItemDirty(active.itemId, item.packageId);
              this.emitState();
              lastProxyUiEmitAt = nowTick;
            }
          },
          onRepresentationRetry: (sizes) => {
            logAttemptEvent("WARN", "Dateigröße zwischen Proxy-Antworten geändert; Segmentdownload wird einmal vollständig neu geprüft", {
              attempt,
              announcedBytes: announcedTotalBytes,
              ...(sizes ? { firstTotalBytes: sizes.expectedTotal, otherTotalBytes: sizes.receivedTotal } : {})
            });
          },
          onValidationRetry: (event) => {
            logAttemptEvent("WARN", "Proxy-Segmentprüfung fehlgeschlagen, Segment wird neu geladen", {
              reason: event.reason,
              rangeStart: event.rangeStart,
              rangeEnd: event.rangeEnd,
              segmentStart: event.segmentStart,
              segmentEnd: event.segmentEnd
            });
          }
          });
        } finally {
          flushProxyTraffic(true);
        }
        if (proxyResult.status === "completed") {
          if (announcedTotalBytes > 0 && announcedTotalBytes !== proxyResult.totalBytes) {
            logAttemptEvent("WARN", "Dateigröße weicht von der Angabe des Anbieters ab", {
              attempt,
              announcedBytes: announcedTotalBytes,
              receivedBytes: proxyResult.totalBytes,
              differenceBytes: proxyResult.totalBytes - announcedTotalBytes
            });
          }
          active.resumable = true;
          item.status = "downloading";
          item.downloadedBytes = proxyResult.totalBytes;
          item.totalBytes = proxyResult.totalBytes;
          item.progressPercent = 100;
          item.speedBps = 0;
          item.fullStatus = "Finalisierend...";
          item.updatedAt = nowMs();
          this.emitState();
          logAttemptEvent("INFO", "Proxy-Segmentdownload abgeschlossen", {
            attempt,
            connections: proxyResult.connections,
            totalBytes: proxyResult.totalBytes,
            targetPath: effectiveTargetPath,
            ...(proxyResult.stats || {})
          });
          return { resumable: true };
        }
        const representationRelinks = this.representationRelinksByItem.get(item.id) || 0;
        if (shouldRelinkAfterRepresentationChange(item.provider, proxyResult.errorCode, representationRelinks)) {
          this.representationRelinksByItem.set(item.id, representationRelinks + 1);
          item.downloadedBytes = 0;
          item.progressPercent = 0;
          item.speedBps = 0;
          logAttemptEvent("WARN", "Datei auf dem Real-Debrid-Downloadserver erneut geändert; neuer Link wird angefordert", {
            attempt,
            relink: representationRelinks + 1
          });
          throw new RealDebridRepresentationChangedError();
        }
        if (
          proxyResult.reason === "origin_http_error"
          && typeof proxyResult.httpStatus === "number"
          && (proxyResult.httpStatus === 429 || proxyResult.httpStatus === 503 || (item.provider === "realdebrid" && proxyResult.httpStatus >= 500))
        ) {
          item.downloadedBytes = 0;
          item.progressPercent = 0;
          item.speedBps = 0;
          logAttemptEvent("WARN", "Proxy-Segmentdownload durch Downloadserver abgelehnt; Backoff ohne Einzel-Proxy-Fallback", {
            attempt,
            originHttpStatus: proxyResult.httpStatus,
            ...(proxyResult.retryAfterMs ? { retryAfterMs: proxyResult.retryAfterMs } : {})
          });
          throw new RealDebridDownloadBackoffError(proxyResult.httpStatus, proxyResult.retryAfterMs ?? null);
        }
        item.status = "downloading";
        item.downloadedBytes = 0;
        item.progressPercent = 0;
        item.speedBps = 0;
        item.fullStatus = "Einzel-Proxy-Download wird gestartet";
        item.updatedAt = nowMs();
        this.emitState();
        logAttemptEvent("WARN", "Proxy-Segmentdownload nicht verwendet, fester Einzel-Proxy folgt", {
          attempt,
          reason: proxyReasonLabels[proxyResult.reason],
          ...(proxyResult.errorCode ? { segmentError: proxyResult.errorCode } : {}),
          ...(proxyResult.httpStatus ? { originHttpStatus: proxyResult.httpStatus } : {})
        });
      }

      const useProxyWorkerSingle = this.settings.proxyDownloadEnabled
        && proxyDownloadWorkerEnabled()
        && Boolean(String(this.settings.proxyListPath || "").trim());
      const useWorkerStream = useProxyWorkerSingle || (
        downloadWorkerEnabled()
        && !this.settings.proxyDownloadEnabled
        && getNetworkProxyState().status === "disabled"
      );
      let workerHandle: WorkerDownloadHandle | null = null;
      let response: {
        status: number;
        ok: boolean;
        statusText: string;
        headers: { get(name: string): string | null };
        text(): Promise<string>;
        arrayBuffer(): Promise<ArrayBuffer>;
        body: ReadableStream<Uint8Array> | null;
      };
      const connectTimeoutMs = getDownloadConnectTimeoutMs();
      let connectTimer: NodeJS.Timeout | null = null;
      const connectAbortController = new AbortController();
      if (!useWorkerStream && skipTlsVerify) acquireTlsSkip();
      try {
        if (useWorkerStream) {
          workerHandle = useProxyWorkerSingle
            ? await openSingleProxyWorkerDownload({
              url: directUrl,
              headers,
              proxyListPath: this.settings.proxyListPath,
              proxyIndex: this.settings.proxyApiProxyIndex,
              downloadId: active.itemId,
              skipTlsVerify,
              connectTimeoutMs,
              signal: active.abortController.signal
            })
            : await openWorkerDownload({
              url: directUrl,
              headers,
              skipTlsVerify,
              connectTimeoutMs,
              signal: active.abortController.signal
            });
          const handleRef = workerHandle;
          response = {
            status: handleRef.status,
            ok: handleRef.ok,
            statusText: handleRef.statusText,
            headers: handleRef.headers,
            text: async () => handleRef.errorText,
            arrayBuffer: async () => new ArrayBuffer(0),
            body: {
              cancel: async () => {
                handleRef.cancel("cancelled");
              }
            } as unknown as ReadableStream<Uint8Array>
          };
        } else {
          if (connectTimeoutMs > 0) {
            connectTimer = setTimeout(() => {
              connectAbortController.abort("connect_timeout");
            }, connectTimeoutMs);
          }
          response = await fetch(directUrl, {
            method: "GET",
            headers,
            signal: AbortSignal.any([active.abortController.signal, connectAbortController.signal])
          });
        }
      } catch (error) {
        if (workerHandle) {
          workerHandle.cancel("connect_error");
          workerHandle = null;
        }
        if (active.abortController.signal.aborted || String(error).includes("aborted:")) {
          throw error;
        }
        lastError = compactErrorText(error);
        logAttemptEvent("WARN", "HTTP-Verbindung fehlgeschlagen", {
          attempt,
          error: lastError
        });
        if (attempt < maxAttempts) {
          item.retries += 1;
          item.fullStatus = `Verbindungsfehler, retry ${attempt}/${retryDisplayLimit}`;
          this.emitState();
          await sleep(retryDelayWithJitter(attempt, 200));
          continue;
        }
        this.dropCachedDirectLinkAfterFailedAttempts(item);
        throw error;
      } finally {
        if (!useWorkerStream && skipTlsVerify) releaseTlsSkip();
        if (connectTimer) {
          clearTimeout(connectTimer);
        }
      }

      if (!response.ok) {
        logAttemptEvent(response.status >= 500 ? "WARN" : "ERROR", "HTTP-Antwort nicht erfolgreich", {
          attempt,
          status: response.status,
          statusText: response.statusText,
          existingBytes
        });
        if (item.provider === "realdebrid" && (response.status === 429 || response.status === 503)) {
          const error = new RealDebridDownloadBackoffError(response.status, response.headers.get("retry-after"));
          await response.body?.cancel().catch(() => undefined);
          throw error;
        }
        if (response.status === 416 && existingBytes > 0) {
          await response.arrayBuffer().catch(() => undefined);
          const rangeTotal = parseContentRangeTotal(response.headers.get("content-range"));
          const expectedTotal = rangeTotal && rangeTotal > 0
            ? rangeTotal
            : (knownTotal && knownTotal > 0 ? knownTotal : null);
          const sizeToleranceBytes = isLargeBinaryLikePath(item.fileName || effectiveTargetPath) ? 0 : ALLOCATION_UNIT_SIZE;
          const closeEnoughToExpected = expectedTotal != null
            && Math.abs(existingBytes - expectedTotal) <= sizeToleranceBytes;
          if (expectedTotal != null && closeEnoughToExpected && !suspiciousResumeFootprint) {
            const finalizedTotal = Math.max(existingBytes, expectedTotal);
            item.totalBytes = finalizedTotal;
            item.downloadedBytes = existingBytes;
            item.progressPercent = 100;
            item.speedBps = 0;
            item.updatedAt = nowMs();
            logAttemptEvent("INFO", "HTTP 416 als vollständig behandelt", {
              existingBytes,
              expectedTotal: finalizedTotal
            });
            return { resumable: true };
          }
          if (expectedTotal != null && closeEnoughToExpected && suspiciousResumeFootprint) {
            logAttemptEvent("WARN", "HTTP 416 trotz Vollgroesse nicht als fertig gewertet (vermutlich pre-alloc)", {
              attempt,
              existingBytes,
              persistedBytes,
              expectedTotal
            });
          }

          try {
            await fs.promises.rm(effectiveTargetPath, { force: true });
          } catch {
          }
          this.dropItemContribution(active.itemId);
          item.downloadedBytes = 0;
          item.totalBytes = knownTotal && knownTotal > 0 ? knownTotal : null;
          item.progressPercent = 0;
          item.speedBps = 0;
          item.fullStatus = `Range-Konflikt (HTTP 416), starte neu ${attempt}/${retryDisplayLimit}`;
          item.updatedAt = nowMs();
          this.emitState();
          if (item.provider === "debridlink") {
            logAttemptEvent("WARN", "Debrid-Link HTTP 416: Direktlink sofort verwerfen", {
              attempt,
              existingBytes,
              expectedTotal: expectedTotal || null
            });
            throw new Error("direct_link_retry_exhausted:HTTP 416");
          }
          if (attempt < maxAttempts) {
            item.retries += 1;
            await sleep(retryDelayWithJitter(attempt, 200));
            continue;
          }
          lastError = "HTTP 416";
          throw new Error(lastError);
        }
        if (bypassProxySegments && (response.status === 403 || response.status === 404 || response.status === 410)) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`direct_link_retry_exhausted:HTTP ${response.status}`);
        }
        const text = await response.text();
        lastError = `HTTP ${response.status}`;
        const responseText = compactErrorText(text || "");
        if (responseText && responseText !== "Unbekannter Fehler" && !/(^|\b)http\s*\d{3}\b/i.test(responseText)) {
          lastError = `HTTP ${response.status}: ${responseText}`;
        }
        if (attempt < maxAttempts) {
          item.retries += 1;
          item.fullStatus = `Serverfehler ${response.status}, retry ${attempt}/${retryDisplayLimit}`;
          this.emitState();
          await sleep(retryDelayWithJitter(attempt, 250));
          continue;
        }
        this.dropCachedDirectLinkAfterFailedAttempts(item);
        if (this.settings.autoReconnect && [429, 503].includes(response.status)) {
          this.requestReconnect(`HTTP ${response.status}`);
          logAttemptEvent("WARN", "Reconnect angefordert wegen HTTP-Status", {
            status: response.status
          });
          throw new Error(lastError);
        }
        throw new Error(lastError);
      }

      const responseContentType = String(response.headers.get("content-type") || "").toLowerCase();
      if (
        (responseContentType.includes("text/html") || responseContentType.includes("application/xhtml+xml"))
        && !expectsHtmlFile(item.fileName || effectiveTargetPath)
      ) {
        try {
          await response.body?.cancel();
        } catch {
        }
        logAttemptEvent("WARN", "HTML-Antwort statt Dateidownload abgelehnt", {
          attempt,
          contentType: responseContentType,
          directUrl
        });
        throw new Error("direct_link_retry_exhausted:unexpected_html_response");
      }

      const acceptRanges = (response.headers.get("accept-ranges") || "").toLowerCase().includes("bytes");
      let preAllocated = false;
      let written = 0;
      try {
        if (existingBytes === 0) {
          const rawHeaderName = parseContentDispositionFilename(response.headers.get("content-disposition")).trim();
          const fromHeader = rawHeaderName ? sanitizeFilename(rawHeaderName) : "";
          if (fromHeader && shouldReplaceItemFileName(item.fileName || "", fromHeader, item.url)) {
            const pkg = this.session.packages[item.packageId];
            if (pkg) {
              this.releaseTargetPath(item.id);
              effectiveTargetPath = await this.claimTargetPathAsync(item.id, path.join(pkg.outputDir, fromHeader));
              item.fileName = fromHeader;
              item.targetPath = effectiveTargetPath;
              item.updatedAt = nowMs();
              this.emitState();
              logAttemptEvent("INFO", "Dateiname aus Content-Disposition übernommen", {
                headerFileName: fromHeader,
                newTargetPath: effectiveTargetPath
              });
            }
          }
        }

        const resumable = response.status === 206 || acceptRanges;
        active.resumable = resumable;

        const rawContentLength = Number(response.headers.get("content-length") || 0);
        const contentLength = Number.isFinite(rawContentLength) && rawContentLength > 0 ? rawContentLength : 0;
        const parsedContentRange = parseContentRange(response.headers.get("content-range"));
        const totalFromRange = parsedContentRange?.total ?? null;
        const serverIgnoredRange = existingBytes > 0 && response.status === 200;
        const allowFreshOverwriteAfterResumeReset = serverIgnoredRange
          && active.resumeHardResetUsed
          && isRealDebridProvider(item.provider);
        if (serverIgnoredRange && !allowFreshOverwriteAfterResumeReset) {
          logger.warn(`Server ignorierte Range-Header (HTTP 200 statt 206), verwerfe Direktlink und behalte Teil-Datei: ${item.fileName}`);
          logAttemptEvent("WARN", "Server ignorierte Range-Header beim Resume", {
            attempt,
            existingBytes,
            contentLength,
            directUrl
          });
          try {
            await response.body?.cancel();
          } catch {
          }
          throw new Error(`range_ignored_on_resume:${existingBytes}/${contentLength || 0}`);
        }
        if (allowFreshOverwriteAfterResumeReset) {
          logger.warn(
            `Server ignorierte Range-Header nach Resume-Reset, ueberschreibe alte Teil-Datei frisch: ${item.fileName}`
          );
          logAttemptEvent("WARN", "Range ignoriert nach Resume-Reset, frischer Vollstart erlaubt", {
            attempt,
            existingBytes,
            contentLength,
            directUrl
          });
        }
        if (existingBytes > 0 && response.status === 206) {
          if (!parsedContentRange) {
            logAttemptEvent("WARN", "Resume-Range-Header ungueltig oder fehlt", {
              attempt,
              existingBytes,
              contentRange: response.headers.get("content-range") || ""
            });
            try {
              await response.body?.cancel();
            } catch {
            }
            throw new Error(`range_mismatch_on_resume:${existingBytes}/invalid`);
          }
          if (parsedContentRange.start !== existingBytes) {
            const sizeToleranceBytes = isLargeBinaryLikePath(item.fileName || effectiveTargetPath) ? 0 : ALLOCATION_UNIT_SIZE;
            const canTreatAsAlreadyComplete = contentLength === 0
              && parsedContentRange.start === 0
              && parsedContentRange.total != null
              && Math.abs(existingBytes - parsedContentRange.total) <= sizeToleranceBytes;
            if (canTreatAsAlreadyComplete) {
              item.totalBytes = parsedContentRange.total;
              item.downloadedBytes = existingBytes;
              item.progressPercent = 100;
              item.speedBps = 0;
              item.updatedAt = nowMs();
              logAttemptEvent("WARN", "Resume-Range-Start abweichend, Datei aber bereits vollstaendig", {
                attempt,
                existingBytes,
                totalFromRange: parsedContentRange.total,
                contentLength
              });
              return { resumable: true };
            }
            logAttemptEvent("WARN", "Resume-Range-Start stimmt nicht mit lokaler Dateigroesse ueberein", {
              attempt,
              expectedStart: existingBytes,
              actualStart: parsedContentRange.start,
              actualEnd: parsedContentRange.end,
              totalFromRange,
              directUrl
            });
            try {
              await response.body?.cancel();
            } catch {
            }
            throw new Error(`range_mismatch_on_resume:${existingBytes}/${parsedContentRange.start}`);
          }
        }

        const correctedRealDebridTotal = getAuthoritativeRealDebridTotal(
          item.provider,
          knownTotal || 0,
          existingBytes,
          response.status,
          contentLength,
          totalFromRange,
          Boolean(active.resumeHardResetUsed)
        );
        if (correctedRealDebridTotal) {
          item.totalBytes = correctedRealDebridTotal.totalBytes;
          logger.warn(
            `Real-Debrid-Zielgroesse korrigiert: ${item.fileName} ` +
            `known=${knownTotal}, corrected=${correctedRealDebridTotal.totalBytes}, ` +
            `source=${correctedRealDebridTotal.source}`
          );
          logAttemptEvent("WARN", "Real-Debrid-Zielgroesse aus HTTP korrigiert", {
            attempt,
            source: correctedRealDebridTotal.source,
            knownTotal,
            correctedTotal: correctedRealDebridTotal.totalBytes,
            mismatchBytes: correctedRealDebridTotal.mismatchBytes,
            existingBytes,
            contentLength,
            totalFromRange
          });
        } else if (totalFromRange) {
          item.totalBytes = totalFromRange;
        } else if (response.status === 200 && existingBytes === 0 && contentLength > 0) {
          item.totalBytes = contentLength;
        } else if (knownTotal && knownTotal > 0) {
          item.totalBytes = knownTotal;
        } else if (contentLength > 0) {
          item.totalBytes = response.status === 206 ? existingBytes + contentLength : contentLength;
        }
        const completionPlan = planDownloadCompletion({
          existingBytes,
          responseStatus: response.status,
          contentLength,
          totalFromRange,
          knownTotal,
          correctedTotal: correctedRealDebridTotal?.totalBytes || null
        });

        const writeMode = existingBytes > 0 && response.status === 206 ? "a" : "w";
        logAttemptEvent("INFO", "HTTP-Antwort akzeptiert", {
          attempt,
          status: response.status,
          acceptRanges,
          resumable,
          contentLength,
          totalFromRange,
          totalBytes: item.totalBytes,
          writeMode
        });
        if (writeMode === "w") {
          const previouslyContributed = this.itemContributedBytes.get(active.itemId) || 0;
          if (previouslyContributed > 0) {
            this.session.totalDownloadedBytes = Math.max(0, this.session.totalDownloadedBytes - previouslyContributed);
            this.sessionDownloadedBytes = Math.max(0, this.sessionDownloadedBytes - previouslyContributed);
            this.settings.totalDownloadedAllTime = Math.max(0, Number(this.settings.totalDownloadedAllTime || 0) - previouslyContributed);
            this.itemContributedBytes.set(active.itemId, 0);
          }
          if (existingBytes > 0) {
            await fs.promises.rm(effectiveTargetPath, { force: true });
          }
        }

        if (workerHandle) {
          const handleRef = workerHandle;
          const preAllocateBytes = writeMode === "w" && item.totalBytes && item.totalBytes > 0 && process.platform === "win32"
            ? item.totalBytes
            : 0;
          preAllocated = preAllocateBytes > 0;
          written = writeMode === "a" ? existingBytes : 0;
          let diskWritten = written;
          const stallTimeoutMs = getDownloadStallTimeoutMs();
          const lowThroughputTimeoutMs = getLowThroughputTimeoutMs();
          const lowThroughputMinBytes = getLowThroughputMinBytes();
          const computeWorkerSpeedLimitBps = (): number => {
            const limitKbps = this.getEffectiveSpeedLimitKbps();
            if (limitKbps <= 0) return 0;
            const totalBps = speedLimitBytesPerSecond(limitKbps);
            if (this.settings.speedLimitMode === "per_download") {
              return Math.max(1024, Math.floor(totalBps));
            }
            return Math.max(1024, Math.floor(totalBps / Math.max(1, this.activeTasks.size)));
          };
          const recordWorkerTrafficDelta = (delta: number): void => {
            if (delta <= 0) return;
            this.session.totalDownloadedBytes += delta;
            this.sessionDownloadedBytes += delta;
            this.settings.totalDownloadedAllTime += delta;
            this.itemContributedBytes.set(active.itemId, (this.itemContributedBytes.get(active.itemId) || 0) + delta);
            this.recordProviderDownloadedBytes(
              item.provider,
              delta,
              item.providerAccountId,
              item.providerAccountLabel
            );
            this.recordSpeed(delta, item.packageId, active.itemId);
          };
          let lastPackageLogAt = 0;
          let lastLoggedPercent = -1;
          let lastWorkerPaused = Boolean(this.session.paused && this.session.running);
          let lastWorkerLimitBps = computeWorkerSpeedLimitBps();
          if (lastWorkerPaused) {
            handleRef.pause();
          }
          const controlTimer = setInterval(() => {
            if (active.abortController.signal.aborted) {
              return;
            }
            if (this.session.reconnectUntil > 0 && this.reconnectActive()) {
              active.abortReason = "reconnect";
              active.abortController.abort("reconnect");
              handleRef.cancel("reconnect");
              return;
            }
            const shouldPause = Boolean(this.session.paused && this.session.running);
            if (shouldPause !== lastWorkerPaused) {
              lastWorkerPaused = shouldPause;
              if (shouldPause) {
                handleRef.pause();
                item.status = "paused";
                item.fullStatus = "Pausiert";
                item.speedBps = 0;
                item.updatedAt = nowMs();
                this.markItemDirty(active.itemId, item.packageId);
                this.emitState();
              } else {
                handleRef.resume();
                item.status = "downloading";
                item.fullStatus = "Download läuft";
                item.updatedAt = nowMs();
                this.markItemDirty(active.itemId, item.packageId);
                this.emitState();
              }
            }
            const nextLimitBps = computeWorkerSpeedLimitBps();
            if (nextLimitBps !== lastWorkerLimitBps) {
              lastWorkerLimitBps = nextLimitBps;
              handleRef.setSpeedLimit(nextLimitBps);
            }
          }, 200);
          try {
            const doneResult = await handleRef.streamToFile({
              targetPath: effectiveTargetPath,
              writeMode,
              preAllocateBytes,
              existingBytes,
              expectedTotal: completionPlan.expectedTotal || 0,
              canFinishEarly: Boolean(completionPlan.canFinishEarly && completionPlan.expectedTotal),
              expectsHtml: expectsHtmlFile(item.fileName || effectiveTargetPath),
              stallTimeoutMs,
              lowThroughputTimeoutMs,
              lowThroughputMinBytes,
              speedLimitBps: lastWorkerLimitBps,
              writeBufferSize: WRITE_BUFFER_SIZE,
              allocationUnitSize: ALLOCATION_UNIT_SIZE,
              writeFlushTimeoutMs: WRITE_FLUSH_TIMEOUT_MS,
              streamHighWaterMark: STREAM_HIGH_WATER_MARK,
              diskBusyStatusThresholdMs: DISK_BUSY_STATUS_THRESHOLD_MS,
              progressIntervalMs: Math.max(150, DOWNLOAD_LIVE_UPDATE_INTERVAL_MS),
              signal: active.abortController.signal,
              onProgress: (progress) => {
                const nowTick = nowMs();
                if (progress.deltaBytes > 0) {
                  active.lastProgressAt = nowTick;
                  recordWorkerTrafficDelta(progress.deltaBytes);
                }
                written = progress.written;
                diskWritten = progress.diskWritten;
                active.blockedOnDiskWrite = progress.diskBusy;
                if (progress.diskBusy) {
                  if (!active.blockedOnDiskSince) active.blockedOnDiskSince = nowTick;
                } else {
                  active.blockedOnDiskSince = 0;
                }
                if (this.session.paused && this.session.running) {
                  item.status = "paused";
                  item.speedBps = 0;
                  item.fullStatus = "Pausiert";
                } else {
                  item.status = "downloading";
                  item.downloadedBytes = written;
                  const currentPercent = item.totalBytes ? Math.max(0, Math.min(100, Math.floor((written / item.totalBytes) * 100))) : 0;
                  item.progressPercent = currentPercent;
                  if (progress.diskBusy) {
                    item.speedBps = 0;
                    item.fullStatus = "Warte auf Festplatte";
                  } else if (progress.waitingForData) {
                    item.speedBps = 0;
                    item.fullStatus = "Warte auf Daten";
                  } else {
                    item.speedBps = Math.max(0, Math.floor(progress.speedBps));
                    if (item.fullStatus !== "Download läuft") {
                      item.fullStatus = "Download läuft";
                    }
                  }
                  if (
                    currentPercent >= lastLoggedPercent + 10
                    || nowTick - lastPackageLogAt >= 5000
                    || (item.totalBytes ? written >= item.totalBytes : false)
                  ) {
                    lastPackageLogAt = nowTick;
                    lastLoggedPercent = currentPercent;
                    logAttemptEvent("INFO", "Download-Fortschritt", {
                      attempt,
                      written,
                      totalBytes: item.totalBytes,
                      percent: currentPercent,
                      speedBps: item.speedBps,
                      diskBusy: progress.diskBusy
                    });
                  }
                }
                item.updatedAt = nowTick;
                this.markItemDirty(active.itemId, item.packageId);
                this.emitState();
              }
            });
            if (doneResult.finalDeltaBytes > 0) {
              recordWorkerTrafficDelta(doneResult.finalDeltaBytes);
            }
            written = doneResult.written;
            item.downloadedBytes = written;
            if (item.totalBytes && item.totalBytes > 0) {
              item.progressPercent = Math.max(0, Math.min(100, Math.floor((written / item.totalBytes) * 100)));
            }
          } catch (workerError) {
            const errObj = workerError as Error & { isHtmlBody?: boolean; finalDeltaBytes?: number; written?: number };
            if (errObj.isHtmlBody) {
              this.dropItemContribution(active.itemId);
              item.downloadedBytes = 0;
              item.progressPercent = 0;
              logAttemptEvent("WARN", "HTML-Body im Download-Stream abgelehnt", {
                attempt,
                directUrl
              });
            } else {
              if (errObj.finalDeltaBytes && errObj.finalDeltaBytes > 0) {
                recordWorkerTrafficDelta(errObj.finalDeltaBytes);
              }
              if (typeof errObj.written === "number" && Number.isFinite(errObj.written) && errObj.written >= 0) {
                written = errObj.written;
              } else {
                written = Math.min(written, diskWritten);
              }
              item.downloadedBytes = written;
              logAttemptEvent("WARN", "Download-Body fehlgeschlagen", {
                attempt,
                error: compactErrorText(workerError)
              });
            }
            throw workerError;
          } finally {
            clearInterval(controlTimer);
            active.blockedOnDiskWrite = false;
            active.blockedOnDiskSince = 0;
            handleRef.cancel("cleanup");
          }
        } else {
        await fs.promises.mkdir(path.dirname(effectiveTargetPath), { recursive: true });

        if (writeMode === "w" && item.totalBytes && item.totalBytes > 0 && process.platform === "win32") {
          try {
            const fd = await fs.promises.open(effectiveTargetPath, "w");
            try {
              await fd.truncate(item.totalBytes);
              preAllocated = true;
            } finally {
              await fd.close();
            }
          } catch {  }
        }

        const stream = fs.createWriteStream(effectiveTargetPath, {
          flags: preAllocated ? "r+" : writeMode,
          start: preAllocated ? 0 : undefined,
          highWaterMark: STREAM_HIGH_WATER_MARK
        });
        written = writeMode === "a" ? existingBytes : 0;
        let windowBytes = 0;
        let windowStarted = nowMs();
        let lastPackageLogAt = 0;
        let lastLoggedPercent = -1;
        const uiUpdateIntervalMs = DOWNLOAD_LIVE_UPDATE_INTERVAL_MS;
        let lastUiEmitAt = 0;
        const stallTimeoutMs = getDownloadStallTimeoutMs();
        const drainTimeoutMs = Math.max(30000, Math.min(300000, stallTimeoutMs > 0 ? stallTimeoutMs * 12 : 120000));
        let lastDiskBusyEmitAt = 0;
        const diskBusyStatusVisible = (nowTick: number): boolean => {
          const blockedSince = active.blockedOnDiskSince || 0;
          return Boolean(active.blockedOnDiskWrite) && blockedSince > 0 && nowTick - blockedSince >= DISK_BUSY_STATUS_THRESHOLD_MS;
        };

        const awaitDiskWrite = (waitPromise: Promise<void>): Promise<void> => new Promise((resolve, reject) => {
          if (active.abortController.signal.aborted) {
            reject(new Error(`aborted:${active.abortReason}`));
            return;
          }

          active.blockedOnDiskWrite = true;
          active.blockedOnDiskSince = nowMs();

          let settled = false;
          let statusTimer: NodeJS.Timeout | null = setTimeout(() => {
            if (settled || active.abortController.signal.aborted) return;
            if (item.status === "paused" || this.session.paused) return;
            const nowTick = nowMs();
            if (nowTick - lastDiskBusyEmitAt >= 1200) {
              item.status = "downloading";
              item.speedBps = 0;
              item.fullStatus = "Warte auf Festplatte";
              item.updatedAt = nowTick;
              this.emitState();
              lastDiskBusyEmitAt = nowTick;
              logAttemptEvent("WARN", "Schreibtask wartet auf Festplatte", {
                attempt,
                writableLength: stream.writableLength
              });
            }
          }, DISK_BUSY_STATUS_THRESHOLD_MS);
          let timeoutId: NodeJS.Timeout | null = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("write_drain_timeout"));
          }, drainTimeoutMs);

          const cleanup = (): void => {
            if (statusTimer) {
              clearTimeout(statusTimer);
              statusTimer = null;
            }
            if (timeoutId) {
              clearTimeout(timeoutId);
              timeoutId = null;
            }
            const wasBlocked = Boolean(active.blockedOnDiskWrite);
            active.blockedOnDiskWrite = false;
            active.blockedOnDiskSince = 0;
            if (wasBlocked) {
              active.lastProgressAt = nowMs();
            }
            active.abortController.signal.removeEventListener("abort", onAbort);
          };

          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`aborted:${active.abortReason}`));
          };

          active.abortController.signal.addEventListener("abort", onAbort, { once: true });
          waitPromise.then(() => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          }, (writeError) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(writeError);
          });
        });

        const waitDrain = (): Promise<void> => {
          let onDrain!: () => void;
          let onError!: (err: Error) => void;
          const drainPromise = new Promise<void>((resolve, reject) => {
            onDrain = () => resolve();
            onError = (err: Error) => reject(err);
            stream.once("drain", onDrain);
            stream.once("error", onError);
          });
          return awaitDiskWrite(drainPromise).finally(() => {
            stream.off("drain", onDrain);
            stream.off("error", onError);
          });
        };

        let activeWriteBuf = Buffer.allocUnsafe(WRITE_BUFFER_SIZE);
        let spareWriteBuf = Buffer.allocUnsafe(WRITE_BUFFER_SIZE);
        let writeBufPos = 0;
        let lastFlushAt = nowMs();
        let pendingWriteFlush: Promise<void> | null = null;
        let pendingWriteSettled = true;
        let pendingDirectTrafficBytes = 0;
        let pendingContributedBytes = 0;
        let lastDirectTrafficFlushAt = nowMs();
        const DIRECT_TRAFFIC_BATCH_BYTES = 256 * 1024;
        const DIRECT_TRAFFIC_BATCH_INTERVAL_MS = 250;

        const flushDirectTraffic = (force = false, nowTick = nowMs()): void => {
          if (pendingDirectTrafficBytes <= 0 && pendingContributedBytes <= 0) return;
          if (!force && pendingDirectTrafficBytes < DIRECT_TRAFFIC_BATCH_BYTES && nowTick - lastDirectTrafficFlushAt < DIRECT_TRAFFIC_BATCH_INTERVAL_MS) {
            return;
          }
          if (pendingContributedBytes > 0) {
            this.itemContributedBytes.set(active.itemId, (this.itemContributedBytes.get(active.itemId) || 0) + pendingContributedBytes);
            pendingContributedBytes = 0;
          }
          if (pendingDirectTrafficBytes > 0) {
            const delta = pendingDirectTrafficBytes;
            pendingDirectTrafficBytes = 0;
            lastDirectTrafficFlushAt = nowTick;
            this.recordProviderDownloadedBytes(
              item.provider,
              delta,
              item.providerAccountId,
              item.providerAccountLabel
            );
            this.recordSpeed(delta, item.packageId, active.itemId);
          }
        };

        const alignedFlush = async (final = false): Promise<void> => {
          if (pendingWriteFlush) {
            const currentPending = pendingWriteFlush;
            if (pendingWriteSettled) {
              await currentPending;
            } else {
              await awaitDiskWrite(currentPending);
            }
            pendingWriteFlush = null;
            pendingWriteSettled = true;
          }
          if (writeBufPos === 0) return;
          let toWrite = writeBufPos;
          if (!final && toWrite > ALLOCATION_UNIT_SIZE) {
            toWrite = toWrite - (toWrite % ALLOCATION_UNIT_SIZE);
          }
          const remainder = writeBufPos - toWrite;
          if (remainder > 0) {
            activeWriteBuf.copy(spareWriteBuf, 0, toWrite, writeBufPos);
          }
          const flushBuf = activeWriteBuf;
          activeWriteBuf = spareWriteBuf;
          spareWriteBuf = flushBuf;
          writeBufPos = remainder;
          const slice = flushBuf.subarray(0, toWrite);
          let writeCallbackDone!: () => void;
          let writeCallbackFail!: (err: Error) => void;
          pendingWriteSettled = false;
          const writePromise = new Promise<void>((resolve, reject) => {
            writeCallbackDone = resolve;
            writeCallbackFail = reject;
          });
          writePromise.catch(() => {});
          const ok = stream.write(slice, (err) => {
            pendingWriteSettled = true;
            if (err) {
              writeCallbackFail(err);
            } else {
              writeCallbackDone();
            }
          });
          pendingWriteFlush = writePromise;
          if (!ok) {
            await waitDrain();
          }
          if (final && pendingWriteFlush) {
            const finalPending = pendingWriteFlush;
            if (pendingWriteSettled) {
              await finalPending;
            } else {
              await awaitDiskWrite(finalPending);
            }
            pendingWriteFlush = null;
            pendingWriteSettled = true;
          }
          lastFlushAt = nowMs();
        };

        let bodyError: unknown = null;
        try {
          const body = response.body;
          if (!body) {
            throw new Error("Leerer Response-Body");
          }
          const reader = body.getReader();
          let lastDataAt = nowMs();
          let lastIdleEmitAt = 0;
          const lowThroughputTimeoutMs = getLowThroughputTimeoutMs();
          const lowThroughputMinBytes = getLowThroughputMinBytes();
          let throughputWindowStartedAt = nowMs();
          let throughputWindowBytes = 0;
          const idlePulseMs = Math.max(1500, Math.min(3500, Math.floor(stallTimeoutMs / 4) || 2000));
          const idleTimer = setInterval(() => {
            if (active.abortController.signal.aborted) {
              return;
            }
            const nowTick = nowMs();
            if (active.blockedOnDiskWrite) {
              if (item.status === "paused" || this.session.paused) {
                return;
              }
              if (diskBusyStatusVisible(nowTick) && nowTick - lastIdleEmitAt >= idlePulseMs) {
                item.status = "downloading";
                item.speedBps = 0;
                item.fullStatus = "Warte auf Festplatte";
                item.updatedAt = nowTick;
                this.emitState();
                lastIdleEmitAt = nowTick;
                lastDiskBusyEmitAt = nowTick;
              }
              return;
            }
            if (nowTick - lastDataAt < idlePulseMs) {
              return;
            }
            if (item.status === "paused" || this.session.paused) {
              return;
            }
            item.status = "downloading";
            item.speedBps = 0;
            item.fullStatus = "Warte auf Daten";
            if (nowTick - lastIdleEmitAt >= idlePulseMs) {
              item.updatedAt = nowTick;
              this.emitState();
              lastIdleEmitAt = nowTick;
              logAttemptEvent("WARN", "Download wartet auf Daten", {
                attempt,
                idleForMs: nowTick - lastDataAt
              });
            }
          }, idlePulseMs);
          let stallTimer: NodeJS.Timeout | null = null;
          let stallTimedOut = false;
          let readStartedAt = 0;
          let readingInFlight = false;
          const scheduleStallWatch = (delayMs: number): void => {
            if (stallTimeoutMs <= 0) return;
            stallTimer = setTimeout(() => {
              stallTimer = null;
              if (active.abortController.signal.aborted || stallTimedOut) {
                return;
              }
              if (!readingInFlight) {
                scheduleStallWatch(stallTimeoutMs);
                return;
              }
              const elapsedReadMs = nowMs() - readStartedAt;
              if (elapsedReadMs >= stallTimeoutMs) {
                stallTimedOut = true;
                active.abortReason = "stall";
                active.abortController.abort("stall");
                void reader.cancel().catch(() => {});
                return;
              }
              scheduleStallWatch(Math.max(10, stallTimeoutMs - elapsedReadMs));
            }, Math.max(10, delayMs));
            stallTimer.unref?.();
          };
          if (stallTimeoutMs > 0) {
            scheduleStallWatch(stallTimeoutMs);
          }

          const flushThreshold = Math.floor(WRITE_BUFFER_SIZE * 0.80);

          try {
            while (true) {
              let readResult: ReadableStreamReadResult<Uint8Array>;
              if (stallTimeoutMs > 0) {
                readStartedAt = nowMs();
                readingInFlight = true;
                try {
                  readResult = await reader.read();
                } catch (readErr) {
                  if (stallTimedOut) {
                    throw new Error("stall_timeout");
                  }
                  throw readErr;
                } finally {
                  readingInFlight = false;
                }
                if (stallTimedOut) {
                  throw new Error("stall_timeout");
                }
              } else {
                readResult = await reader.read();
              }
              const { done, value } = readResult;
              if (done) {
                break;
              }
              const chunk = value;
              let chunkNow = nowMs();
              lastDataAt = chunkNow;
              active.lastProgressAt = chunkNow;
              if (active.abortController.signal.aborted) {
                throw new Error(`aborted:${active.abortReason}`);
              }
              if (this.session.paused && this.session.running) {
                let pausedDuringWait = false;
                while (this.session.paused && this.session.running && !active.abortController.signal.aborted) {
                  pausedDuringWait = true;
                  item.status = "paused";
                  item.fullStatus = "Pausiert";
                  this.emitState();
                  await sleep(120);
                }
                if (pausedDuringWait) {
                  chunkNow = nowMs();
                  lastDataAt = chunkNow;
                  throughputWindowStartedAt = chunkNow;
                  throughputWindowBytes = 0;
                }
                if (active.abortController.signal.aborted) {
                  throw new Error(`aborted:${active.abortReason}`);
                }
              }
              if (this.session.reconnectUntil > 0 && this.reconnectActive()) {
                active.abortReason = "reconnect";
                active.abortController.abort("reconnect");
                throw new Error("aborted:reconnect");
              }

              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
              if (existingBytes === 0 && written === 0 && !expectsHtmlFile(item.fileName || effectiveTargetPath) && looksLikeHtmlDownloadPrefix(buffer)) {
                try { await reader.cancel(); } catch { }
                stream.destroy();
                try { await fs.promises.rm(effectiveTargetPath, { force: true }); } catch { }
                pendingContributedBytes = 0;
                this.dropItemContribution(active.itemId);
                item.downloadedBytes = 0;
                item.progressPercent = 0;
                logAttemptEvent("WARN", "HTML-Body im Download-Stream abgelehnt", {
                  attempt,
                  directUrl
                });
                throw new Error("direct_link_retry_exhausted:unexpected_html_body");
              }
              if (this.getEffectiveSpeedLimitKbps() > 0) {
                await this.applySpeedLimit(buffer.length, windowBytes, windowStarted, active);
                if (active.abortController.signal.aborted) {
                  throw new Error(`aborted:${active.abortReason}`);
                }
                chunkNow = nowMs();
              }

              const bufLen = buffer.length;
              let srcOffset = 0;
              while (srcOffset < bufLen) {
                const space = WRITE_BUFFER_SIZE - writeBufPos;
                const toCopy = Math.min(space, bufLen - srcOffset);
                buffer.copy(activeWriteBuf, writeBufPos, srcOffset, srcOffset + toCopy);
                writeBufPos += toCopy;
                srcOffset += toCopy;
                if (writeBufPos >= flushThreshold) {
                  await alignedFlush(false);
                  chunkNow = nowMs();
                }
              }
              if (writeBufPos > 0 && chunkNow - lastFlushAt >= WRITE_FLUSH_TIMEOUT_MS) {
                await alignedFlush(false);
                chunkNow = nowMs();
              }

              written += bufLen;
              windowBytes += bufLen;
              this.session.totalDownloadedBytes += bufLen;
              this.sessionDownloadedBytes += bufLen;
              this.settings.totalDownloadedAllTime += bufLen;
              pendingDirectTrafficBytes += bufLen;
              pendingContributedBytes += bufLen;
              flushDirectTraffic(false, chunkNow);
              throughputWindowBytes += bufLen;

              if (completionPlan.canFinishEarly && completionPlan.expectedTotal && written >= completionPlan.expectedTotal) {
                break;
              }

              if (lowThroughputTimeoutMs > 0 && chunkNow - throughputWindowStartedAt >= lowThroughputTimeoutMs) {
                if (throughputWindowBytes < lowThroughputMinBytes) {
                  active.abortReason = "stall";
                  active.abortController.abort("stall");
                  throw new Error(`slow_throughput:${throughputWindowBytes}/${lowThroughputMinBytes}`);
                }
                throughputWindowStartedAt = chunkNow;
                throughputWindowBytes = 0;
              }

              const elapsed = Math.max((chunkNow - windowStarted) / 1000, 0.2);
              const speed = windowBytes / elapsed;
              if (elapsed >= 0.5) {
                windowStarted = chunkNow;
                windowBytes = 0;
              }

              item.status = "downloading";
              item.downloadedBytes = written;
              const currentPercent = item.totalBytes ? Math.max(0, Math.min(100, Math.floor((written / item.totalBytes) * 100))) : 0;
              item.progressPercent = currentPercent;
              const diskBusy = active.blockedOnDiskWrite ? diskBusyStatusVisible(chunkNow) : false;
              if (diskBusy) {
                item.speedBps = 0;
                item.fullStatus = "Warte auf Festplatte";
              } else {
                item.speedBps = Math.max(0, Math.floor(speed));
                if (item.fullStatus !== "Download läuft") {
                  item.fullStatus = "Download läuft";
                }
              }
              if (
                currentPercent >= lastLoggedPercent + 10
                || chunkNow - lastPackageLogAt >= 5000
                || (item.totalBytes ? written >= item.totalBytes : false)
              ) {
                lastPackageLogAt = chunkNow;
                lastLoggedPercent = currentPercent;
                logAttemptEvent("INFO", "Download-Fortschritt", {
                  attempt,
                  written,
                  totalBytes: item.totalBytes,
                  percent: currentPercent,
                  speedBps: item.speedBps,
                  diskBusy
                });
              }
              if (chunkNow - lastUiEmitAt >= uiUpdateIntervalMs) {
                item.updatedAt = chunkNow;
                this.markItemDirty(active.itemId, item.packageId);
                this.emitState();
                lastUiEmitAt = chunkNow;
              }
            }
          } finally {
            if (stallTimer) {
              clearTimeout(stallTimer);
              stallTimer = null;
            }
            clearInterval(idleTimer);
            try {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            } catch {
            }
          }
        } catch (error) {
          bodyError = error;
          logAttemptEvent("WARN", "Download-Body fehlgeschlagen", {
            attempt,
            error: compactErrorText(error)
          });
          throw error;
        } finally {
          flushDirectTraffic(true);
          try {
            await alignedFlush(true);
          } catch (flushError) {
            if (!bodyError) {
              bodyError = flushError;
            }
          }
          try {
            await new Promise<void>((resolve, reject) => {
              if (stream.closed || stream.destroyed) {
                resolve();
                return;
              }
              const onDone = (): void => {
                stream.off("error", onError);
                stream.off("finish", onDone);
                stream.off("close", onDone);
                resolve();
              };
              const onError = (streamError: Error): void => {
                stream.off("finish", onDone);
                stream.off("close", onDone);
                reject(streamError);
              };
              stream.once("finish", onDone);
              stream.once("close", onDone);
              stream.once("error", onError);
              stream.end();
            });
          } catch (streamCloseError) {
            if (!stream.destroyed) {
              stream.destroy();
            }
            if (!bodyError) {
              throw streamCloseError;
            }
            logger.warn(`Stream-Abschlussfehler unterdrückt: ${compactErrorText(streamCloseError)}`);
          }
          if (!stream.destroyed) {
            stream.destroy();
          }
          if (bodyError) {
            throw bodyError;
          }
        }
        }

        try {
          const finalizedStat = await fs.promises.stat(effectiveTargetPath);
          const reconciledSize = reconcileFinalizedSize(written, finalizedStat.size, preAllocated);
          if (reconciledSize !== written) {
            logAttemptEvent("WARN", "Dateigroesse nach Stream-Abschluss korrigiert", {
              attempt,
              previousWritten: written,
              statSize: finalizedStat.size,
              reconciledSize
            });
            written = reconciledSize;
          }
        } catch {
        }

        if (written > 0 && written < 512) {
          const knownSmallFile = KNOWN_SMALL_FILE_RE.test(item.fileName || effectiveTargetPath);
          if (knownSmallFile && ((!item.totalBytes || item.totalBytes <= 0) || written >= item.totalBytes)) {
            logger.info(`Kleine Metadaten-Datei akzeptiert (${written} B): ${item.fileName || effectiveTargetPath}`);
          } else {
            let snippet = "";
            try {
              snippet = await fs.promises.readFile(effectiveTargetPath, "utf8");
              snippet = snippet.slice(0, 200).replace(/[\r\n]+/g, " ").trim();
            } catch {  }
            const exactTinyBinary = Boolean(
              item.totalBytes
              && item.totalBytes > 0
              && written >= item.totalBytes
              && isLargeBinaryLikePath(item.fileName || effectiveTargetPath)
            );
            const snippetSuggestsError = /<(?:!doctype|html|body)\b|\b(?:forbidden|access denied|error|not found|expired|unavailable)\b/i.test(snippet);
            if (exactTinyBinary && !snippetSuggestsError) {
              logger.info(`Tiny Binary akzeptiert (${written} B): ${item.fileName || effectiveTargetPath}`);
            } else {
              logger.warn(`Tiny download erkannt (${written} B): "${snippet}"`);
              try {
                await fs.promises.rm(effectiveTargetPath, { force: true });
              } catch {  }
              this.releaseTargetPath(active.itemId);
              item.downloadedBytes = 0;
              item.progressPercent = 0;
              throw new Error(`Download zu klein (${written} B) – Hoster-Fehlerseite?${snippet ? ` Inhalt: "${snippet}"` : ""}`);
            }
          }
        }

        const completionValidation = validateDownloadedFileCompletion({
          actualBytes: written,
          plan: completionPlan,
          toleranceBytes: isLargeBinaryLikePath(item.fileName || effectiveTargetPath) ? 0 : ALLOCATION_UNIT_SIZE
        });
        if (!completionValidation.ok) {
          const shortfall = Math.max(0, completionValidation.totalBytes - written);
          if (preAllocated) {
            try {
              await fs.promises.truncate(effectiveTargetPath, written);
            } catch {  }
          }
          logger.warn(`Download-Underflow: erwartet=${completionValidation.totalBytes}, erhalten=${written}, shortfall=${shortfall} fuer ${item.fileName}`);
          item.downloadedBytes = written;
          item.progressPercent = completionValidation.totalBytes > 0
            ? Math.max(0, Math.min(99, Math.floor((written / completionValidation.totalBytes) * 100)))
            : 0;
          item.speedBps = 0;
          throw new Error(completionValidation.error || `download_underflow:${written}/${completionValidation.totalBytes}`);
        }

        if (completionValidation.acceptedMetadataMismatch) {
          logger.warn(
            `Provider-Groesseninfo verworfen, HTTP-EOF als vollstaendig akzeptiert: ` +
            `${item.fileName} erwartet=${completionPlan.expectedTotal}, erhalten=${written}`
          );
          logAttemptEvent("WARN", "Provider-Groesseninfo weicht von finaler Dateigroesse ab", {
            attempt,
            expectedTotal: completionPlan.expectedTotal,
            actualBytes: written,
            source: completionPlan.source
          });
        }

        if (preAllocated && item.totalBytes && written < item.totalBytes) {
          try {
            await fs.promises.truncate(effectiveTargetPath, written);
          } catch {  }
          logger.warn(`Pre-alloc underflow: erwartet=${item.totalBytes}, erhalten=${written} für ${item.fileName}`);
        }

        item.downloadedBytes = written;
        item.totalBytes = completionValidation.totalBytes > 0 ? completionValidation.totalBytes : item.totalBytes;
        item.progressPercent = item.totalBytes ? Math.max(0, Math.min(100, Math.floor((written / item.totalBytes) * 100))) : 100;
        item.speedBps = 0;
        item.fullStatus = "Finalisierend...";
        item.updatedAt = nowMs();
        this.emitState();
        logAttemptEvent("INFO", "HTTP-Download-Versuch abgeschlossen", {
          attempt,
          resumable,
          written,
          finalBytes: item.downloadedBytes,
          totalBytes: item.totalBytes,
          targetPath: effectiveTargetPath
        });
        return { resumable };
      } catch (error) {
        if (preAllocated && item.totalBytes && written < item.totalBytes) {
          try { await fs.promises.truncate(effectiveTargetPath, written); } catch {  }
        }
        if (active.abortController.signal.aborted || String(error).includes("aborted:")) {
          throw error;
        }
        lastError = compactErrorText(error);
        const normalizedLastError = lastError.replace(/^Error:\s*/i, "");
        const diskCause = classifyDiskError(error);
        logAttemptEvent("WARN", "HTTP-Download-Versuch fehlgeschlagen", {
          attempt,
          error: lastError,
          targetPath: effectiveTargetPath,
          ...(diskCause ? { diskCause } : {})
        });
        if (diskCause) {
          // Surface the concrete OS cause (disk full, permission, ...) prominently
          // instead of leaving only a generic write/stream error in the log.
          logger.error(`Schreibfehler beim Download: ${diskCause} - ${item.fileName} (ziel=${effectiveTargetPath})`);
        }
        const diskWaitReason = getDiskWriteWaitReason(error);
        if (diskWaitReason) {
          throw new Error(`disk_write_wait:${diskWaitReason}`);
        }
        if (
          normalizedLastError.startsWith("direct_link_retry_exhausted:")
          || normalizedLastError.startsWith("range_ignored_on_resume:")
          || normalizedLastError.startsWith("range_mismatch_on_resume:")
        ) {
          throw new Error(
            normalizedLastError.startsWith("direct_link_retry_exhausted:")
              ? normalizedLastError
              : `direct_link_retry_exhausted:${normalizedLastError}`
          );
        }
        if (attempt < maxAttempts && written > existingBytes && shouldRewindResumeTail(normalizedLastError)) {
          resumeRewindBytesNextAttempt = Math.max(resumeRewindBytesNextAttempt, RESUME_REWIND_BYTES);
          logAttemptEvent("WARN", "Resume-Schutz vorgemerkt: naechster Retry startet mit Rewind", {
            attempt,
            existingBytes,
            written,
            appendedBytes: Math.max(0, written - existingBytes),
            rewindBytes: resumeRewindBytesNextAttempt,
            error: normalizedLastError
          });
        }
        if (attempt < maxAttempts) {
          item.retries += 1;
          item.fullStatus = `Downloadfehler, retry ${attempt}/${maxAttempts} (Direktlink)`;
          this.emitState();
          await sleep(retryDelayWithJitter(attempt, 250));
          continue;
        }
        if (
          item.totalBytes != null && item.totalBytes > 0
          && written > existingBytes
          && shouldRewindResumeTail(normalizedLastError)
        ) {
          const rewindTarget = Math.max(0, written - RESUME_REWIND_BYTES);
          item.downloadedBytes = Math.min(item.downloadedBytes, rewindTarget);
          try {
            await fs.promises.truncate(effectiveTargetPath, rewindTarget);
            logAttemptEvent("WARN", "Resume-Schutz: letzter Versuch vor Linkerneuerung zurueckgespult", {
              attempt,
              written,
              rewindTarget
            });
          } catch (rewindError) {
            await fs.promises.rm(effectiveTargetPath, { force: true })
              .then(() => { item.downloadedBytes = 0; })
              .catch(() => {});
            logAttemptEvent("WARN", "Resume-Schutz: finales Rueckspulen fehlgeschlagen, Teil-Datei verworfen", {
              attempt,
              written,
              rewindTarget,
              error: compactErrorText(rewindError)
            });
          }
        }
        if (maxAttemptsBySetting > maxAttempts) {
          const exhaustedError = existingBytes > 0 && normalizedLastError.startsWith("download_underflow:")
            ? `resume_download_underflow:${normalizedLastError.slice("download_underflow:".length)}`
            : (normalizedLastError || lastError || "Download fehlgeschlagen");
          throw new Error(`direct_link_retry_exhausted:${exhaustedError}`);
        }
        throw new Error(normalizedLastError || lastError || "Download fehlgeschlagen");
      }
    }

    if (maxAttemptsBySetting > maxAttempts) {
      throw new Error(`direct_link_retry_exhausted:${lastError || "Download fehlgeschlagen"}`);
    }
    throw new Error(lastError || "Download fehlgeschlagen");
  }

  private async recoverRetryableItems(
    trigger: "startup" | "start",
    reactivationPackageIds?: ReadonlySet<string>
  ): Promise<number> {
    let recovered = 0;
    let finalized = 0;
    const touchedPackages = new Set<string>();
    const configuredRetryLimit = normalizeRetryLimit(this.settings.retryLimit);
    const maxAutoRetryFailures = retryLimitToMaxRetries(configuredRetryLimit);

    for (const packageId of this.session.packageOrder) {
      const pkg = this.session.packages[packageId];
      if (!pkg || pkg.cancelled) {
        continue;
      }

      for (const itemId of pkg.itemIds) {
        const item = this.session.items[itemId];
        if (!item || this.activeTasks.has(itemId)) {
          continue;
        }
        const canFinalizeFromDisk = item.status === "failed"
          || item.status === "completed"
          || item.status === "queued"
          || item.status === "reconnect_wait";
        if (canFinalizeFromDisk) {
          const recoveryReason = `${item.fullStatus || ""} ${item.lastError || ""}`.trim();
          if (shouldPreflightFinalizeItemFromDisk(item)
            && await this.tryFinalizeItemFromDiskAsync(pkg, item, `Recovery-${trigger}`, recoveryReason)) {
            finalized += 1;
            touchedPackages.add(pkg.id);
            this.retryAfterByItem.delete(item.id);
            this.retryStateByItem.delete(item.id);
            continue;
          }
        }
        if (item.status !== "failed" && item.status !== "completed") {
          continue;
        }

        const is416Failure = item.status === "failed" && this.isHttp416Failure(item);
        const hasZeroByteArchive = await this.hasZeroByteArchiveArtifact(item);

        if (item.status === "failed") {
          if (item.onlineStatus === "offline" || isPermanentLinkError(item.lastError)) {
            continue;
          }
          if (!is416Failure && !hasZeroByteArchive && item.retries >= maxAutoRetryFailures) {
            continue;
          }
          await this.queueItemForRetryAsync(item, {
            hardReset: is416Failure || hasZeroByteArchive,
            reason: is416Failure
              ? "Wartet (Auto-Retry: HTTP 416)"
              : hasZeroByteArchive
                ? "Wartet (Auto-Retry: 0B-Datei)"
                : "Wartet (Auto-Retry)"
          });
          recovered += 1;
          touchedPackages.add(pkg.id);
          continue;
        }

        if (item.status === "completed" && hasZeroByteArchive) {
          const maxCompletedZeroByteAutoRetries = retryLimitToMaxRetries(configuredRetryLimit);
          if (item.retries >= maxCompletedZeroByteAutoRetries) {
            continue;
          }
          item.retries += 1;
          await this.queueItemForRetryAsync(item, {
            hardReset: true,
            reason: "Wartet (Auto-Retry: 0B-Datei)"
          });
          recovered += 1;
          touchedPackages.add(pkg.id);
        }
      }
    }

    if (recovered > 0 || finalized > 0) {
      for (const packageId of touchedPackages) {
        const pkg = this.session.packages[packageId];
        if (!pkg) {
          continue;
        }
        this.beginPackageResultGeneration(packageId, false, true);
        if (!this.runPackageIds.has(packageId)) {
          if (trigger === "start" && reactivationPackageIds?.has(packageId)) {
            this.reactivateStandalonePackageResult(packageId);
          } else if (trigger === "startup") {
            this.trackStandalonePackageResult(packageId);
          }
        }
        this.refreshPackageStatus(pkg);
      }
      logger.warn(
        `Auto-Retry-Recovery (${trigger}): ${recovered} Item(s) wieder in Queue gesetzt, ` +
        `${finalized} Item(s) direkt von Disk vervollstaendigt`
      );
      this.persistSoon();
      this.emitState();
    }

    return recovered + finalized;
  }

  private queueItemForRetry(item: DownloadItem, options: { hardReset: boolean; reason: string }): void {
    this.retryStateByItem.delete(item.id);
    const targetPath = String(item.targetPath || "").trim();
    if (options.hardReset && targetPath) {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
      }
      this.releaseTargetPath(item.id);
      item.downloadedBytes = 0;
      item.totalBytes = null;
      item.progressPercent = 0;
      this.dropItemContribution(item.id);
    }

    item.status = "queued";
    item.speedBps = 0;
    item.attempts = 0;
    item.lastError = "";
    item.resumable = true;
    if (item.onlineStatus === "offline" || item.onlineStatus === "checking") {
      item.onlineStatus = undefined;
      item.onlineCheckedAt = undefined;
    }
    item.fullStatus = options.reason;
    item.updatedAt = nowMs();
  }

  private async queueItemForRetryAsync(item: DownloadItem, options: { hardReset: boolean; reason: string }): Promise<void> {
    this.retryStateByItem.delete(item.id);
    const targetPath = String(item.targetPath || "").trim();
    if (options.hardReset && targetPath) {
      await fs.promises.rm(targetPath, { force: true }).catch(() => {});
      this.releaseTargetPath(item.id);
      item.downloadedBytes = 0;
      item.totalBytes = null;
      item.progressPercent = 0;
      this.dropItemContribution(item.id);
    }

    item.status = "queued";
    item.speedBps = 0;
    item.attempts = 0;
    item.lastError = "";
    item.resumable = true;
    if (item.onlineStatus === "offline" || item.onlineStatus === "checking") {
      item.onlineStatus = undefined;
      item.onlineCheckedAt = undefined;
    }
    item.fullStatus = options.reason;
    item.updatedAt = nowMs();
  }

  private isHttp416Failure(item: DownloadItem): boolean {
    const text = `${item.lastError} ${item.fullStatus}`;
    return /(^|\D)416(\D|$)/.test(text);
  }

  private async hasZeroByteArchiveArtifact(item: DownloadItem): Promise<boolean> {
    const targetPath = String(item.targetPath || "").trim();
    const archiveCandidate = isArchiveLikePath(targetPath || item.fileName);
    if (!archiveCandidate) {
      return false;
    }

    if (targetPath) {
      try {
        const stat = await fs.promises.stat(targetPath);
        return stat.size <= 0;
      } catch {
      }
    }

    if (item.downloadedBytes <= 0 && item.progressPercent >= 100) {
      return true;
    }

    return /\b0\s*B\b/i.test(item.fullStatus || "");
  }

  private packageResultKey(packageId: string, generation: number): string {
    return `${packageId}:${generation}`;
  }

  private getPackageResultGeneration(packageId: string): number {
    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return 1;
    }
    const generation = Number.isFinite(pkg.resultGeneration)
      ? Math.max(1, Math.floor(pkg.resultGeneration || 1))
      : 1;
    pkg.resultGeneration = generation;
    return generation;
  }

  private beginPackageResultGeneration(packageId: string, resetDownloadTelemetry = false, forceReset = false): number {
    const current = this.getPackageResultGeneration(packageId);
    const currentKey = this.packageResultKey(packageId, current);
    const pkg = this.session.packages[packageId];
    const wasFinalized = this.finalizedPackageResults.has(currentKey) || (pkg?.terminalAt || 0) > 0;
    const next = wasFinalized ? current + 1 : current;
    if (pkg) {
      pkg.resultGeneration = next;
    }
    if (pkg && (wasFinalized || resetDownloadTelemetry || forceReset)) {
      if (resetDownloadTelemetry) {
        pkg.downloadStartedAt = 0;
        pkg.downloadCompletedAt = 0;
        pkg.downloadEndedAt = 0;
      }
      pkg.postProcessQueuedAt = 0;
      pkg.postProcessStartedAt = 0;
      pkg.postProcessCompletedAt = 0;
      pkg.terminalAt = 0;
      pkg.archiveOperations = [];
      pkg.remuxOperations = [];
      pkg.outputCount = 0;
      pkg.outputBaselineSignatures = undefined;
      pkg.cleanupErrorCategory = "";
      pkg.postProcessErrorCategory = "";
      for (const [id, active] of this.activeArchiveOperations) {
        if (active.packageId === packageId) {
          this.activeArchiveOperations.delete(id);
        }
      }
    }
    this.pruneFinalizedPackageResults();
    return next;
  }

  private pruneFinalizedPackageResults(): void {
    const retained = new Set(this.standalonePackageResults);
    for (const context of this.runContexts.values()) {
      for (const [packageId, generation] of context.packageGenerations) {
        retained.add(this.packageResultKey(packageId, generation));
      }
    }
    for (const pkg of Object.values(this.session.packages)) {
      retained.add(this.packageResultKey(pkg.id, this.getPackageResultGeneration(pkg.id)));
    }
    for (const key of this.finalizedPackageResults.keys()) {
      if (!retained.has(key)) {
        this.finalizedPackageResults.delete(key);
      }
    }
  }

  private createRunContext(packageIds: Iterable<string>, startedAt: number, downloadsFinished: boolean): RunLifecycleContext {
    const packageGenerations = new Map<string, number>();
    for (const packageId of packageIds) {
      packageGenerations.set(packageId, this.getPackageResultGeneration(packageId));
    }
    const context: RunLifecycleContext = {
      id: uuidv4(),
      startedAt,
      packageGenerations,
      downloadsFinished,
      remainingNotification: { snapshot: null, crossings: 0 }
    };
    this.runContexts.set(context.id, context);
    return context;
  }

  private beginActiveRunContext(packageIds: Iterable<string>, startedAt: number): RunLifecycleContext {
    const context = this.createRunContext(packageIds, startedAt, false);
    for (const [packageId, generation] of context.packageGenerations) {
      this.suppressedPackageResults.delete(this.packageResultKey(packageId, generation));
    }
    this.activeRunContextId = context.id;
    return context;
  }

  private includeRequeuedItemsInActiveRun(pkg: PackageEntry, itemIds: string[]): void {
    if (!this.session.running || this.runPackageIds.size === 0 || itemIds.length === 0 || !pkg.enabled || pkg.cancelled) {
      return;
    }
    for (const itemId of itemIds) {
      this.runItemIds.add(itemId);
    }
    if (!this.runPackageIds.has(pkg.id)) {
      this.runPackageIds.add(pkg.id);
      this.trackActiveRunPackage(pkg.id);
    }
  }

  private trackActiveRunPackage(packageId: string): void {
    let context = this.activeRunContextId ? this.runContexts.get(this.activeRunContextId) : undefined;
    if (!context && this.session.running && this.runItemIds.size > 0) {
      const startedAt = this.session.runStartedAt || nowMs();
      this.session.runStartedAt = startedAt;
      context = this.beginActiveRunContext(this.runPackageIds, startedAt);
    }
    if (context) {
      const generation = this.getPackageResultGeneration(packageId);
      context.packageGenerations.set(packageId, generation);
      this.suppressedPackageResults.delete(this.packageResultKey(packageId, generation));
    }
  }

  private untrackActiveRunPackage(packageId: string): void {
    if (!this.activeRunContextId) {
      return;
    }
    this.runContexts.get(this.activeRunContextId)?.packageGenerations.delete(packageId);
  }

  private finishActiveRunContext(packageIds: Iterable<string>, startedAt: number): RunLifecycleContext {
    const active = this.activeRunContextId ? this.runContexts.get(this.activeRunContextId) : undefined;
    const context = active || this.createRunContext(packageIds, startedAt, false);
    for (const packageId of packageIds) {
      if (!context.packageGenerations.has(packageId)) {
        context.packageGenerations.set(packageId, this.getPackageResultGeneration(packageId));
      }
    }
    context.downloadsFinished = true;
    if (this.activeRunContextId === context.id) {
      this.activeRunContextId = null;
    }
    return context;
  }

  private stopActiveRunContext(packageIds: Iterable<string>, startedAt: number): RunLifecycleContext {
    const active = this.activeRunContextId ? this.runContexts.get(this.activeRunContextId) : undefined;
    const context = active || this.createRunContext(packageIds, startedAt, false);
    for (const packageId of packageIds) {
      if (!context.packageGenerations.has(packageId)) {
        context.packageGenerations.set(packageId, this.getPackageResultGeneration(packageId));
      }
    }
    for (const [packageId, generation] of context.packageGenerations) {
      const key = this.packageResultKey(packageId, generation);
      this.standalonePackageResults.delete(key);
      this.suppressedPackageResults.add(key);
    }
    this.runContexts.delete(context.id);
    if (this.activeRunContextId === context.id) {
      this.activeRunContextId = null;
    }
    return context;
  }

  private isPackageResultTracked(packageId: string, generation: number): boolean {
    const key = this.packageResultKey(packageId, generation);
    if (this.standalonePackageResults.has(key)) {
      return true;
    }
    for (const context of this.runContexts.values()) {
      if (context.packageGenerations.get(packageId) === generation) {
        return true;
      }
    }
    return false;
  }

  private trackStandalonePackageResult(packageId: string): void {
    const generation = this.getPackageResultGeneration(packageId);
    const key = this.packageResultKey(packageId, generation);
    if (this.suppressedPackageResults.has(key) || this.isPackageResultTracked(packageId, generation)) {
      return;
    }
    this.standalonePackageResults.add(key);
  }

  private reactivateStandalonePackageResult(packageId: string): void {
    const generation = this.getPackageResultGeneration(packageId);
    const key = this.packageResultKey(packageId, generation);
    this.suppressedPackageResults.delete(key);
    if (!this.isPackageResultTracked(packageId, generation)) {
      this.standalonePackageResults.add(key);
    }
  }

  private suppressStandalonePackageResults(): void {
    for (const key of this.standalonePackageResults) {
      this.suppressedPackageResults.add(key);
    }
    this.standalonePackageResults.clear();
  }

  private trackPackagePostProcessResult(packageId: string): void {
    const generation = this.getPackageResultGeneration(packageId);
    const key = this.packageResultKey(packageId, generation);
    for (const context of this.runContexts.values()) {
      if (context.packageGenerations.get(packageId) === generation) {
        return;
      }
    }
    if (this.suppressedPackageResults.has(key)) {
      return;
    }
    if (this.activeRunContextId) {
      this.trackActiveRunPackage(packageId);
    } else if (!this.isPackageResultTracked(packageId, generation)) {
      this.standalonePackageResults.add(key);
    }
  }

  private queueNotificationEvent(notification: NotificationEvent): void {
    if (!this.enqueueNotificationCallback || !String(this.settings.notifyUrl || "").trim()) {
      return;
    }
    this.notificationEnqueueChain = this.notificationEnqueueChain
      .then(() => this.enqueueNotificationCallback?.(notification))
      .then(() => undefined)
      .catch((error) => {
        logger.warn(`Notification konnte nicht eingereiht werden: ${compactErrorText(error)}`);
      });
  }

  private buildRunRemainingSnapshot(): RunRemainingSnapshot {
    const openPackages = new Set<string>();
    let remainingBytes = 0;
    let openItems = 0;
    let unknownCount = 0;
    let finalizingItems = 0;
    let speedBps = 0;
    for (const itemId of this.runItemIds) {
      const item = this.session.items[itemId];
      if (!item || isFinishedStatus(item.status)) {
        continue;
      }
      const pkg = this.session.packages[item.packageId];
      if (!pkg || pkg.cancelled || !pkg.enabled) {
        continue;
      }
      if ((item.status === "downloading" || item.status === "integrity_check")
        && item.totalBytes !== null
        && item.totalBytes > 0
        && item.downloadedBytes >= item.totalBytes) {
        finalizingItems += 1;
        continue;
      }
      openItems += 1;
      openPackages.add(pkg.id);
      speedBps += Math.max(0, Math.floor(item.speedBps));
      if (item.totalBytes === null) {
        unknownCount += 1;
      } else {
        remainingBytes += Math.max(0, item.totalBytes - item.downloadedBytes);
      }
    }
    if (!this.session.running || this.session.paused) {
      speedBps = 0;
    }
    const etaSeconds = unknownCount === 0 && speedBps > 0
      ? Math.ceil(remainingBytes / speedBps)
      : remainingBytes === 0 && unknownCount === 0
        ? 0
        : -1;
    return {
      remainingBytes,
      openItems,
      openPackages: openPackages.size,
      unknownCount,
      finalizingItems,
      speedBps,
      etaSeconds
    };
  }

  private evaluateRemainingNotification(): void {
    if (!this.settings.notifyOnRemainingBelow) {
      return;
    }
    const context = this.activeRunContextId ? this.runContexts.get(this.activeRunContextId) : undefined;
    if (!context || context.downloadsFinished) {
      return;
    }
    const now = nowMs();
    if (this.session.running && now - this.lastRemainingNotificationEvalAt < 1000) {
      return;
    }
    this.lastRemainingNotificationEvalAt = now;
    const current = this.buildRunRemainingSnapshot();
    if (current.finalizingItems > 0) {
      return;
    }
    const previous = context.remainingNotification.snapshot;
    context.remainingNotification.snapshot = current;
    const thresholdBytes = this.settings.notifyRemainingThresholdGb * 1024 ** 3;
    const decision = evaluateRemainingThreshold(previous, current, thresholdBytes);
    if (!decision.emit) {
      return;
    }
    context.remainingNotification.crossings += 1;
    this.queueNotificationEvent(buildRemainingThresholdNotificationEvent(
      context.id,
      context.remainingNotification.crossings,
      current,
      thresholdBytes,
      nowMs()
    ));
  }

  private queueSuccessfulPackageResult(envelope: PackageResultEnvelope): void {
    const key = this.packageResultKey(envelope.result.packageId, envelope.generation);
    this.successDigestResults.set(key, envelope);
    if (this.notificationsShuttingDown) {
      this.flushPackageSuccessDigest();
      return;
    }
    if (this.successDigestTimer) {
      return;
    }
    this.successDigestTimer = setTimeout(() => {
      this.successDigestTimer = null;
      this.flushPackageSuccessDigest();
    }, 2 * 60 * 1000);
    this.successDigestTimer.unref?.();
  }

  private flushPackageSuccessDigest(createdAt = nowMs()): void {
    if (this.successDigestTimer) {
      clearTimeout(this.successDigestTimer);
      this.successDigestTimer = null;
    }
    if (this.successDigestResults.size === 0) {
      return;
    }
    const envelopes = [...this.successDigestResults.values()];
    this.successDigestResults.clear();
    for (const notification of buildPackageDigestEvents(envelopes, createdAt)) {
      this.queueNotificationEvent(notification);
    }
  }

  private getPackageHistoryProvider(pkg: PackageEntry, items: DownloadItem[]): DebridProvider | null {
    const providers = [...new Set([
      ...(pkg.cleanedProviders || []),
      ...items.map((item) => item.provider).filter(Boolean) as DebridProvider[]
    ])];
    return providers.length === 1 ? providers[0] : null;
  }

  private hasOnlyDeletedExtractFailures(pkg: PackageEntry): boolean {
    const items = pkg.itemIds.map((itemId) => this.session.items[itemId]);
    return items.length > 0
      && items.every((item) => Boolean(item) && item.status === "completed" && isListCleanupDoneLabel(item.fullStatus || ""))
      && items.some((item) => isDeletedExtractFailureLabel(item?.fullStatus || ""));
  }

  private hasPackageLifecycleWork(packageId: string): boolean {
    if ([...this.activeTasks.values()].some((task) => task.packageId === packageId)) {
      return true;
    }
    return this.packagePostProcessTasks.has(packageId)
      || this.hasDeferredPostProcessPending(packageId)
      || (this.packageHybridPostProcessTasks.get(packageId)?.size || 0) > 0
      || this.packageFileOpChain.has(packageId)
      || this.packageDiskRetryAfterByPackage.has(packageId)
      || (this.activeRemuxCountByPackage.get(packageId) || 0) > 0;
  }

  private tryFinalizePackageResult(packageId: string): PackageResult | null {
    if (this.shutdownPrepared || this.interruptedDeferredPackages.has(packageId)) return null;
    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return null;
    }
    const generation = this.getPackageResultGeneration(packageId);
    const key = this.packageResultKey(packageId, generation);
    if (this.suppressedPackageResults.has(key)) {
      return null;
    }
    if (!this.runPackageIds.has(packageId) && !this.isPackageResultTracked(packageId, generation)) {
      return null;
    }
    const items = pkg.itemIds.map((itemId) => this.session.items[itemId]).filter(Boolean) as DownloadItem[];
    if (items.some((item) => !isFinishedStatus(item.status)) || this.hasPackageLifecycleWork(packageId)) {
      return null;
    }
    const existing = this.finalizedPackageResults.get(key);
    if (existing) {
      return existing;
    }
    const completedAt = nowMs();
    if (!(pkg.downloadEndedAt || 0)) {
      pkg.downloadEndedAt = completedAt;
    }
    pkg.postProcessCompletedAt = completedAt;
    pkg.terminalAt = completedAt;
    const result = finalizePackageResult({
      package: pkg,
      items,
      archiveOperations: pkg.archiveOperations,
      remuxOperations: pkg.remuxOperations,
      outputCount: pkg.outputCount,
      cleanupErrorCategory: pkg.cleanupErrorCategory,
      postProcessErrorCategory: pkg.postProcessErrorCategory
    });
    this.finalizedPackageResults.set(key, result);
    const hasExtractError = items.some((item) => item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""));
    pkg.status = (result.status === "partial" || hasExtractError) ? "failed" : result.status;
    pkg.updatedAt = completedAt;
    if (this.onHistoryEntryCallback) {
      this.historyRecordedPackages.add(packageId);
      this.onHistoryEntryCallback(buildHistoryEntry(result, {
        generation,
        outputDir: pkg.outputDir,
        urls: [...new Set([...(pkg.cleanedUrls || []), ...items.map((item) => item.url).filter(Boolean)])],
        provider: this.getPackageHistoryProvider(pkg, items)
      }));
    }
    const envelope = { generation, result };
    if (result.status === "completed") {
      if (this.settings.notifyOnPackageCompleted) {
        if (this.settings.notifyPackageSuccessMode === "individual") {
          this.queueNotificationEvent(buildPackageNotificationEvent(envelope, completedAt));
        } else {
          this.queueSuccessfulPackageResult(envelope);
        }
      }
    } else if (this.settings.notifyOnPackageFailed) {
      this.queueNotificationEvent(buildPackageNotificationEvent(envelope, completedAt));
    }
    this.persistSoon();
    this.emitState();
    this.standalonePackageResults.delete(key);
    this.tryFinalizeRunResults();
    return result;
  }

  private tryFinalizeRunResults(): void {
    for (const context of [...this.runContexts.values()]) {
      if (!context.downloadsFinished) {
        continue;
      }
      const packageResults: PackageResult[] = [];
      let complete = true;
      for (const [packageId, generation] of context.packageGenerations) {
        const result = this.finalizedPackageResults.get(this.packageResultKey(packageId, generation));
        if (!result) {
          complete = false;
          break;
        }
        packageResults.push(result);
      }
      if (!complete) {
        continue;
      }
      const result = buildRunResult({
        id: context.id,
        stopped: false,
        startedAt: context.startedAt,
        completedAt: nowMs(),
        packages: packageResults,
        totalPackages: context.packageGenerations.size
      });
      this.flushPackageSuccessDigest(result.completedAt);
      if (this.settings.notifyOnRunFinished) {
        this.queueNotificationEvent(buildRunNotificationEvent(result));
      }
      this.runContexts.delete(context.id);
    }
    this.pruneFinalizedPackageResults();
  }

  private refreshPackageStatus(pkg: PackageEntry): void {
    let pending = 0;
    let success = 0;
    let failed = 0;
    let cancelled = 0;
    let extractFailed = 0;
    let total = 0;
    for (const itemId of pkg.itemIds) {
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      total += 1;
      const s = item.status;
      if (s === "completed") {
        success += 1;
        if (isExtractErrorLabel(item.fullStatus || "")) {
          extractFailed += 1;
        }
      } else if (s === "failed") {
        failed += 1;
      } else if (s === "cancelled") {
        cancelled += 1;
      } else {
        pending += 1;
      }
    }
    if (total === 0) {
      return;
    }

    if (pending > 0) {
      pkg.status = pkg.enabled ? "queued" : "paused";
      pkg.updatedAt = nowMs();
      return;
    }

    if (!(pkg.downloadEndedAt || 0)) {
      pkg.downloadEndedAt = nowMs();
    }
    if (failed > 0 || extractFailed > 0) {
      pkg.status = "failed";
    } else if (cancelled > 0) {
      pkg.status = success > 0 ? "completed" : "cancelled";
    } else if (success > 0) {
      pkg.status = "completed";
    }
    pkg.updatedAt = nowMs();
    this.tryFinalizePackageResult(pkg.id);
  }

  private cachedSpeedLimitKbps = 0;

  private cachedSpeedLimitAt = 0;

  private globalSpeedLimitNextAt = 0;

  private failedExtractionCleanupRunning = false;

  private staleOrphanSweepRunning = false;

  private activeRemuxCountByPackage = new Map<string, number>();

  private activeRemuxDirs = new Map<string, { dir: string; count: number }>();

  private activeRemuxFilePaths = new Set<string>();

  private isProtectedWorkspaceRoot(dirPath: string): boolean {
    if (!dirPath) {
      return false;
    }
    const targetKey = pathKey(path.resolve(dirPath));
    for (const root of [this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]) {
      const trimmed = String(root || "").trim();
      if (trimmed && pathKey(path.resolve(trimmed)) === targetKey) {
        return true;
      }
    }
    return false;
  }

  private hasActiveRemuxOverlappingDir(packageId: string, dirPath: string): boolean {
    if ((this.activeRemuxCountByPackage.get(packageId) || 0) > 0) {
      return true;
    }
    if (!dirPath) {
      return false;
    }
    const resolvedTarget = path.resolve(dirPath);
    const targetKey = pathKey(resolvedTarget);
    for (const [activeKey, entry] of this.activeRemuxDirs.entries()) {
      if (entry.count <= 0) continue;
      if (
        activeKey === targetKey
        || isPathInsideDir(entry.dir, resolvedTarget)
        || isPathInsideDir(resolvedTarget, entry.dir)
      ) {
        return true;
      }
    }
    for (const [activePkgId, count] of this.activeRemuxCountByPackage.entries()) {
      if (count <= 0) continue;
      const activePkg = this.session.packages[activePkgId];
      if (!activePkg?.extractDir) continue;
      const activeDir = path.resolve(activePkg.extractDir);
      if (
        pathKey(activeDir) === targetKey
        || isPathInsideDir(activeDir, resolvedTarget)
        || isPathInsideDir(resolvedTarget, activeDir)
      ) {
        return true;
      }
    }
    return false;
  }

  private hasActiveDownloadForPackage(packageId: string): boolean {
    for (const active of this.activeTasks.values()) {
      if (active.packageId === packageId) {
        return true;
      }
    }
    return false;
  }

  private shouldKeepExtractRoot(
    packageId: string,
    pkg: PackageEntry,
    extractDir: string,
    options: { excludeOwnHybridTask?: boolean } = {}
  ): boolean {
    if (this.isProtectedWorkspaceRoot(extractDir)) {
      return true;
    }
    if (
      this.packagePostProcessTasks.has(packageId)
      || this.hybridExtractRequeue.has(packageId)
      || pkg.status === "extracting"
      || pkg.status === "downloading"
      || this.hasActiveDownloadForPackage(packageId)
    ) {
      return true;
    }
    if ((this.packageDeferredPostProcessTasks.get(packageId)?.size || 0) > 0) {
      return true;
    }
    const deferredController = this.packageDeferredPostProcessAbortControllers.get(packageId);
    if (deferredController && !deferredController.signal.aborted) {
      return true;
    }
    const minHybridCount = options.excludeOwnHybridTask ? 1 : 0;
    if ((this.packageHybridPostProcessTasks.get(packageId)?.size || 0) > minHybridCount) {
      return true;
    }
    const hybridControllers = this.packageHybridPostProcessControllers.get(packageId);
    if (hybridControllers) {
      let activeHybrid = 0;
      for (const controller of hybridControllers) {
        if (!controller.signal.aborted) {
          activeHybrid += 1;
        }
      }
      if (activeHybrid > minHybridCount) {
        return true;
      }
    }
    return false;
  }

  private async canRemoveHybridArtifact(pkg: PackageEntry, filePath: string): Promise<boolean> {
    if (isArchiveLikePath(filePath)) {
      return false;
    }
    const targetKey = pathKey(filePath);
    for (const item of Object.values(this.session.items)) {
      if (item?.targetPath && pathKey(item.targetPath) === targetKey) {
        return false;
      }
    }
    for (const claimed of this.claimedTargetPathByItem.values()) {
      if (claimed && pathKey(claimed) === targetKey) {
        return false;
      }
    }
    const root = this.mediaExtractionRoot(pkg, filePath);
    if (root && await isVerifiedExtractionOutput(root, filePath)) {
      return true;
    }
    const extractEqualsOutput = Boolean(pkg.extractDir && pkg.outputDir && pathKey(pkg.extractDir) === pathKey(pkg.outputDir));
    if (extractEqualsOutput || this.isProtectedWorkspaceRoot(pkg.extractDir)) {
      return false;
    }
    try {
      const stat = await fs.promises.stat(toWindowsLongPathIfNeeded(filePath));
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs < -50 || (this.fileStabilizeMinAgeMs > 0 && ageMs < this.fileStabilizeMinAgeMs)) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  private async runHybridArtifactCleanup(pkg: PackageEntry, shouldAbort?: () => boolean): Promise<void> {
    if (!pkg.extractDir || shouldAbort?.()) {
      return;
    }
    const shouldRemoveFile = (filePath: string): Promise<boolean> => this.canRemoveHybridArtifact(pkg, filePath);
    if (this.settings.removeLinkFilesAfterExtract && !shouldAbort?.()) {
      const removedLinks = await removeDownloadLinkArtifacts(pkg.extractDir, { shouldAbort, shouldRemoveFile });
      if (removedLinks > 0) {
        logger.info(`Hybrid Link-Cleanup: pkg=${pkg.name}, entfernt=${removedLinks}`);
      }
    }
    if (this.settings.removeSamplesAfterExtract && !shouldAbort?.()) {
      const removedSamples = await removeSampleArtifacts(pkg.extractDir, { shouldAbort, shouldRemoveFile });
      if (removedSamples.files > 0 || removedSamples.dirs > 0) {
        logger.info(`Hybrid Sample-Cleanup: pkg=${pkg.name}, files=${removedSamples.files}, dirs=${removedSamples.dirs}`);
      }
    }
  }

  private cleanupIdleHybridExtractRoot(packageId: string): void {
    const pkg = this.session.packages[packageId];
    if (!pkg || !this.settings.hybridExtract || !this.settings.collectMkvToLibrary) {
      return;
    }
    if (!pkg.extractDir || !pkg.outputDir || pathKey(pkg.extractDir) === pathKey(pkg.outputDir)) {
      return;
    }
    if (this.areAllPackageItemRefsFinished(pkg)) {
      return;
    }
    if (this.shouldKeepExtractRoot(packageId, pkg, pkg.extractDir)) {
      return;
    }
    void this.chainPackageFileOp(packageId, async () => {
      const currentPkg = this.session.packages[packageId];
      if (!currentPkg || currentPkg !== pkg) {
        return;
      }
      const shouldStop = (): boolean => (
        this.healthShuttingDown
        || this.session.packages[packageId] !== currentPkg
        || this.shouldKeepExtractRoot(packageId, currentPkg, currentPkg.extractDir)
      );
      if (shouldStop()) {
        return;
      }
      if (!await this.existsAsync(currentPkg.extractDir)) {
        return;
      }
      if (shouldStop() || await this.directoryHasAnyFiles(currentPkg.extractDir)) {
        return;
      }
      if (shouldStop()) {
        return;
      }
      const removedDirs = await this.removeEmptyDirectoryTree(currentPkg.extractDir, {
        keepRoot: shouldStop,
        shouldAbort: shouldStop
      });
      if (removedDirs > 0) {
        logger.info(`Hybrid-Extract entfernte leeren Entpack-Ordner: pkg=${currentPkg.name}, dir=${currentPkg.extractDir}, entfernt=${removedDirs}`);
      }
    }).catch(() => {});
  }

  private globalSpeedLimitGeneration = 0;

  private resetGlobalSpeedLimitState(): void {
    this.globalSpeedLimitGeneration += 1;
    this.globalSpeedLimitNextAt = 0;
  }

  private getEffectiveProxyWorkerSpeedLimitBps(): number {
    const limitKbps = this.getEffectiveSpeedLimitKbps();
    return limitKbps > 0 ? speedLimitBytesPerSecond(limitKbps) : 0;
  }

  private syncProxyWorkerControlState(): void {
    const speedLimitBps = this.getEffectiveProxyWorkerSpeedLimitBps();
    configureProxyWorker({
      totalConnectionLimit: this.settings.proxyConnectionsPerDownload,
      speedLimitBps,
      paused: Boolean(this.session.paused)
    });
    setProxyWorkerSpeedLimit(speedLimitBps);
  }

  private getEffectiveSpeedLimitKbps(): number {
    if (!this.settings.speedLimitEnabled && this.settings.bandwidthSchedules.length === 0) {
      return 0;
    }
    const now = nowMs();
    if (now - this.cachedSpeedLimitAt < 2000) {
      return this.cachedSpeedLimitKbps;
    }
    this.cachedSpeedLimitAt = now;
    const schedules = this.settings.bandwidthSchedules;
    if (schedules.length > 0) {
      const hour = new Date().getHours();
      let allDayLimit: number | null = null;
      for (const entry of schedules) {
        if (!entry.enabled) {
          continue;
        }
        if (entry.startHour === entry.endHour) {
          if (allDayLimit === null) {
            allDayLimit = entry.speedLimitKbps;
          }
          continue;
        }
        const wraps = entry.startHour > entry.endHour;
        const inRange = wraps
          ? hour >= entry.startHour || hour < entry.endHour
          : hour >= entry.startHour && hour < entry.endHour;
        if (inRange) {
          this.cachedSpeedLimitKbps = entry.speedLimitKbps;
          return this.cachedSpeedLimitKbps;
        }
      }
      if (allDayLimit !== null) {
        this.cachedSpeedLimitKbps = allDayLimit;
        return this.cachedSpeedLimitKbps;
      }
    }
    if (this.settings.speedLimitEnabled && this.settings.speedLimitKbps > 0) {
      this.cachedSpeedLimitKbps = this.settings.speedLimitKbps;
      return this.cachedSpeedLimitKbps;
    }
    this.cachedSpeedLimitKbps = 0;
    return 0;
  }

  private async applyGlobalSpeedLimit(chunkBytes: number, bytesPerSecond: number, active?: ActiveTask): Promise<void> {
    const signal = active?.abortController.signal;
    if (signal?.aborted) {
      throw new Error("aborted:speed_limit");
    }
    const generation = this.globalSpeedLimitGeneration;
    const now = nowMs();
    const startAt = Math.max(this.globalSpeedLimitNextAt, now - GLOBAL_SPEED_LIMIT_BURST_MS);
    this.globalSpeedLimitNextAt = startAt + (chunkBytes * 1000) / bytesPerSecond;
    const waitMs = startAt - now;
    if (waitMs < 1) {
      return;
    }
    const releaseAt = now + waitMs;
    if (active) {
      active.blockedOnThrottleUntil = Math.max(active.blockedOnThrottleUntil || 0, releaseAt);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(new Error("aborted:speed_limit"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      if (active && active.blockedOnThrottleUntil === releaseAt) {
        active.blockedOnThrottleUntil = 0;
      }
    }
    if (generation !== this.globalSpeedLimitGeneration) {
      throw new Error("aborted:speed_limit_generation");
    }
  }

  private async applySpeedLimit(chunkBytes: number, localWindowBytes: number, localWindowStarted: number, active?: ActiveTask): Promise<void> {
    const signal = active?.abortController.signal;
    const limitKbps = this.getEffectiveSpeedLimitKbps();
    if (limitKbps <= 0) {
      return;
    }
    const bytesPerSecond = speedLimitBytesPerSecond(limitKbps);
    const now = nowMs();
    const elapsed = Math.max((now - localWindowStarted) / 1000, 0.1);
    if (this.settings.speedLimitMode === "per_download") {
      const projected = localWindowBytes + chunkBytes;
      const allowed = bytesPerSecond * elapsed;
      if (projected > allowed) {
        const sleepMs = Math.ceil(((projected - allowed) / bytesPerSecond) * 1000);
        if (sleepMs > 0) {
          const boundedSleepMs = Math.min(300, sleepMs);
          if (active) {
            active.blockedOnThrottleUntil = nowMs() + boundedSleepMs;
          }
          try {
            await new Promise<void>((resolve, reject) => {
              let timer: NodeJS.Timeout | null = setTimeout(() => {
                timer = null;
                signal?.removeEventListener("abort", onAbort);
                resolve();
              }, boundedSleepMs);

              const onAbort = (): void => {
                if (timer) {
                  clearTimeout(timer);
                  timer = null;
                }
                signal?.removeEventListener("abort", onAbort);
                reject(new Error("aborted:speed_limit"));
              };

              if (signal) {
                if (signal.aborted) {
                  onAbort();
                  return;
                }
                signal.addEventListener("abort", onAbort, { once: true });
              }
            });
          } finally {
            if (active) {
              active.blockedOnThrottleUntil = 0;
            }
          }
        }
      }
      return;
    }

    await this.applyGlobalSpeedLimit(chunkBytes, bytesPerSecond, active);
  }

  private async findReadyArchiveSets(pkg: PackageEntry): Promise<Set<string>> {
    const ready = new Set<string>();
    if (!pkg.outputDir) {
      return ready;
    }
    try {
      await fs.promises.access(pkg.outputDir);
    } catch {
      return ready;
    }

    const completedPaths = new Set<string>();
    const pendingPaths = new Set<string>();
    for (const itemId of pkg.itemIds) {
      const item = this.session.items[itemId];
      if (!item) {
        continue;
      }
      if (item.status === "completed" && item.targetPath) {
        completedPaths.add(pathKey(item.targetPath));
      } else {
        if (item.targetPath) {
          pendingPaths.add(pathKey(item.targetPath));
        }
        if (item.fileName && pkg.outputDir) {
          pendingPaths.add(pathKey(path.join(pkg.outputDir, item.fileName)));
        }
      }
    }
    if (completedPaths.size === 0) {
      return ready;
    }

    const candidates = await findArchiveCandidates(pkg.outputDir);
    if (candidates.length === 0) {
      return ready;
    }

    let dirFiles: string[] | undefined;
    try {
      dirFiles = (await fs.promises.readdir(pkg.outputDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return ready;
    }

    const packageItems = pkg.itemIds
      .map((itemId) => this.session.items[itemId])
      .filter(Boolean) as DownloadItem[];

    const KNOWN_PACKAGE_FILE_EXT_RE = /\.(?:rar|r\d{2,3}|zip|z\d{2,3}|7z|\d{3}|rev|sfv|nfo|txt|mkv|mp4|avi|mov|wmv|m4v|ts|iso|srt|sub|idx)$/i;
    const isNumberedMultipartEntry = (name: string): boolean =>
      /\.part0*1\.rar$/i.test(name) || /\.(?:zip|7z)\.001$/i.test(name) || /\.001$/i.test(name);
    const hasUnresolvedPendingItem = packageItems.some((item) => {
      if (item.status === "completed") return false;
      const candidateName = path.basename(item.targetPath || item.fileName || "");
      return !candidateName || looksLikeOpaqueFilename(candidateName) || !KNOWN_PACKAGE_FILE_EXT_RE.test(candidateName);
    });

    const packageItemNames = packageItems.map((item) => path.basename(item.targetPath || item.fileName || ""));
    const pendingBaseNames: string[] = [];
    for (const pendingPath of pendingPaths) {
      pendingBaseNames.push(path.basename(pendingPath).toLowerCase());
    }

    for (const candidate of candidates) {
      const candidateBase = path.basename(candidate);
      const numberedMultipart = isNumberedMultipartEntry(candidateBase);
      const aliases = planRarVolumeAliases(candidateBase, packageItemNames);
      if (aliases.length > 0 && resolveArchiveItemsFromList(candidateBase, packageItems).some(item => item.status !== "completed")) {
        continue;
      }
      const partsOnDisk = collectArchiveCleanupTargets(candidate, dirFiles);
      const allPartsCompleted = partsOnDisk.every((part) => completedPaths.has(pathKey(part)));
      if (allPartsCompleted) {
        if (numberedMultipart && pendingPaths.size > 0 && (partsOnDisk.length < 2 || hasUnresolvedPendingItem)) {
          continue;
        }
        const candidateStem = candidateBase.toLowerCase();
        let hasUnstartedParts = false;
        for (let i = 0; i < pendingBaseNames.length; i += 1) {
          if (this.looksLikeArchivePart(pendingBaseNames[i], candidateStem)) {
            hasUnstartedParts = true;
            break;
          }
        }
        if (hasUnstartedParts) {
          continue;
        }
        ready.add(pathKey(candidate));
        continue;
      }

      if (numberedMultipart && pendingPaths.size > 0 && (partsOnDisk.length < 2 || hasUnresolvedPendingItem)) {
        continue;
      }

      const archiveItems = resolveArchiveItemsFromList(candidateBase, packageItems);
      if (archiveItems.length === 0) {
        continue;
      }
      const hasActiveArchiveItem = archiveItems.some((item) =>
        item.status === "downloading" || item.status === "validating" || item.status === "integrity_check"
      );
      if (hasActiveArchiveItem) {
        continue;
      }
      const allArchiveItemsReadyOnDisk = (await Promise.all(archiveItems.map((item) => inspectPackageItemDiskStateAsync(pkg, item)))).every((state) => state.reason === "ok");
      if (!allArchiveItemsReadyOnDisk) {
        continue;
      }
      const nonCompletedCount = archiveItems.filter((item) => item.status !== "completed").length;
      logger.info(`Hybrid-Extract Disk-Fallback: ${path.basename(candidate)} (${nonCompletedCount} Part(s) laut Session ohne completed-Status)`);
      ready.add(pathKey(candidate));
      continue;
    }

    return ready;
  }

  private findItemByDiskPath(pkg: PackageEntry, diskPath: string): DownloadItem | undefined {
    const key = pathKey(diskPath);
    for (const itemId of pkg.itemIds) {
      const item = this.session.items[itemId];
      if (!item) continue;
      if (item.targetPath && pathKey(item.targetPath) === key) return item;
      if (item.fileName && pkg.outputDir && pathKey(path.join(pkg.outputDir, item.fileName)) === key) return item;
    }
    return undefined;
  }

  private looksLikeArchivePart(fileName: string, entryPointName: string): boolean {
    const lowerFile = fileName.toLowerCase();
    const lowerEntry = entryPointName.toLowerCase();
    const multipartMatch = lowerEntry.match(/^(.*)\.part0*1\.rar$/);
    if (multipartMatch) {
      const prefix = multipartMatch[1];
      const filePart = lowerFile.match(/^(.*)\.part\d+\.rar$/);
      if (!filePart) {
        return false;
      }
      if (filePart[1] === prefix) {
        return true;
      }
      const canonEntry = canonicalizeArchiveStem(prefix);
      return canonEntry.length > 0 && canonicalizeArchiveStem(filePart[1]) === canonEntry;
    }
    if (lowerEntry.endsWith(".rar") && !/\.part\d+\.rar$/.test(lowerEntry)) {
      const stem = lowerEntry.slice(0, -4);
      const fileRar = lowerFile.match(/^(.*)\.r(?:ar|\d{2,3})$/);
      if (!fileRar) {
        return false;
      }
      if (fileRar[1] === stem) {
        return true;
      }
      const canonEntry = canonicalizeArchiveStem(stem);
      return canonEntry.length > 0 && canonicalizeArchiveStem(fileRar[1]) === canonEntry;
    }
    if (lowerEntry.endsWith(".zip.001")) {
      const stem = lowerEntry.slice(0, -8);
      if (!lowerFile.startsWith(`${stem}.zip`)) return false;
      const tail = lowerFile.slice(stem.length + 4);
      return tail === "" || /^\.\d+$/.test(tail);
    }
    if (lowerEntry.endsWith(".7z.001")) {
      const stem = lowerEntry.slice(0, -7);
      if (!lowerFile.startsWith(`${stem}.7z`)) return false;
      const tail = lowerFile.slice(stem.length + 3);
      return tail === "" || /^\.\d+$/.test(tail);
    }
    if (lowerEntry.endsWith(".001") && !lowerEntry.endsWith(".zip.001") && !lowerEntry.endsWith(".7z.001")) {
      const stem = lowerEntry.slice(0, -4);
      return lowerFile.length === stem.length + 4
        && lowerFile.startsWith(`${stem}.`)
        && /^\d{3}$/.test(lowerFile.slice(stem.length + 1));
    }
    return false;
  }

  private async resolveArchivePartCount(archivePath: string, preloadedDirFiles?: readonly string[]): Promise<number> {
    const directoryFiles = preloadedDirFiles
      ?? await fs.promises.readdir(path.dirname(archivePath)).catch(() => [] as string[]);
    const entryPointName = path.basename(archivePath);
    let count = 0;
    for (let i = 0; i < directoryFiles.length; i += 1) {
      if (this.looksLikeArchivePart(directoryFiles[i], entryPointName)) {
        count += 1;
      }
    }
    return Math.max(1, count);
  }

  private recordArchiveOperation(
    pkg: PackageEntry,
    progress: ExtractProgressUpdate,
    items: DownloadItem[],
    errorCategory = "",
    validatedPartCount?: number
  ): void {
    if (!progress.archiveName || progress.phase === "preparing") {
      return;
    }
    const observedAt = nowMs();
    const durationMs = Math.max(0, Math.floor(Number(progress.elapsedMs) || 0));
    const itemIds = [...new Set(items.map((item) => item.id))];
    const archivePath = String((progress as ExtractProgressUpdate & { archivePath?: string }).archivePath || "").trim();
    const cacheKey = `${pkg.id}:${archivePath || `${progress.archiveName}:${itemIds.length}:${itemIds[0] || ""}`}`;
    let id = this.archiveOperationIdCache.get(cacheKey);
    if (!id) {
      const itemProvenance = archivePath
        ? []
        : items
          .map((item) => String(item.targetPath || item.id).replace(/\\/g, "/").toLocaleLowerCase("de-DE"))
          .sort();
      const archiveIdentity = archivePath
        ? path.resolve(archivePath).replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("de-DE")
        : itemProvenance.length > 0
          ? itemProvenance.join("|")
          : progress.archiveName.normalize("NFC").toLocaleLowerCase("de-DE");
      id = `${pkg.id}.${createHash("sha256").update(archiveIdentity).digest("hex").slice(0, 24)}`;
      this.archiveOperationIdCache.set(cacheKey, id);
    }
    if (progress.archiveDone === true && progress.archiveSkipped === true) {
      this.activeArchiveOperations.delete(id);
      pkg.archiveOperations = (pkg.archiveOperations || []).filter((operation) => operation.id !== id);
      this.persistSoon();
      return;
    }
    const liveActive = this.activeArchiveOperations.get(id)?.operation;
    const active = liveActive || pkg.archiveOperations?.find((operation) => operation.id === id);
    const partCount = Math.max(0, Math.floor(Number(validatedPartCount ?? itemIds.length) || 0));
    if (progress.archiveDone !== true) {
      if (!liveActive) {
        const operation: ArchiveOperationMetric = {
          id,
          name: progress.archiveName,
          itemIds,
          partCount,
          startedAt: Math.max(0, observedAt - durationMs),
          completedAt: observedAt,
          durationMs,
          status: "cancelled",
          errorCategory: ""
        };
        this.activeArchiveOperations.set(id, {
          packageId: pkg.id,
          operation
        });
        this.upsertArchiveOperation(pkg, operation);
        this.persistSoon();
      }
      return;
    }
    const completedAt = observedAt;
    const startedAt = active?.startedAt || Math.max(0, completedAt - durationMs);
    const operation: ArchiveOperationMetric = {
      id,
      name: progress.archiveName,
      itemIds,
      partCount,
      startedAt,
      completedAt,
      durationMs: durationMs > 0 ? durationMs : Math.max(0, completedAt - startedAt),
      status: progress.archiveSuccess === false ? "failed" : "completed",
      errorCategory: progress.archiveSuccess === false ? projectPackageFailureCategory("extract", errorCategory) : ""
    };
    this.activeArchiveOperations.delete(id);
    this.upsertArchiveOperation(pkg, operation);
  }

  private upsertArchiveOperation(pkg: PackageEntry, operation: ArchiveOperationMetric): void {
    const operations = [...(pkg.archiveOperations || [])];
    const existingIndex = operations.findIndex((entry) => entry.id === operation.id);
    if (existingIndex >= 0) {
      operations[existingIndex] = operation;
    } else {
      operations.push(operation);
    }
    pkg.archiveOperations = operations;
  }

  private upsertRemuxOperation(pkg: PackageEntry, operation: RemuxOperationMetric): void {
    const key = stripDualLangMarker(operation.fileName || "").toLowerCase();
    const existing = pkg.remuxOperations || [];
    if (!key) {
      pkg.remuxOperations = [...existing, operation];
      return;
    }
    const next: RemuxOperationMetric[] = [];
    let replaced = false;
    for (const entry of existing) {
      if (stripDualLangMarker(entry.fileName || "").toLowerCase() === key) {
        if (!replaced) {
          next.push(operation);
          replaced = true;
        }
        continue;
      }
      next.push(entry);
    }
    if (!replaced) {
      next.push(operation);
    }
    pkg.remuxOperations = next;
  }

  private finalizeActiveArchiveOperations(pkg: PackageEntry): void {
    const completedAt = nowMs();
    for (const [id, active] of this.activeArchiveOperations) {
      if (active.packageId !== pkg.id) {
        continue;
      }
      this.activeArchiveOperations.delete(id);
      this.upsertArchiveOperation(pkg, {
        ...active.operation,
        completedAt,
        durationMs: Math.max(active.operation.durationMs, completedAt - active.operation.startedAt),
        status: "cancelled",
        errorCategory: ""
      });
    }
  }

  private async flushExtractedMediaBatchToLibrary(
    packageId: string,
    pkg: PackageEntry,
    shouldAbort: () => boolean
  ): Promise<void> {
    if (shouldAbort()) {
      return;
    }
    await this.chainPackageFileOp(packageId, async () => {
      await this.autoRenameExtractedVideoFilesImpl(pkg.extractDir, pkg, shouldAbort, true);
      if (!this.settings.keepGermanAudioOnly && this.settings.collectMkvToLibrary && !shouldAbort()) {
        await this.runHybridArtifactCleanup(pkg, shouldAbort);
        await this.collectMkvFilesToLibrary(packageId, pkg, shouldAbort, true, { skipFreshCheck: true });
      }
    });
  }

  private async drainPendingNestedArchivesHybrid(
    packageId: string,
    pkg: PackageEntry,
    items: DownloadItem[],
    signal?: AbortSignal
  ): Promise<number> {
    if (!pkg.extractDir || signal?.aborted) {
      return 0;
    }
    const nestedCandidates = await findNestedArchiveCandidates(pkg.extractDir);
    if (nestedCandidates.length === 0) {
      return 0;
    }
    logger.info(`Hybrid-Extract Nested-Drain Start: pkg=${pkg.name}, nestedCandidates=${nestedCandidates.length}`);
    pkg.status = "extracting";
    pkg.postProcessLabel = "Verschachtelte Archive entpacken...";
    this.markPackageDirty(packageId);
    this.emitState();
    const nestedTracker = new ExtractionStatusTracker(1);
    const nestedResolvedDirs = new Map<string, DownloadItem[]>();
    const nestedStartTimes = new Map<string, number>();
    try {
      const nestedResult = await extractPackageArchives({
        packageDir: pkg.outputDir,
        targetDir: pkg.extractDir,
        cleanupMode: this.settings.cleanupMode,
        conflictMode: this.settings.extractConflictMode,
        removeLinks: false,
        removeSamples: false,
        passwordList: this.settings.archivePasswordList,
        signal,
        onlyArchives: new Set<string>(),
        drainNestedOnly: true,
        skipPostCleanup: true,
        packageId,
        hybridMode: true,
        audioCleanup: this.audioCleanupDuringExtraction(pkg),
        maxParallel: this.settings.maxParallelExtract || 2,
        extractCpuPriority: this.settings.extractCpuPriority || "below_normal",
        onLog: (level, message) => this.logExtractionForItems(pkg, items, "Hybrid-Extractor", level, message),
        publishOutput: (commit) => this.chainPackageFileOp(packageId, commit),
        onNestedArchiveExtracted: async () => {
          const shouldAbortNested = (): boolean => Boolean(signal?.aborted || this.session.packages[packageId] !== pkg);
          await this.flushExtractedMediaBatchToLibrary(packageId, pkg, shouldAbortNested);
        },
        onProgress: (progress) => {
          if (progress.phase === "done") return;
          if (progress.nestedPassDone === true) {
            const doneAt = nowMs();
            for (const [dirKey, dirItems] of nestedResolvedDirs.entries()) {
              nestedTracker.markKeyDone(dirKey);
              const startedAt = nestedStartTimes.get(dirKey) || doneAt;
              const doneLabel = formatExtractDone(doneAt - startedAt);
              for (const entry of dirItems) {
                if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) continue;
                entry.fullStatus = doneLabel;
                entry.lastError = "";
                entry.updatedAt = doneAt;
                this.markItemDirty(entry.id, entry.packageId);
              }
            }
            nestedResolvedDirs.clear();
            nestedStartTimes.clear();
            this.emitState(true);
            return;
          }
          if (!progress.archiveName) return;
          const now = nowMs();
          const subdirMatch = resolveNestedParentItemsBySubdir(progress.archivePath, pkg.extractDir, items);
          const resolveKey = subdirMatch ? subdirMatch.key : progress.archiveName;
          if (subdirMatch && !nestedResolvedDirs.has(resolveKey)) {
            nestedResolvedDirs.set(resolveKey, subdirMatch.items);
            nestedStartTimes.set(resolveKey, now);
          }
          const tracked = nestedTracker.update(resolveKey, progress, now);
          const dirItems = nestedResolvedDirs.get(resolveKey) || [];
          for (const entry of dirItems) {
            if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus) || entry.fullStatus === tracked.itemLabel) continue;
            entry.fullStatus = tracked.itemLabel;
            entry.updatedAt = now;
            this.markItemDirty(entry.id, entry.packageId);
          }
          pkg.status = "extracting";
          pkg.postProcessLabel = tracked.packageLabel;
          pkg.updatedAt = now;
          this.markPackageDirty(packageId);
          this.emitState();
        }
      });
      await this.refreshPackageOutputCount(pkg);
      if (nestedResult.extracted > 0) {
        const shouldAbortNested = (): boolean => Boolean(signal?.aborted || this.session.packages[packageId] !== pkg);
        await this.flushExtractedMediaBatchToLibrary(packageId, pkg, shouldAbortNested);
        const remainingGlobalFloor = await this.getExtractionDiskFloorBytesAsync(pkg.outputDir || this.settings.outputDir);
        this.retryDiskWaitingPackages(nowMs(), true, { releaseDownloadBlock: remainingGlobalFloor === 0 });
        this.lastDiskReserveProbeAt = 0;
        this.probeDownloadDiskHeadroom(nowMs());
      }
      logger.info(`Hybrid-Extract Nested-Drain Ende: pkg=${pkg.name}, extracted=${nestedResult.extracted}, failed=${nestedResult.failed}`);
      return nestedResult.extracted;
    } catch (error) {
      const errorText = String(error || "");
      if (!errorText.includes("aborted:extract")) {
        logger.warn(`Hybrid-Extract Nested-Drain Fehler: pkg=${pkg.name}, reason=${compactErrorText(error)}`);
      }
      return 0;
    }
  }

  private async runHybridExtraction(packageId: string, pkg: PackageEntry, items: DownloadItem[], signal?: AbortSignal): Promise<number> {
    const completedForDeobfuscation = items.filter((item) => item.status === "completed");
    await this.deobfuscateArchiveFiles(pkg, completedForDeobfuscation, signal);
    if (signal?.aborted) return 0;

    if (await this.reconcilePackageStaleExtractionItemsAsync(pkg, items, true)) {
      this.emitState();
    }

    const findReadyStart = nowMs();
    const readyArchives = await this.findReadyArchiveSets(pkg);
    const findReadyMs = nowMs() - findReadyStart;
    if (findReadyMs > 200) {
      logger.info(`findReadyArchiveSets dauerte ${(findReadyMs / 1000).toFixed(1)}s: pkg=${pkg.name}, found=${readyArchives.size}`);
    }

    const completedItems = items.filter((item) => item.status === "completed");

    const alreadyTried = this.hybridExtractedPaths.get(packageId);
    if (alreadyTried) {
      for (const key of [...readyArchives]) {
        if (alreadyTried.has(key)) {
          readyArchives.delete(key);
        }
      }
    }

    const failedArchiveStates = this.hybridFailedArchives.get(packageId);
    if (failedArchiveStates) {
      for (const archiveKey of [...readyArchives]) {
        const previousFailure = failedArchiveStates.get(archiveKey);
        if (!previousFailure) {
          continue;
        }
        if (isDiskSpaceExtractError(previousFailure.lastError)) {
          failedArchiveStates.delete(archiveKey);
          continue;
        }

        const archiveItems = resolveArchiveItemsFromList(path.basename(archiveKey), completedItems);
        const allItemsStillInError = archiveItems.length > 0 && archiveItems.every((item) => isExtractErrorLabel(item.fullStatus));
        const retryMarker = await this.buildHybridArchiveRetryMarker(pkg, items, archiveKey);
        if (!allItemsStillInError || previousFailure.marker !== retryMarker) {
          continue;
        }

        logger.info(
          `Hybrid-Extract Skip: ${path.basename(archiveKey)} unveraendert seit letztem Fehler ` +
          `(${compactErrorText(previousFailure.lastError)})`
        );
        readyArchives.delete(archiveKey);
      }
    }

    if (readyArchives.size === 0) {
      const drained = await this.drainPendingNestedArchivesHybrid(packageId, pkg, items, signal);
      if (drained > 0) {
        return drained;
      }
      logger.info(`Hybrid-Extract: pkg=${pkg.name}, keine fertigen Archive-Sets`);
      return 0;
    }

    logger.info(`Hybrid-Extract Start: pkg=${pkg.name}, readyArchives=${readyArchives.size}`);
    pkg.status = "extracting";
    this.emitState();
    const hybridExtractStartMs = nowMs();

    const hybridFileNames = new Set<string>();
    let dirFiles: string[] | undefined;
    try {
      dirFiles = (await fs.promises.readdir(pkg.outputDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {  }
    const archiveStems = new Set<string>();
    const validatedArchivePartCounts = new Map<string, number>();
    const archiveCleanupTargetsByKey = new Map<string, string[]>();
    const outputDirKey = pathKey(pkg.outputDir);
    for (const archiveKey of readyArchives) {
      const parts = collectArchiveCleanupTargets(archiveKey, dirFiles);
      archiveCleanupTargetsByKey.set(archiveKey, parts);
      const sameDir = Boolean(dirFiles && pathKey(path.dirname(archiveKey)) === outputDirKey);
      const validatedPartCount = await this.resolveArchivePartCount(archiveKey, sameDir ? dirFiles : undefined);
      validatedArchivePartCounts.set(pathKey(archiveKey), validatedPartCount);
      validatedArchivePartCounts.set(path.basename(archiveKey).toLowerCase(), validatedPartCount);
      for (const part of parts) {
        const partName = path.basename(part).toLowerCase();
        hybridFileNames.add(partName);
        const stem = partName
          .replace(/\.part\d+\.rar$/i, "")
          .replace(/\.(rar|r\d{2,3}|zip|z\d{2,3}|7z|tar|gz|bz2|xz|tgz|tbz2|txz|rev)$/i, "")
          .replace(/\.(zip|7z)\.\d{3}$/i, "")
          .replace(/\.\d{3}$/i, "");
        if (stem && stem !== partName) archiveStems.add(stem);
      }
      hybridFileNames.add(path.basename(archiveKey).toLowerCase());
    }
    if (dirFiles && archiveStems.size > 0) {
      for (const fileName of dirFiles) {
        const lower = fileName.toLowerCase();
        if (!KNOWN_SMALL_FILE_RE.test(lower)) continue;
        const companionStem = lower.replace(/\.[^.]+$/, "");
        if (archiveStems.has(companionStem)) {
          hybridFileNames.add(lower);
        }
      }
    }
    const isHybridItem = (item: DownloadItem): boolean => {
      if (item.targetPath && hybridFileNames.has(path.basename(item.targetPath).toLowerCase())) {
        return true;
      }
      if (item.fileName && hybridFileNames.has(item.fileName.toLowerCase())) {
        return true;
      }
      return false;
    };
    const hybridItems = completedItems.filter(isHybridItem);

    if (hybridItems.length > 0 && hybridItems.every((item) => isExtractedLabel(item.fullStatus))) {
      const drained = await this.drainPendingNestedArchivesHybrid(packageId, pkg, items, signal);
      if (drained > 0) {
        return drained;
      }
      logger.info(`Hybrid-Extract: pkg=${pkg.name}, alle ${hybridItems.length} Items bereits entpackt, überspringe`);
      return 0;
    }

    for (const archiveKey of [...readyArchives]) {
      const archiveParts = archiveCleanupTargetsByKey.get(archiveKey) ?? collectArchiveCleanupTargets(archiveKey, dirFiles);
      const archivePartNames = new Set<string>();
      archivePartNames.add(path.basename(archiveKey).toLowerCase());
      for (const part of archiveParts) {
        archivePartNames.add(path.basename(part).toLowerCase());
      }
      const archiveItems = completedItems.filter((item) => {
        const targetName = item.targetPath ? path.basename(item.targetPath).toLowerCase() : "";
        const fileName = (item.fileName || "").toLowerCase();
        return archivePartNames.has(targetName) || archivePartNames.has(fileName);
      });
      if (archiveItems.length > 0 && archiveItems.every((item) => isExtractedLabel(item.fullStatus))) {
        readyArchives.delete(archiveKey);
      }
    }
    if (readyArchives.size === 0) {
      const drained = await this.drainPendingNestedArchivesHybrid(packageId, pkg, items, signal);
      if (drained > 0) {
        return drained;
      }
      logger.info(`Hybrid-Extract: pkg=${pkg.name}, alle fertigen Archive bereits entpackt`);
      return 0;
    }

    const resolveArchiveItems = (archiveName: string): DownloadItem[] =>
      resolveArchiveItemsFromList(archiveName, items);

    const readyArchiveKeyByName = new Map<string, string>();
    const readyArchiveMarkers = new Map<string, string>();
    for (const archiveKey of readyArchives) {
      readyArchiveKeyByName.set(path.basename(archiveKey).toLowerCase(), archiveKey);
      readyArchiveMarkers.set(archiveKey, await this.buildHybridArchiveRetryMarker(pkg, items, archiveKey));
    }

    const autoRecoveredArchives = new Set<string>();
    const failedArchiveErrors = new Map<string, string>();
    const failedArchiveCategories = new Map<string, string>();
    const diskSpaceArchives = new Set<string>();
    const diskSpaceArchiveKeys = new Set<string>();
    const extractedArchiveKeys = new Set<string>();
    let maxDiskSpaceRequiredBytes = 0;
    const hybridResolvedItems = new Map<string, DownloadItem[]>();
    const hybridStartTimes = new Map<string, number>();
    const hybridResumedNestedDirs = new Map<string, DownloadItem[]>();
    const hybridStatusTracker = new ExtractionStatusTracker(readyArchives.size);

    const newestHybridCompletionAt = hybridItems
      .filter((item) => item.status === "completed" && !isExtractedLabel(item.fullStatus) && isArchiveLikePath(item.targetPath || item.fileName || ""))
      .reduce((maxTs, item) => Math.max(maxTs, Number(item.updatedAt || 0)), 0);

    const allDownloaded = completedItems.length >= items.length;
    const readyHybridItemIds = new Set<string>();
    let labelsChanged = false;
    for (const entry of completedItems) {
      if (isExtractedLabel(entry.fullStatus)) {
        continue;
      }
      const belongsToReady = allDownloaded
        || hybridFileNames.has((entry.fileName || "").toLowerCase())
        || (entry.targetPath && hybridFileNames.has(path.basename(entry.targetPath).toLowerCase()));
      if (belongsToReady) {
        readyHybridItemIds.add(entry.id);
      }
      if (isExtractErrorLabel(entry.fullStatus)) {
        if (!belongsToReady || !isRecoverableBareExtractError(entry)) {
          continue;
        }
        entry.lastError = "";
      }
      const targetLabel = belongsToReady ? "Entpacken - Ausstehend" : "Entpacken - Warten auf Parts";
      if (entry.fullStatus !== targetLabel) {
        entry.fullStatus = targetLabel;
        entry.updatedAt = nowMs();
        this.markItemDirty(entry.id, entry.packageId);
        labelsChanged = true;
      }
    }
    if (allDownloaded && pkg.status !== "extracting") {
      pkg.status = "extracting";
      pkg.updatedAt = nowMs();
      this.markPackageDirty(packageId);
      labelsChanged = true;
    }
    if (labelsChanged) {
      this.emitState();
    }

    if (readyArchives.size > 0) {
      const minOuterNeededBytes = await this.computeMinOuterArchiveRequiredBytes(readyArchives, dirFiles);
      if (minOuterNeededBytes > 0) {
        this.extractionDiskNeededBytesByPackage.set(packageId, minOuterNeededBytes);
        const probeDir = pkg.extractDir || pkg.outputDir;
        try {
          const info = await fs.promises.statfs(probeDir);
          const freeBytes = Number(info.bavail) * Number(info.bsize);
          const effectiveHeadroom = await this.getEffectiveDownloadDiskHeadroomBytesAsync(pkg.outputDir || probeDir);
          if (Number.isFinite(freeBytes) && freeBytes < effectiveHeadroom) {
            this.downloadDiskBlockedUntil = Math.max(this.downloadDiskBlockedUntil, nowMs() + 10_000);
            logger.info(`Hybrid-Extract Speicherschutz aktiv: ${(freeBytes / 1024 ** 3).toFixed(1)} GB frei, Download-Untergrenze ${(effectiveHeadroom / 1024 ** 3).toFixed(1)} GB (Entpackbedarf ${(minOuterNeededBytes / 1024 ** 3).toFixed(1)} GB)`);
          }
        } catch {
        }
      }
    }

    try {
      await this.waitForCompletedArchiveFilesToSettle(pkg, hybridItems, signal, "hybrid", newestHybridCompletionAt);
      if (signal?.aborted) {
        return 0;
      }

      const result = await extractPackageArchives({
        packageDir: pkg.outputDir,
        targetDir: pkg.extractDir,
        cleanupMode: this.settings.cleanupMode,
        conflictMode: this.settings.extractConflictMode,
        removeLinks: false,
        removeSamples: false,
        passwordList: this.settings.archivePasswordList,
        signal,
        onlyArchives: readyArchives,
        overwriteArchives: new Set([...readyArchives].filter((archivePath) =>
          resolveArchiveItemsFromList(path.basename(archivePath), items).some((item) => (item.archiveRecoveryRedownloads || 0) > 0)
        )),
        skipPostCleanup: true,
        packageId,
        hybridMode: true,
        audioCleanup: this.audioCleanupDuringExtraction(pkg),
        maxParallel: this.settings.maxParallelExtract || 2,
        extractCpuPriority: this.settings.extractCpuPriority || "below_normal",
        onLog: (level, message) => this.logExtractionForItems(pkg, items, "Hybrid-Extractor", level, message),
        publishOutput: (commit) => this.chainPackageFileOp(packageId, commit),
        onOuterArchiveExtracted: this.settings.cleanupMode === "delete"
          ? async (archivePath) => {
            await this.syncCleanupExtractedOuterArchive(packageId, pkg, archivePath, signal);
          }
          : undefined,
        onNestedArchiveExtracted: async () => {
          const shouldAbortNested = (): boolean => Boolean(signal?.aborted || this.session.packages[packageId] !== pkg);
          await this.flushExtractedMediaBatchToLibrary(packageId, pkg, shouldAbortNested);
        },
        onArchiveFailure: async (failure) => {
          const archiveNameLower = String(failure.archiveName || "").toLowerCase();
          failedArchiveCategories.set(archiveNameLower, failure.category);
          const failedArchiveKey = readyArchiveKeyByName.get(archiveNameLower);
          if (isDiskSpaceExtractError(failure.category, failure.errorText)) {
            diskSpaceArchives.add(archiveNameLower);
            if (failedArchiveKey) {
              diskSpaceArchiveKeys.add(failedArchiveKey);
              failedArchiveErrors.delete(failedArchiveKey);
            }
            const parsedRequired = parseRequiredDiskBytesFromExtractError(failure.errorText || "");
            if (parsedRequired > maxDiskSpaceRequiredBytes) {
              maxDiskSpaceRequiredBytes = parsedRequired;
            }
            return false;
          }
          if (autoRecoveredArchives.has(failure.archiveName)) {
            return true;
          }
          const changed = await this.autoRecoverArchiveCrcFailure(pkg, items, failure, "hybrid");
          if (changed > 0) {
            autoRecoveredArchives.add(failure.archiveName);
            if (failedArchiveKey) failedArchiveErrors.delete(failedArchiveKey);
          } else if (failedArchiveKey) {
            failedArchiveErrors.set(failedArchiveKey, failure.errorText || failure.jvmFailureReason || "Entpacken fehlgeschlagen");
          }
          return changed > 0;
        },
        onProgress: (progress) => {
          if (progress.phase === "preparing") {
            pkg.postProcessLabel = "Entpacken - Ausstehend";
            this.markPackageDirty(packageId);
            this.emitState();
            return;
          }
          if (progress.phase === "done") {
            hybridResolvedItems.clear();
            hybridStartTimes.clear();
            return;
          }

          if (progress.nestedPassDone === true) {
            const doneAt = nowMs();
            for (const [dirKey, dirItems] of hybridResumedNestedDirs.entries()) {
              hybridStatusTracker.markKeyDone(dirKey);
              const startedAt = hybridStartTimes.get(dirKey) || doneAt;
              const doneLabel = formatExtractDone(doneAt - startedAt);
              for (const entry of dirItems) {
                if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) continue;
                entry.fullStatus = doneLabel;
                entry.lastError = "";
                entry.updatedAt = doneAt;
                this.markItemDirty(entry.id, entry.packageId);
              }
              hybridResolvedItems.delete(dirKey);
              hybridStartTimes.delete(dirKey);
            }
            hybridResumedNestedDirs.clear();
            this.emitState(true);
            return;
          }

          if (!progress.archiveName) {
            return;
          }

          const now = nowMs();
          const archiveFinished = progress.archiveDone === true;
          const isNestedProgress = progress.archiveName.startsWith("nested:");
          const subdirMatch = isNestedProgress && !progress.parentArchiveName
            ? resolveNestedParentItemsBySubdir(progress.archivePath, pkg.extractDir, items)
            : null;
          const resolveKey = isNestedProgress && progress.parentArchiveName
            ? progress.parentArchiveName
            : subdirMatch
              ? subdirMatch.key
              : progress.archiveName;

          let justInitialized = false;
          if (!hybridResolvedItems.has(resolveKey)) {
            const resolved = subdirMatch
              ? subdirMatch.items
              : isNestedProgress && !progress.parentArchiveName
                ? []
                : resolveArchiveItems(resolveKey);
            hybridResolvedItems.set(resolveKey, resolved);
            if (subdirMatch) {
              hybridResumedNestedDirs.set(resolveKey, resolved);
            }
            if (!hybridStartTimes.has(resolveKey)) {
              hybridStartTimes.set(resolveKey, now);
            }
            if (resolved.length === 0 && !isNestedProgress) {
              logger.warn(`resolveArchiveItems (hybrid): KEINE Items gefunden für archiveName="${progress.archiveName}", items.length=${items.length}, itemNames=[${items.map((i) => path.basename(i.targetPath || i.fileName || "?")).join(", ")}]`);
            } else if (resolved.length > 0 && !isNestedProgress) {
              logger.info(`resolveArchiveItems (hybrid): ${resolved.length} Items für archiveName="${progress.archiveName}"`);
              justInitialized = true;
            }
          }

          const archItems = hybridResolvedItems.get(resolveKey) || [];
          const archiveNameLower = progress.archiveName.toLowerCase();
          const isDiskSpaceFailure = archiveFinished
            && progress.archiveSuccess === false
            && (diskSpaceArchives.has(archiveNameLower) || isDiskSpaceExtractError(failedArchiveCategories.get(archiveNameLower)));
          if (!isDiskSpaceFailure && !isNestedProgress) {
            this.recordArchiveOperation(
              pkg,
              progress,
              archItems,
              failedArchiveCategories.get(archiveNameLower) || "",
              validatedArchivePartCounts.get(pathKey(progress.archivePath || ""))
                || validatedArchivePartCounts.get(archiveNameLower)
                || Math.max(1, archItems.length)
            );
          }

          const tracked = hybridStatusTracker.update(resolveKey, progress, now);

          if (archiveFinished) {
            const startedAt = hybridStartTimes.get(resolveKey) || now;
            const replacementQueued = progress.archiveSuccess === false && autoRecoveredArchives.has(progress.archiveName);
            const doneLabel = progress.archiveSuccess === false
              ? (isDiskSpaceFailure ? DISK_SPACE_EXTRACT_WAIT_LABEL : "Entpacken - Error")
              : formatExtractDone(now - startedAt);
            const archiveKey = readyArchiveKeyByName.get(archiveNameLower);
            if (archiveKey && progress.archiveSuccess !== false) {
              extractedArchiveKeys.add(archiveKey);
              this.clearHybridArchiveState(packageId, archiveKey);
            } else if (archiveKey && isDiskSpaceFailure) {
              this.clearHybridArchiveState(packageId, archiveKey);
            }
            for (const entry of archItems) {
              if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) continue;
              entry.fullStatus = replacementQueued ? `Fertig (${humanSize(entry.downloadedBytes)})` : doneLabel;
              if (progress.archiveSuccess === true || isDiskSpaceFailure) {
                entry.lastError = "";
              } else if (!replacementQueued && archiveKey) {
                entry.lastError = compactErrorText(failedArchiveErrors.get(archiveKey) || "Entpacken fehlgeschlagen");
              }
              entry.updatedAt = now;
              this.markItemDirty(entry.id, entry.packageId);
            }
            hybridResolvedItems.delete(resolveKey);
            hybridStartTimes.delete(resolveKey);
            if (progress.archiveSuccess === true) this.queueExtractedArchiveCleanup(packageId);
          } else {
            for (const entry of archItems) {
              if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus) || entry.fullStatus === tracked.itemLabel) continue;
              entry.fullStatus = tracked.itemLabel;
              entry.updatedAt = now;
              this.markItemDirty(entry.id, entry.packageId);
            }
          }

          for (const entry of items) {
            if (entry.status === "completed" && readyHybridItemIds.has(entry.id) && entry.fullStatus === "Entpacken - Warten auf Parts") {
              entry.fullStatus = "Entpacken - Ausstehend";
              entry.updatedAt = now;
              this.markItemDirty(entry.id, entry.packageId);
            }
          }

          pkg.postProcessLabel = tracked.packageLabel;
          if (items.every((entry) => entry.status === "completed" || entry.status === "failed" || entry.status === "cancelled")) {
            pkg.status = "extracting";
          }
          pkg.updatedAt = now;
          this.markPackageDirty(packageId);
          this.emitState(archiveFinished || justInitialized);
        }
      });
      await this.refreshPackageOutputCount(pkg);

      logger.info(`Hybrid-Extract Ende: pkg=${pkg.name}, extracted=${result.extracted}, failed=${result.failed}, diskWait=${diskSpaceArchiveKeys.size}`);
      this.logPackageForPackage(pkg, "INFO", "Hybrid-Extract abgeschlossen", {
        extracted: result.extracted,
        failed: result.failed,
        diskWait: diskSpaceArchiveKeys.size
      });
      {
        let tried = this.hybridExtractedPaths.get(packageId);
        if (!tried) { tried = new Set(); this.hybridExtractedPaths.set(packageId, tried); }
        for (const key of readyArchives) {
          if (diskSpaceArchiveKeys.has(key)) {
            tried.delete(key);
            continue;
          }
          if (extractedArchiveKeys.has(key) || failedArchiveErrors.has(key)) {
            tried.add(key);
          }
        }
      }
      if (failedArchiveErrors.size > 0) {
        let failed = this.hybridFailedArchives.get(packageId);
        if (!failed) {
          failed = new Map();
          this.hybridFailedArchives.set(packageId, failed);
        }
        const failedAt = nowMs();
        for (const [archiveKey, errorText] of failedArchiveErrors.entries()) {
          const marker = readyArchiveMarkers.get(archiveKey);
          if (!marker) {
            continue;
          }
          failed.set(archiveKey, {
            marker,
            lastError: errorText,
            updatedAt: failedAt
          });
        }
      }
      if (diskSpaceArchiveKeys.size > 0) {
        this.noteExtractionNeedsDiskSpace(packageId, pkg, maxDiskSpaceRequiredBytes, result.lastError);
      } else {
        const hadExtractionGuard = this.extractionDiskNeededBytesByPackage.has(packageId);
        const remainingFloor = await this.refreshExtractionDiskFloorForPackageAsync(packageId, pkg);
        if (remainingFloor === 0) {
          this.packageDiskRetryAfterByPackage.delete(packageId);
          if (hadExtractionGuard) {
            this.lastDiskReserveProbeAt = 0;
            this.probeDownloadDiskHeadroom(nowMs());
          }
        }
      }
      if (result.extracted > 0) {
        this.trackPackagePostProcessResult(packageId);
        const hybridController = new AbortController();
        let hybridSet = this.packageHybridPostProcessControllers.get(packageId);
        if (!hybridSet) {
          hybridSet = new Set<AbortController>();
          this.packageHybridPostProcessControllers.set(packageId, hybridSet);
        }
        hybridSet.add(hybridController);
        const hybridShouldAbort = (): boolean => hybridController.signal.aborted || this.session.packages[packageId] !== pkg;
        const hybridHandle: { task?: Promise<void> } = {};
        const hybridTask = (async () => {
          try {
            await this.chainPackageFileOp(pkg.id, () =>
              this.autoRenameExtractedVideoFilesImpl(pkg.extractDir, pkg, hybridShouldAbort)
            );
            if (!hybridShouldAbort() && this.settings.keepGermanAudioOnly) {
              const audioTargets = await this.findAudioStripTargets(pkg.extractDir);
              if (audioTargets.length > 0) {
                if (this.settings.collectMkvToLibrary && !hybridShouldAbort()) {
                  await this.chainPackageFileOp(pkg.id, () =>
                    this.streamNonDlMkvFilesToLibrary(packageId, pkg, hybridShouldAbort, true)
                  );
                }
                const remuxLimit = Math.max(1, getProcessingBudget().remux.limit);
                let releaseHybridAudioSlot: (() => void) | null = null;
                try {
                  if (await this.needsAudioStripSlot(audioTargets)) {
                    this.setHybridPostProcessPhaseLabel(packageId, pkg, hybridController, "Tonspur-Bereinigung (Warteschlange)");
                    releaseHybridAudioSlot = await this.deferredAudioStripLimiter.acquire(remuxLimit, hybridController.signal);
                  }
                  if (!hybridShouldAbort()) {
                    this.setHybridPostProcessPhaseLabel(packageId, pkg, hybridController, "Tonspur-Bereinigung");
                    await this.keepGermanAudioOnlyImpl(
                      pkg.extractDir,
                      pkg,
                      hybridShouldAbort,
                      hybridController.signal,
                      (current, total) => {
                        this.setHybridPostProcessPhaseLabel(packageId, pkg, hybridController, `Tonspur-Bereinigung ${current}/${total}`);
                      },
                      { streamToLibrary: this.settings.collectMkvToLibrary, deferFreshFiles: true }
                    );
                  }
                } finally {
                  releaseHybridAudioSlot?.();
                  this.drainPostProcessWaiters();
                  this.notifyScheduler();
                }
              } else {
                this.failedAudioStripPathsByPackage.delete(pkg.id);
              }
            }
            if (!hybridShouldAbort()) {
              if (this.settings.collectMkvToLibrary) {
                this.setHybridPostProcessPhaseLabel(packageId, pkg, hybridController, "Videos verschieben");
              }
              await this.chainPackageFileOp(pkg.id, async () => {
                await this.runHybridArtifactCleanup(pkg, hybridShouldAbort);
                await this.collectMkvFilesToLibrary(packageId, pkg, hybridShouldAbort, true);
              });
            }
          } catch (err) {
            logger.warn(`Hybrid Post-Extract (Rename+Collect) Fehler: pkg=${pkg.name}, reason=${compactErrorText(err)}`);
          } finally {
            this.setHybridPostProcessPhaseLabel(packageId, pkg, hybridController, undefined);
            const set = this.packageHybridPostProcessControllers.get(packageId);
            if (set) {
              set.delete(hybridController);
              if (set.size === 0) {
                this.packageHybridPostProcessControllers.delete(packageId);
              }
            }
            const tasks = this.packageHybridPostProcessTasks.get(packageId);
            if (hybridHandle.task) tasks?.delete(hybridHandle.task);
            if (tasks?.size === 0) {
              this.packageHybridPostProcessTasks.delete(packageId);
              this.packageHybridPostProcessLabels.delete(packageId);
            }
            if (this.settings.completedCleanupPolicy === "immediate") {
              const currentPkg = this.session.packages[packageId];
              if (currentPkg) {
                for (const itemId of [...currentPkg.itemIds]) {
                  this.applyCompletedCleanupPolicy(packageId, itemId);
                }
              }
            }
            this.tryFinalizePackageResult(packageId);
            this.applyPackageDoneCleanup(packageId);
            this.queueExtractedArchiveCleanup(packageId);
          }
        })();
        hybridHandle.task = hybridTask;
        const hybridTasks = this.packageHybridPostProcessTasks.get(packageId) || new Set<Promise<void>>();
        hybridTasks.add(hybridTask);
        this.packageHybridPostProcessTasks.set(packageId, hybridTasks);
      }
      if (failedArchiveErrors.size > 0) {
        logger.warn(`Hybrid-Extract: ${failedArchiveErrors.size} Archive fehlgeschlagen, werden erst nach echter Aenderung oder manuellem Retry erneut versucht`);
      } else if (diskSpaceArchiveKeys.size > 0) {
        logger.warn(`Hybrid-Extract: ${diskSpaceArchiveKeys.size} Archiv(e) warten auf Speicherplatz und werden automatisch erneut versucht`);
      }

      const hasOnlyDiskSpaceFailures = result.failed > 0 && failedArchiveErrors.size === 0 && diskSpaceArchiveKeys.size > 0;
      const updatedAt = nowMs();
      for (const entry of hybridItems) {
        if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus) || isDiskSpaceWaitLabel(entry.fullStatus)) {
          continue;
        }
        const status = entry.fullStatus || "";
        if (/^Entpacken\b/i.test(status) || /^Passwort\b/i.test(status)) {
          if (hasOnlyDiskSpaceFailures) {
            entry.fullStatus = DISK_SPACE_EXTRACT_WAIT_LABEL;
            entry.lastError = "";
          } else if (result.failed > 0) {
            entry.fullStatus = "Entpacken - Error";
          } else if (result.extracted > 0) {
            entry.fullStatus = formatExtractDone(nowMs() - hybridExtractStartMs);
          } else if (KNOWN_SMALL_FILE_RE.test(entry.fileName || "")) {
            entry.fullStatus = "Entpackt (Metadaten)";
          }
          entry.updatedAt = updatedAt;
        }
      }
      if (result.extracted > 0) this.queueExtractedArchiveCleanup(packageId);
      return result.extracted;
    } catch (error) {
      const errorText = String(error || "");
      if (errorText.includes("aborted:extract")) {
        logger.info(`Hybrid-Extract abgebrochen: pkg=${pkg.name}`);
        const abortAt = nowMs();
        for (const entry of hybridItems) {
          if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus || "")) continue;
          if (/^Entpacken\b/i.test(entry.fullStatus || "") || /^Passwort\b/i.test(entry.fullStatus || "")) {
            entry.fullStatus = "Entpacken abgebrochen (wird fortgesetzt)";
            entry.updatedAt = abortAt;
          }
        }
        return 0;
      }
      if (isDiskSpaceExtractError(errorText)) {
        logger.warn(`Hybrid-Extract wartet auf Speicherplatz: pkg=${pkg.name}, reason=${compactErrorText(error)}`);
        const waitAt = nowMs();
        for (const entry of hybridItems) {
          if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus || "")) continue;
          if (/^Entpacken\b/i.test(entry.fullStatus || "") || /^Passwort\b/i.test(entry.fullStatus || "") || isDiskSpaceWaitLabel(entry.fullStatus || "")) {
            entry.fullStatus = DISK_SPACE_EXTRACT_WAIT_LABEL;
            entry.lastError = "";
            entry.updatedAt = waitAt;
            this.markItemDirty(entry.id, entry.packageId);
          }
        }
        this.noteExtractionNeedsDiskSpace(packageId, pkg, 0, errorText);
        return 0;
      }
      logger.warn(`Hybrid-Extract Fehler: pkg=${pkg.name}, reason=${compactErrorText(error)}`);
      const errorAt = nowMs();
      for (const entry of hybridItems) {
        if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus || "")) continue;
        if (/^Entpacken\b/i.test(entry.fullStatus || "") || /^Passwort\b/i.test(entry.fullStatus || "")) {
          entry.fullStatus = `Entpacken - Error`;
          entry.lastError = compactErrorText(error);
          entry.updatedAt = errorAt;
        }
      }
    }
    return 0;
  }

  private async handlePackagePostProcessing(packageId: string, signal?: AbortSignal): Promise<void> {
    const handleStart = nowMs();
    const pkg = this.session.packages[packageId];
    if (!pkg || pkg.cancelled) {
      return;
    }
    if (signal?.aborted) {
      return;
    }
    const items = pkg.itemIds.map((id) => this.session.items[id]).filter(Boolean) as DownloadItem[];

    const recoveryStart = nowMs();
    const recoveryCandidates: DownloadItem[] = [];
    for (const item of items) {
      if (isFinishedStatus(item.status)) {
        continue;
      }
      if (this.activeTasks.has(item.id) || item.status === "downloading" || item.status === "validating" || item.status === "integrity_check") {
        continue;
      }
      if (!item.targetPath) {
        continue;
      }
      if (!isPathInsideDir(item.targetPath, pkg.outputDir)) {
        logger.warn(`Item-Recovery: Unsicherer targetPath verworfen (${item.fileName} -> ${item.targetPath})`);
        this.releaseTargetPath(item.id);
        this.dropItemContribution(item.id);
        item.targetPath = "";
        item.status = "queued";
        item.attempts = 0;
        item.downloadedBytes = 0;
        item.progressPercent = 0;
        item.speedBps = 0;
        item.fullStatus = "Wartet (ungueltiger Zielpfad)";
        item.updatedAt = nowMs();
        continue;
      }
      recoveryCandidates.push(item);
    }

    if (recoveryCandidates.length > 0) {
      const normalizedOutputDirKey = pathKey(path.resolve(pkg.outputDir));
      let existingOutputFiles: Set<string> | null = null;
      try {
        const entries = await fs.promises.readdir(pkg.outputDir, { withFileTypes: true });
        existingOutputFiles = new Set(
          entries.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase())
        );
      } catch {
        existingOutputFiles = null;
      }

      const itemsToStat = existingOutputFiles
        ? recoveryCandidates.filter((item) => {
          const resolvedTarget = path.resolve(item.targetPath);
          if (pathKey(path.dirname(resolvedTarget)) !== normalizedOutputDirKey) {
            return true;
          }
          return existingOutputFiles!.has(path.basename(resolvedTarget).toLowerCase());
        })
        : recoveryCandidates;

      const RECOVERY_STAT_CONCURRENCY = 8;
      let recoveryIndex = 0;
      const workerCount = Math.min(RECOVERY_STAT_CONCURRENCY, itemsToStat.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (recoveryIndex < itemsToStat.length) {
          if (signal?.aborted) {
            return;
          }
          const item = itemsToStat[recoveryIndex];
          recoveryIndex += 1;
          const targetPath = item.targetPath;
          try {
            const stat = await fs.promises.stat(targetPath);
            const latestItem = this.session.items[item.id];
            if (!latestItem || this.activeTasks.has(item.id) || isFinishedStatus(latestItem.status)
              || latestItem.status === "downloading" || latestItem.status === "validating"
              || latestItem.status === "integrity_check" || latestItem.targetPath !== targetPath) {
              continue;
            }
            const totalBytes = latestItem.totalBytes;
            const minSize = expectedMinBytes(totalBytes, isLargeBinaryLikePath(latestItem.fileName || targetPath));
            const persistedBytes = Math.max(0, Math.floor(Number(latestItem.downloadedBytes) || 0));
            const preallocMismatchThreshold = resolvePreallocResumeMismatchThreshold(latestItem.fileName || targetPath || "");
            const suspiciousPreallocFootprint = totalBytes != null
              && totalBytes > 0
              && stat.size >= minSize
              && stat.size > persistedBytes + preallocMismatchThreshold;
            if (stat.size >= minSize) {
              if (suspiciousPreallocFootprint) {
                logger.warn(
                  `Item-Recovery: ${latestItem.fileName} uebersprungen - pre-alloc-Verdacht ` +
                  `(stat=${humanSize(stat.size)}, bytes=${humanSize(persistedBytes)}, total=${humanSize(totalBytes)})`
                );
                try {
                  if (persistedBytes > 0) {
                    await fs.promises.truncate(targetPath, persistedBytes);
                  } else {
                    await fs.promises.rm(targetPath, { force: true });
                  }
                } catch {
                }
                latestItem.status = "queued";
                latestItem.attempts = 0;
                latestItem.downloadedBytes = persistedBytes;
                latestItem.progressPercent = totalBytes > 0
                  ? Math.max(0, Math.min(99, Math.floor((persistedBytes / totalBytes) * 100)))
                  : 0;
                latestItem.speedBps = 0;
                latestItem.fullStatus = "Wartet (Auto-Recovery: pre-alloc)";
                latestItem.updatedAt = nowMs();
                continue;
              }
              if (latestItem.downloadedBytes > 0 && latestItem.totalBytes && latestItem.totalBytes > 0
                && stat.size >= minSize
                && latestItem.downloadedBytes < latestItem.totalBytes * 0.95) {
                logger.warn(`Item-Recovery: ${latestItem.fileName} uebersprungen - vermutlich pre-alloc (stat=${humanSize(stat.size)}, bytes=${humanSize(latestItem.downloadedBytes)}, total=${humanSize(latestItem.totalBytes)})`);
                continue;
              }
              logger.info(`Item-Recovery: ${latestItem.fileName} war "${latestItem.status}" aber Datei existiert (${humanSize(stat.size)}), setze auf completed`);
              latestItem.status = "completed";
              latestItem.fullStatus = this.settings.autoExtract ? "Entpacken - Ausstehend" : `Fertig (${humanSize(stat.size)})`;
              latestItem.downloadedBytes = stat.size;
              latestItem.progressPercent = 100;
              latestItem.speedBps = 0;
              latestItem.updatedAt = nowMs();
              this.recordRunOutcome(latestItem.id, "completed");
            }
          } catch {
          }
        }
      }));
    }

    const recoveryMs = nowMs() - recoveryStart;
    const success = items.filter((item) => item.status === "completed").length;
    const failed = items.filter((item) => item.status === "failed").length;
    const cancelled = items.filter((item) => item.status === "cancelled").length;
    const setupMs = nowMs() - handleStart;
    logger.info(`Post-Processing Start: pkg=${pkg.name}, success=${success}, failed=${failed}, cancelled=${cancelled}, autoExtract=${this.settings.autoExtract}, setupMs=${setupMs}, recoveryMs=${recoveryMs}`);
    this.logPackageForPackage(pkg, "INFO", "Post-Processing gestartet", {
      success,
      failed,
      cancelled,
      autoExtract: this.settings.autoExtract,
      setupMs,
      recoveryMs
    });

    const allDone = this.areAllPackageItemRefsFinished(pkg);
      if (!allDone && success + failed + cancelled >= items.length) {
        logger.warn(
          `Post-Processing wartet trotz gefiltert fertiger Items: ` +
          `pkg=${pkg.name}, tracked=${pkg.itemIds.length}, resolved=${items.length}, ` +
          `success=${success}, failed=${failed}, cancelled=${cancelled}`
        );
      }

    if (!allDone && this.settings.hybridExtract && this.settings.autoExtract && failed === 0 && success > 0) {
      pkg.postProcessLabel = "Entpacken vorbereiten...";
      this.emitState();
      const hybridExtracted = await this.runHybridExtraction(packageId, pkg, items, signal);
      if (signal?.aborted) {
        pkg.postProcessLabel = undefined;
        pkg.status = (pkg.enabled && this.session.running && !this.session.paused) ? "queued" : "paused";
        pkg.updatedAt = nowMs();
        return;
      }
      if (this.settings.completedCleanupPolicy === "immediate") {
        for (const itemId of [...pkg.itemIds]) {
          this.applyCompletedCleanupPolicy(packageId, itemId);
        }
      }
      if (!this.session.packages[packageId]) {
        return;
      }
      if (hybridExtracted > 0) {
        this.hybridExtractRequeue.add(packageId);
      }
      pkg.postProcessLabel = undefined;
      pkg.status = (pkg.enabled && this.session.running && !this.session.paused && this.hasActiveDownloadForPackage(packageId)) ? "downloading" : "queued";
      pkg.updatedAt = nowMs();
      this.emitState();
      return;
    }

    if (!allDone) {
      pkg.postProcessLabel = undefined;
      pkg.status = (pkg.enabled && this.session.running && !this.session.paused) ? "downloading" : "queued";
      logger.info(`Post-Processing verschoben: pkg=${pkg.name}, noch offene items`);
      return;
    }

    const completedItems = items.filter((item) => item.status === "completed");
    if (this.settings.autoExtract && failed === 0 && success > 0) {
      if (await this.reconcilePackageStaleExtractionItemsAsync(pkg, completedItems, true)) {
        this.emitState();
      }
    }
    const alreadyMarkedExtracted = completedItems.length > 0 && completedItems.every((item) => isExtractedLabel(item.fullStatus));
    let extractedCount = 0;

    if (this.settings.autoExtract && failed === 0 && success > 0 && !alreadyMarkedExtracted) {
      pkg.postProcessLabel = "Entpacken vorbereiten...";
      pkg.status = "extracting";
      this.markPackageDirty(packageId);
      this.emitState();

      await this.deobfuscateArchiveFiles(pkg, completedItems, signal);
      if (signal?.aborted) {
        this.setPackagePostProcessLabel(packageId, pkg, undefined);
        return;
      }

      const extractionStartMs = nowMs();
      const preExtractStatuses = new Map<string, string>();

      const resolveArchiveItems = (archiveName: string): DownloadItem[] =>
        resolveArchiveItemsFromList(archiveName, completedItems);

      const emitExtractStatus = (text: string, force = false): void => {
        const now = nowMs();
        pkg.status = "extracting";
        pkg.postProcessLabel = text || "Entpacken...";
        pkg.updatedAt = now;
        this.markPackageDirty(packageId);
        this.emitState(force);
      };

      const extractTimeoutMs = getPostExtractTimeoutMs();
      const extractAbortController = new AbortController();
      let timedOut = false;
      const onParentAbort = (): void => {
        if (extractAbortController.signal.aborted) {
          return;
        }
        extractAbortController.abort("aborted:extract");
      };
      if (signal) {
        if (signal.aborted) {
          onParentAbort();
        } else {
          signal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const extractDeadline = setTimeout(() => {
        if (signal?.aborted || extractAbortController.signal.aborted) {
          return;
        }
        timedOut = true;
        logger.error(`Post-Processing Extraction Timeout nach ${Math.ceil(extractTimeoutMs / 1000)}s: pkg=${pkg.name}`);
        if (!extractAbortController.signal.aborted) {
          extractAbortController.abort("extract_timeout");
        }
      }, extractTimeoutMs);
      try {
        const autoRecoveredArchives = new Set<string>();
        const fullFailedArchiveErrors = new Map<string, string>();
        const fullFailedArchiveCategories = new Map<string, string>();
        const fullDiskSpaceArchives = new Set<string>();
        let maxFullDiskSpaceRequiredBytes = 0;
        const fullResolvedItems = new Map<string, DownloadItem[]>();
        const fullStartTimes = new Map<string, number>();
        const fullResumedNestedDirs = new Map<string, DownloadItem[]>();

        const pendingSettleItems = completedItems.filter((item) => !isExtractedLabel(item.fullStatus) && !isExtractErrorLabel(item.fullStatus));
        const newestFullCompletionAt = pendingSettleItems
          .filter((item) => isArchiveLikePath(item.targetPath || item.fileName || ""))
          .reduce((maxTs, item) => Math.max(maxTs, Number(item.updatedAt || 0)), 0);
        await this.waitForCompletedArchiveFilesToSettle(
          pkg,
          pendingSettleItems,
          extractAbortController.signal,
          "full",
          newestFullCompletionAt
        );
        if (extractAbortController.signal.aborted) {
          throw new Error(String(extractAbortController.signal.reason || "aborted:extract"));
        }

        const fullArchiveSet = await this.findFullExtractArchiveSet(pkg, completedItems);
        const fullArchivePartCounts = new Map<string, number>();
        const fullExtractItemIds = new Set<string>();
        for (const archivePath of fullArchiveSet) {
          const archiveItems = resolveArchiveItems(path.basename(archivePath));
          const validatedPartCount = await this.resolveArchivePartCount(archivePath);
          fullArchivePartCounts.set(pathKey(archivePath), validatedPartCount);
          fullArchivePartCounts.set(path.basename(archivePath).toLowerCase(), validatedPartCount);
          for (const entry of archiveItems) {
            fullExtractItemIds.add(entry.id);
          }
        }
        const fullMinOuterNeededBytes = fullArchiveSet.size > 0
          ? await this.computeMinOuterArchiveRequiredBytes(fullArchiveSet)
          : 0;
        if (fullMinOuterNeededBytes > 0) {
          this.extractionDiskNeededBytesByPackage.set(packageId, fullMinOuterNeededBytes);
        }
        const archiveSizes = await Promise.all([...fullArchiveSet].map(async (archivePath) => {
          try {
            return (await fs.promises.stat(archivePath)).size;
          } catch {
            return null;
          }
        }));
        try {
          const diskLease = await this.diskReservations.reserve({
            phase: "extract",
            ownerId: packageId,
            targetPath: pkg.extractDir,
            requiredBytes: archiveSizes.every((size) => size === null) ? null : archiveSizes.reduce<number>((total, size) => total + Math.max(0, size || 0), 0)
          });
          diskLease.release();
        } catch (error) {
          if (error instanceof DiskCapacityError) {
            const neededBytes = Math.max(fullMinOuterNeededBytes, error.event.requiredBytes || 0);
            if (neededBytes > 0) {
              this.extractionDiskNeededBytesByPackage.set(packageId, neededBytes);
            }
            this.diskWaitEvents = [{ ...error.event, packageId }];
            const retryAt = error.event.retryAt;
            this.packageDiskRetryAfterByPackage.set(packageId, retryAt);
            for (const entry of completedItems) {
              entry.fullStatus = "Warte auf Festplatte";
              entry.lastError = "Zu wenig Speicherplatz";
              entry.updatedAt = nowMs();
            }
            pkg.postProcessLabel = undefined;
            pkg.status = "queued";
            pkg.updatedAt = nowMs();
            this.persistSoon();
            this.emitState();
            return;
          }
          throw error;
        }
        const pendingAt = nowMs();
        for (const entry of completedItems) {
          if (!fullExtractItemIds.has(entry.id) || isExtractedLabel(entry.fullStatus)) {
            continue;
          }
          preExtractStatuses.set(entry.id, String(entry.fullStatus || "").trim());
          entry.fullStatus = "Entpacken - Ausstehend";
          entry.updatedAt = pendingAt;
        }
        this.emitState();
        const fullStatusTracker = new ExtractionStatusTracker(fullArchiveSet.size);
        const result = await extractPackageArchives({
          packageDir: pkg.outputDir,
          targetDir: pkg.extractDir,
          cleanupMode: this.settings.cleanupMode,
          conflictMode: this.settings.extractConflictMode,
          removeLinks: this.settings.removeLinkFilesAfterExtract,
          removeSamples: this.settings.removeSamplesAfterExtract,
          passwordList: this.settings.archivePasswordList,
          signal: extractAbortController.signal,
          packageId,
          onlyArchives: fullArchiveSet,
          overwriteArchives: new Set([...fullArchiveSet].filter((archivePath) =>
            resolveArchiveItemsFromList(path.basename(archivePath), completedItems).some((item) => (item.archiveRecoveryRedownloads || 0) > 0)
          )),
          skipPostCleanup: true,
          audioCleanup: this.audioCleanupDuringExtraction(pkg),
          maxParallel: this.settings.maxParallelExtract || 2,
          extractCpuPriority: this.settings.extractCpuPriority || "below_normal",
          onLog: (level, message) => this.logExtractionForItems(pkg, completedItems, "Extractor", level, message),
          publishOutput: (commit) => this.chainPackageFileOp(packageId, commit),
          onOuterArchiveExtracted: this.settings.cleanupMode === "delete"
            ? async (archivePath) => {
              await this.syncCleanupExtractedOuterArchive(packageId, pkg, archivePath, extractAbortController.signal);
            }
            : undefined,
          onNestedArchiveExtracted: async () => {
            const shouldAbortNested = (): boolean => Boolean(extractAbortController.signal.aborted || this.session.packages[packageId] !== pkg);
            await this.flushExtractedMediaBatchToLibrary(packageId, pkg, shouldAbortNested);
          },
          onArchiveFailure: async (failure) => {
            const archiveNameLower = failure.archiveName.toLowerCase();
            fullFailedArchiveCategories.set(archiveNameLower, failure.category);
            if (isDiskSpaceExtractError(failure.category, failure.errorText)) {
              fullDiskSpaceArchives.add(archiveNameLower);
              fullFailedArchiveErrors.delete(failure.archiveName);
              const parsedRequired = parseRequiredDiskBytesFromExtractError(failure.errorText || "");
              if (parsedRequired > maxFullDiskSpaceRequiredBytes) {
                maxFullDiskSpaceRequiredBytes = parsedRequired;
              }
              return false;
            }
            if (autoRecoveredArchives.has(failure.archiveName)) {
              return true;
            }
            const changed = await this.autoRecoverArchiveCrcFailure(pkg, completedItems, failure, "full");
            if (changed > 0) {
              autoRecoveredArchives.add(failure.archiveName);
              fullFailedArchiveErrors.delete(failure.archiveName);
              fullFailedArchiveCategories.delete(archiveNameLower);
              return true;
            }
            fullFailedArchiveErrors.set(
              failure.archiveName,
              failure.errorText || failure.jvmFailureReason || "Entpacken fehlgeschlagen"
            );
          },
          onProgress: (progress) => {
            if (progress.phase === "preparing") {
              pkg.postProcessLabel = "Entpacken - Ausstehend";
              this.markPackageDirty(packageId);
              this.emitState();
              return;
            }
            if (progress.phase === "done") {
              fullResolvedItems.clear();
              fullStartTimes.clear();
              emitExtractStatus("Entpacken 100%", true);
              return;
            }

            if (progress.nestedPassDone === true) {
              const doneAt = nowMs();
              for (const [dirKey, dirItems] of fullResumedNestedDirs.entries()) {
                fullStatusTracker.markKeyDone(dirKey);
                const startedAt = fullStartTimes.get(dirKey) || doneAt;
                const doneLabel = formatExtractDone(doneAt - startedAt);
                for (const entry of dirItems) {
                  if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) continue;
                  entry.fullStatus = doneLabel;
                  entry.lastError = "";
                  entry.updatedAt = doneAt;
                  this.markItemDirty(entry.id, entry.packageId);
                }
                fullResolvedItems.delete(dirKey);
                fullStartTimes.delete(dirKey);
              }
              fullResumedNestedDirs.clear();
              this.emitState(true);
              return;
            }

            if (!progress.archiveName) {
              return;
            }

            const now = nowMs();
            const archiveFinished = progress.archiveDone === true;
            const isNestedProgress = progress.archiveName.startsWith("nested:");
            const subdirMatch = isNestedProgress && !progress.parentArchiveName
              ? resolveNestedParentItemsBySubdir(progress.archivePath, pkg.extractDir, completedItems)
              : null;
            const resolveKey = isNestedProgress && progress.parentArchiveName
              ? progress.parentArchiveName
              : subdirMatch
                ? subdirMatch.key
                : progress.archiveName;

            let justInitialized = false;
            if (!fullResolvedItems.has(resolveKey)) {
              const resolved = subdirMatch
                ? subdirMatch.items
                : isNestedProgress && !progress.parentArchiveName
                  ? []
                  : resolveArchiveItems(resolveKey);
              fullResolvedItems.set(resolveKey, resolved);
              if (subdirMatch) {
                fullResumedNestedDirs.set(resolveKey, resolved);
              }
              if (!fullStartTimes.has(resolveKey)) {
                fullStartTimes.set(resolveKey, now);
              }
              if (resolved.length === 0 && !isNestedProgress) {
                logger.warn(`resolveArchiveItems (full): KEINE Items für archiveName="${progress.archiveName}", completedItems=${completedItems.length}, names=[${completedItems.map((i) => path.basename(i.targetPath || i.fileName || "?")).join(", ")}]`);
              } else if (resolved.length > 0 && !isNestedProgress) {
                logger.info(`resolveArchiveItems (full): ${resolved.length} Items für archiveName="${progress.archiveName}"`);
                justInitialized = true;
              }
            }

            const archiveItems = fullResolvedItems.get(resolveKey) || [];
            const archiveNameLower = progress.archiveName.toLowerCase();
            const isDiskSpaceFailure = archiveFinished
              && progress.archiveSuccess === false
              && (fullDiskSpaceArchives.has(archiveNameLower) || isDiskSpaceExtractError(fullFailedArchiveCategories.get(archiveNameLower)));
            if (!isDiskSpaceFailure && !isNestedProgress) {
              this.recordArchiveOperation(
                pkg,
                progress,
                archiveItems,
                fullFailedArchiveCategories.get(archiveNameLower) || "",
                fullArchivePartCounts.get(pathKey(progress.archivePath || ""))
                  || fullArchivePartCounts.get(archiveNameLower)
                  || Math.max(1, archiveItems.length)
              );
            }

            const tracked = fullStatusTracker.update(resolveKey, progress, now);

            if (archiveFinished) {
              const startedAt = fullStartTimes.get(resolveKey) || now;
              const replacementQueued = progress.archiveSuccess === false && autoRecoveredArchives.has(progress.archiveName);
              const doneLabel = progress.archiveSuccess === false
                ? (isDiskSpaceFailure ? DISK_SPACE_EXTRACT_WAIT_LABEL : "Entpacken - Error")
                : formatExtractDone(now - startedAt);
              for (const entry of archiveItems) {
                if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus)) continue;
                entry.fullStatus = replacementQueued ? `Fertig (${humanSize(entry.downloadedBytes)})` : doneLabel;
                if (progress.archiveSuccess === true || isDiskSpaceFailure) entry.lastError = "";
                entry.updatedAt = now;
                this.markItemDirty(entry.id, entry.packageId);
              }
              fullResolvedItems.delete(resolveKey);
              fullStartTimes.delete(resolveKey);
            } else {
              for (const entry of archiveItems) {
                if (entry.status !== "completed" || isExtractedLabel(entry.fullStatus) || entry.fullStatus === tracked.itemLabel) continue;
                entry.fullStatus = tracked.itemLabel;
                entry.updatedAt = now;
                this.markItemDirty(entry.id, entry.packageId);
              }
            }

            emitExtractStatus(tracked.packageLabel, archiveFinished || justInitialized);
          }
        });
        await this.refreshPackageOutputCount(pkg);
        logger.info(`Post-Processing Entpacken Ende: pkg=${pkg.name}, extracted=${result.extracted}, failed=${result.failed}, lastError=${result.lastError || ""}`);
        this.logPackageForPackage(pkg, "INFO", "Post-Processing Entpacken Ende", {
          extracted: result.extracted,
          failed: result.failed,
          lastError: result.lastError || ""
        });
        extractedCount = result.extracted;
        const autoRecoveredPending = completedItems.some((item) => item.status === "queued");

        if (autoRecoveredPending) {
          pkg.postProcessLabel = undefined;
          pkg.status = (pkg.enabled && this.session.running && !this.session.paused) ? "downloading" : "queued";
          pkg.updatedAt = nowMs();
          logger.warn(`Post-Processing: pkg=${pkg.name}, Archivfehler automatisch auf Re-Download umgestellt`);
          return;
        }

        if (result.failed > 0 && fullFailedArchiveErrors.size === 0 && fullDiskSpaceArchives.size > 0) {
          const waitAt = nowMs();
          for (const entry of completedItems) {
            if (isExtractedLabel(entry.fullStatus) || isExtractErrorLabel(entry.fullStatus)) {
              continue;
            }
            if (fullExtractItemIds.has(entry.id) && !isDiskSpaceWaitLabel(entry.fullStatus)) {
              entry.fullStatus = DISK_SPACE_EXTRACT_WAIT_LABEL;
              entry.lastError = "";
              entry.updatedAt = waitAt;
            }
          }
          this.noteExtractionNeedsDiskSpace(packageId, pkg, maxFullDiskSpaceRequiredBytes, result.lastError);
          pkg.postProcessLabel = undefined;
          pkg.status = "queued";
          pkg.updatedAt = waitAt;
          this.persistSoon();
          this.emitState();
          return;
        }

        if (fullDiskSpaceArchives.size === 0) {
          const hadExtractionGuard = this.extractionDiskNeededBytesByPackage.has(packageId);
          const remainingFloor = await this.refreshExtractionDiskFloorForPackageAsync(packageId, pkg);
          if (remainingFloor === 0) {
            this.packageDiskRetryAfterByPackage.delete(packageId);
            if (hadExtractionGuard) {
              this.lastDiskReserveProbeAt = 0;
              this.probeDownloadDiskHeadroom(nowMs());
            }
          }
        }

        if (result.failed > 0) {
          const reason = compactErrorText(result.lastError || "Entpacken fehlgeschlagen");
          const failAt = nowMs();
          if (fullFailedArchiveErrors.size > 0) {
            const archiveSummaries = [...fullFailedArchiveErrors.entries()]
              .slice(0, 3)
              .map(([archiveName, errorText]) => `${archiveName}: ${summarizeExtractFailureReason(errorText)}`)
              .join(" | ");
            logger.warn(`Post-Processing Entpacken Fehlerdetails: pkg=${pkg.name}, archives=${archiveSummaries}`);
            this.logPackageForPackage(pkg, "WARN", "Post-Processing Entpacken Fehlerdetails", {
              failedArchives: [...fullFailedArchiveErrors.keys()],
              summary: archiveSummaries
            });
          }
          this.applyPackageExtractFailureStatuses(
            completedItems,
            resolveArchiveItems,
            fullFailedArchiveErrors,
            reason,
            preExtractStatuses,
            failAt
          );
          pkg.status = "failed";
        } else {
          const hasExistingExtractError = completedItems.some((entry) => isExtractErrorLabel(entry.fullStatus));
          const hasExtractedOutput = await this.directoryHasAnyFiles(pkg.extractDir);
          const sourceExists = await this.existsAsync(pkg.outputDir);
          let finalStatusText = "";

          if (result.extracted > 0 || hasExtractedOutput) {
            finalStatusText = formatExtractDone(nowMs() - extractionStartMs);
          } else if (!sourceExists) {
            finalStatusText = "Entpackt (Quelle fehlt)";
            logger.warn(`Post-Processing ohne Quellordner: pkg=${pkg.name}, outputDir fehlt`);
          } else {
            finalStatusText = "Entpackt (keine Archive)";
          }

          const finalAt = nowMs();
          if (result.extracted > 0 || !hasExistingExtractError) {
            for (const entry of completedItems) {
              if (isExtractedLabel(entry.fullStatus) || isExtractErrorLabel(entry.fullStatus)) {
                continue;
              }
              if (hasExistingExtractError && !fullExtractItemIds.has(entry.id)) {
                continue;
              }
              entry.fullStatus = finalStatusText;
              entry.updatedAt = finalAt;
            }
          } else {
            for (const entry of completedItems) {
              if (!isExtractedLabel(entry.fullStatus) && !isExtractErrorLabel(entry.fullStatus)) {
                const previous = preExtractStatuses.get(entry.id);
                if (previous) {
                  entry.fullStatus = previous;
                  entry.updatedAt = finalAt;
                } else if (entry.fullStatus === "Entpacken - Ausstehend") {
                  entry.fullStatus = formatExtractFailureLabel("Archiv unvollständig (Teil fehlt)");
                  entry.updatedAt = finalAt;
                }
              }
            }
          }
          pkg.status = hasExistingExtractError ? "failed" : "completed";
        }
      } catch (error) {
        const reasonRaw = String(error || "");
        const isExtractAbort = reasonRaw.includes("aborted:extract") || reasonRaw.includes("extract_timeout");
        let timeoutHandled = false;
        if (isExtractAbort) {
          if (timedOut) {
            const timeoutReason = `Entpacken Timeout nach ${Math.ceil(extractTimeoutMs / 1000)}s`;
            logger.error(`Post-Processing Entpacken Timeout: pkg=${pkg.name}`);
            for (const entry of completedItems) {
              if (entry.status === "completed" && !isExtractedLabel(entry.fullStatus) && !isExtractErrorLabel(entry.fullStatus)) {
                entry.fullStatus = formatExtractFailureLabel(timeoutReason);
                entry.updatedAt = nowMs();
              }
            }
            pkg.status = "failed";
            pkg.updatedAt = nowMs();
            timeoutHandled = true;
          } else {
            for (const entry of completedItems) {
              if (/^Entpacken/i.test(entry.fullStatus || "") || /^Passwort/i.test(entry.fullStatus || "")) {
                entry.fullStatus = "Entpacken abgebrochen (wird fortgesetzt)";
                entry.updatedAt = nowMs();
              }
            }
            pkg.status = (pkg.enabled && !this.session.paused) ? "queued" : "paused";
            this.setPackagePostProcessLabel(packageId, pkg, undefined);
            logger.info(`Post-Processing Entpacken abgebrochen: pkg=${pkg.name}`);
            return;
          }
        }
        if (!timeoutHandled) {
          if (isDiskSpaceExtractError(reasonRaw)) {
            const waitAt = nowMs();
            logger.warn(`Post-Processing Entpacken wartet auf Speicherplatz: pkg=${pkg.name}, reason=${compactErrorText(error)}`);
            for (const entry of completedItems) {
              if (entry.status === "completed" && !isExtractedLabel(entry.fullStatus) && !isExtractErrorLabel(entry.fullStatus)) {
                entry.fullStatus = DISK_SPACE_EXTRACT_WAIT_LABEL;
                entry.lastError = "";
                entry.updatedAt = waitAt;
              }
            }
            this.noteExtractionNeedsDiskSpace(packageId, pkg, 0, reasonRaw);
            pkg.postProcessLabel = undefined;
            pkg.status = "queued";
            pkg.updatedAt = waitAt;
            this.persistSoon();
            this.emitState();
            return;
          }
          const reason = compactErrorText(error);
          logger.error(`Post-Processing Entpacken Exception: pkg=${pkg.name}, reason=${reason}`);
          for (const entry of completedItems) {
            if (entry.status === "completed" && !isExtractedLabel(entry.fullStatus) && !isExtractErrorLabel(entry.fullStatus)) {
              entry.fullStatus = formatExtractFailureLabel(reason);
              entry.updatedAt = nowMs();
            }
          }
          pkg.status = "failed";
        }
      } finally {
        clearTimeout(extractDeadline);
        if (signal) {
          signal.removeEventListener("abort", onParentAbort);
        }
      }
    } else if (failed > 0) {
      pkg.status = "failed";
    } else if (cancelled > 0) {
      pkg.status = success > 0 ? "completed" : "cancelled";
    } else {
      pkg.status = "completed";
    }

    pkg.postProcessLabel = this.getActiveHybridPostProcessLabel(packageId);
    pkg.updatedAt = nowMs();
    this.markPackageDirty(packageId);

    if (this.runPackageIds.has(packageId)) {
      if (pkg.status === "completed" || pkg.status === "failed") {
        this.runCompletedPackages.add(packageId);
      } else {
        this.runCompletedPackages.delete(packageId);
      }
    }
    this.emitState();
    logger.info(`Post-Processing Ende: pkg=${pkg.name}, status=${pkg.status} (deferred work wird im Hintergrund ausgeführt)`);
    this.logPackageForPackage(pkg, "INFO", "Post-Processing Ende", {
      status: pkg.status,
      success,
      failed,
      extractedCount,
      alreadyMarkedExtracted
    });

    void this.runDeferredPostExtraction(packageId, pkg, success, failed, alreadyMarkedExtracted, extractedCount);
  }

  private getActiveHybridPostProcessLabel(packageId: string): string | undefined {
    const labelMap = this.packageHybridPostProcessLabels.get(packageId);
    if (!labelMap || labelMap.size === 0) {
      return undefined;
    }
    const rank = (label: string): number => {
      if (/^Tonspur-Bereinigung\s+\d+\/\d+/i.test(label)) return 4;
      if (label === "Tonspur-Bereinigung") return 3;
      if (label === "Videos verschieben") return 2;
      if (label === "Tonspur-Bereinigung (Warteschlange)") return 1;
      return 0;
    };
    let bestLabel: string | undefined;
    let bestRank = -1;
    for (const label of labelMap.values()) {
      const currentRank = rank(label);
      if (currentRank >= bestRank) {
        bestRank = currentRank;
        bestLabel = label;
      }
    }
    return bestLabel;
  }

  private setHybridPostProcessPhaseLabel(
    packageId: string,
    pkg: PackageEntry,
    controller: AbortController,
    label: string | undefined
  ): void {
    let labelMap = this.packageHybridPostProcessLabels.get(packageId);
    if (label) {
      if (!labelMap) {
        labelMap = new Map<AbortController, string>();
        this.packageHybridPostProcessLabels.set(packageId, labelMap);
      }
      labelMap.set(controller, label);
    } else if (labelMap) {
      labelMap.delete(controller);
      if (labelMap.size === 0) {
        this.packageHybridPostProcessLabels.delete(packageId);
      }
    }
    if (pkg.status === "extracting") {
      return;
    }
    const activeLabel = this.getActiveHybridPostProcessLabel(packageId);
    if (activeLabel && this.areAllPackageItemRefsFinished(pkg)) {
      this.setPackagePostProcessLabel(packageId, pkg, activeLabel);
    } else if (!label && !activeLabel && !this.hasDeferredPostProcessPending(packageId)) {
      this.setPackagePostProcessLabel(packageId, pkg, undefined);
    }
  }

  private setPackagePostProcessLabel(
    packageId: string,
    pkg: PackageEntry,
    label: string | undefined,
    persist = false
  ): void {
    if (this.session.packages[packageId] !== pkg) {
      return;
    }
    if (pkg.postProcessLabel === label) {
      return;
    }
    pkg.postProcessLabel = label;
    pkg.updatedAt = nowMs();
    this.markPackageDirty(packageId);
    if (persist) {
      this.persistSoon();
    }
    this.emitState();
  }

  private runDeferredPostExtraction(
    packageId: string,
    pkg: PackageEntry,
    success: number,
    failed: number,
    alreadyMarkedExtracted: boolean,
    extractedCount: number
  ): Promise<void> {
    this.trackPackagePostProcessResult(packageId);
    pkg.postProcessCompletedAt = undefined;
    pkg.terminalAt = undefined;
    const activeHybridLabel = this.getActiveHybridPostProcessLabel(packageId);
    const nextLabel = activeHybridLabel || "Nachbearbeitung";
    if (pkg.postProcessLabel === nextLabel) {
      this.markPackageDirty(packageId);
      this.emitState();
    } else {
      this.setPackagePostProcessLabel(packageId, pkg, nextLabel);
    }
    this.interruptedDeferredPackages.delete(packageId);
    const deferredRun = Symbol(packageId);
    this.latestDeferredRunByPackage.set(packageId, deferredRun);
    let interrupted = false;
    const task = this.executeDeferredPostExtraction(packageId, pkg, success, failed, alreadyMarkedExtracted, extractedCount)
      .then((finished) => { interrupted = finished === false; })
      .finally(() => {
        this.finalizeActiveArchiveOperations(pkg);
        const tasks = this.packageDeferredPostProcessTasks.get(packageId);
        tasks?.delete(task);
        if (tasks?.size === 0) {
          this.packageDeferredPostProcessTasks.delete(packageId);
        }
        if (interrupted && this.session.packages[packageId] !== pkg) return;
        if (interrupted && this.latestDeferredRunByPackage.get(packageId) === deferredRun) {
          this.interruptedDeferredPackages.add(packageId);
          pkg.terminalAt = undefined;
          pkg.postProcessCompletedAt = undefined;
          return;
        }
        this.tryFinalizePackageResult(packageId);
        this.applyPackageDoneCleanup(packageId);
      });
    const tasks = this.packageDeferredPostProcessTasks.get(packageId) || new Set<Promise<void>>();
    tasks.add(task);
    this.packageDeferredPostProcessTasks.set(packageId, tasks);
    return task;
  }

  private recordPostProcessFailure(pkg: PackageEntry, phase: "cleanup" | "postprocess", error: unknown): void {
    const category = projectPackageFailureCategory(phase, compactErrorText(error));
    if (phase === "cleanup") {
      pkg.cleanupErrorCategory = category;
    } else {
      pkg.postProcessErrorCategory = category;
    }
  }

  private async executeDeferredPostExtraction(
    packageId: string,
    pkg: PackageEntry,
    success: number,
    failed: number,
    alreadyMarkedExtracted: boolean,
    extractedCount: number
  ): Promise<boolean> {
    const replacedController = this.packageDeferredPostProcessAbortControllers.get(packageId);
    if (replacedController && !replacedController.signal.aborted) {
      replacedController.abort("deferred_replaced");
    }
    const deferredController = new AbortController();
    this.packageDeferredPostProcessAbortControllers.set(packageId, deferredController);
    const deferredVersion = this.getPackagePostProcessVersion(packageId);
    const shouldAbort = (): boolean => !this.isDeferredPostProcessStillCurrent(packageId, pkg, deferredVersion, deferredController.signal);
    const throwIfAborted = (): void => this.throwIfDeferredPostProcessAborted(packageId, pkg, deferredVersion, deferredController.signal);
    let hasBlockingExtractError = pkg.itemIds.some((itemId) => {
      const item = this.session.items[itemId];
      return Boolean(item && item.status === "completed" && isExtractErrorLabel(item.fullStatus || ""));
    });
    let hasOutputIntegrityBlocker = false;
    const hasAnyExtractedItems = pkg.itemIds.some((itemId) => {
      const item = this.session.items[itemId];
      return Boolean(item && item.status === "completed" && isExtractedLabel(item.fullStatus || ""));
    });
    const hasExtractedWork = extractedCount > 0 || alreadyMarkedExtracted || hasAnyExtractedItems;
    const isExpectedAbort = (error: unknown): boolean => {
      const reason = compactErrorText(error);
      return reason.includes("aborted:deferred")
        || reason.includes("deferred_replaced")
        || reason.includes("package_removed")
        || reason === "reset"
        || reason === "cancel"
        || reason === "overwrite"
        || reason === "skip"
        || reason === "package_toggle";
    };
    let cleanupFailureRecorded = false;
    const runCleanup = async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (!isExpectedAbort(error)) {
          cleanupFailureRecorded = true;
          this.recordPostProcessFailure(pkg, "cleanup", error);
        }
        throw error;
      }
    };

    try {
      throwIfAborted();
      while (true) {
        const pendingHybridTasks = Array.from(this.packageHybridPostProcessTasks.get(packageId) || []);
        if (pendingHybridTasks.length === 0) {
          break;
        }
        await Promise.allSettled(pendingHybridTasks);
        throwIfAborted();
      }
      if (hasExtractedWork && this.settings.autoExtract) {
        const nestedCandidates = await findNestedArchiveCandidates(pkg.extractDir);
        if (nestedCandidates.length > 0) {
          this.setPackagePostProcessLabel(packageId, pkg, "Verschachtelte Archive entpacken");
          logger.info(`Deferred Nested-Extraction: ${nestedCandidates.length} Archive in ${pkg.extractDir}`);
          this.logPackageForPackage(pkg, "INFO", "Deferred Nested-Extraction gestartet", {
            nestedCandidates: nestedCandidates.length,
            extractDir: pkg.extractDir
          });
          const nestedItems = pkg.itemIds.map((itemId) => this.session.items[itemId]).filter(Boolean) as DownloadItem[];
          const nestedArchivePartCounts = new Map<string, number>();
          const nestedGroups = new Map<string, string[]>();
          for (const candidate of nestedCandidates) {
            const validatedPartCount = await this.resolveArchivePartCount(candidate);
            nestedArchivePartCounts.set(pathKey(candidate), validatedPartCount);
            nestedArchivePartCounts.set(path.basename(candidate).toLowerCase(), validatedPartCount);
            const parentDir = path.dirname(candidate);
            const list = nestedGroups.get(parentDir) ?? [];
            list.push(candidate);
            nestedGroups.set(parentDir, list);
          }
          let totalNestedExtracted = 0;
          let totalNestedFailed = 0;
          let lastNestedError = "";
          for (const [nestedDir, dirCandidates] of nestedGroups.entries()) {
            throwIfAborted();
            const nestedFailureCategories = new Map<string, string>();
            const failedNestedNames = new Set<string>();
            const rawNestedRelDir = path.relative(pkg.extractDir, nestedDir);
            const outputSubdir = rawNestedRelDir && rawNestedRelDir !== "." && !rawNestedRelDir.startsWith("..") && !path.isAbsolute(rawNestedRelDir)
              ? rawNestedRelDir
              : undefined;
            const nestedResult = await extractPackageArchives({
              packageDir: nestedDir,
              targetDir: pkg.extractDir,
              outputSubdir,
              audioCleanup: this.audioCleanupDuringExtraction(pkg),
              cleanupMode: "none",
              conflictMode: this.settings.extractConflictMode,
              removeLinks: false,
              removeSamples: false,
              passwordList: this.settings.archivePasswordList,
              signal: deferredController.signal,
              packageId,
              onlyArchives: new Set(dirCandidates.map((p) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p))),
              maxParallel: this.settings.maxParallelExtract || 2,
              extractCpuPriority: this.settings.extractCpuPriority || "below_normal",
              onLog: (level, message) => this.logPackageForPackage(pkg, level, `Nested-Extractor: ${message}`),
              publishOutput: (commit) => this.chainPackageFileOp(packageId, commit),
              onArchiveFailure: (failure) => {
                const key = failure.archiveName.toLowerCase();
                nestedFailureCategories.set(key, failure.category);
                failedNestedNames.add(key);
              },
              onProgress: (progress) => {
                if (progress.phase === "preparing") {
                  return;
                }
                this.recordArchiveOperation(
                  pkg,
                  progress,
                  resolveArchiveItemsFromList(progress.archiveName, nestedItems),
                  nestedFailureCategories.get(progress.archiveName.toLowerCase()) || "",
                  nestedArchivePartCounts.get(pathKey(progress.archivePath || ""))
                    || nestedArchivePartCounts.get(progress.archiveName.toLowerCase())
                    || 1
                );
              }
            });
            throwIfAborted();
            totalNestedExtracted += nestedResult.extracted;
            totalNestedFailed += nestedResult.failed;
            if (nestedResult.lastError) {
              lastNestedError = nestedResult.lastError;
            }
            if (nestedResult.extracted > 0 && this.settings.cleanupMode !== "none") {
              const succeededNested = nestedResult.failed === 0
                ? dirCandidates
                : (failedNestedNames.size >= nestedResult.failed
                  ? dirCandidates.filter((c) => !failedNestedNames.has(path.basename(c).toLowerCase()))
                  : []);
              if (succeededNested.length > 0) {
                let dirFiles: string[] = [];
                try {
                  dirFiles = (await fs.promises.readdir(nestedDir, { withFileTypes: true }))
                    .filter((entry) => entry.isFile())
                    .map((entry) => entry.name);
                } catch {
                  dirFiles = [];
                }
                const nestedTargets = new Set<string>();
                for (const candidate of succeededNested) {
                  for (const target of collectArchiveCleanupTargets(candidate, dirFiles)) {
                    nestedTargets.add(target);
                  }
                }
                const removedNested = await runCleanup(() => cleanupArchives(succeededNested, this.settings.cleanupMode, { shouldAbort }));
                if (removedNested > 0) {
                  logger.info(`Deferred Nested-Archive-Cleanup: pkg=${pkg.name}, dir=${nestedDir}, entfernt=${removedNested}`);
                }
                for (const targetPath of nestedTargets) {
                  if (!await this.existsAsync(targetPath)) {
                    try {
                      await this.forgetMediaOutputVerification(pkg, targetPath);
                    } catch {
                    }
                  }
                }
              }
            }
            if (nestedResult.failed === 0 && pathKey(nestedDir) !== pathKey(pkg.outputDir)) {
              await runCleanup(() => clearExtractResumeState(nestedDir, packageId));
              await runCleanup(() => clearExtractResumeState(nestedDir));
            }
          }
          await this.refreshPackageOutputCount(pkg);
          extractedCount += totalNestedExtracted;
          if (totalNestedFailed > 0) {
            failed += totalNestedFailed;
            hasBlockingExtractError = true;
            hasOutputIntegrityBlocker = true;
            this.recordPostProcessFailure(pkg, "postprocess", lastNestedError || "Fehler beim Entpacken verschachtelter Archive");
            pkg.status = "failed";
          }
          logger.info(`Deferred Nested-Extraction Ende: extracted=${totalNestedExtracted}, failed=${totalNestedFailed}`);
          this.logPackageForPackage(pkg, "INFO", "Deferred Nested-Extraction Ende", {
            extracted: totalNestedExtracted,
            failed: totalNestedFailed
          });
        }
      }

      if (this.settings.autoExtract && pkg.extractDir) {
        await this.chainPackageFileOp(packageId, async () => {
          for (const filePath of await this.collectVideoFiles(pkg.extractDir)) {
            throwIfAborted();
            if (!await this.canPostProcessMediaFile(pkg, filePath)) {
              hasBlockingExtractError = true;
              hasOutputIntegrityBlocker = true;
            }
          }
        });
      }

      let freedOuterSpace = false;
      if (hasExtractedWork && this.settings.cleanupMode !== "none") {
        this.setPackagePostProcessLabel(packageId, pkg, "Aufräumen");
        throwIfAborted();
        const sourceAndTargetEqual = path.resolve(pkg.outputDir).toLowerCase() === path.resolve(pkg.extractDir).toLowerCase();
        if (hasOutputIntegrityBlocker) {
          logger.info(`Deferred Archive-Cleanup uebersprungen: pkg=${pkg.name}, reason=extract_error`);
        } else if (hasBlockingExtractError || failed > 0) {
          if (!sourceAndTargetEqual) {
            const extractedTargets = await runCleanup(() => this.collectExtractedArchiveSetTargets(pkg, new Map()));
            const removed = await runCleanup(() => this.cleanupArchiveTargetFiles(extractedTargets, pkg.outputDir, this.settings.cleanupMode, shouldAbort));
            if (removed > 0) {
              freedOuterSpace = true;
              logger.info(`Deferred Partial-Archive-Cleanup: pkg=${pkg.name}, entfernt=${removed}`);
            }
          }
        } else if (!sourceAndTargetEqual) {
          const candidates = await runCleanup(() => findArchiveCandidates(pkg.outputDir));
          if (candidates.length > 0) {
            const removed = await runCleanup(() => cleanupArchives(candidates, this.settings.cleanupMode, { shouldAbort }));
            if (removed > 0) {
              freedOuterSpace = true;
              logger.info(`Deferred Archive-Cleanup: pkg=${pkg.name}, entfernt=${removed}`);
            }
          }
        }
      }

      if (this.settings.autoExtract && alreadyMarkedExtracted && failed === 0 && success > 0 && this.settings.cleanupMode !== "none" && !hasBlockingExtractError) {
        throwIfAborted();
        const removedArchives = await runCleanup(() => this.cleanupRemainingArchiveArtifacts(pkg.outputDir, shouldAbort));
        if (removedArchives > 0) {
          freedOuterSpace = true;
          logger.info(`Hybrid-Post-Cleanup entfernte Archive: pkg=${pkg.name}, entfernt=${removedArchives}`);
        }
      }

      if (freedOuterSpace) {
        this.retryDiskWaitingPackages(nowMs(), true);
      }

      if (hasExtractedWork) {
        this.setPackagePostProcessLabel(packageId, pkg, "Dateien umbenennen");
        this.logPackageForPackage(pkg, "INFO", "Deferred Auto-Rename gestartet", {
          extractDir: pkg.extractDir
        });
        throwIfAborted();
        await this.autoRenameExtractedVideoFiles(pkg.extractDir, pkg, shouldAbort, true);
        if (this.settings.keepGermanAudioOnly) {
          throwIfAborted();
          const audioTargets = await this.findAudioStripTargets(pkg.extractDir);
          if (audioTargets.length > 0) {
            const canStreamToLibrary = success > 0 && (pkg.status === "completed" || pkg.status === "failed") && this.settings.collectMkvToLibrary;
            if (canStreamToLibrary) {
              await this.chainPackageFileOp(pkg.id, () =>
                this.streamNonDlMkvFilesToLibrary(packageId, pkg, shouldAbort, false)
              );
            }
            const remuxLimit = Math.max(1, getProcessingBudget().remux.limit);
            let releaseAudioSlot: (() => void) | null = null;
            try {
              if (await this.needsAudioStripSlot(audioTargets)) {
                this.setPackagePostProcessLabel(packageId, pkg, "Tonspur-Bereinigung (Warteschlange)", true);
                throwIfAborted();
                releaseAudioSlot = await this.deferredAudioStripLimiter.acquire(remuxLimit, deferredController.signal);
              }
              throwIfAborted();
              this.setPackagePostProcessLabel(packageId, pkg, "Tonspur-Bereinigung");
              await this.keepGermanAudioOnly(pkg.extractDir, pkg, shouldAbort, deferredController.signal, (current, total) => {
                this.setPackagePostProcessLabel(packageId, pkg, `Tonspur-Bereinigung ${current}/${total}`);
              }, { streamToLibrary: canStreamToLibrary, deferFreshFiles: false });
            } finally {
              releaseAudioSlot?.();
              this.drainPostProcessWaiters();
              this.notifyScheduler();
            }
          } else {
            this.failedAudioStripPathsByPackage.delete(pkg.id);
          }
        }
      }

      if (hasExtractedWork) {
        throwIfAborted();
        if (this.settings.removeLinkFilesAfterExtract) {
          const removedLinks = await runCleanup(() => removeDownloadLinkArtifacts(pkg.extractDir, { shouldAbort }));
          if (removedLinks > 0) {
            logger.info(`Deferred Link-Cleanup: pkg=${pkg.name}, entfernt=${removedLinks}`);
          }
        }
        if (this.settings.removeSamplesAfterExtract) {
          const removedSamples = await runCleanup(() => removeSampleArtifacts(pkg.extractDir, { shouldAbort }));
          if (removedSamples.files > 0 || removedSamples.dirs > 0) {
            logger.info(`Deferred Sample-Cleanup: pkg=${pkg.name}, files=${removedSamples.files}, dirs=${removedSamples.dirs}`);
          }
        }
      }

      if (hasExtractedWork && failed === 0 && !hasBlockingExtractError) {
        throwIfAborted();
        await runCleanup(() => clearExtractResumeState(pkg.outputDir, packageId));
        await runCleanup(() => clearExtractResumeState(pkg.outputDir));
      }

      if (hasExtractedWork && failed === 0 && !hasBlockingExtractError && this.settings.cleanupMode === "delete") {
        throwIfAborted();
        const protectedRoots = new Set([this.settings.outputDir, this.settings.extractDir, this.settings.mkvLibraryDir]
          .map((dir) => String(dir || "").trim())
          .filter(Boolean)
          .map((dir) => path.resolve(dir).toLowerCase()));
        if (pkg.outputDir && !protectedRoots.has(path.resolve(pkg.outputDir).toLowerCase()) && !(await runCleanup(() => this.directoryHasAnyFiles(pkg.outputDir)))) {
          const removedDirs = await runCleanup(() => this.removeEmptyDirectoryTree(pkg.outputDir));
          if (removedDirs > 0) {
            logger.info(`Deferred leere Download-Ordner entfernt: pkg=${pkg.name}, dirs=${removedDirs}`);
          }
        }
      }

      if (success > 0 && (pkg.status === "completed" || pkg.status === "failed")) {
        throwIfAborted();
        this.setPackagePostProcessLabel(packageId, pkg, "Videos verschieben");
        await this.chainPackageFileOp(pkg.id, () => this.collectMkvFilesToLibrary(packageId, pkg, shouldAbort));
      }

      throwIfAborted();
      this.setPackagePostProcessLabel(packageId, pkg, undefined, true);
      return true;
    } catch (error) {
      const reason = compactErrorText(error);
      if (deferredController.signal.aborted && deferredController.signal.reason !== "deferred_replaced") {
        logger.info(`Deferred Post-Extraction unterbrochen, Paket bleibt in der Liste: pkg=${pkg.name}, reason=${reason}`);
        return false;
      }
      if (isExpectedAbort(error)) {
        logger.info(`Deferred Post-Extraction abgebrochen: pkg=${pkg.name}, reason=${reason}`);
      } else {
        if (!cleanupFailureRecorded) {
          this.recordPostProcessFailure(pkg, "postprocess", error);
        }
        logger.warn(`Deferred Post-Extraction Fehler: pkg=${pkg.name}, reason=${reason}`);
      }
      return true;
    } finally {
      if (this.packageDeferredPostProcessAbortControllers.get(packageId) === deferredController) {
        this.packageDeferredPostProcessAbortControllers.delete(packageId);
      }
      if (this.session.packages[packageId] === pkg && this.getPackagePostProcessVersion(packageId) === deferredVersion) {
        this.setPackagePostProcessLabel(packageId, pkg, undefined, true);
      }
    }
  }

  private applyPackageDoneCleanup(packageId: string): void {
    if (this.shutdownPrepared || this.interruptedDeferredPackages.has(packageId)) return;
    const policy = this.settings.completedCleanupPolicy;
    if (policy !== "package_done" && policy !== "immediate") {
      return;
    }

    const pkg = this.session.packages[packageId];
    if (!pkg || (pkg.status !== "completed" && pkg.status !== "failed")) {
      return;
    }

    if (this.hasPackageLifecycleWork(packageId)) {
      return;
    }

    if (policy === "immediate") {
      for (const itemId of [...pkg.itemIds]) {
        this.applyCompletedCleanupPolicy(packageId, itemId);
      }
      return;
    }

    if (pkg.status !== "completed" && !this.hasOnlyDeletedExtractFailures(pkg)) {
      return;
    }

    const allDone = pkg.itemIds.every((itemId) => {
      const item = this.session.items[itemId];
      return !item || item.status === "completed" || item.status === "cancelled" || item.status === "failed";
    });
    if (!allDone) {
      return;
    }

    if (this.settings.autoExtract) {
      const allExtracted = pkg.itemIds.every((itemId) => {
        const item = this.session.items[itemId];
        if (!item) return true;
        if (item.status === "failed" || item.status === "cancelled") return true;
        return isListCleanupDoneLabel(item.fullStatus || "");
      });
      if (!allExtracted) {
        return;
      }
    }

    this.removePackageFromSession(packageId, [...pkg.itemIds], "completed");
  }

  private applyCompletedCleanupPolicy(
    packageId: string,
    itemId: string,
    options?: { ignoreDeferred?: boolean }
  ): void {
    const policy = this.settings.completedCleanupPolicy;
    if (policy === "never" || policy === "on_start") {
      return;
    }

    const pkg = this.session.packages[packageId];
    if (!pkg) {
      return;
    }

    if (policy === "immediate") {
      if (!options?.ignoreDeferred && (this.hasDeferredPostProcessPending(packageId) || this.packageFileOpChain.has(packageId))) {
        return;
      }
      const item = this.session.items[itemId];
      if (!item || item.status !== "completed") {
        return;
      }
      if (this.settings.autoExtract) {
        const extracted = isListCleanupDoneLabel(item.fullStatus || "");
        if (!extracted) {
          return;
        }
      }
      if (pkg.itemIds.length === 1 && pkg.itemIds[0] === itemId && this.hasPackageLifecycleWork(packageId)) {
        return;
      }
      pkg.cleanedCompletedItemCount = Math.max(0, Number(pkg.cleanedCompletedItemCount || 0)) + 1;
      if (isExtractedLabel(item.fullStatus || "")) {
        pkg.cleanedExtractedItemCount = Math.max(0, Number(pkg.cleanedExtractedItemCount || 0)) + 1;
      }
      pkg.cleanedDownloadedBytes = Math.max(0, Number(pkg.cleanedDownloadedBytes || 0)) + Math.max(0, item.downloadedBytes || 0);
      pkg.cleanedTotalBytes = Math.max(0, Number(pkg.cleanedTotalBytes || 0)) + Math.max(0, item.totalBytes || item.downloadedBytes || 0);
      pkg.cleanedUrls = [...new Set([...(pkg.cleanedUrls || []), item.url].filter(Boolean))];
      pkg.cleanedProviders = item.provider
        ? [...new Set([...(pkg.cleanedProviders || []), item.provider])]
        : [...(pkg.cleanedProviders || [])];
      pkg.updatedAt = nowMs();
      pkg.itemIds = pkg.itemIds.filter((id) => id !== itemId);
      this.releaseTargetPath(itemId);
      this.dropItemContribution(itemId);
      delete this.session.items[itemId];
      this.itemCount = Math.max(0, this.itemCount - 1);
      this.retryAfterByItem.delete(itemId);
      this.pacedStartReservationByItem.delete(itemId);
      this.retryStateByItem.delete(itemId);
      if (pkg.itemIds.length === 0) {
        this.removePackageFromSession(packageId, []);
      }
      return;
    }

    if (policy === "package_done") {
      if (this.hasPackageLifecycleWork(packageId)) {
        return;
      }
      if (pkg.status !== "completed") {
        return;
      }
      const hasOpen = pkg.itemIds.some((id) => {
        const item = this.session.items[id];
        return item != null && item.status !== "completed" && item.status !== "cancelled" && item.status !== "failed";
      });
      if (!hasOpen) {
        if (this.settings.autoExtract) {
          const allExtracted = pkg.itemIds.every((id) => {
            const item = this.session.items[id];
            if (!item) return true;
            if (item.status === "failed" || item.status === "cancelled") return true;
            return isExtractedLabel(item.fullStatus || "");
          });
          if (!allExtracted) {
            return;
          }
        }
        this.removePackageFromSession(packageId, [...pkg.itemIds], "completed");
      }
    }
  }

  private finishRun(): void {
    const runStartedAt = this.session.runStartedAt;
    const completedAt = nowMs();
    this.session.running = false;
    this.session.paused = false;
    setProxyWorkerDownloadPaused(false);
    this.session.runStartedAt = 0;
    const total = this.runItemIds.size;
    const outcomes = Array.from(this.runOutcomes.values());
    const success = outcomes.filter((status) => status === "completed").length;
    const failed = outcomes.filter((status) => status === "failed").length;
    const cancelled = outcomes.filter((status) => status === "cancelled").length;
    this.healthTerminalFailure = failed > 0;
    const extracted = this.runCompletedPackages.size;
    const duration = runStartedAt > 0 ? Math.max(1, Math.floor((completedAt - runStartedAt) / 1000)) : 1;
    const avgSpeed = Math.floor(this.session.totalDownloadedBytes / duration);
    this.summary = {
      total,
      success,
      failed,
      cancelled,
      extracted,
      durationSeconds: duration,
      averageSpeedBps: avgSpeed
    };
    this.session.summaryText = `Summary: Dauer ${duration}s, Ø Speed ${formatSpeed(avgSpeed)}, Erfolg ${success}/${total}`;
    const runContext = total > 0 ? this.finishActiveRunContext(this.runPackageIds, runStartedAt) : null;
    this.runItemIds.clear();
    this.runPackageIds.clear();
    this.runOutcomes.clear();
    this.retryAfterByItem.clear();
    this.providerStartReservations.clear();
    this.pacedStartReservationByItem.clear();
    this.retryStateByItem.clear();
    this.reservedTargetPaths.clear();
    this.claimedTargetPathByItem.clear();
    this.itemContributedBytes.clear();
    this.speedEvents = [];
    this.speedEventsHead = 0;
    this.speedBytesLastWindow = 0;
    this.speedBytesPerPackage.clear();
    this.speedBytesPerItem.clear();
    this.resetGlobalSpeedLimitState();
    this.nonResumableActive = 0;
    this.lastGlobalProgressBytes = this.session.totalDownloadedBytes;
    this.lastGlobalProgressAt = nowMs();
    this.lastSettingsPersistAt = 0;
    this.persistNow();
    this.emitState();
    for (const packageId of runContext?.packageGenerations.keys() || []) {
      this.tryFinalizePackageResult(packageId);
    }
    this.tryFinalizeRunResults();
  }

  public getSessionStats(): import("../shared/types").SessionStats {
    const now = nowMs();
    this.pruneSpeedEvents(now);

    const bandwidthSamples: import("../shared/types").BandwidthSample[] = [];
    for (let i = this.speedEventsHead; i < this.speedEvents.length; i += 1) {
      const event = this.speedEvents[i];
      if (event) {
        bandwidthSamples.push({
          timestamp: event.at,
          speedBps: Math.floor(event.bytes * (1000 / 120))
        });
      }
    }

    const paused = this.session.running && this.session.paused;
    const currentSpeedBps = !this.session.running || paused ? 0 : this.speedBytesLastWindow / SPEED_WINDOW_SECONDS;

    let maxSpeed = 0;
    for (let i = this.speedEventsHead; i < this.speedEvents.length; i += 1) {
      const event = this.speedEvents[i];
      if (event) {
        const speed = Math.floor(event.bytes * (1000 / 120));
        if (speed > maxSpeed) {
          maxSpeed = speed;
        }
      }
    }

    const sessionDurationSeconds = this.session.runStartedAt > 0
      ? Math.max(0, Math.floor((now - this.session.runStartedAt) / 1000))
      : 0;

    const averageSpeedBps = sessionDurationSeconds > 0
      ? Math.floor(this.session.totalDownloadedBytes / sessionDurationSeconds)
      : 0;

    let totalDownloads = 0;
    let completedDownloads = 0;
    let failedDownloads = 0;
    let activeDownloads = 0;
    let queuedDownloads = 0;

    for (const item of Object.values(this.session.items)) {
      totalDownloads += 1;
      if (item.status === "completed") {
        completedDownloads += 1;
      } else if (item.status === "failed") {
        failedDownloads += 1;
      } else if (item.status === "downloading" || item.status === "validating" || item.status === "integrity_check") {
        activeDownloads += 1;
      } else if (item.status === "queued" || item.status === "reconnect_wait" || item.status === "paused") {
        queuedDownloads += 1;
      }
    }

    return {
      bandwidth: {
        samples: bandwidthSamples.slice(-120),
        currentSpeedBps: Math.floor(currentSpeedBps),
        averageSpeedBps,
        maxSpeedBps: Math.floor(maxSpeed),
        totalBytesSession: this.session.totalDownloadedBytes,
        sessionDurationSeconds
      },
      totalDownloads,
      completedDownloads,
      failedDownloads,
      activeDownloads,
      queuedDownloads
    };
  }
}
