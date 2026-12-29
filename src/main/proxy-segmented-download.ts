import { setMaxListeners } from "node:events";
import fs from "node:fs";
import { withProcessingBudget } from "./processing-budget";
import { readLinkError } from "./download-server-backoff";
import { DiskLatencyProbe, sharedDiskLatencyMeter, sharedDiskWritePacer } from "./disk-write-pacer";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { crc32 } from "node:zlib";
import type { IncomingMessage } from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";
import { runtimePerformance } from "./runtime-performance";
import { ProxyReadbackLimiter } from "./proxy-readback-limiter";
import { markFileSparse } from "./sparse-file";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 18_000;
const DEFAULT_MIN_SEGMENT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const DEFAULT_CHUNKS_PER_CONNECTION = 8;
const DEFAULT_PROXY_ATTEMPTS = 3;
const MIN_ATTEMPTS_WITH_SPARE_PROXIES = 16;
const PROXY_QUARANTINE_STEPS_MS = [30_000, 60_000, 180_000, 600_000];
const GLOBAL_429_RECOVERY_SUCCESSES = 5;
const GLOBAL_429_RECOVERY_QUIET_MS = 5_000;
const ORIGIN_503_RECOVERY_QUIET_MS = 15_000;
const ORIGIN_AFFINITY_BONUS = 2 * 1024 * 1024;
const UNKNOWN_PROXY_PRIOR_BPS = 2 * 1024 * 1024;
const SLOW_PROXY_SAMPLE_MIN_BYTES = 4 * 1024 * 1024;
const SLOW_PROXY_BPS_THRESHOLD = 1 * 1024 * 1024;
const SLOW_PROXY_FAST_POOL_BPS = 4 * 1024 * 1024;
const SLOW_PROXY_FAST_POOL_MIN_COUNT = 4;
const SLOW_PROXY_COOLDOWN_MS = 45_000;
const DEFAULT_SLOW_SEGMENT_GRACE_MS = 5_000;
const DEFAULT_SLOW_SEGMENT_MIN_BPS = 512 * 1024;
const DEFAULT_SLOW_SEGMENT_MIN_REMAINING_BYTES = 1024 * 1024;
const DEFAULT_SLOW_SEGMENT_MAX_ABORTS = 2;
const SLOW_SEGMENT_CHECK_INTERVAL_MS = 1_000;
const DEFAULT_TAIL_SPLIT_AFTER_MS = 2_500;
const DEFAULT_TAIL_SPLIT_MIN_REMAINING_BYTES = 8 * 1024 * 1024;
const DEFAULT_TAIL_SPLIT_MIN_SLICE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TAIL_SPLIT_HEADROOM_BYTES = 2 * 1024 * 1024;
const DEFAULT_TAIL_SPLIT_ALIGN_BYTES = 1024 * 1024;
const DEFAULT_TAIL_SPLIT_MIN_ETA_MS = 3_500;
const MAX_SPLITS_PER_SEGMENT = 2;
const DEFAULT_ORIGIN_NO_PROGRESS_BUDGET_MS = 30_000;
const FAST_POOL_EXPLORE_INTERVAL = 32;

function parseRetryAfterHeaderMs(value: string | string[] | undefined, now = Date.now()): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const text = String(raw || "").trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isFinite(ms) ? Math.min(86_400_000, Math.max(0, Math.floor(ms))) : 0;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? Math.min(86_400_000, Math.max(0, parsed - now)) : 0;
}

function proxyAttemptBudget(configured: number, availableProxies: number): number {
  return Math.max(1, Math.min(availableProxies, Math.max(configured, MIN_ATTEMPTS_WITH_SPARE_PROXIES)));
}

const DEFAULT_ORIGIN_THROTTLE_RETRY_BUDGET_MS = 90_000;
const ORIGIN_THROTTLE_MAX_DELAY_MS = 15_000;

function waitWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const CERTIFICATE_ERROR_CODE = /^(?:CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT)/;

function isOriginCertificateError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code || "") : "";
  return CERTIFICATE_ERROR_CODE.test(code);
}
const DEFAULT_CONNECTION_LIMIT = 32;
const MAX_CONNECTION_LIMIT = 200;
const SINGLE_PROXY_LANES_PER_CONNECTION = 2;
const SINGLE_PROXY_LANE_RETRY_STEPS_MS = [1_000, 2_000, 5_000, 15_000];
const SINGLE_PROXY_PEER_MIN_ACTIVE_MS = 1_000;
const SINGLE_PROXY_PEER_MIN_COUNT = 3;
const SINGLE_PROXY_SLOW_PEER_SHARE = 0.25;
const SINGLE_PROXY_RECENT_RATES = 8;
const SINGLE_PROXY_MIN_SEGMENT_BYTES = 24 * 1024 * 1024;
const SINGLE_PROXY_SPLIT_MIN_REMAINING_BYTES = 24 * 1024 * 1024;
const SINGLE_PROXY_SPLIT_MIN_SLICE_BYTES = 12 * 1024 * 1024;
const SINGLE_PROXY_KEEP_MIN_BYTES = 1024 * 1024;
const CONNECT_GATE_BURST = 40;
const CONNECT_GATE_PER_SECOND = 4;
const CONNECT_GATE_MIN_PER_SECOND = 2;
const CONNECT_GATE_PAUSE_BASE_MS = 2_000;
const CONNECT_GATE_PAUSE_MAX_MS = 10_000;
const CONNECT_GATE_WINDOW_MS = 60_000;
const CONNECT_GATE_TOKENS_AFTER_PAUSE = 6;
const CONNECT_REFUSED_BUDGET_MS = 90_000;
const ROUNDED_TOTAL_OPEN_TAIL_BYTES = 16 * 1024;
const ROUNDED_TOTAL_TAIL_ATTEMPTS = 3;
const PROXY_PROBE_END = 1;
const PLACEHOLDER_TOTAL_EXTRA_PROBES = 4;
const EXACT_REPRESENTATION_ROUNDING_TOLERANCE_BYTES = 8_192;
const PLACEHOLDER_PROBE_DELAYS_MS = [400, 800, 1_500, 1_500];
const PLACEHOLDER_SEGMENT_RETRY_DELAYS_MS = [200, 400, 800, 1_500, 2_000, 2_500, 2_500];
const MEBIBYTE = 1024 * 1024;

function isPlaceholderFor(announcedTotal: number, otherTotal: number): boolean {
  if (announcedTotal <= 0 || otherTotal <= 0 || otherTotal === announcedTotal) return false;
  return announcedTotal % MEBIBYTE !== 0
    || Math.abs(otherTotal - announcedTotal) <= EXACT_REPRESENTATION_ROUNDING_TOLERANCE_BYTES;
}

function looksLikeRoundedTotal(total: number): boolean {
  if (total < MEBIBYTE || total % MEBIBYTE === 0) return false;
  const hundredths = Math.round((total / MEBIBYTE) * 100);
  return Math.abs(Math.floor((hundredths * MEBIBYTE) / 100) - total) <= 1;
}

const MAX_REDIRECTS = 5;
const MAX_SEGMENTS = 4_096;
const MAX_PROXY_FILE_BYTES = 8 * 1024 * 1024;
const SEGMENT_READBACK_BUFFER_BYTES = 1024 * 1024;
const SEGMENT_WRITE_BUFFER_BYTES = 4 * 1024 * 1024;
const SEGMENT_WRITE_MIN_PARTIAL_FLUSH_BYTES = 2 * 1024 * 1024;
const MAX_POOLED_WRITE_BUFFERS = 64;
const SEGMENT_WRITE_FLUSH_INTERVAL_MS = 2_000;
const SEGMENT_WRITE_STALE_FLUSH_INTERVAL_MS = 10_000;
const TRAFFIC_BATCH_BYTES = 2 * 1024 * 1024;
const TRAFFIC_BATCH_INTERVAL_MS = 500;
const LIMITED_TRAFFIC_BATCH_INTERVAL_MS = 100;
const THROTTLED_TRANSFER_SHARE = 0.25;
const THROTTLED_DROP_MIN_WAIT_MS = 5_000;
const SHORT_ERROR_DRAIN_MAX_BYTES = 16 * 1024;
const SHORT_ERROR_DRAIN_TIMEOUT_MS = 1_000;
const MAX_TLS_SESSION_CACHE_ENTRIES = 64;
const IDLE_TIMEOUT_REFRESH_THRESHOLD_MS = 100;
const SUSPICIOUS_ZERO_RUN_BYTES = 1024;
const MAX_ZERO_RUN_VERIFICATIONS_PER_SEGMENT = 4;
const ZERO_RUN_SENTINEL = Buffer.alloc(SUSPICIOUS_ZERO_RUN_BYTES);
const ZERO_RUN_JOIN_GAP_BYTES = 64 * 1024;

function joinNearbyRanges(ranges: readonly Segment[], maxGapBytes: number): Array<{ joined: Segment; parts: Segment[] }> {
  const groups: Array<{ joined: Segment; parts: Segment[] }> = [];
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const last = groups.at(-1);
    if (last && range.start - last.joined.end - 1 <= maxGapBytes) {
      last.joined.end = Math.max(last.joined.end, range.end);
      last.parts.push(range);
    } else {
      groups.push({ joined: { ...range }, parts: [range] });
    }
  }
  return groups;
}
const DISK_ERROR_CODES = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EIO", "ENODEV"]);

export interface ProxyEndpoint {
  id: number;
  url: string;
  authorization: string;
  username: string;
  password: string;
  hostname: string;
  port: number;
}

interface CachedProxyFile {
  mtimeMs: number;
  size: number;
  proxies: ProxyEndpoint[];
}

interface ParsedRange {
  start: number;
  end: number;
  total: number;
}

interface RangeResponse {
  response: IncomingMessage;
  dispose: () => void;
  suspendIdleTimeout: () => (elapsedMs?: number) => void;
}

interface Segment {
  index: number;
  start: number;
  end: number;
}

interface SegmentDownloadOutcome {
  bytes: number;
  suspiciousZeroRanges: Segment[];
}

export interface ProxySegmentValidationRetry {
  reason: "readback_mismatch" | "zero_run_mismatch";
  rangeStart: number;
  rangeEnd: number;
  segmentStart: number;
  segmentEnd: number;
}

export interface ProxySegmentedDownloadOptions {
  directUrl: string;
  targetPath: string;
  proxyListPath: string;
  connections: number;
  totalConnectionLimit?: number;
  downloadId?: string;
  reservedProxyIndex?: number;
  singleProxy?: boolean;
  signal: AbortSignal;
  skipTlsVerify?: boolean;
  minSegmentBytes?: number;
  announcedTotalBytes?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  proxyAttempts?: number;
  originRetryBaseMs?: number;
  originRetryBudgetMs?: number;
  originNoProgressBudgetMs?: number;
  waitWhilePaused?: () => Promise<void>;
  throttle?: (bytes: number) => Promise<void>;
  isSpeedLimited?: () => boolean;
  getLimitedBatchBytes?: (connections: number) => number;
  onTrafficBytes?: (bytes: number) => void;
  onProgress?: (deltaBytes: number, downloadedBytes: number, totalBytes: number) => void;
  onValidationRetry?: (event: ProxySegmentValidationRetry) => void;
  onRepresentationRetry?: (sizes?: ProxyRepresentationSizes) => void;
  onDiskActivity?: (active: boolean) => void;
  onDiskPacing?: (active: boolean) => void;
  onWaitingOnOriginBackoff?: (waiting: boolean) => void;
  verifyDiskReadback?: boolean;
  slowSegmentGraceMs?: number;
  slowSegmentMinBps?: number;
  slowSegmentMinRemainingBytes?: number;
  tailSplitAfterMs?: number;
  tailSplitMinRemainingBytes?: number;
  tailSplitMinSliceBytes?: number;
  tailSplitHeadroomBytes?: number;
  tailSplitAlignBytes?: number;
  tailSplitMinEtaMs?: number;
}

type DiskOperation = <T>(operation: () => Promise<T>) => Promise<T>;

export interface ProxyRepresentationSizes {
  expectedTotal: number;
  receivedTotal: number;
}

export interface ProxyTransferStats {
  busyAnswers: number;
  representationAnswers: number;
  zeroRunChecks: number;
  zeroRunsConfirmed: number;
  slowSegmentAborts?: number;
  tailSplits?: number;
}

export type ProxySegmentedDownloadResult =
  | { status: "completed"; totalBytes: number; connections: number; stats?: ProxyTransferStats }
  | { status: "fallback"; reason: ProxyFallbackReason; httpStatus?: number; retryAfterMs?: number; linkError?: string; errorCode?: string; representation?: ProxyRepresentationSizes };

export type ProxyFallbackReason =
  | "proxy_file_unavailable"
  | "no_valid_proxies"
  | "range_unsupported"
  | "file_too_small"
  | "not_enough_proxies"
  | "proxy_unavailable"
  | "origin_http_error"
  | "segment_failed";

const proxyFileCache = new Map<string, CachedProxyFile>();

export function normalizeProxyConnectionLimit(value: number, fallback = DEFAULT_CONNECTION_LIMIT): number {
  const candidate = Number.isFinite(value) && value !== 0 ? value : fallback;
  return Math.max(2, Math.min(MAX_CONNECTION_LIMIT, Math.floor(candidate)));
}

const proxyEndpointKeys = new WeakMap<ProxyEndpoint, string>();

function proxyEndpointKey(proxy: ProxyEndpoint): string {
  let key = proxyEndpointKeys.get(proxy);
  if (key === undefined) {
    key = `${proxy.url}\0${proxy.authorization}`;
    proxyEndpointKeys.set(proxy, key);
  }
  return key;
}

const singleProxyLanes = new WeakMap<ProxyEndpoint, ProxyEndpoint[]>();
const singleProxyLaneEndpoints = new WeakSet<ProxyEndpoint>();

function getSingleProxyLanes(proxy: ProxyEndpoint, count: number): ProxyEndpoint[] {
  const lanes = singleProxyLanes.get(proxy) ?? [];
  singleProxyLanes.set(proxy, lanes);
  while (lanes.length < count) {
    const lane = { ...proxy };
    proxyEndpointKeys.set(lane, `${proxyEndpointKey(proxy)}\0lane-${lanes.length}`);
    singleProxyLaneEndpoints.add(lane);
    lanes.push(lane);
  }
  return lanes.slice(0, count);
}

class OriginHttpError extends Error {
  public constructor(public readonly statusCode: number, public readonly retryAfterMs = 0, public readonly linkError = "") {
    super(`origin_http_${statusCode}`);
  }
}

function isRefusedConnection(error: unknown): boolean {
  return error instanceof Error && error.message.includes("before secure TLS connection was established");
}

interface ConnectGate {
  tokens: number;
  refilledAt: number;
  perSecond: number;
  pausedUntil: number;
  refusals: number;
  trialActive: boolean;
  steadySince: number;
}

class RepresentationChangedError extends Error {
  public constructor(public readonly expectedTotal: number, public readonly receivedTotal: number) {
    super("proxy_representation_changed");
  }
}

class SegmentValidationError extends Error {
  public constructor(
    public readonly reason: ProxySegmentValidationRetry["reason"],
    public readonly rangeStart: number,
    public readonly rangeEnd: number,
    public readonly segment: Segment
  ) {
    super(`proxy_segment_${reason}`);
  }
}

function proxyFailureCode(error: unknown): string {
  if (error instanceof OriginHttpError) return `http_${error.statusCode}`;
  if (error instanceof SegmentValidationError) return error.reason;
  const message = error instanceof Error ? error.message : "";
  const knownMessages = new Set([
    "proxy_connect_timeout", "proxy_idle_timeout", "proxy_slow_segment_stall", "proxy_redirect_limit", "proxy_redirect_invalid",
    "proxy_probe_overflow", "proxy_range_mismatch", "proxy_representation_changed", "proxy_segment_overflow", "proxy_segment_underflow",
    "proxy_verification_range_mismatch", "proxy_verification_range_overflow", "proxy_verification_range_underflow",
    "proxy_zero_run_verification_unavailable", "proxy_segment_failed"
  ]);
  if (knownMessages.has(message)) return message;
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EPIPE|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/.test(code)
    ? code
    : "proxy_transport_error";
}

interface ProxyLeaseOutcome {
  succeeded: boolean;
  transferredBytes?: number;
  durationMs?: number;
  throttled?: boolean;
  reason?: string;
}

interface ProxyLease {
  proxy: ProxyEndpoint;
  releaseSlot: () => void;
  release: (outcome: ProxyLeaseOutcome) => void;
}

interface ProxyLeaseWaiter {
  poolKey: string;
  groupId: string;
  proxies: ProxyEndpoint[];
  excluded: ReadonlySet<string>;
  preferFastOnly: boolean;
  signal: AbortSignal;
  resolve: (lease: ProxyLease | null) => void;
  reject: (error: Error) => void;
}

interface ProxyPerformance {
  ewmaBytesPerSecond: number;
  failures: number;
  consecutiveFailures: number;
  samples: number;
}

function overloadKey(target: URL, singleProxy?: Pick<ProxyEndpoint, "hostname" | "port"> | null): string {
  return singleProxy ? `${target.origin}\0${singleProxy.hostname.toLowerCase()}:${singleProxy.port}` : target.origin;
}

function overloadOrigin(key: string): string {
  const nul = key.indexOf("\0");
  if (nul >= 0) key = key.slice(0, nul);
  const schemeEnd = key.indexOf("://");
  if (schemeEnd > 0) {
    const slashAfterHost = key.indexOf("/", schemeEnd + 3);
    if (slashAfterHost < 0) return key;
    return key.slice(0, slashAfterHost);
  }
  try {
    return new URL(key).origin;
  } catch {
    return key;
  }
}

export class SharedProxyCoordinator {
  private configuredConnectionLimit = DEFAULT_CONNECTION_LIMIT;
  private adaptiveConnectionLimit = DEFAULT_CONNECTION_LIMIT;
  private activeConnections = 0;
  private readonly activeProxies = new Set<string>();
  private readonly activeConnectionsByGroup = new Map<string, number>();
  private readonly lastGrantedSeqByGroup = new Map<string, number>();
  private grantSeq = 0;
  private readonly registeredGroups = new Map<string, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly cursors = new Map<string, number>();
  private readonly performance = new Map<string, ProxyPerformance>();
  private readonly waiters: ProxyLeaseWaiter[] = [];
  private acquisitionCount = 0;
  private lastThrottleAt = 0;
  private successfulTransfersSinceThrottle = 0;
  private cooldownTimer: NodeJS.Timeout | null = null;
  private cooldownWakeAt: number | null = null;
  private readonly groupOrigins = new Map<string, string>();
  private readonly originGroupCounts = new Map<string, number>();
  private readonly lastOriginByProxy = new Map<string, string>();
  private readonly originThrottle = new Map<string, { limit: number; lastThrottleAt: number; successes: number }>();
  private readonly connectGates = new Map<string, ConnectGate>();
  private readonly failureReasons = new Map<string, number>();
  private readonly originResponses = new Map<string, number>();
  private leaseSuccesses = 0;
  private leaseFailures = 0;
  private fastPeersCacheAt = 0;
  private fastPeersCacheMinCount = 0;
  private fastPeersCacheMinBps = 0;
  private fastPeersCacheValue = false;

  public snapshot() {
    return {
      configuredConnections: this.configuredConnectionLimit,
      effectiveConnections: this.adaptiveConnectionLimit,
      activeConnections: this.activeConnections,
      waitingConnections: this.waiters.length,
      downloadGroups: this.registeredGroups.size,
      cooldownWakeAt: this.cooldownWakeAt,
      throttledAt: Math.max(this.lastThrottleAt, ...Array.from(this.originThrottle.values(), state => state.lastThrottleAt)) || null,
      originLimits: Array.from(this.originThrottle, ([origin, state]) => ({ origin: overloadOrigin(origin), limit: state.limit, active: this.activeForOrigin(origin), throttledAt: state.lastThrottleAt })),
      coolingProxies: this.countCoolingProxies(),
      measuredProxies: this.performance.size,
      leaseSuccesses: this.leaseSuccesses,
      leaseFailures: this.leaseFailures,
      failureReasons: Object.fromEntries(this.failureReasons),
      originResponses: Object.fromEntries(this.originResponses)
    };
  }

  public resetStats(): void {
    this.leaseSuccesses = 0;
    this.leaseFailures = 0;
    this.failureReasons.clear();
    this.originResponses.clear();
  }

  private countCoolingProxies(): number {
    const now = Date.now();
    let cooling = 0;
    for (const until of this.cooldownUntil.values()) if (until > now) cooling += 1;
    return cooling;
  }

  public isOriginThrottled(origin: string): boolean {
    const state = this.originThrottle.get(origin);
    return Boolean(state && state.limit < this.configuredConnectionLimit);
  }

  public hasFastHealthyPeers(minCount = SLOW_PROXY_FAST_POOL_MIN_COUNT, minBps = SLOW_PROXY_FAST_POOL_BPS): boolean {
    const now = Date.now();
    if (
      now - this.fastPeersCacheAt < 500
      && this.fastPeersCacheMinCount === minCount
      && this.fastPeersCacheMinBps === minBps
    ) {
      return this.fastPeersCacheValue;
    }
    let fast = 0;
    let found = false;
    for (const [key, metric] of this.performance) {
      if (metric.consecutiveFailures === 0 && metric.ewmaBytesPerSecond >= minBps && (this.cooldownUntil.get(key) || 0) <= now) {
        fast += 1;
        if (fast >= minCount) {
          found = true;
          break;
        }
      }
    }
    this.fastPeersCacheAt = now;
    this.fastPeersCacheMinCount = minCount;
    this.fastPeersCacheMinBps = minBps;
    this.fastPeersCacheValue = found;
    return found;
  }

  public setConnectionLimit(limit: number): void {
    const normalized = normalizeProxyConnectionLimit(limit);
    if (normalized !== this.configuredConnectionLimit) {
      this.configuredConnectionLimit = normalized;
      this.adaptiveConnectionLimit = normalized;
      this.lastThrottleAt = 0;
      this.successfulTransfersSinceThrottle = 0;
      this.originThrottle.clear();
    } else {
      this.adaptiveConnectionLimit = Math.min(this.adaptiveConnectionLimit, normalized);
    }
    this.drain();
  }

  public registerGroup(groupId: string, origin?: string): () => void {
    const now = Date.now();
    for (const [key, state] of this.originThrottle) {
      if (now - state.lastThrottleAt > 900_000 && !(this.originGroupCounts.get(key) || 0)) this.originThrottle.delete(key);
    }
    const existingCount = this.registeredGroups.get(groupId) || 0;
    if (origin) {
      const previousOrigin = this.groupOrigins.get(groupId);
      if (previousOrigin !== origin) {
        if (previousOrigin) {
          const prevCount = Math.max(0, (this.originGroupCounts.get(previousOrigin) || 1) - 1);
          if (prevCount > 0) this.originGroupCounts.set(previousOrigin, prevCount);
          else this.originGroupCounts.delete(previousOrigin);
        }
        this.groupOrigins.set(groupId, origin);
        this.originGroupCounts.set(origin, (this.originGroupCounts.get(origin) || 0) + 1);
      }
    }
    this.registeredGroups.set(groupId, existingCount + 1);
    this.drain();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = Math.max(0, (this.registeredGroups.get(groupId) || 1) - 1);
      if (remaining > 0) {
        this.registeredGroups.set(groupId, remaining);
      } else {
        this.registeredGroups.delete(groupId);
        const ownedOrigin = this.groupOrigins.get(groupId);
        if (ownedOrigin) {
          this.groupOrigins.delete(groupId);
          const nextOriginCount = Math.max(0, (this.originGroupCounts.get(ownedOrigin) || 1) - 1);
          if (nextOriginCount > 0) this.originGroupCounts.set(ownedOrigin, nextOriginCount);
          else this.originGroupCounts.delete(ownedOrigin);
        }
        this.lastGrantedSeqByGroup.delete(groupId);
      }
      this.drain();
    };
  }

  public reportOriginStatus(statusCode: number, origin?: string, requestStartedAt?: number): void {
    if (statusCode !== 429 && statusCode !== 503) return;
    const now = Date.now();
    if (statusCode === 503 && origin) {
      const state = this.originThrottle.get(origin);
      const stale = Boolean(state && requestStartedAt !== undefined && requestStartedAt < state.lastThrottleAt);
      this.countOriginResponse(stale ? "503_before_last_cut" : "503");
      if (stale || (state && now - state.lastThrottleAt < 1_500)) return;
      const originGroups = this.originGroupCounts.get(origin) || 0;
      const share = Math.max(2, Math.ceil(this.adaptiveConnectionLimit * Math.max(1, originGroups) / Math.max(1, this.registeredGroups.size)));
      this.originThrottle.set(origin, { limit: Math.max(2, Math.min(state?.limit ?? share, share) - 2), lastThrottleAt: now, successes: 0 });
      this.drain();
      return;
    }
    this.countOriginResponse(String(statusCode));
    if (now - this.lastThrottleAt < 1_500) return;
    this.lastThrottleAt = now;
    this.successfulTransfersSinceThrottle = 0;
    this.adaptiveConnectionLimit = Math.max(2, this.adaptiveConnectionLimit - 2);
    this.drain();
  }

  private countOriginResponse(key: string): void {
    this.originResponses.set(key, (this.originResponses.get(key) || 0) + 1);
  }

  private connectGate(origin: string, now = Date.now()): ConnectGate {
    let gate = this.connectGates.get(origin);
    if (!gate) {
      gate = { tokens: CONNECT_GATE_BURST, refilledAt: now, perSecond: CONNECT_GATE_PER_SECOND, pausedUntil: 0, refusals: 0, trialActive: false, steadySince: now };
      this.connectGates.set(origin, gate);
      return gate;
    }
    if (gate.refusals === 0 && gate.perSecond < CONNECT_GATE_PER_SECOND && now - gate.steadySince >= CONNECT_GATE_WINDOW_MS) {
      gate.perSecond = Math.min(CONNECT_GATE_PER_SECOND, gate.perSecond + 0.5);
      gate.steadySince = now;
    }
    gate.tokens = Math.min(CONNECT_GATE_BURST, gate.tokens + (Math.max(0, now - gate.refilledAt) * gate.perSecond) / 1_000);
    gate.refilledAt = now;
    return gate;
  }

  private connectGateOpensAt(origin: string, now: number): number {
    const gate = this.connectGate(origin, now);
    if (gate.pausedUntil > now) return gate.pausedUntil;
    if (gate.refusals > 0) return gate.trialActive ? Number.POSITIVE_INFINITY : now;
    return gate.tokens >= 1 ? now : now + Math.ceil(((1 - gate.tokens) * 1_000) / gate.perSecond);
  }

  public isConnectPaused(origin: string): boolean {
    return (this.connectGates.get(origin)?.refusals || 0) > 0;
  }

  public reportConnected(origin: string): void {
    const gate = this.connectGates.get(origin);
    if (!gate || gate.refusals === 0) return;
    gate.refusals = 0;
    gate.trialActive = false;
    gate.pausedUntil = 0;
    gate.steadySince = Date.now();
    this.drain();
  }

  public reportConnectionRefused(origin: string): void {
    const now = Date.now();
    const gate = this.connectGate(origin, now);
    this.countOriginResponse("connection_refused");
    if (gate.pausedUntil > now) return;
    if (gate.refusals === 0 && now - gate.steadySince >= CONNECT_GATE_WINDOW_MS) {
      gate.perSecond = Math.max(CONNECT_GATE_MIN_PER_SECOND, gate.perSecond * 0.8);
    }
    gate.refusals += 1;
    gate.trialActive = false;
    gate.pausedUntil = now + Math.min(CONNECT_GATE_PAUSE_MAX_MS, CONNECT_GATE_PAUSE_BASE_MS * 2 ** Math.min(gate.refusals - 1, 4));
    gate.tokens = Math.min(gate.tokens, CONNECT_GATE_TOKENS_AFTER_PAUSE);
    this.drain();
  }

  public groupShare(): number {
    return Math.max(1, Math.ceil(this.configuredConnectionLimit / Math.max(1, this.registeredGroups.size)));
  }

  private delayLane(key: string): void {
    const consecutiveFailures = (this.performance.get(key)?.consecutiveFailures || 0) + 1;
    const delayMs = SINGLE_PROXY_LANE_RETRY_STEPS_MS[Math.min(consecutiveFailures, SINGLE_PROXY_LANE_RETRY_STEPS_MS.length) - 1];
    this.cooldownUntil.set(key, Date.now() + delayMs);
    this.performance.set(key, { ewmaBytesPerSecond: 0, failures: 0, consecutiveFailures, samples: 0 });
  }

  public reportContentMismatch(proxy: ProxyEndpoint): void {
    const key = proxyEndpointKey(proxy);
    if (singleProxyLaneEndpoints.has(proxy)) {
      this.delayLane(key);
      this.drain();
      return;
    }
    const previous = this.performance.get(key);
    const consecutiveFailures = (previous?.consecutiveFailures || 0) + 1;
    const quarantineMs = PROXY_QUARANTINE_STEPS_MS[Math.min(consecutiveFailures, PROXY_QUARANTINE_STEPS_MS.length) - 1];
    this.cooldownUntil.set(key, Date.now() + quarantineMs);
    this.performance.set(key, {
      ewmaBytesPerSecond: (previous?.ewmaBytesPerSecond || 0) * 0.5,
      failures: (previous?.failures || 0) + 1,
      consecutiveFailures,
      samples: previous?.samples || 0
    });
    this.drain();
  }

  public acquire(
    poolKey: string,
    groupId: string,
    proxies: ProxyEndpoint[],
    excluded: ReadonlySet<string>,
    signal: AbortSignal,
    preferFastOnly = false
  ): Promise<ProxyLease | null> {
    if (signal.aborted) {
      return Promise.reject(abortError());
    }
    if (!proxies.some((proxy) => !excluded.has(proxyEndpointKey(proxy)))) {
      return Promise.resolve(null);
    }
    return new Promise<ProxyLease | null>((resolve, reject) => {
      const waiter: ProxyLeaseWaiter = { poolKey, groupId, proxies, excluded, preferFastOnly, signal, resolve, reject };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
          reject(abortError());
          this.drain();
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const resolveWithoutListener = waiter.resolve;
      const rejectWithoutListener = waiter.reject;
      waiter.resolve = (lease) => {
        signal.removeEventListener("abort", onAbort);
        resolveWithoutListener(lease);
      };
      waiter.reject = (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectWithoutListener(error);
      };
      this.waiters.push(waiter);
      this.drain();
    });
  }

  private selectProxy(waiter: ProxyLeaseWaiter, borrowIdleCapacity = false): ProxyEndpoint | null {
    if (this.activeConnections >= this.adaptiveConnectionLimit) {
      return null;
    }
    const origin = this.groupOrigins.get(waiter.groupId);
    const originState = origin ? this.originThrottle.get(origin) : undefined;
    if (origin && originState && this.activeForOrigin(origin) >= originState.limit) return null;
    const usesLanes = singleProxyLaneEndpoints.has(waiter.proxies[0]);
    if (usesLanes && origin && this.connectGateOpensAt(origin, Date.now()) > Date.now()) return null;
    const groupCount = Math.max(1, this.registeredGroups.size);
    const originGroupCount = originState && origin ? (this.originGroupCounts.get(origin) || 0) : 0;
    const originShare = originState ? Math.ceil(originState.limit / Math.max(1, originGroupCount)) : this.adaptiveConnectionLimit;
    const groupLimit = Math.max(1, Math.min(Math.ceil(this.adaptiveConnectionLimit / groupCount), originShare));
    if (!borrowIdleCapacity && (this.activeConnectionsByGroup.get(waiter.groupId) || 0) >= groupLimit) {
      return null;
    }
    const now = Date.now();
    const targetOrigin = origin ? overloadOrigin(origin) : "";
    const start = (this.cursors.get(waiter.poolKey) || 0) % waiter.proxies.length;
    const selectLane = (allowCooldown: boolean): ProxyEndpoint | null => {
      let unusedIndex = -1;
      let otherOriginIndex = -1;
      for (let offset = 0; offset < waiter.proxies.length; offset += 1) {
        const index = (start + offset) % waiter.proxies.length;
        const key = proxyEndpointKey(waiter.proxies[index]);
        if (waiter.excluded.has(key)
          || this.activeProxies.has(key)
          || (!allowCooldown && (this.cooldownUntil.get(key) || 0) > now)) {
          continue;
        }
        const lastOrigin = this.lastOriginByProxy.get(key);
        if (lastOrigin && lastOrigin === targetOrigin) return waiter.proxies[index];
        if (!lastOrigin) {
          if (unusedIndex < 0) unusedIndex = index;
        } else if (otherOriginIndex < 0) {
          otherOriginIndex = index;
        }
      }
      const selectedIndex = unusedIndex >= 0 ? unusedIndex : otherOriginIndex;
      if (selectedIndex < 0) return null;
      this.cursors.set(waiter.poolKey, (selectedIndex + 1) % waiter.proxies.length);
      return waiter.proxies[selectedIndex];
    };
    const selectRated = (allowCooldown: boolean): ProxyEndpoint | null => {
      let candidateCount = 0;
      let unknownCount = 0;
      let fastHealthyCount = 0;
      let firstUnknownIndex = -1;
      let bestIndex = -1;
      let bestScore = Number.NEGATIVE_INFINITY;
      for (let offset = 0; offset < waiter.proxies.length; offset += 1) {
        const index = (start + offset) % waiter.proxies.length;
        const key = proxyEndpointKey(waiter.proxies[index]);
        if (waiter.excluded.has(key)
          || this.activeProxies.has(key)
          || (!allowCooldown && (this.cooldownUntil.get(key) || 0) > now)) {
          continue;
        }
        candidateCount += 1;
        const metric = this.performance.get(key);
        if (!metric) {
          unknownCount += 1;
          if (firstUnknownIndex < 0) firstUnknownIndex = index;
        } else if (metric.consecutiveFailures === 0 && metric.ewmaBytesPerSecond >= SLOW_PROXY_FAST_POOL_BPS) {
          fastHealthyCount += 1;
        }
        const affinityBonus = targetOrigin
          && this.lastOriginByProxy.get(key) === targetOrigin
          && (!metric || metric.consecutiveFailures === 0)
          ? ORIGIN_AFFINITY_BONUS
          : 0;
        const score = (metric
          ? (metric.ewmaBytesPerSecond / (1 + metric.failures)) - (metric.failures * 1024 * 1024)
          : UNKNOWN_PROXY_PRIOR_BPS) + affinityBonus;
        if (score > bestScore) {
          bestIndex = index;
          bestScore = score;
        }
      }
      if (candidateCount === 0) return null;
      this.acquisitionCount += 1;
      const warmFastPoolTarget = Math.max(8, Math.ceil(this.configuredConnectionLimit * 1.5));
      const exploreInterval = fastHealthyCount >= warmFastPoolTarget ? FAST_POOL_EXPLORE_INTERVAL : 8;
      const exploreUnknown = unknownCount > 0
        && (unknownCount === candidateCount || (!waiter.preferFastOnly && this.acquisitionCount % exploreInterval === 0));
      const selectedIndex = exploreUnknown ? firstUnknownIndex : bestIndex;
      this.cursors.set(waiter.poolKey, (selectedIndex + 1) % waiter.proxies.length);
      return waiter.proxies[selectedIndex];
    };
    const select = usesLanes ? selectLane : selectRated;
    const available = select(false);
    if (available) return available;
    const poolHasActiveProxy = waiter.proxies.some((proxy) => this.activeProxies.has(proxyEndpointKey(proxy)));
    return poolHasActiveProxy ? null : select(true);
  }

  private createLease(proxy: ProxyEndpoint, groupId: string): ProxyLease {
    const key = proxyEndpointKey(proxy);
    this.activeConnections += 1;
    this.activeProxies.add(key);
    this.activeConnectionsByGroup.set(groupId, (this.activeConnectionsByGroup.get(groupId) || 0) + 1);
    this.grantSeq += 1;
    this.lastGrantedSeqByGroup.set(groupId, this.grantSeq);
    const laneOrigin = singleProxyLaneEndpoints.has(proxy) ? this.groupOrigins.get(groupId) : undefined;
    const laneGate = laneOrigin ? this.connectGate(laneOrigin) : undefined;
    let isTrial = false;
    if (laneGate) {
      laneGate.tokens = Math.max(0, laneGate.tokens - 1);
      if (laneGate.refusals > 0) isTrial = laneGate.trialActive = true;
    }
    let slotReleased = false;
    const releaseCapacity = (): void => {
      if (slotReleased) return;
      slotReleased = true;
      this.activeConnections = Math.max(0, this.activeConnections - 1);
      this.activeProxies.delete(key);
      const groupConnections = Math.max(0, (this.activeConnectionsByGroup.get(groupId) || 1) - 1);
      if (groupConnections > 0) {
        this.activeConnectionsByGroup.set(groupId, groupConnections);
      } else {
        this.activeConnectionsByGroup.delete(groupId);
      }
    };
    let released = false;
    return {
      proxy,
      releaseSlot: () => {
        releaseCapacity();
        this.drain();
      },
      release: (outcome) => {
        if (released) return;
        released = true;
        if (isTrial && laneGate) laneGate.trialActive = false;
        releaseCapacity();
        if (outcome.succeeded) {
          this.leaseSuccesses += 1;
          this.cooldownUntil.delete(key);
          const groupOrigin = this.groupOrigins.get(groupId);
          if (groupOrigin) {
            this.lastOriginByProxy.set(key, overloadOrigin(groupOrigin));
          }
          const previous = this.performance.get(key);
          if (singleProxyLaneEndpoints.has(proxy)) {
            this.performance.delete(key);
            if ((outcome.transferredBytes || 0) > 0) this.restoreAdaptiveCapacity(groupOrigin);
          } else if ((outcome.transferredBytes || 0) > 0 && (outcome.durationMs || 0) > 0) {
            if (outcome.throttled) {
              if (previous) {
                this.performance.set(key, {
                  ...previous,
                  failures: Math.max(0, previous.failures - 1),
                  consecutiveFailures: 0
                });
              }
            } else {
              this.rateTransfer(key, previous, outcome.transferredBytes || 0, outcome.durationMs || 1);
            }
            this.restoreAdaptiveCapacity(groupOrigin);
          } else if (previous && previous.consecutiveFailures > 0) {
            this.performance.set(key, {
              ...previous,
              consecutiveFailures: 0
            });
          }
        } else {
          this.leaseFailures += 1;
          const reason = String(outcome.reason || "unknown").slice(0, 60);
          if (this.failureReasons.has(reason) || this.failureReasons.size < 40) this.failureReasons.set(reason, (this.failureReasons.get(reason) || 0) + 1);
          if (singleProxyLaneEndpoints.has(proxy)) {
            if (reason !== "proxy_slow_segment_stall") this.delayLane(key);
          } else {
            const previous = this.performance.get(key);
            const consecutiveFailures = (previous?.consecutiveFailures || 0) + 1;
            const quarantineMs = PROXY_QUARANTINE_STEPS_MS[Math.min(consecutiveFailures, PROXY_QUARANTINE_STEPS_MS.length) - 1];
            this.cooldownUntil.set(key, Date.now() + quarantineMs);
            this.performance.set(key, {
              ewmaBytesPerSecond: (previous?.ewmaBytesPerSecond || 0) * 0.5,
              failures: (previous?.failures || 0) + 1,
              consecutiveFailures,
              samples: previous?.samples || 0
            });
          }
        }
        this.drain();
      }
    };
  }

  private rateTransfer(key: string, previous: ProxyPerformance | undefined, transferredBytes: number, durationMs: number): void {
    const sample = (transferredBytes * 1_000) / Math.max(1, durationMs);
    this.performance.set(key, {
      ewmaBytesPerSecond: previous && previous.samples > 0
        ? (previous.ewmaBytesPerSecond * 0.7) + (sample * 0.3)
        : sample,
      failures: Math.max(0, (previous?.failures || 0) - 1),
      consecutiveFailures: 0,
      samples: (previous?.samples || 0) + 1
    });
    if (transferredBytes < SLOW_PROXY_SAMPLE_MIN_BYTES || sample >= SLOW_PROXY_BPS_THRESHOLD) return;
    let fastPeers = 0;
    for (const [peerKey, peerMetric] of this.performance) {
      if (peerKey === key || peerMetric.consecutiveFailures > 0 || peerMetric.ewmaBytesPerSecond < SLOW_PROXY_FAST_POOL_BPS) continue;
      fastPeers += 1;
      if (fastPeers >= SLOW_PROXY_FAST_POOL_MIN_COUNT) {
        this.cooldownUntil.set(key, Date.now() + SLOW_PROXY_COOLDOWN_MS);
        return;
      }
    }
  }

  private activeForOrigin(origin: string): number {
    let active = 0;
    for (const [group, count] of this.activeConnectionsByGroup) {
      if (this.groupOrigins.get(group) === origin) active += count;
    }
    return active;
  }

  private restoreAdaptiveCapacity(origin?: string): void {
    const state = origin ? this.originThrottle.get(origin) : undefined;
    if (state) {
      state.successes += 1;
      if (Date.now() - state.lastThrottleAt >= ORIGIN_503_RECOVERY_QUIET_MS && state.successes >= Math.max(2, state.limit)) {
        state.limit = Math.min(this.configuredConnectionLimit, state.limit + Math.max(1, Math.ceil(state.limit / 4)));
        state.successes = 0;
        if (state.limit >= this.configuredConnectionLimit) this.originThrottle.delete(origin!);
      }
    }
    if (this.adaptiveConnectionLimit >= this.configuredConnectionLimit) return;
    this.successfulTransfersSinceThrottle += 1;
    if (Date.now() - this.lastThrottleAt < GLOBAL_429_RECOVERY_QUIET_MS || this.successfulTransfersSinceThrottle < GLOBAL_429_RECOVERY_SUCCESSES) return;
    const step = Math.max(1, Math.min(2, Math.ceil((this.configuredConnectionLimit - this.adaptiveConnectionLimit) / 16)));
    this.adaptiveConnectionLimit = Math.min(this.configuredConnectionLimit, this.adaptiveConnectionLimit + step);
    this.successfulTransfersSinceThrottle = 0;
  }

  private drain(): void {
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = null;
    this.cooldownWakeAt = null;
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (waiter.signal.aborted) {
        this.waiters.splice(index, 1);
        waiter.reject(abortError());
      }
    }
    let granted = true;
    while (granted && this.activeConnections < this.adaptiveConnectionLimit && this.waiters.length > 0) {
      granted = false;
      const orderedIndices = this.waiters.map((_, index) => index).sort((leftIndex, rightIndex) => {
        const leftGroup = this.waiters[leftIndex].groupId;
        const rightGroup = this.waiters[rightIndex].groupId;
        const activeDiff = (this.activeConnectionsByGroup.get(leftGroup) || 0) - (this.activeConnectionsByGroup.get(rightGroup) || 0);
        if (activeDiff !== 0) return activeDiff;
        const grantDiff = (this.lastGrantedSeqByGroup.get(leftGroup) || 0) - (this.lastGrantedSeqByGroup.get(rightGroup) || 0);
        if (grantDiff !== 0) return grantDiff;
        return leftIndex - rightIndex;
      });
      for (const borrowIdleCapacity of [false, true]) {
        for (const index of orderedIndices) {
          const waiter = this.waiters[index];
          const proxy = this.selectProxy(waiter, borrowIdleCapacity);
          if (!proxy) {
            continue;
          }
          this.waiters.splice(index, 1);
          waiter.resolve(this.createLease(proxy, waiter.groupId));
          granted = true;
          break;
        }
        if (granted) break;
      }
    }
    this.scheduleCooldownWake();
  }

  private scheduleCooldownWake(): void {
    if (!this.waiters.length || this.activeConnections >= this.adaptiveConnectionLimit) return;
    const now = Date.now();
    let earliest = Infinity;
    for (const [key, until] of this.cooldownUntil) {
      if (until <= now) {
        this.cooldownUntil.delete(key);
        continue;
      }
      if (until < earliest && !this.activeProxies.has(key)) earliest = until;
    }
    for (const waiter of this.waiters) {
      const origin = singleProxyLaneEndpoints.has(waiter.proxies[0]) ? this.groupOrigins.get(waiter.groupId) : undefined;
      if (!origin) continue;
      const opensAt = this.connectGateOpensAt(origin, now);
      if (opensAt > now && opensAt < earliest) earliest = opensAt;
    }
    if (!Number.isFinite(earliest)) return;
    this.cooldownWakeAt = earliest;
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      this.cooldownWakeAt = null;
      this.drain();
    }, Math.max(1, earliest - now));
    this.cooldownTimer.unref();
  }
}

const sharedProxyCoordinator = new SharedProxyCoordinator();
const sharedReadbackLimiter = new ProxyReadbackLimiter(8);
const sparseAllocations = { ok: 0, failed: 0 };

function readLocalProxyTransferSnapshot() {
  return { ...sharedProxyCoordinator.snapshot(), readback: sharedReadbackLimiter.snapshot(), sparseAllocations: { ...sparseAllocations }, representationChanges: representationChanges.map(entry => ({ ...entry })) };
}

export type ProxyTransferSnapshot = ReturnType<typeof readLocalProxyTransferSnapshot>;

let externalTransferSnapshotProvider: (() => ProxyTransferSnapshot | null) | null = null;

export function registerProxyTransferSnapshotProvider(provider: (() => ProxyTransferSnapshot | null) | null): void {
  externalTransferSnapshotProvider = provider;
}

export function getProxyTransferSnapshot(): ProxyTransferSnapshot {
  const external = externalTransferSnapshotProvider?.();
  if (external) return external;
  return readLocalProxyTransferSnapshot();
}

export function resetProxyTransferStats(): void {
  sharedProxyCoordinator.resetStats();
  sparseAllocations.ok = 0;
  sparseAllocations.failed = 0;
  representationChanges.length = 0;
}

export function setProxyCoordinatorConnectionLimit(limit: number): void {
  sharedProxyCoordinator.setConnectionLimit(limit);
}

class SegmentWriteBufferPool {
  private readonly pool: Buffer[] = [];
  private allocated = 0;
  private reused = 0;
  private inUse = 0;

  public acquire(): Buffer {
    this.inUse += 1;
    const cached = this.pool.pop();
    if (cached) {
      this.reused += 1;
      return cached;
    }
    this.allocated += 1;
    return Buffer.allocUnsafe(SEGMENT_WRITE_BUFFER_BYTES);
  }

  public release(buffer: Buffer): void {
    this.inUse = Math.max(0, this.inUse - 1);
    if (buffer.byteLength === SEGMENT_WRITE_BUFFER_BYTES && this.pool.length < MAX_POOLED_WRITE_BUFFERS) {
      this.pool.push(buffer);
    }
  }

  public clear(): void {
    this.pool.length = 0;
  }

  public stats() {
    return {
      pooled: this.pool.length,
      allocated: this.allocated,
      reused: this.reused,
      inUse: this.inUse
    };
  }
}

const sharedWriteBufferPool = new SegmentWriteBufferPool();

export function getProxyWriteBufferPoolStats() {
  return sharedWriteBufferPool.stats();
}

class OriginTlsSessionCache {
  private readonly sessions = new Map<string, Buffer>();
  private hits = 0;
  private stores = 0;

  public get(key: string): Buffer | undefined {
    const session = this.sessions.get(key);
    if (!session) return undefined;
    this.sessions.delete(key);
    this.sessions.set(key, session);
    this.hits += 1;
    return session;
  }

  public set(key: string, session: Buffer): void {
    if (!Buffer.isBuffer(session) || session.length === 0) return;
    this.sessions.delete(key);
    this.sessions.set(key, session);
    this.stores += 1;
    while (this.sessions.size > MAX_TLS_SESSION_CACHE_ENTRIES) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  public stats() {
    return {
      size: this.sessions.size,
      hits: this.hits,
      stores: this.stores
    };
  }
}

const sharedTlsSessionCache = new OriginTlsSessionCache();

export function getProxyTlsSessionCacheStats() {
  return sharedTlsSessionCache.stats();
}

class TlsSessionCachingProxyAgent extends HttpsProxyAgent<string> {
  private readonly tlsSessionKey: string;

  public constructor(proxyUrl: string, tlsSessionKey: string, opts?: ConstructorParameters<typeof HttpsProxyAgent>[1]) {
    super(proxyUrl, opts);
    this.tlsSessionKey = tlsSessionKey;
  }

  public override async connect(req: http.ClientRequest, opts: Parameters<HttpsProxyAgent<string>["connect"]>[1]) {
    const cachedSession = opts.secureEndpoint ? sharedTlsSessionCache.get(this.tlsSessionKey) : undefined;
    const connectOpts = cachedSession && !("session" in opts && opts.session)
      ? { ...opts, session: cachedSession }
      : opts;
    const socket = await super.connect(req, connectOpts);
    if (opts.secureEndpoint && socket) {
      socket.on("session", (session: Buffer) => {
        sharedTlsSessionCache.set(this.tlsSessionKey, session);
      });
    }
    return socket;
  }
}

interface ProxyConnectionEntry {
  agent: HttpsProxyAgent<string>;
  origin: string;
  skipTlsVerify: boolean;
  active: number;
}

class ProxyConnectionPool {
  private readonly entries = new Map<string, ProxyConnectionEntry>();
  private references = 0;
  private limit = DEFAULT_CONNECTION_LIMIT;
  private destroyedAgents = 0;

  public stats() {
    return { entries: this.entries.size, destroyedAgents: this.destroyedAgents };
  }

  private maxEntries(): number {
    return Math.max(this.limit * 3, 64);
  }

  public retain(limit: number): () => void {
    this.references += 1;
    this.limit = limit;
    this.evictIdle();
    return () => {
      this.references -= 1;
      if (this.references === 0) {
        for (const entry of this.entries.values()) entry.agent.destroy();
        this.entries.clear();
        sharedWriteBufferPool.clear();
      }
    };
  }

  public acquire(proxy: ProxyEndpoint, target: URL, skipTlsVerify: boolean): { agent: HttpsProxyAgent<string>; release: () => void } {
    const key = `${proxyEndpointKey(proxy)}\0${target.origin}\0${skipTlsVerify ? "1" : "0"}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const tlsSessionKey = `${target.origin}|${skipTlsVerify ? "1" : "0"}`;
      entry = {
        agent: new TlsSessionCachingProxyAgent(proxy.url, tlsSessionKey, {
          keepAlive: true,
          keepAliveMsecs: 15_000,
          maxSockets: 1,
          maxFreeSockets: 1,
          headers: proxy.authorization ? { "Proxy-Authorization": proxy.authorization } : {}
        }),
        origin: target.origin,
        skipTlsVerify,
        active: 0
      };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    entry.active += 1;
    this.evictIdle();
    const acquired = entry;
    let released = false;
    return {
      agent: acquired.agent,
      release: () => {
        if (released) return;
        released = true;
        acquired.active -= 1;
        this.evictIdle();
      }
    };
  }

  private evictIdle(): void {
    const cap = this.maxEntries();
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= cap) break;
      if (entry.active > 0) continue;
      entry.agent.destroy();
      this.destroyedAgents += 1;
      this.entries.delete(key);
    }
  }
}

const sharedProxyConnections = new ProxyConnectionPool();

export function getProxyConnectionPoolStats() {
  return sharedProxyConnections.stats();
}

function parseProxyLine(rawLine: string, id: number): ProxyEndpoint | null {
  const value = rawLine.trim();
  if (!value || value.startsWith("#") || /\s/.test(value)) {
    return null;
  }

  let candidate = value;
  if (!/^https?:\/\//i.test(candidate)) {
    const parts = candidate.split(":");
    if (!candidate.includes("@") && parts.length === 4 && /^\d+$/.test(parts[1])) {
      const [host, port, username, password] = parts;
      candidate = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}`;
    } else if (candidate.includes("@")) {
      const separator = candidate.lastIndexOf("@");
      const credentials = candidate.slice(0, separator);
      const address = candidate.slice(separator + 1);
      const credentialSeparator = credentials.indexOf(":");
      if (credentialSeparator < 1 || !address) {
        return null;
      }
      candidate = `http://${encodeURIComponent(credentials.slice(0, credentialSeparator))}:${encodeURIComponent(credentials.slice(credentialSeparator + 1))}@${address}`;
    } else {
      candidate = `http://${candidate}`;
    }
  }

  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || !parsed.port) {
      return null;
    }
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    let authorization = "";
    let username = "";
    let password = "";
    if (parsed.username || parsed.password) {
      username = decodeURIComponent(parsed.username);
      password = decodeURIComponent(parsed.password);
      authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      parsed.username = "";
      parsed.password = "";
    }
    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";
    return {
      id,
      url: parsed.toString(),
      authorization,
      username,
      password,
      hostname: parsed.hostname,
      port
    };
  } catch {
    return null;
  }
}

export function parseProxyList(content: string): number {
  return content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .reduce((count, line, index) => count + (parseProxyLine(line, index) ? 1 : 0), 0);
}

function parseUniqueProxyEndpoints(content: string): ProxyEndpoint[] {
  const seen = new Set<string>();
  return content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line, index) => parseProxyLine(line, index))
    .filter((proxy): proxy is ProxyEndpoint => {
      if (!proxy) return false;
      const key = `${proxy.url}\0${proxy.authorization}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export type FixedProxySelection =
  | { status: "ok"; proxy: ProxyEndpoint; selectedIndex: number; proxyCount: number }
  | { status: "proxy_file_unavailable" | "no_valid_proxies" | "proxy_index_unavailable" };

export function listFixedProxies(proxyListPath: string): ProxyEndpoint[] {
  const filePath = String(proxyListPath || "").trim();
  if (!filePath) return [];
  try {
    const normalizedPath = path.resolve(filePath);
    const stat = fs.statSync(normalizedPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROXY_FILE_BYTES) return [];
    const cached = proxyFileCache.get(normalizedPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.proxies;
    }
    const proxies = parseUniqueProxyEndpoints(fs.readFileSync(normalizedPath, "utf8"));
    proxyFileCache.set(normalizedPath, { mtimeMs: stat.mtimeMs, size: stat.size, proxies });
    return proxies;
  } catch {
    return [];
  }
}

export function selectFixedProxy(proxyListPath: string, requestedIndex: number): FixedProxySelection {
  const filePath = String(proxyListPath || "").trim();
  if (!filePath) return { status: "proxy_file_unavailable" };
  try {
    const normalizedPath = path.resolve(filePath);
    const stat = fs.statSync(normalizedPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROXY_FILE_BYTES) {
      return { status: stat.size <= 0 ? "no_valid_proxies" : "proxy_file_unavailable" };
    }
    const cached = proxyFileCache.get(normalizedPath);
    let proxies: ProxyEndpoint[];
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      proxies = cached.proxies;
    } else {
      proxies = parseUniqueProxyEndpoints(fs.readFileSync(normalizedPath, "utf8"));
      proxyFileCache.set(normalizedPath, { mtimeMs: stat.mtimeMs, size: stat.size, proxies });
    }
    if (proxies.length === 0) return { status: "no_valid_proxies" };
    const selectedIndex = Math.max(1, Math.floor(requestedIndex || 1));
    const proxy = proxies[selectedIndex - 1];
    if (!proxy) return { status: "proxy_index_unavailable" };
    return { status: "ok", proxy, selectedIndex, proxyCount: proxies.length };
  } catch {
    return { status: "proxy_file_unavailable" };
  }
}

async function loadProxyFile(filePath: string): Promise<
  { status: "ok"; proxies: ProxyEndpoint[] }
  | { status: "unavailable" }
  | { status: "empty" }
> {
  const normalizedPath = path.resolve(filePath.trim());
  try {
    const stat = await fs.promises.stat(normalizedPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROXY_FILE_BYTES) {
      return { status: stat.size <= 0 ? "empty" : "unavailable" };
    }
    const cached = proxyFileCache.get(normalizedPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.proxies.length > 0
        ? { status: "ok", proxies: cached.proxies }
        : { status: "empty" };
    }
    const content = await fs.promises.readFile(normalizedPath, "utf8");
    const proxies = parseUniqueProxyEndpoints(content);
    proxyFileCache.set(normalizedPath, { mtimeMs: stat.mtimeMs, size: stat.size, proxies });
    return proxies.length > 0 ? { status: "ok", proxies } : { status: "empty" };
  } catch {
    return { status: "unavailable" };
  }
}

function parseContentRange(value: string | undefined): ParsedRange | null {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || "").trim());
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)
    || start < 0 || end < start || total <= end) {
    return null;
  }
  return { start, end, total };
}

const representationChanges: Array<{ at: number; host: string; proxyId: number; expectedTotal: number; receivedTotal: number; rangeStart: number; rangeEnd: number; kind: string }> = [];

function recordRepresentationChange(kind: string, target: URL, proxy: ProxyEndpoint, expectedTotal: number, range: ParsedRange): void {
  representationChanges.push({ at: Date.now(), host: target.host, proxyId: proxy.id, expectedTotal, receivedTotal: range.total, rangeStart: range.start, rangeEnd: range.end, kind });
  if (representationChanges.length > 20) representationChanges.shift();
}

function isChangedRepresentation(status: number, range: ParsedRange | null, start: number, end: number, total: number, contentLength: number): boolean {
  return status === 206 && range !== null && range.total !== total
    && range.start === start && range.end === Math.min(end, range.total - 1)
    && (contentLength === 0 || contentLength === range.end - range.start + 1);
}

function abortError(): Error {
  return new Error("aborted:proxy_download");
}

function isDiskError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as NodeJS.ErrnoException).code || "")
    : "";
  return DISK_ERROR_CODES.has(code);
}

async function openRangeResponse(
  target: URL,
  proxy: ProxyEndpoint,
  start: number,
  end: number,
  signal: AbortSignal,
  skipTlsVerify: boolean,
  connectTimeoutMs: number,
  idleTimeoutMs: number,
  redirectCount = 0
): Promise<RangeResponse> {
  if (signal.aborted) {
    throw abortError();
  }

  const connection = sharedProxyConnections.acquire(proxy, target, skipTlsVerify);
  const requestOptions: https.RequestOptions = {
    method: "GET",
    headers: {
      Accept: "*/*",
      Range: `bytes=${start}-${end}`,
      "User-Agent": "Multi-Debrid-Downloader"
    },
    agent: connection.agent,
    rejectUnauthorized: !skipTlsVerify
  };

  return runtimePerformance.measure("proxy.response", () => new Promise<RangeResponse>((resolve, reject) => {
    let settled = false;
    let responseStarted = false;
    let cleanedUp = false;
    let responseRef: IncomingMessage | null = null;
    const requestFn: typeof http.request = target.protocol === "https:" ? https.request : http.request;
    const request = requestFn(target, requestOptions, (response) => {
      responseRef = response;
      clearTimeout(connectTimer);
      const status = response.statusCode || 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        settled = true;
        responseStarted = true;
        let drained = false;
        let failure: Error | undefined;
        response.setTimeout(idleTimeoutMs, () => response.destroy(new Error("proxy_idle_timeout")));
        response.on("error", (error) => { failure ??= error; });
        response.once("close", () => {
          if (drained) return;
          cleanup();
          reject(signal.aborted ? abortError() : failure ?? new Error("proxy_idle_timeout"));
        });
        response.resume();
        response.once("end", () => {
          drained = true;
          cleanup();
          if (redirectCount >= MAX_REDIRECTS) {
            reject(new Error("proxy_redirect_limit"));
            return;
          }
          let redirected: URL;
          try {
            redirected = new URL(location, target);
            if (redirected.protocol !== "http:" && redirected.protocol !== "https:") {
              reject(new Error("proxy_redirect_invalid"));
              return;
            }
          } catch {
            reject(new Error("proxy_redirect_invalid"));
            return;
          }
          openRangeResponse(
            redirected,
            proxy,
            start,
            end,
            signal,
            skipTlsVerify,
            connectTimeoutMs,
            idleTimeoutMs,
            redirectCount + 1
          ).then(resolve, reject);
        });
        return;
      }
      settled = true;
      responseStarted = true;
      let responseEnded = false;
      let disposed = false;
      let idleSuspended = 0;
      let idleTimedOutWhileSuspended = false;
      response.once("end", () => { responseEnded = true; });
      response.setTimeout(idleTimeoutMs, () => {
        if (idleSuspended > 0) {
          idleTimedOutWhileSuspended = true;
          return;
        }
        response.destroy(new Error("proxy_idle_timeout"));
      });
      response.once("close", cleanup);
      resolve({
        response,
        suspendIdleTimeout: () => {
          idleSuspended += 1;
          let resumed = false;
          return (elapsedMs = 0) => {
            if (resumed) return;
            resumed = true;
            idleSuspended = Math.max(0, idleSuspended - 1);
            if (idleSuspended === 0 && (idleTimedOutWhileSuspended || elapsedMs >= IDLE_TIMEOUT_REFRESH_THRESHOLD_MS)) {
              idleTimedOutWhileSuspended = false;
              if (response.socket && !response.destroyed && !responseEnded) {
                response.setTimeout(idleTimeoutMs);
              }
            }
          };
        },
        dispose: () => {
          if (disposed) return;
          disposed = true;
          if (responseEnded || response.destroyed) {
            cleanup();
            return;
          }
          const rawLength = response.headers["content-length"];
          const parsedLength = rawLength !== undefined ? Number(rawLength) : Number.NaN;
          const canDrain = !signal.aborted
            && status >= 400
            && (rawLength === undefined || (Number.isFinite(parsedLength) && parsedLength >= 0 && parsedLength <= SHORT_ERROR_DRAIN_MAX_BYTES));
          if (!canDrain) {
            cleanup();
            response.destroy();
            return;
          }
          let drainedBytes = 0;
          let drainFinished = false;
          const finishDrain = (destroy: boolean): void => {
            if (drainFinished) return;
            drainFinished = true;
            clearTimeout(drainTimer);
            response.off("data", onDrainData);
            response.off("end", onDrainEnd);
            response.off("close", onDrainClose);
            if (destroy && !response.destroyed) {
              response.destroy();
            }
            cleanup();
          };
          const onDrainData = (chunk: Buffer | string): void => {
            drainedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
            if (drainedBytes > SHORT_ERROR_DRAIN_MAX_BYTES) {
              finishDrain(true);
            }
          };
          const onDrainEnd = (): void => finishDrain(false);
          const onDrainClose = (): void => finishDrain(false);
          const drainTimer = setTimeout(() => finishDrain(true), SHORT_ERROR_DRAIN_TIMEOUT_MS);
          drainTimer.unref?.();
          response.on("error", () => finishDrain(false));
          response.on("data", onDrainData);
          response.once("end", onDrainEnd);
          response.once("close", onDrainClose);
          response.resume();
        }
      });
    });

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(connectTimer);
      signal.removeEventListener("abort", onAbort);
      connection.release();
    };
    const onAbort = (): void => {
      request.destroy(abortError());
      responseRef?.destroy(abortError());
    };
    const connectTimer = setTimeout(() => request.destroy(new Error("proxy_connect_timeout")), connectTimeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    request.once("error", (error) => {
      cleanup();
      if (!settled) {
        reject(signal.aborted ? abortError() : error);
      }
    });
    request.setTimeout(idleTimeoutMs, () => {
      if (responseStarted) return;
      request.destroy(new Error("proxy_idle_timeout"));
    });
    request.end();
  }));
}

async function consumeProbe(response: IncomingMessage, expectedBytes: number, onTrafficBytes?: (bytes: number) => void): Promise<number> {
  let received = 0;
  for await (const rawChunk of response) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    received += chunk.length;
    onTrafficBytes?.(chunk.length);
    if (received > expectedBytes) {
      throw new Error("proxy_probe_overflow");
    }
  }
  return received;
}

async function probeRangeSupport(
  target: URL,
  poolKey: string,
  groupId: string,
  proxies: ProxyEndpoint[],
  signal: AbortSignal,
  options: Required<Pick<ProxySegmentedDownloadOptions, "skipTlsVerify" | "connectTimeoutMs" | "idleTimeoutMs" | "proxyAttempts">>,
  onTrafficBytes?: (bytes: number) => void,
  placeholderTotal?: number,
  withOriginBackoffWait?: DiskOperation,
  singleProxy = false,
  originKey = overloadKey(target)
): Promise<
  { status: "ok"; totalBytes: number }
  | { status: "unsupported" }
  | { status: "unavailable"; errorCode?: string }
  | { status: "origin_error"; httpStatus: number; retryAfterMs?: number; linkError?: string }
> {
  const attempts = proxyAttemptBudget(options.proxyAttempts, proxies.length);
  const excluded = new Set<string>();
  let lastHttpStatus = 0;
  let lastRetryAfterMs = 0;
  let originFailures = 0;
  let lastErrorCode: string | undefined;
  let placeholderSeen = false;
  let placeholderProbes = 0;
  const origin = originKey;
  const probingSince = Date.now();
  for (let index = 0; index < attempts + placeholderProbes && originFailures < options.proxyAttempts; index += 1) {
    let opened: RangeResponse | null = null;
    let lease: ProxyLease | null = null;
    try {
      const acquireOp = () => sharedProxyCoordinator.acquire(poolKey, groupId, proxies, excluded, signal);
      lease = await (singleProxy && withOriginBackoffWait ? withOriginBackoffWait(acquireOp) : acquireOp());
      if (!lease) break;
      excluded.add(proxyEndpointKey(lease.proxy));
      const requestStartedAt = Date.now();
      opened = await openRangeResponse(
        target,
        lease.proxy,
        0,
        PROXY_PROBE_END,
        signal,
        options.skipTlsVerify,
        options.connectTimeoutMs,
        options.idleTimeoutMs
      );
      if (singleProxy) sharedProxyCoordinator.reportConnected(origin);
      const status = opened.response.statusCode || 0;
      if (status === 407) {
        lastErrorCode = "http_407";
        opened.dispose();
        opened = null;
        lease.release({ succeeded: false, reason: lastErrorCode });
        lease = null;
        continue;
      }
      if (status >= 400) {
        lastHttpStatus = status;
        const retryAfterMs = parseRetryAfterHeaderMs(opened.response.headers["retry-after"]);
        if (retryAfterMs > 0) {
          lastRetryAfterMs = Math.max(lastRetryAfterMs, retryAfterMs);
        }
        originFailures += 1;
        const linkError = readLinkError(opened.response.headers["x-error"]);
        opened.dispose();
        opened = null;
        lease.release({ succeeded: true });
        lease = null;
        if (linkError) return { status: "origin_error", httpStatus: status, linkError };
        if (status === 429 || status === 503) {
          sharedProxyCoordinator.reportOriginStatus(status, origin, requestStartedAt);
        }
        if ((status === 429 || status === 503) && originFailures < options.proxyAttempts && !signal.aborted) {
          const jitterDelayMs = 200 + Math.floor(Math.random() * 400);
          const waitOp = () => waitWithSignal(jitterDelayMs, signal);
          await (withOriginBackoffWait ? withOriginBackoffWait(waitOp) : waitOp());
        }
        continue;
      }
      if (status === 200) {
        opened.dispose();
        opened = null;
        lease.release({ succeeded: true });
        lease = null;
        return { status: "unsupported" };
      }
      const range = parseContentRange(opened.response.headers["content-range"]);
      const expectedEnd = range ? Math.min(PROXY_PROBE_END, range.total - 1) : -1;
      const expectedBytes = expectedEnd + 1;
      const contentLength = Number(opened.response.headers["content-length"] || 0);
      if (status !== 206
        || !range
        || range.start !== 0
        || range.end !== expectedEnd
        || (contentLength > 0 && contentLength !== expectedBytes)) {
        lastErrorCode = "proxy_probe_range_mismatch";
        opened.dispose();
        opened = null;
        lease.release({ succeeded: false, reason: lastErrorCode });
        lease = null;
        continue;
      }
      const received = await consumeProbe(opened.response, expectedBytes, onTrafficBytes);
      opened.dispose();
      opened = null;
      if (received === expectedBytes) {
        lease.release({ succeeded: true });
        lease = null;
        if (!placeholderTotal || range.total !== placeholderTotal || placeholderProbes >= PLACEHOLDER_TOTAL_EXTRA_PROBES) {
          return { status: "ok", totalBytes: range.total };
        }
        placeholderSeen = true;
        placeholderProbes += 1;
        if (excluded.size >= proxies.length) {
          excluded.clear();
        }
        const delayMs = PLACEHOLDER_PROBE_DELAYS_MS[Math.min(placeholderProbes - 1, PLACEHOLDER_PROBE_DELAYS_MS.length - 1)];
        const waitOp = () => waitWithSignal(delayMs, signal);
        await (withOriginBackoffWait ? withOriginBackoffWait(waitOp) : waitOp());
        continue;
      }
      lastErrorCode = "proxy_probe_underflow";
    } catch (error) {
      lastErrorCode = proxyFailureCode(error);
      opened?.dispose();
      opened = null;
      const refused = singleProxy && !signal.aborted && isRefusedConnection(error);
      if (refused) sharedProxyCoordinator.reportConnectionRefused(origin);
      if (refused && lease) excluded.delete(proxyEndpointKey(lease.proxy));
      lease?.release({ succeeded: signal.aborted || refused, reason: lastErrorCode });
      lease = null;
      if (refused) {
        if (Date.now() - probingSince >= CONNECT_REFUSED_BUDGET_MS) return { status: "origin_error", httpStatus: 503 };
        index -= 1;
        continue;
      }
      if (signal.aborted) {
        throw abortError();
      }
      if (isDiskError(error)) {
        throw error;
      }
      if (isOriginCertificateError(error)) {
        break;
      }
    } finally {
      opened?.dispose();
      lease?.release({ succeeded: false, reason: lastErrorCode || "proxy_probe_incomplete" });
    }
  }
  if (placeholderSeen && placeholderTotal) {
    return { status: "ok", totalBytes: placeholderTotal };
  }
  if (lastHttpStatus > 0) {
    return { status: "origin_error", httpStatus: lastHttpStatus, ...(lastRetryAfterMs > 0 ? { retryAfterMs: lastRetryAfterMs } : {}) };
  }
  return { status: "unavailable", ...(lastErrorCode ? { errorCode: lastErrorCode } : {}) };
}

function buildSegments(totalBytes: number, connections: number, minSegmentBytes: number, chunksPerConnection = DEFAULT_CHUNKS_PER_CONNECTION, maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES): Segment[] {
  const preferredChunkBytes = Math.max(
    minSegmentBytes,
    Math.min(maxChunkBytes, Math.ceil(totalBytes / Math.max(1, connections * chunksPerConnection)))
  );
  const chunkBytes = Math.max(preferredChunkBytes, Math.ceil(totalBytes / MAX_SEGMENTS));
  const count = Math.ceil(totalBytes / chunkBytes);
  let start = 0;
  return Array.from({ length: count }, (_, index) => {
    const end = Math.min(totalBytes - 1, start + chunkBytes - 1);
    const segment = { index, start, end };
    start = end + 1;
    return segment;
  });
}

async function writeBufferAt(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
  position: number,
  signal?: AbortSignal
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    if (signal?.aborted) {
      throw abortError();
    }
    const result = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (result.bytesWritten <= 0) {
      throw new Error("proxy_disk_write_zero");
    }
    offset += result.bytesWritten;
  }
}

function appendSuspiciousZeroRange(ranges: Segment[], start: number): void {
  if (ranges.length >= MAX_ZERO_RUN_VERIFICATIONS_PER_SEGMENT) {
    return;
  }
  const candidate = {
    index: ranges.length,
    start,
    end: start + SUSPICIOUS_ZERO_RUN_BYTES - 1
  };
  const previous = ranges[ranges.length - 1];
  if (previous && candidate.start <= previous.end + 1) {
    return;
  }
  ranges.push(candidate);
}

function collectSuspiciousZeroRanges(
  chunk: Buffer,
  chunkStart: number,
  previousTrailingZeros: number,
  ranges: Segment[]
): number {
  let leadingZeros = 0;
  while (leadingZeros < chunk.length && chunk[leadingZeros] === 0) {
    leadingZeros += 1;
  }
  if (previousTrailingZeros + leadingZeros >= SUSPICIOUS_ZERO_RUN_BYTES) {
    appendSuspiciousZeroRange(ranges, chunkStart - previousTrailingZeros);
  }

  let searchAt = 0;
  while (ranges.length < MAX_ZERO_RUN_VERIFICATIONS_PER_SEGMENT) {
    const foundAt = chunk.indexOf(ZERO_RUN_SENTINEL, searchAt);
    if (foundAt < 0) {
      break;
    }
    appendSuspiciousZeroRange(ranges, chunkStart + foundAt);
    searchAt = foundAt + SUSPICIOUS_ZERO_RUN_BYTES;
  }

  let trailingZeros = 0;
  for (let index = chunk.length - 1; index >= 0 && chunk[index] === 0; index -= 1) {
    trailingZeros += 1;
    if (trailingZeros >= SUSPICIOUS_ZERO_RUN_BYTES - 1) {
      break;
    }
  }
  return trailingZeros;
}

async function checksumFileRange(
  handle: fs.promises.FileHandle,
  start: number,
  length: number,
  signal: AbortSignal
): Promise<number> {
  let checksum = 0;
  const buffer = Buffer.allocUnsafe(Math.min(SEGMENT_READBACK_BUFFER_BYTES, Math.max(1, length)));
  let position = start;
  let remaining = length;
    while (remaining > 0) {
      if (signal.aborted) {
        throw abortError();
      }
      const requested = Math.min(buffer.length, remaining);
      const { bytesRead } = await withProcessingBudget("downloadWrites", signal, () =>
        runtimePerformance.measure("proxy.readback.read", () => handle.read(buffer, 0, requested, position)));
      if (bytesRead <= 0) {
        throw new Error("proxy_segment_readback_underflow");
      }
      checksum = crc32(buffer.subarray(0, bytesRead), checksum);
      position += bytesRead;
      remaining -= bytesRead;
    }
    return checksum;
}

async function readRangeOnce(
  target: URL,
  proxy: ProxyEndpoint,
  range: Segment,
  totalBytes: number,
  signal: AbortSignal,
  options: Required<Pick<ProxySegmentedDownloadOptions, "skipTlsVerify" | "connectTimeoutMs" | "idleTimeoutMs">>,
  onTrafficBytes?: (bytes: number) => void,
  acceptTotal?: (total: number) => boolean
): Promise<Buffer> {
  const opened = await openRangeResponse(
    target,
    proxy,
    range.start,
    range.end,
    signal,
    options.skipTlsVerify,
    options.connectTimeoutMs,
    options.idleTimeoutMs
  );
  const response = opened.response;
  const status = response.statusCode || 0;
  if (status >= 400) {
    const retryAfterMs = parseRetryAfterHeaderMs(response.headers["retry-after"]);
    opened.dispose();
    throw new OriginHttpError(status, retryAfterMs, readLinkError(response.headers["x-error"]));
  }
  const expectedBytes = range.end - range.start + 1;
  const contentRange = parseContentRange(response.headers["content-range"]);
  if (contentRange && acceptTotal?.(contentRange.total)) totalBytes = contentRange.total;
  const contentLength = Number(response.headers["content-length"] || 0);
  if (isChangedRepresentation(status, contentRange, range.start, range.end, totalBytes, contentLength)) {
    recordRepresentationChange("verification", target, proxy, totalBytes, contentRange!);
    opened.dispose();
    throw new RepresentationChangedError(totalBytes, contentRange!.total);
  }
  if (status !== 206
    || !contentRange
    || contentRange.start !== range.start
    || contentRange.end !== range.end
    || contentRange.total !== totalBytes
    || (contentLength > 0 && contentLength !== expectedBytes)) {
    opened.dispose();
    throw new Error("proxy_verification_range_mismatch");
  }

  const chunks: Buffer[] = [];
  let received = 0;
  try {
    for await (const rawChunk of response) {
      if (signal.aborted) {
        throw abortError();
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      onTrafficBytes?.(chunk.length);
      received += chunk.length;
      if (received > expectedBytes) {
        throw new Error("proxy_verification_range_overflow");
      }
      chunks.push(chunk);
    }
    if (received !== expectedBytes) {
      throw new Error("proxy_verification_range_underflow");
    }
    return Buffer.concat(chunks, received);
  } finally {
    opened.dispose();
  }
}

interface ActiveSegmentTransfer {
  suspiciousZeroRanges?: Segment[];
  segment: Segment;
  received: number;
  startedAt: number;
  suspendedMs: number;
  splitCount: number;
}

interface SlowSegmentGuardConfig {
  graceMs: number;
  minBps: number;
  fastPoolMinBps: number;
  minRemainingBytes: number;
  hasFastPeers?: () => boolean;
  getMinBps?: () => number;
  isThrottled?: () => boolean;
}

async function downloadSegmentOnce(
  target: URL,
  handle: fs.promises.FileHandle,
  segment: Segment,
  proxy: ProxyEndpoint,
  signal: AbortSignal,
  options: Required<Pick<ProxySegmentedDownloadOptions, "skipTlsVerify" | "connectTimeoutMs" | "idleTimeoutMs" | "verifyDiskReadback">>,
  callbacks: Pick<ProxySegmentedDownloadOptions, "waitWhilePaused" | "throttle" | "isSpeedLimited" | "onTrafficBytes" | "onProgress"> & {
    onTransferWritten?: () => void;
    withDiskActivity: DiskOperation;
    withDiskPacing: DiskOperation;
    getLimitedBatchBytes?: () => number;
    latencyProbe?: DiskLatencyProbe;
  },
  totalBytes: number,
  currentProgress: () => number,
  liveState?: ActiveSegmentTransfer,
  slowGuard?: SlowSegmentGuardConfig,
  onConnected?: () => void,
  acceptTotal?: (total: number) => boolean
): Promise<SegmentDownloadOutcome> {
  const originalSegmentEnd = segment.end;
  const opened = await openRangeResponse(
    target,
    proxy,
    segment.start,
    originalSegmentEnd,
    signal,
    options.skipTlsVerify,
    options.connectTimeoutMs,
    options.idleTimeoutMs
  );
  onConnected?.();
  const response = opened.response;
  const status = response.statusCode || 0;
  if (status >= 400) {
    const retryAfterMs = parseRetryAfterHeaderMs(response.headers["retry-after"]);
    opened.dispose();
    throw new OriginHttpError(status, retryAfterMs, readLinkError(response.headers["x-error"]));
  }
  const initialExpectedBytes = originalSegmentEnd - segment.start + 1;
  const range = parseContentRange(response.headers["content-range"]);
  if (range && acceptTotal?.(range.total)) totalBytes = range.total;
  const contentLength = Number(response.headers["content-length"] || 0);
  if (isChangedRepresentation(status, range, segment.start, originalSegmentEnd, totalBytes, contentLength)) {
    recordRepresentationChange("segment", target, proxy, totalBytes, range!);
    opened.dispose();
    throw new RepresentationChangedError(totalBytes, range!.total);
  }
  if (status !== 206
    || !range
    || range.start !== segment.start
    || range.end !== originalSegmentEnd
    || range.total !== totalBytes
    || (contentLength > 0 && contentLength !== initialExpectedBytes)) {
    opened.dispose();
    throw new Error("proxy_range_mismatch");
  }

  let received = 0;
  let receivedChecksum = 0;
  const suspiciousZeroRanges: Segment[] = [];
  let trailingZeros = 0;
  const pooledBuffer = sharedWriteBufferPool.acquire();
  const writeBuffer = initialExpectedBytes < SEGMENT_WRITE_BUFFER_BYTES
    ? pooledBuffer.subarray(0, initialExpectedBytes)
    : pooledBuffer;
  let bufferedBytes = 0;
  let writtenBytes = 0;
  const transferStartedAt = performance.now();
  let lastFlushAt = transferStartedAt;
  let pendingTrafficBytes = 0;
  let trafficLimited = (callbacks.getLimitedBatchBytes?.() || 0) > 0;
  let lastTrafficAt = lastFlushAt;
  let suspendedMs = 0;
  let suspendedDepth = 0;
  if (liveState) {
    liveState.received = 0;
    liveState.startedAt = transferStartedAt;
    liveState.suspendedMs = 0;
    liveState.suspiciousZeroRanges = suspiciousZeroRanges;
  }
  const progressSamples: Array<{ activeMs: number; received: number }> = [{ activeMs: 0, received: 0 }];
  const recentWindowMs = slowGuard ? Math.min(4_000, Math.max(150, slowGuard.graceMs)) : 4_000;
  const sampleStepMs = Math.min(500, Math.max(30, Math.floor(recentWindowMs / 4)));
  let lastSlowCheckAt = transferStartedAt;
  const checkSlowStall = (nowPerf = performance.now()): boolean => {
    if (!slowGuard || slowGuard.isThrottled?.() || suspendedDepth > 0 || response.destroyed) return false;
    lastSlowCheckAt = nowPerf;
    const activeMs = Math.max(0, (nowPerf - transferStartedAt) - suspendedMs);
    const lastSample = progressSamples[progressSamples.length - 1];
    if (!lastSample || activeMs - lastSample.activeMs >= sampleStepMs) {
      progressSamples.push({ activeMs, received });
      const cutoff = activeMs - recentWindowMs;
      while (progressSamples.length > 2 && progressSamples[1].activeMs <= cutoff) {
        progressSamples.shift();
      }
    }
    if (activeMs < slowGuard.graceMs) return false;
    const currentExpected = segment.end - segment.start + 1;
    const remaining = currentExpected - received;
    if (remaining < slowGuard.minRemainingBytes) return false;
    const effectiveMinBps = slowGuard.getMinBps
      ? slowGuard.getMinBps()
      : slowGuard.hasFastPeers?.() ? slowGuard.fastPoolMinBps : slowGuard.minBps;
    const avgBps = (received * 1_000) / Math.max(1, activeMs);
    const oldest = progressSamples[0];
    const recentSpanMs = oldest ? activeMs - oldest.activeMs : 0;
    const recentBps = recentSpanMs >= recentWindowMs * 0.8
      ? ((received - oldest.received) * 1_000) / Math.max(1, recentSpanMs)
      : null;
    if (avgBps < effectiveMinBps || (recentBps !== null && recentBps < effectiveMinBps)) {
      response.destroy(new Error("proxy_slow_segment_stall"));
      return true;
    }
    return false;
  };
  let slowWatchdog: ReturnType<typeof setInterval> | null = null;
  if (slowGuard) {
    const checkIntervalMs = Math.min(SLOW_SEGMENT_CHECK_INTERVAL_MS, Math.max(50, Math.floor(slowGuard.graceMs / 4)));
    slowWatchdog = setInterval(() => {
      checkSlowStall();
    }, checkIntervalMs);
    slowWatchdog.unref?.();
  }
  const reportTraffic = (): number => {
    const bytes = pendingTrafficBytes;
    pendingTrafficBytes = 0;
    lastTrafficAt = performance.now();
    if (bytes > 0) callbacks.onTrafficBytes?.(bytes);
    return bytes;
  };
  const settleTraffic = async (): Promise<void> => {
    const bytes = reportTraffic();
    if (bytes <= 0) return;
    if (!callbacks.waitWhilePaused && !callbacks.throttle) return;
    const startedAt = performance.now();
    suspendedDepth += 1;
    const resumeIdle = opened.suspendIdleTimeout();
    try {
      if (callbacks.waitWhilePaused) {
        await callbacks.waitWhilePaused();
      }
      if (callbacks.throttle) {
        await callbacks.throttle(bytes);
      }
    } finally {
      const elapsed = performance.now() - startedAt;
      suspendedMs += elapsed;
      if (liveState) liveState.suspendedMs = suspendedMs;
      suspendedDepth = Math.max(0, suspendedDepth - 1);
      resumeIdle(elapsed);
    }
  };
  const flushBuffered = async (flushAll = true): Promise<void> => {
    if (!bufferedBytes) return;
    if (signal.aborted) throw abortError();
    const length = !flushAll && bufferedBytes > SEGMENT_WRITE_MIN_PARTIAL_FLUSH_BYTES
      ? bufferedBytes - (bufferedBytes % SEGMENT_WRITE_MIN_PARTIAL_FLUSH_BYTES)
      : bufferedBytes;
    if (length <= 0) return;
    const block = writeBuffer.subarray(0, length);
    if (suspiciousZeroRanges.length < MAX_ZERO_RUN_VERIFICATIONS_PER_SEGMENT) {
      trailingZeros = collectSuspiciousZeroRanges(
        block,
        segment.start + writtenBytes,
        trailingZeros,
        suspiciousZeroRanges
      );
    }
    const position = segment.start + writtenBytes;
    const flushStartedAt = performance.now();
    suspendedDepth += 1;
    const resumeIdle = opened.suspendIdleTimeout();
    try {
      if (sharedDiskWritePacer.getLimitBps() > 0) {
        await callbacks.withDiskPacing(() => sharedDiskWritePacer.consume(block.length, signal));
      }
      await callbacks.withDiskActivity(() => withProcessingBudget("downloadWrites", signal, () => runtimePerformance.measure("proxy.write", () => writeBufferAt(handle, block, position, signal))));
      callbacks.latencyProbe?.afterWrite(block, position);
    } finally {
      const elapsed = performance.now() - flushStartedAt;
      suspendedMs += elapsed;
      if (liveState) liveState.suspendedMs = suspendedMs;
      suspendedDepth = Math.max(0, suspendedDepth - 1);
      resumeIdle(elapsed);
    }
    writtenBytes += length;
    const remainder = bufferedBytes - length;
    if (remainder > 0) {
      writeBuffer.copyWithin(0, length, bufferedBytes);
    }
    bufferedBytes = remainder;
    lastFlushAt = performance.now();
    callbacks.onProgress?.(length, currentProgress() + length, totalBytes);
  };
  try {
    for await (const rawChunk of response) {
      if (signal.aborted) {
        throw abortError();
      }
      const currentExpected = segment.end - segment.start + 1;
      if (received >= currentExpected) {
        break;
      }
      let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let trimmedAtSplit = false;
      if (received + chunk.length > currentExpected) {
        if (segment.end < originalSegmentEnd) {
          chunk = chunk.subarray(0, currentExpected - received);
          trimmedAtSplit = true;
        } else {
          throw new Error("proxy_segment_overflow");
        }
      }
      const limitedBatchBytes = callbacks.getLimitedBatchBytes?.() || 0;
      if (limitedBatchBytes > 0 && !trafficLimited) reportTraffic();
      trafficLimited = limitedBatchBytes > 0;
      pendingTrafficBytes += chunk.length;
      const chunkNow = performance.now();
      if (pendingTrafficBytes >= (limitedBatchBytes || TRAFFIC_BATCH_BYTES)
        || chunkNow - lastTrafficAt >= (limitedBatchBytes > 0 ? LIMITED_TRAFFIC_BATCH_INTERVAL_MS : TRAFFIC_BATCH_INTERVAL_MS)) {
        await settleTraffic();
      }
      if (options.verifyDiskReadback) {
        receivedChecksum = crc32(chunk, receivedChecksum);
      }
      received += chunk.length;
      if (liveState) liveState.received = received;
      let offset = 0;
      while (offset < chunk.length) {
        const flushLimit = sharedDiskWritePacer.getChunkSizeBytes(writeBuffer.length);
        if (bufferedBytes >= flushLimit) {
          await flushBuffered(true);
          continue;
        }
        const length = Math.min(flushLimit - bufferedBytes, chunk.length - offset);
        chunk.copy(writeBuffer, bufferedBytes, offset, offset + length);
        bufferedBytes += length;
        offset += length;
        if (bufferedBytes >= flushLimit) await flushBuffered(true);
      }
      if (bufferedBytes > 0) {
        if (chunkNow - lastFlushAt >= SEGMENT_WRITE_STALE_FLUSH_INTERVAL_MS) {
          await flushBuffered(true);
        } else if (
          bufferedBytes >= SEGMENT_WRITE_MIN_PARTIAL_FLUSH_BYTES
          && chunkNow - lastFlushAt >= SEGMENT_WRITE_FLUSH_INTERVAL_MS
        ) {
          await flushBuffered(false);
        }
      }
      if (trimmedAtSplit || received >= segment.end - segment.start + 1) {
        break;
      }
      if (slowGuard && chunkNow - lastSlowCheckAt >= sampleStepMs && checkSlowStall(chunkNow)) {
        throw new Error("proxy_slow_segment_stall");
      }
    }
    const finalExpected = segment.end - segment.start + 1;
    if (received !== finalExpected) {
      throw new Error("proxy_segment_underflow");
    }
    await settleTraffic();
    await flushBuffered(true);
  } finally {
    if (slowWatchdog) clearInterval(slowWatchdog);
    reportTraffic();
    opened.dispose();
    sharedWriteBufferPool.release(pooledBuffer);
  }
  const finalExpected = segment.end - segment.start + 1;
  callbacks.onTransferWritten?.();
  if (options.verifyDiskReadback) {
    const writtenChecksum = await callbacks.withDiskActivity(async () => {
      const releaseReadback = await runtimePerformance.measure("proxy.readback.wait", () => sharedReadbackLimiter.acquire(signal));
      try {
        return await runtimePerformance.measure("proxy.readback", () => checksumFileRange(handle, segment.start, finalExpected, signal));
      } finally {
        releaseReadback();
      }
    });
    if (receivedChecksum !== writtenChecksum) {
      throw new SegmentValidationError("readback_mismatch", segment.start, segment.end, segment);
    }
  }
  return { bytes: received, suspiciousZeroRanges };
}

export async function downloadWithProxySegments(options: ProxySegmentedDownloadOptions): Promise<ProxySegmentedDownloadResult> {
  let pendingDiskOperations = 0;
  const withDiskActivity: DiskOperation = async (operation) => {
    if (++pendingDiskOperations === 1) options.onDiskActivity?.(true);
    try { return await operation(); }
    finally { if (--pendingDiskOperations === 0) options.onDiskActivity?.(false); }
  };
  let pendingPacerWaits = 0;
  const withDiskPacing: DiskOperation = async (operation) => {
    if (++pendingPacerWaits === 1) options.onDiskPacing?.(true);
    try { return await operation(); }
    finally { if (--pendingPacerWaits === 0) options.onDiskPacing?.(false); }
  };
  const result = await downloadWithProxySegmentsOnce(options, withDiskActivity, withDiskPacing);
  if (result.status !== "fallback" || result.errorCode !== "proxy_representation_changed") return result;
  if (options.signal.aborted) throw abortError();
  try { options.onRepresentationRetry?.(result.representation); } catch {}
  if (options.signal.aborted) throw abortError();
  const announced = Math.max(0, Math.floor(options.announcedTotalBytes || 0));
  const expectedTotal = result.representation?.expectedTotal ?? 0;
  const receivedTotal = result.representation?.receivedTotal ?? 0;
  const placeholderSeen = (expectedTotal === announced && isPlaceholderFor(announced, receivedTotal))
    || (receivedTotal === announced && isPlaceholderFor(announced, expectedTotal));
  const knownExactTotal = announced > 0
    && receivedTotal > 0
    && receivedTotal !== announced
    && Math.abs(receivedTotal - announced) <= EXACT_REPRESENTATION_ROUNDING_TOLERANCE_BYTES
    ? receivedTotal
    : undefined;
  return downloadWithProxySegmentsOnce(options, withDiskActivity, withDiskPacing, placeholderSeen ? announced : undefined, knownExactTotal);
}

async function downloadWithProxySegmentsOnce(options: ProxySegmentedDownloadOptions, withDiskActivity: DiskOperation, withDiskPacing: DiskOperation, placeholderTotal?: number, knownTotalBytes?: number): Promise<ProxySegmentedDownloadResult> {
  const proxyPath = String(options.proxyListPath || "").trim();
  if (!proxyPath) {
    return { status: "fallback", reason: "proxy_file_unavailable" };
  }
  const loaded = await withDiskActivity(() => loadProxyFile(proxyPath));
  if (loaded.status === "unavailable") {
    return { status: "fallback", reason: "proxy_file_unavailable" };
  }
  if (loaded.status === "empty") {
    return { status: "fallback", reason: "no_valid_proxies" };
  }
  const poolKeyBase = path.resolve(proxyPath);
  const requestedConnections = normalizeProxyConnectionLimit(options.connections);
  const totalConnectionLimit = normalizeProxyConnectionLimit(options.totalConnectionLimit ?? requestedConnections, requestedConnections);
  sharedProxyCoordinator.setConnectionLimit(totalConnectionLimit);
  const reservedProxyIndex = Math.max(0, Math.floor(options.reservedProxyIndex || 0));
  const reservedProxy = reservedProxyIndex > 0 ? loaded.proxies[reservedProxyIndex - 1] : null;
  if (options.singleProxy && !reservedProxy) {
    return { status: "fallback", reason: "proxy_unavailable" };
  }
  const reservedProxyKey = reservedProxy ? proxyEndpointKey(reservedProxy) : "";
  const poolKey = options.singleProxy && reservedProxy
    ? `${poolKeyBase}\0single\0${reservedProxy.hostname.toLowerCase()}:${reservedProxy.port}`
    : `${poolKeyBase}${options.singleProxy ? "\0single" : ""}`;
  const segmentProxies = options.singleProxy && reservedProxy
    ? getSingleProxyLanes(reservedProxy, totalConnectionLimit * SINGLE_PROXY_LANES_PER_CONNECTION)
    : reservedProxyKey
      ? loaded.proxies.filter((proxy) => proxyEndpointKey(proxy) !== reservedProxyKey)
      : loaded.proxies;

  let target: URL;
  try {
    target = new URL(options.directUrl);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return { status: "fallback", reason: "proxy_unavailable" };
    }
  } catch {
    return { status: "fallback", reason: "proxy_unavailable" };
  }

  const groupId = String(options.downloadId || options.targetPath || randomUUID());
  const originKey = overloadKey(target, options.singleProxy ? reservedProxy : null);
  const unregisterGroup = sharedProxyCoordinator.registerGroup(groupId, originKey);
  const releaseConnections = sharedProxyConnections.retain(totalConnectionLimit);
  try {
  const normalized = {
    skipTlsVerify: Boolean(options.skipTlsVerify),
    verifyDiskReadback: Boolean(options.verifyDiskReadback),
    connectTimeoutMs: Math.max(1_000, Math.floor(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)),
    idleTimeoutMs: Math.max(2_000, Math.floor(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)),
    proxyAttempts: Math.max(1, Math.min(10, Math.floor(options.proxyAttempts ?? DEFAULT_PROXY_ATTEMPTS))),
    originRetryBaseMs: Math.max(1, Math.floor(options.originRetryBaseMs ?? 1_000)),
    originRetryBudgetMs: Math.max(0, Math.floor(options.originRetryBudgetMs ?? DEFAULT_ORIGIN_THROTTLE_RETRY_BUDGET_MS)),
    originNoProgressBudgetMs: Math.max(0, Math.floor(options.originNoProgressBudgetMs ?? DEFAULT_ORIGIN_NO_PROGRESS_BUDGET_MS))
  };
  let pendingBackoffWaits = 0;
  const withOriginBackoffWait: DiskOperation = async (operation) => {
    if (++pendingBackoffWaits === 1) options.onWaitingOnOriginBackoff?.(true);
    try { return await operation(); }
    finally { if (--pendingBackoffWaits === 0) options.onWaitingOnOriginBackoff?.(false); }
  };
  const announcedTotal = Math.max(0, Math.floor(options.announcedTotalBytes || 0));
  let targetTotalBytes: number;
  if (knownTotalBytes && knownTotalBytes > 0) {
    targetTotalBytes = knownTotalBytes;
  } else {
    const probe = await probeRangeSupport(target, poolKey, groupId, segmentProxies, options.signal, normalized, options.onTrafficBytes, placeholderTotal, withOriginBackoffWait, Boolean(options.singleProxy), originKey);
    if (probe.status === "unsupported") {
      return { status: "fallback", reason: "range_unsupported" };
    }
    if (probe.status === "unavailable") {
      return { status: "fallback", reason: "proxy_unavailable", ...(probe.errorCode ? { errorCode: probe.errorCode } : {}) };
    }
    if (probe.status === "origin_error") {
      return { status: "fallback", reason: "origin_http_error", httpStatus: probe.httpStatus, ...(probe.retryAfterMs ? { retryAfterMs: probe.retryAfterMs } : {}), ...(probe.linkError ? { linkError: probe.linkError } : {}) };
    }
    targetTotalBytes = probe.totalBytes;
  }

  const roundedTotal = knownTotalBytes ? 0 : targetTotalBytes;
  const tailIsOpen = looksLikeRoundedTotal(roundedTotal);
  let exactTotal: number | undefined;
  let acceptTotal: ((total: number) => boolean) | undefined = tailIsOpen
    ? (total) => {
      if (total === roundedTotal) return true;
      if (Math.abs(total - roundedTotal) > EXACT_REPRESENTATION_ROUNDING_TOLERANCE_BYTES) return false;
      exactTotal ??= total;
      return exactTotal === total;
    }
    : undefined;
  const minSegmentBytes = Math.max(1, Math.floor(options.minSegmentBytes ?? DEFAULT_MIN_SEGMENT_BYTES));
  const connections = Math.min(requestedConnections, segmentProxies.length, Math.floor(targetTotalBytes / minSegmentBytes));
  if (connections < 2) {
    return {
      status: "fallback",
      reason: segmentProxies.length < 2 ? "not_enough_proxies" : "file_too_small"
    };
  }

  await withDiskActivity(() => fs.promises.mkdir(path.dirname(options.targetPath), { recursive: true }));
  try {
    const targetStat = await withDiskActivity(() => fs.promises.stat(options.targetPath));
    if (targetStat.size > 0) {
      return { status: "fallback", reason: "segment_failed" };
    }
    await withDiskActivity(() => fs.promises.rm(options.targetPath, { force: true }));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String((error as NodeJS.ErrnoException).code || "")
      : "";
    if (code !== "ENOENT") {
      throw error;
    }
  }
  const tempPath = `${options.targetPath}.proxy-${process.pid}-${randomUUID()}.part`;
  let committedProgress = 0;
  let downloadLastProgressAt = Date.now();
  let downloadThrottledSince = 0;
  let tempCreated = false;
  let fileHandle: fs.promises.FileHandle | null = null;
  const latencyProbe = new DiskLatencyProbe(tempPath, sharedDiskLatencyMeter, () => sharedDiskWritePacer.getLimitBps() > 0);
  const updateProgress = (deltaBytes: number, _downloadedBytes: number, totalBytes: number): void => {
    committedProgress = Math.max(0, Math.min(totalBytes, committedProgress + deltaBytes));
    if (deltaBytes > 0) {
      downloadLastProgressAt = Date.now();
    }
    options.onProgress?.(deltaBytes, committedProgress, totalBytes);
  };

  try {
    await withDiskActivity(async () => {
    fileHandle = await fs.promises.open(tempPath, "wx+");
    tempCreated = true;
      if (await markFileSparse(tempPath)) sparseAllocations.ok += 1;
      else sparseAllocations.failed += 1;
      await runtimePerformance.measure("proxy.allocate", () => fileHandle!.truncate(targetTotalBytes));
    });

    const plannedBytes = tailIsOpen ? roundedTotal - ROUNDED_TOTAL_OPEN_TAIL_BYTES : targetTotalBytes;
    const segments = options.singleProxy
      ? buildSegments(plannedBytes, Math.min(connections, sharedProxyCoordinator.groupShare()), options.minSegmentBytes === undefined ? SINGLE_PROXY_MIN_SEGMENT_BYTES : minSegmentBytes, 1, Number.POSITIVE_INFINITY)
      : buildSegments(plannedBytes, connections, minSegmentBytes);
    const segmentController = new AbortController();
    const cascadeAbort = (): void => segmentController.abort("parent_abort");
    options.signal.addEventListener("abort", cascadeAbort, { once: true });
    const signal = AbortSignal.any([options.signal, segmentController.signal]);
    setMaxListeners(0, signal);

    let representationSeen: ProxyRepresentationSizes | undefined;
    const stats: ProxyTransferStats = { busyAnswers: 0, representationAnswers: 0, zeroRunChecks: 0, zeroRunsConfirmed: 0 };
    const otherRepresentationProxies = new Set<string>();
    const activeTransfers = new Set<ActiveSegmentTransfer>();
    const isThrottled = (): boolean => options.isSpeedLimited ? options.isSpeedLimited() : Boolean(options.throttle);
    const getLimitedBatchBytes = options.getLimitedBatchBytes
      ? (): number => options.getLimitedBatchBytes!(connections)
      : undefined;
    const hasExplicitSlowGuard = options.slowSegmentGraceMs !== undefined || options.slowSegmentMinBps !== undefined;
    const hasExplicitSlowMinBps = options.slowSegmentMinBps !== undefined;
    const allowSlowGuard = (options.isSpeedLimited ? true : !options.throttle) && (hasExplicitSlowGuard || (segmentProxies.length >= 4 && segmentProxies.length > connections));
    const configuredSlowMinBps = Math.max(1, Math.floor(options.slowSegmentMinBps ?? DEFAULT_SLOW_SEGMENT_MIN_BPS));
    const slowGuardBase: SlowSegmentGuardConfig = {
      graceMs: Math.max(100, Math.floor(options.slowSegmentGraceMs ?? DEFAULT_SLOW_SEGMENT_GRACE_MS)),
      minBps: configuredSlowMinBps,
      fastPoolMinBps: hasExplicitSlowMinBps ? configuredSlowMinBps : Math.max(configuredSlowMinBps, SLOW_PROXY_BPS_THRESHOLD),
      minRemainingBytes: Math.max(1, Math.floor(options.slowSegmentMinRemainingBytes ?? DEFAULT_SLOW_SEGMENT_MIN_REMAINING_BYTES)),
      hasFastPeers: () => sharedProxyCoordinator.hasFastHealthyPeers(),
      isThrottled
    };
    const recentSegmentRates: number[] = [];
    const getPeerMinBps = (own: ActiveSegmentTransfer): number => {
      const nowPerf = performance.now();
      const rates = [...recentSegmentRates];
      for (const peer of activeTransfers) {
        if (peer === own) continue;
        const activeMs = nowPerf - peer.startedAt - peer.suspendedMs;
        if (activeMs >= SINGLE_PROXY_PEER_MIN_ACTIVE_MS) rates.push((peer.received * 1_000) / activeMs);
      }
      if (rates.length < SINGLE_PROXY_PEER_MIN_COUNT) return 0;
      rates.sort((left, right) => left - right);
      return Math.min(slowGuardBase.fastPoolMinBps, rates[Math.floor(rates.length / 2)] * SINGLE_PROXY_SLOW_PEER_SHARE);
    };
    const hasExplicitTailSplit = options.tailSplitAfterMs !== undefined || options.tailSplitMinRemainingBytes !== undefined;
    const allowTailSplit = (options.isSpeedLimited ? true : !options.throttle) && (hasExplicitTailSplit || segmentProxies.length > connections);
    const tailSplitAfterMs = Math.max(50, Math.floor(options.tailSplitAfterMs ?? DEFAULT_TAIL_SPLIT_AFTER_MS));
    const tailSplitMinRemainingBytes = Math.max(2, Math.floor(options.tailSplitMinRemainingBytes ?? (options.singleProxy ? SINGLE_PROXY_SPLIT_MIN_REMAINING_BYTES : DEFAULT_TAIL_SPLIT_MIN_REMAINING_BYTES)));
    const tailSplitMinSliceBytes = Math.max(1, Math.floor(options.tailSplitMinSliceBytes ?? (options.singleProxy ? SINGLE_PROXY_SPLIT_MIN_SLICE_BYTES : DEFAULT_TAIL_SPLIT_MIN_SLICE_BYTES)));
    const tailSplitHeadroomBytes = Math.max(1, Math.floor(options.tailSplitHeadroomBytes ?? DEFAULT_TAIL_SPLIT_HEADROOM_BYTES));
    const tailSplitAlignBytes = Math.max(1, Math.floor(options.tailSplitAlignBytes ?? DEFAULT_TAIL_SPLIT_ALIGN_BYTES));
    const tailSplitMinEtaMs = Math.max(50, Math.floor(options.tailSplitMinEtaMs ?? DEFAULT_TAIL_SPLIT_MIN_ETA_MS));

    const tryStealTailSlice = (): Segment | null => {
      if (!allowTailSplit || isThrottled() || activeTransfers.size === 0) return null;
      if (sharedProxyCoordinator.isOriginThrottled(originKey)) return null;
      const nowPerf = performance.now();
      let best: ActiveSegmentTransfer | null = null;
      let bestSplitStart = 0;
      let bestRemaining = 0;
      for (const entry of activeTransfers) {
        if (entry.splitCount >= MAX_SPLITS_PER_SEGMENT) continue;
        const activeMs = (nowPerf - entry.startedAt) - entry.suspendedMs;
        if (activeMs < tailSplitAfterMs) continue;
        const remaining = entry.segment.end - (entry.segment.start + entry.received) + 1;
        if (remaining < tailSplitMinRemainingBytes) continue;
        const bps = activeMs > 0 ? (entry.received * 1_000) / activeMs : 0;
        const etaMs = bps > 0 ? (remaining * 1_000) / bps : Number.POSITIVE_INFINITY;
        if (etaMs < tailSplitMinEtaMs) continue;
        const minSplitOffset = entry.received + tailSplitHeadroomBytes;
        const preferredOffset = bps >= 2 * 1024 * 1024
          ? Math.max(minSplitOffset, entry.received + Math.floor(remaining / 2))
          : minSplitOffset;
        let alignedOffset = Math.ceil(preferredOffset / tailSplitAlignBytes) * tailSplitAlignBytes;
        let splitStart = entry.segment.start + alignedOffset;
        if (entry.segment.end - splitStart + 1 < tailSplitMinSliceBytes && preferredOffset > minSplitOffset) {
          alignedOffset = Math.ceil(minSplitOffset / tailSplitAlignBytes) * tailSplitAlignBytes;
          splitStart = entry.segment.start + alignedOffset;
        }
        if (splitStart <= entry.segment.start + entry.received) continue;
        const sliceBytes = entry.segment.end - splitStart + 1;
        if (sliceBytes < tailSplitMinSliceBytes) continue;
        if (remaining > bestRemaining) {
          best = entry;
          bestSplitStart = splitStart;
          bestRemaining = remaining;
        }
      }
      if (!best) return null;
      const stolenEnd = best.segment.end;
      best.segment.end = bestSplitStart - 1;
      best.splitCount += 1;
      stats.tailSplits = (stats.tailSplits || 0) + 1;
      const stolenSegment: Segment = { index: segments.length, start: bestSplitStart, end: stolenEnd };
      segments.push(stolenSegment);
      return stolenSegment;
    };

    const downloadSegment = async (segment: Segment, isTailSegment = false): Promise<number> => {
      const excluded = new Set<string>();
      let lastError: unknown = null;
      const attempts = proxyAttemptBudget(normalized.proxyAttempts, segmentProxies.length);
      let originFailures = 0;
      let throttledSince = 0;
      let throttleRetries = 0;
      let placeholderRetries = 0;
      let slowSegmentAborts = 0;
      let refusedSince = 0;
      for (let attempt = 0; attempt < attempts && originFailures < normalized.proxyAttempts; attempt += 1) {
        if (signal.aborted) {
          throw abortError();
        }
        for (const key of otherRepresentationProxies) excluded.add(key);
        const preferFastOnly = isTailSegment || slowSegmentAborts > 0;
        const acquireLease = () => runtimePerformance.measure("proxy.wait", () => sharedProxyCoordinator.acquire(poolKey, groupId, segmentProxies, excluded, signal, preferFastOnly));
        let lease = await (options.singleProxy && sharedProxyCoordinator.isConnectPaused(originKey) ? withOriginBackoffWait(acquireLease) : acquireLease());
        if (!lease) {
          break;
        }
        const primaryProxy = lease.proxy;
        excluded.add(proxyEndpointKey(primaryProxy));
        let attemptProgress = 0;
        const startedAt = Date.now();
        let transferDurationMs = 0;
        const activeTransfer: ActiveSegmentTransfer = {
          segment,
          received: 0,
          startedAt: performance.now(),
          suspendedMs: 0,
          splitCount: 0
        };
        activeTransfers.add(activeTransfer);
        const slowGuard = allowSlowGuard && slowSegmentAborts < DEFAULT_SLOW_SEGMENT_MAX_ABORTS && attempt + 1 < attempts
          ? options.singleProxy ? { ...slowGuardBase, getMinBps: () => getPeerMinBps(activeTransfer) } : slowGuardBase
          : undefined;
        try {
          const outcome = await downloadSegmentOnce(
            target,
            fileHandle!,
            segment,
            primaryProxy,
            signal,
            normalized,
            {
              waitWhilePaused: options.waitWhilePaused,
              throttle: options.throttle,
              isSpeedLimited: options.isSpeedLimited,
              withDiskActivity,
              withDiskPacing,
              getLimitedBatchBytes,
              latencyProbe,
              onTrafficBytes: options.onTrafficBytes,
              onTransferWritten: () => {
                transferDurationMs = Math.max(1, Date.now() - startedAt);
                activeTransfers.delete(activeTransfer);
                lease?.releaseSlot();
              },
              onProgress: (deltaBytes, downloadedBytes, totalBytes) => {
                attemptProgress += deltaBytes;
                updateProgress(deltaBytes, downloadedBytes, totalBytes);
              }
            },
            targetTotalBytes,
            () => committedProgress,
            activeTransfer,
            slowGuard,
            options.singleProxy ? () => {
              sharedProxyCoordinator.reportConnected(originKey);
            } : undefined,
            acceptTotal
          );
          activeTransfers.delete(activeTransfer);
          downloadThrottledSince = 0;
          refusedSince = 0;
          downloadLastProgressAt = Date.now();
          const durationMs = transferDurationMs || Math.max(1, Date.now() - startedAt);
          recentSegmentRates.push((outcome.bytes * 1_000) / Math.max(1, durationMs - activeTransfer.suspendedMs));
          if (recentSegmentRates.length > SINGLE_PROXY_RECENT_RATES) recentSegmentRates.shift();
          lease.release({
            succeeded: true,
            transferredBytes: outcome.bytes,
            durationMs,
            throttled: activeTransfer.suspendedMs > durationMs * THROTTLED_TRANSFER_SHARE
          });
          lease = null;

          if (outcome.suspiciousZeroRanges.length > 0) {
            lease = await runtimePerformance.measure("proxy.wait", () => sharedProxyCoordinator.acquire(poolKey, groupId, segmentProxies, excluded, signal, true));
            if (!lease) {
              throw new Error("proxy_zero_run_verification_unavailable");
            }
            const verificationStartedAt = Date.now();
            let verificationBytes = 0;
            for (const { joined, parts } of joinNearbyRanges(outcome.suspiciousZeroRanges, options.singleProxy ? ZERO_RUN_JOIN_GAP_BYTES : -1)) {
              stats.zeroRunChecks += parts.length;
              const verification = await readRangeOnce(
                target,
                lease.proxy,
                joined,
                targetTotalBytes,
                signal,
                normalized,
                (bytes) => {
                  verificationBytes += bytes;
                  options.onTrafficBytes?.(bytes);
                },
                acceptTotal
              );
              const suspiciousRange = parts.find(({ start }) => !timingSafeEqual(verification.subarray(start - joined.start, start - joined.start + SUSPICIOUS_ZERO_RUN_BYTES), ZERO_RUN_SENTINEL));
              if (!suspiciousRange) {
                stats.zeroRunsConfirmed += parts.length;
              } else {
                lease.release({
                  succeeded: true,
                  transferredBytes: verificationBytes,
                  durationMs: Math.max(1, Date.now() - verificationStartedAt)
                });
                lease = null;
                sharedProxyCoordinator.reportContentMismatch(primaryProxy);
                throw new SegmentValidationError(
                  "zero_run_mismatch",
                  suspiciousRange.start,
                  suspiciousRange.end,
                  segment
                );
              }
            }
            lease.release({
              succeeded: true,
              transferredBytes: verificationBytes,
              durationMs: Math.max(1, Date.now() - verificationStartedAt)
            });
            lease = null;
          }

          return outcome.bytes;
        } catch (error) {
          activeTransfers.delete(activeTransfer);
          const refusedConnection = Boolean(options.singleProxy) && !signal.aborted && isRefusedConnection(error);
          const originError = error instanceof OriginHttpError && error.statusCode !== 407;
          const representationChanged = error instanceof Error && error.message === "proxy_representation_changed";
          const isSlowStall = error instanceof Error && error.message === "proxy_slow_segment_stall";
          if (isSlowStall) {
            slowSegmentAborts += 1;
            stats.slowSegmentAborts = (stats.slowSegmentAborts || 0) + 1;
          }
          if (representationChanged) stats.representationAnswers += 1;
          if (error instanceof OriginHttpError && (error.statusCode === 503 || error.statusCode === 429)) stats.busyAnswers += 1;
          const exactTotalAvailable = error instanceof RepresentationChangedError
            && targetTotalBytes === announcedTotal
            && isPlaceholderFor(announcedTotal, error.receivedTotal);
          const transientPlaceholderResponse = error instanceof RepresentationChangedError
            && error.receivedTotal === announcedTotal
            && isPlaceholderFor(announcedTotal, targetTotalBytes);
          if (error instanceof RepresentationChangedError) {
            if (exactTotalAvailable) representationSeen = { expectedTotal: error.expectedTotal, receivedTotal: error.receivedTotal };
            else representationSeen ??= { expectedTotal: error.expectedTotal, receivedTotal: error.receivedTotal };
            if (!transientPlaceholderResponse) {
              otherRepresentationProxies.add(proxyEndpointKey(primaryProxy));
            }
          }
          const droppedWhileThrottled = !isSlowStall
            && !(error instanceof SegmentValidationError)
            && !isDiskError(error)
            && activeTransfer.suspendedMs >= THROTTLED_DROP_MIN_WAIT_MS
            && activeTransfer.suspendedMs > (Date.now() - startedAt) * THROTTLED_TRANSFER_SHARE;
          if (refusedConnection) sharedProxyCoordinator.reportConnectionRefused(originKey);
          lease?.release({ succeeded: originError || representationChanged || droppedWhileThrottled || refusedConnection || signal.aborted, reason: proxyFailureCode(error) });
          lease = null;
          if (options.singleProxy && !normalized.verifyDiskReadback && !signal.aborted && !isDiskError(error) && !(error instanceof SegmentValidationError)) {
            const suspiciousStart = activeTransfer.suspiciousZeroRanges?.[0]?.start ?? Number.POSITIVE_INFINITY;
            const keptBytes = Math.min(attemptProgress, suspiciousStart - segment.start);
            if (keptBytes >= SINGLE_PROXY_KEEP_MIN_BYTES) {
              segment.start += keptBytes;
              attemptProgress -= keptBytes;
              attempt -= 1;
              excluded.clear();
            }
          }
          if (refusedConnection) {
            stats.busyAnswers += 1;
            refusedSince ||= Date.now();
            lastError = error;
            if (Date.now() - Math.max(refusedSince, downloadLastProgressAt) < CONNECT_REFUSED_BUDGET_MS) {
              excluded.delete(proxyEndpointKey(primaryProxy));
              attempt -= 1;
              continue;
            }
            throw new OriginHttpError(503);
          }
          if (attemptProgress > 0) {
            updateProgress(-attemptProgress, committedProgress - attemptProgress, targetTotalBytes);
            await latencyProbe.settle();
          }
          if (originError && error.linkError) throw error;
          if (originError) {
            sharedProxyCoordinator.reportOriginStatus(error.statusCode, originKey, startedAt);
            const now = Date.now();
            if ((error.statusCode === 503 || error.statusCode === 429 || error.statusCode === 502 || error.statusCode === 504) && !options.signal.aborted) {
              throttledSince ||= now;
              downloadThrottledSince ||= now;
              const noProgressBudgetMs = normalized.originNoProgressBudgetMs;
              const stalledWithoutProgress = noProgressBudgetMs > 0
                && (options.originRetryBudgetMs === undefined || options.originNoProgressBudgetMs !== undefined)
                && now - downloadLastProgressAt >= noProgressBudgetMs
                && now - downloadThrottledSince >= noProgressBudgetMs;
              if (!stalledWithoutProgress && now - throttledSince < normalized.originRetryBudgetMs) {
                throttleRetries += 1;
                excluded.delete(proxyEndpointKey(primaryProxy));
                attempt -= 1;
                lastError = error;
                const expDelayMs = Math.min(ORIGIN_THROTTLE_MAX_DELAY_MS, normalized.originRetryBaseMs * 2 ** Math.min(throttleRetries - 1, 6));
                const serverDelayMs = error.retryAfterMs > 0 ? Math.min(ORIGIN_THROTTLE_MAX_DELAY_MS, error.retryAfterMs) : 0;
                const delayMs = Math.max(expDelayMs, serverDelayMs);
                await withOriginBackoffWait(() => waitWithSignal(delayMs + Math.floor(Math.random() * Math.min(500, delayMs)), signal));
                continue;
              }
              if (stalledWithoutProgress) {
                lastError = error;
                originFailures = normalized.proxyAttempts;
                break;
              }
            }
            originFailures += 1;
          }
          if (transientPlaceholderResponse && !options.signal.aborted && placeholderRetries < PLACEHOLDER_SEGMENT_RETRY_DELAYS_MS.length) {
            placeholderRetries += 1;
            attempt -= 1;
            lastError = error;
            if (excluded.size >= segmentProxies.length) {
              excluded.clear();
            }
            const delayMs = PLACEHOLDER_SEGMENT_RETRY_DELAYS_MS[placeholderRetries - 1];
            await withOriginBackoffWait(() => waitWithSignal(delayMs, signal));
            continue;
          }
          if (options.signal.aborted || isDiskError(error) || isOriginCertificateError(error) || exactTotalAvailable) {
            throw error;
          }
          if (error instanceof SegmentValidationError) {
            try {
              options.onValidationRetry?.({
                reason: error.reason,
                rangeStart: error.rangeStart,
                rangeEnd: error.rangeEnd,
                segmentStart: error.segment.start,
                segmentEnd: error.segment.end
              });
            } catch {
            }
          }
          lastError = error;
          if (!originError && !isSlowStall && attempt >= 2 && attempt + 1 < attempts && !signal.aborted) {
            await withOriginBackoffWait(() => waitWithSignal(150 + Math.floor(Math.random() * 350), signal));
          }
        }
      }
      throw lastError || new Error("proxy_segment_failed");
    };

    const initialSegmentCount = segments.length;
    let nextSegmentIndex = 0;
    let inFlightSegmentWorkers = 0;
    let standbyHelpers = 0;
    const standbyWaiters = new Set<() => void>();
    const wakeTailStandby = (): void => {
      for (const wake of standbyWaiters) wake();
      standbyWaiters.clear();
    };
    const waitForTailRetry = (ms: number): Promise<void> => new Promise((resolve) => {
      if (signal.aborted || inFlightSegmentWorkers === 0) {
        resolve();
        return;
      }
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        standbyWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      signal.addEventListener("abort", finish, { once: true });
      standbyWaiters.add(finish);
    });
    const tailPollMs = Math.min(500, Math.max(40, Math.floor(tailSplitAfterMs / 2)));
    const maxStandbyHelpers = Math.min(2, Math.max(1, Math.min(connections, initialSegmentCount) - 1));

    const tasks = Array.from({ length: Math.min(connections, initialSegmentCount) }, async () => {
      let downloadedBytes = 0;
      while (!signal.aborted) {
        let segment: Segment | null = null;
        let isTail = false;
        if (nextSegmentIndex < initialSegmentCount) {
          const segmentIndex = nextSegmentIndex;
          nextSegmentIndex += 1;
          segment = segments[segmentIndex];
          isTail = initialSegmentCount - segmentIndex <= connections;
        } else {
          segment = tryStealTailSlice();
          isTail = true;
        }
        if (!segment) {
          if (allowTailSplit && inFlightSegmentWorkers > 0 && standbyHelpers < Math.min(maxStandbyHelpers, inFlightSegmentWorkers)) {
            standbyHelpers += 1;
            try {
              await waitForTailRetry(tailPollMs);
            } finally {
              standbyHelpers = Math.max(0, standbyHelpers - 1);
            }
            continue;
          }
          break;
        }
        inFlightSegmentWorkers += 1;
        try {
          downloadedBytes += await downloadSegment(segment, isTail);
        } finally {
          inFlightSegmentWorkers = Math.max(0, inFlightSegmentWorkers - 1);
          if (inFlightSegmentWorkers === 0) {
            wakeTailStandby();
          }
        }
      }
      return downloadedBytes;
    });

    const guardedTasks = tasks.map((task) => task.catch((error) => {
      segmentController.abort("segment_failed");
      throw error;
    }));
    const settled = await Promise.allSettled(guardedTasks);
    options.signal.removeEventListener("abort", cascadeAbort);
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) {
      if (options.signal.aborted) {
        throw abortError();
      }
      if (isDiskError(failed.reason)) {
        throw failed.reason;
      }
      const originFailure = settled.find((result): result is PromiseRejectedResult => (
        result.status === "rejected" && result.reason instanceof OriginHttpError
      ));
      if (originFailure) {
        const originErr = originFailure.reason as OriginHttpError;
        return {
          status: "fallback",
          reason: "origin_http_error",
          httpStatus: originErr.statusCode,
          ...(originErr.retryAfterMs > 0 ? { retryAfterMs: originErr.retryAfterMs } : {}),
          ...(originErr.linkError ? { linkError: originErr.linkError } : {})
        };
      }
      const primaryFailure = settled.find((result): result is PromiseRejectedResult => (
        result.status === "rejected" && !String(result.reason).includes("aborted:proxy_download")
      ));
      return {
        status: "fallback",
        reason: "segment_failed",
        errorCode: proxyFailureCode((primaryFailure || failed).reason),
        ...(representationSeen ? { representation: representationSeen } : {})
      };
    }

    if (options.signal.aborted) {
      throw abortError();
    }
    if (tailIsOpen) {
      targetTotalBytes = exactTotal ?? roundedTotal;
      acceptTotal = undefined;
      for (let attempt = 1; ; attempt += 1) {
        await withDiskActivity(() => fileHandle!.truncate(targetTotalBytes));
        try {
          await downloadSegment({ index: segments.length, start: plannedBytes, end: targetTotalBytes - 1 });
          break;
        } catch (error) {
          if (options.signal.aborted) throw error;
          const seenTotal = error instanceof RepresentationChangedError ? error.receivedTotal : 0;
          if (attempt >= ROUNDED_TOTAL_TAIL_ATTEMPTS || Math.abs(seenTotal - roundedTotal) > EXACT_REPRESENTATION_ROUNDING_TOLERANCE_BYTES) throw error;
          targetTotalBytes = seenTotal;
        }
      }
    }

    return await withDiskActivity(async () => {
    if (normalized.verifyDiskReadback) {
      await runtimePerformance.measure("proxy.flush", () => fileHandle!.datasync());
    }
    const finalStat = await fileHandle!.stat();
    if (finalStat.size !== targetTotalBytes) {
      return { status: "fallback", reason: "segment_failed" } as const;
    }
    await latencyProbe.close();
    await runtimePerformance.measure("proxy.close", () => fileHandle!.close());
    fileHandle = null;
    if (options.signal.aborted) {
      throw abortError();
    }
    await runtimePerformance.measure("proxy.commit", () => fs.promises.rename(tempPath, options.targetPath));
    tempCreated = false;
    return { status: "completed", totalBytes: targetTotalBytes, connections: Math.min(connections, initialSegmentCount), stats } as const;
    });
  } catch (error) {
    if (options.signal.aborted || String(error).includes("aborted:proxy_download")) {
      throw abortError();
    }
    if (isDiskError(error)) {
      throw error;
    }
    return { status: "fallback", reason: "segment_failed", errorCode: proxyFailureCode(error) };
  } finally {
    await latencyProbe.close();
    if (fileHandle) {
      await withDiskActivity(() => runtimePerformance.measure("proxy.close", () => fileHandle!.close()));
      fileHandle = null;
    }
    if (tempCreated) {
      try {
        await withDiskActivity(() => fs.promises.rm(tempPath, { force: true }));
      } catch {
      }
    }
    if (committedProgress > 0 && tempCreated) {
      updateProgress(-committedProgress, 0, targetTotalBytes);
    }
  }
  } finally {
    releaseConnections();
    unregisterGroup();
  }
}
