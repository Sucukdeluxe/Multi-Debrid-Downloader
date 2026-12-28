import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { SAMPLE_DIR_NAMES, SAMPLE_TOKEN_RE, SAMPLE_VIDEO_EXTENSIONS } from "./constants";
import { toWindowsLongPathIfNeeded } from "./fs-retry";
import { MATROSKA_MAX_TAIL_BYTES, planMatroskaStream, readKeptTracksDuration, restoreTrailingMatroskaMetadata } from "./matroska-metadata";
import { execFileHosted, spawnHostedPipeline, type HostedChildProcess, type HostedPipelineCommand, type HostedPipelineOptions, type HostedPipelineTransfer } from "./process-host";
import { acquireAffinitySlot } from "./win-io-priority";
import {
  buildFfmpegRemuxArgs,
  hasDualLangMarker,
  isRemuxableVideoFile,
  looksLikeGermanRelease,
  parseFfprobeAudioStreams,
  pickAudioTrack,
  renameWithRetry,
  resolveVideoTooling,
  runVideoProcess,
  type GermanAudioMode
} from "./video-processor";

const PROBE_HEAD_BYTES = 8 * 1024 * 1024;
const STREAM_PIPELINE_HIGH_WATER_MARK = 1024 * 1024;
const DIRECT_PIPE_PROGRESS_POLL_MS = 350;
const STEP_BASE_TIMEOUT_MS = 60_000;
const STEP_TIMEOUT_PER_GIB_MS = 15_000;
const STEP_MAX_TIMEOUT_MS = 600_000;
const VERIFY_ATTEMPTS = 2;
const GIBIBYTE = 1024 ** 3;
const LIST_MAX_BYTES = 16 * 1024 * 1024;
const CLOSE_GRACE_MS = 10_000;
const OUTPUT_TEXT_LIMIT = 16 * 1024;

export const STREAMED_SKIP_CACHE_THRESHOLD = 2;

export class StreamedAudioSkipCache {
  private reason: string | null = null;
  private consecutive = 0;

  public getCachedReason(): string | null {
    return this.consecutive >= STREAMED_SKIP_CACHE_THRESHOLD ? this.reason : null;
  }

  public recordTrailingMetadataSkip(reason: string): void {
    if (this.consecutive >= STREAMED_SKIP_CACHE_THRESHOLD && this.reason === reason) return;
    if (this.reason === reason) {
      this.consecutive += 1;
    } else {
      this.reason = reason;
      this.consecutive = 1;
    }
  }

  public resetStreak(): void {
    if (this.consecutive >= STREAMED_SKIP_CACHE_THRESHOLD) return;
    this.reason = null;
    this.consecutive = 0;
  }
}

export interface RarListingEntry {
  name: string;
  size: number;
  modifiedAt: Date | null;
  compressionMethod?: number;
}

export interface CleanedVideo {
  fileName: string;
  size: number;
  ino: bigint;
  keptTrackIndex: number;
  totalAudioTracks: number;
  audioLanguages: string[];
  reason: string;
}

export interface AudioCleanupDuringExtraction {
  mode: GermanAudioMode;
  resolveFinalName: (relativePath: string, size: number) => string | null;
  onCleaned: (video: CleanedVideo) => void;
  skipCache?: StreamedAudioSkipCache;
}

export type StreamedExtractionOutcome = "success" | "crc_error" | "error" | "aborted" | "timeout";

export interface StreamedExtractionRequest {
  command: string;
  switches: string[];
  archivePath: string;
  archiveBytes: number;
  outputDir: string;
  relativeRoot: string;
  passwords: string[];
  cleanup: AudioCleanupDuringExtraction;
  timeoutMs: number;
  signal?: AbortSignal;
  cpuPriority?: string;
  isUnencrypted: () => Promise<boolean>;
  existingOutputSize?: (relativePath: string) => Promise<number | null>;
  terminate: (child: HostedChildProcess) => void;
  onExtractorOutput: (text: string) => void;
  onProgressPercent?: (percent: number) => void;
  onPhase?: (phase: "audio_tracks" | "extracting" | "verify_output") => void;
  onLog: (level: "INFO" | "WARN", message: string) => void;
  beginAttempt: (password: string) => (outcome: StreamedExtractionOutcome) => void;
}

export interface StreamedExtractionResult {
  password: string;
  outputPath: string;
  video: CleanedVideo;
}

function parseModifiedAt(value: string): Date | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?$/);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  return new Date(year, month - 1, day, hour, minute, second, Number((match[7] || "0").padEnd(3, "0").slice(0, 3)));
}

export function parseRarListing(text: string): RarListingEntry[] {
  const entries = new Map<string, RarListingEntry>();
  let values: string[] = [];
  const finishEntry = (): void => {
    const [name, ...details] = values;
    values = [];
    const size = details.find(value => /^\d+$/.test(value));
    if (!name || size === undefined || entries.has(name)) return;
    const entry: RarListingEntry = {
      name,
      size: Number(size),
      modifiedAt: details.map(parseModifiedAt).find(Boolean) ?? null
    };
    const methodMatch = details.map(value => value.match(/(?:^|\s)-m([0-5])(?:\s|$)/i)).find(Boolean);
    if (methodMatch) {
      entry.compressionMethod = Number(methodMatch[1]);
    }
    entries.set(name, entry);
  };
  for (const line of text.split(/\r?\n/)) {
    const detail = line.match(/^\s+[^:]+: (.*)$/);
    if (detail) values.push(detail[1]);
    else finishEntry();
  }
  finishEntry();
  return [...entries.values()];
}

function isSafeArchiveName(name: string): boolean {
  return !/[*?"<>|:\uFFFD\u0000-\u001f]/.test(name)
    && !/^[-@\\/]/.test(name)
    && !name.split(/[\\/]/).some(part => part === "" || part === "." || part === "..");
}

function passwordSwitch(password: string): string {
  return password ? `-p${password}` : "-p-";
}

export function streamedCleanupStepTimeoutMs(archiveBytes: number): number {
  const gibibytes = Math.max(0, Number(archiveBytes) || 0) / GIBIBYTE;
  return Math.min(STEP_MAX_TIMEOUT_MS, STEP_BASE_TIMEOUT_MS + Math.ceil(gibibytes * STEP_TIMEOUT_PER_GIB_MS));
}

function isSampleVideo(name: string): boolean {
  const { base, name: stem, dir } = path.win32.parse(name);
  return SAMPLE_TOKEN_RE.test(base)
    || /[._\-]s$/i.test(stem)
    || SAMPLE_DIR_NAMES.has(path.win32.basename(dir).toLowerCase());
}

type StepTimings = { listMs: number; probeMs: number; streamMs: number; verifyMs: number };

async function measureStep<T>(timings: StepTimings, step: keyof StepTimings, action: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await action();
  } finally {
    timings[step] += Math.round(performance.now() - startedAt);
  }
}

function describeTimings(timings: StepTimings): string {
  return Object.entries(timings).map(([step, duration]) => `${step}=${duration}`).join(", ");
}

export function describeSkippedAudioCleanup(archivePath: string, reason: string): string {
  return `Tonspur-Bereinigung beim Entpacken nicht genutzt: archive=${path.basename(archivePath)}, Grund=${reason}`;
}

type ArchiveListing = { entries: RarListingEntry[] | null; timedOut: boolean };

async function listArchive(request: StreamedExtractionRequest, password: string): Promise<ArchiveListing> {
  const args = ["lt", "-v", "-scFr", "-cfg-", passwordSwitch(password), "-y", "-@", "--", request.archivePath];
  const timeout = streamedCleanupStepTimeoutMs(request.archiveBytes);
  return await new Promise((resolve) => {
    execFileHosted(request.command, args, {
      windowsHide: true, timeout, maxBuffer: LIST_MAX_BYTES, encoding: "utf8", signal: request.signal, cpuPriority: request.cpuPriority
    }, (error, stdout) => {
      resolve({ entries: error ? null : parseRarListing(stdout), timedOut: error?.killed === true });
    });
  });
}

type PipelineRun = {
  sourceCode: number | null;
  targetCode: number | null;
  sourceError: string;
  targetOutput: string;
  targetError: string;
  timedOut: boolean;
  transfer: HostedPipelineTransfer;
};

async function runPipeline(
  request: StreamedExtractionRequest,
  source: HostedPipelineCommand,
  target: HostedPipelineCommand,
  options: HostedPipelineOptions,
  timeoutMs: number,
  onSourceOutput?: (text: string) => void
): Promise<PipelineRun> {
  if (request.signal?.aborted) throw new Error("aborted:extract");
  const pipeline = spawnHostedPipeline(source, target, options);
  const text = { sourceError: "", targetOutput: "", targetError: "" };
  const collect = (key: keyof typeof text) => (chunk: unknown): void => {
    text[key] = (text[key] + String(chunk ?? "")).slice(-OUTPUT_TEXT_LIMIT);
  };
  pipeline.source.stderr.on("data", (chunk) => {
    collect("sourceError")(chunk);
    onSourceOutput?.(String(chunk ?? ""));
  });
  pipeline.target.stdout.on("data", collect("targetOutput"));
  pipeline.target.stderr.on("data", collect("targetError"));
  pipeline.source.on("error", (error) => collect("sourceError")(error));
  pipeline.target.on("error", (error) => collect("targetError")(error));

  let sourceClosed = false;
  let targetClosed = false;
  let timedOut = false;
  let releaseGrace = (): void => {};
  let graceTimer: NodeJS.Timeout | undefined;
  const graceExpired = new Promise<void>((resolve) => { releaseGrace = resolve; });
  const terminate = (): void => {
    if (!sourceClosed) request.terminate(pipeline.source);
    if (!targetClosed) request.terminate(pipeline.target);
    graceTimer ??= setTimeout(releaseGrace, CLOSE_GRACE_MS);
  };
  const closed = (child: HostedChildProcess, onClosed: (code: number | null) => void): Promise<number | null> => new Promise((resolve) => {
    child.once("close", (code: number | null) => {
      onClosed(code);
      resolve(code);
    });
  });
  const sourceExit = closed(pipeline.source, () => { sourceClosed = true; });
  const targetExit = closed(pipeline.target, (code) => {
    targetClosed = true;
    if (code !== 0 && !sourceClosed) request.terminate(pipeline.source);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  request.signal?.addEventListener("abort", terminate, { once: true });
  if (request.signal?.aborted) terminate();
  try {
    const finished = Promise.all([sourceExit, targetExit, pipeline.transfer]);
    const result = await Promise.race([finished, graceExpired.then(() => null)]);
    if (request.signal?.aborted) throw new Error("aborted:extract");
    const [sourceCode, targetCode, transfer] = result ?? [null, null, { bytes: 0, delivered: 0, head: Buffer.alloc(0), tail: Buffer.alloc(0), directPipe: false }];
    return { sourceCode, targetCode, timedOut, transfer, ...text };
  } finally {
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    request.signal?.removeEventListener("abort", terminate);
  }
}

function readDuration(ffprobeJson: string): number {
  try {
    return Number((JSON.parse(ffprobeJson) as { format?: { duration?: string } }).format?.duration);
  } catch {
    return Number.NaN;
  }
}

function isSameDuration(seconds: number, expected: number): boolean {
  return Math.abs(seconds - expected) <= Math.max(2, expected * 0.01);
}

function lastMessage(text: string): string {
  const lines = text.replace(/[\b]+/g, "\n").split(/\r?\n/)
    .map(line => line.replace(/\s*\d{1,3}%/g, "").trim())
    .filter(line => line && !/^\.{3}/.test(line));
  return lines.slice(-2).join(" | ").slice(0, 400);
}

type VerifyOutputResult = { problem: string; durationMismatch: boolean };

async function verifyOutput(ffprobe: string, filePath: string, expectedSeconds: number, keptTracksSeconds: number, request: StreamedExtractionRequest): Promise<VerifyOutputResult> {
  const probeOutput = () => runVideoProcess(ffprobe, [
    "-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", filePath
  ], { signal: request.signal, timeoutMs: streamedCleanupStepTimeoutMs(request.archiveBytes), cpuPriority: request.cpuPriority });
  let probe = await probeOutput();
  for (let attempt = 1; probe.timedOut && attempt < VERIFY_ATTEMPTS; attempt += 1) probe = await probeOutput();
  if (probe.aborted) throw new Error("aborted:extract");
  if (probe.timedOut) return { problem: "Prüfung der Ausgabe nicht rechtzeitig fertig", durationMismatch: false };
  if (!probe.ok) return { problem: `Ausgabe nicht lesbar: ${lastMessage(probe.stderr)}`, durationMismatch: false };
  const types = ((JSON.parse(probe.stdout) as { streams?: Array<{ codec_type?: string }> }).streams || []).map(stream => stream.codec_type);
  if (types.join(",") !== "video,audio") return { problem: `unerwartete Spuren in der Ausgabe: ${types.join(",")}`, durationMismatch: false };
  const seconds = readDuration(probe.stdout);
  if (Number.isFinite(expectedSeconds) && !isSameDuration(seconds, expectedSeconds) && !isSameDuration(seconds, keptTracksSeconds)) {
    return { problem: `Laufzeit weicht ab: ${seconds} statt ${expectedSeconds} Sekunden`, durationMismatch: true };
  }
  return { problem: "", durationMismatch: false };
}

type StreamSelection = {
  password: string;
  entries: RarListingEntry[];
  video: RarListingEntry;
  audioRelIndex: number;
  audioReason: string;
  audioLanguages: string[];
  tailBytes: number;
  hasTrailingTags: boolean;
  hasTrailingChapters: boolean;
  expectTrailingChapters: boolean;
  expectTrailingSeekHead: boolean;
  tagsTailBytes: number;
  seconds: number;
  head: Buffer;
};

function printArguments(request: StreamedExtractionRequest, password: string, name: string, affinityMask?: number): HostedPipelineCommand {
  return {
    command: request.command,
    cpuPriority: request.cpuPriority,
    affinityMask,
    args: ["p", "-ierr", "-scFr", "-cfg-", passwordSwitch(password), "-y", ...request.switches, "-@", "--", request.archivePath, name]
  };
}

async function selectStream(request: StreamedExtractionRequest, ffprobe: string, timings: StepTimings): Promise<StreamSelection | null> {
  const keepPreviousWay = (reason: string): null => {
    request.onLog("INFO", `${describeSkippedAudioCleanup(request.archivePath, reason)}, ${describeTimings(timings)}`);
    return null;
  };
  const nothingToClean = (reason: string): null => {
    request.onLog("INFO", `Tonspur-Bereinigung beim Entpacken nicht nötig: archive=${path.basename(request.archivePath)}, Grund=${reason}, ${describeTimings(timings)}`);
    return null;
  };
  const cachedSkipReason = request.cleanup.skipCache?.getCachedReason();
  if (cachedSkipReason) {
    return keepPreviousWay(`${cachedSkipReason} (Paket-Cache)`);
  }
  let entries: RarListingEntry[] | null = null;
  for (const password of request.passwords) {
    if (!entries) {
      const listing = await measureStep(timings, "listMs", () => listArchive(request, password));
      if (request.signal?.aborted) throw new Error("aborted:extract");
      if (listing.timedOut) return keepPreviousWay("Archivliste nicht rechtzeitig lesbar");
      entries = listing.entries;
    }
    if (!entries) {
      if (await request.isUnencrypted()) return keepPreviousWay("Archivliste nicht lesbar");
      continue;
    }
    const videos = entries.filter(entry => SAMPLE_VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) && !isSampleVideo(entry.name));
    if (videos.length === 0) return nothingToClean("kein Video im Archiv");
    const relativePaths = videos.map(entry => path.join(request.relativeRoot, entry.name));
    const finalNames = videos.map((entry, index) => request.cleanup.resolveFinalName(relativePaths[index], entry.size));
    if (!finalNames.some(name => name && isRemuxableVideoFile(name) && hasDualLangMarker(name))) return nothingToClean("Zielname ohne .DL.-Kennung");
    if (videos.length > 1) return keepPreviousWay(`${videos.length} Videos im Archiv`);
    const video = videos[0];
    const finalName = String(finalNames[0]);
    const container = path.extname(video.name).toLowerCase();
    if (container !== ".mkv") return keepPreviousWay(`Container ${container} nicht unterstützt`);
    if (video.size <= 0) return keepPreviousWay("Videogröße im Archiv unbekannt");
    if (!isSafeArchiveName(video.name)) return keepPreviousWay("Dateiname im Archiv nicht unterstützt");
    if (await request.existingOutputSize?.(relativePaths[0]) === video.size) return keepPreviousWay("unbereinigte Ausgabe bereits vorhanden");

    const probe = await measureStep(timings, "probeMs", () => runPipeline(request, printArguments(request, password, video.name), {
      command: ffprobe,
      cpuPriority: request.cpuPriority,
      args: ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index:stream_tags=language,title:format=duration", "-of", "json", "-i", "pipe:0"]
    }, { headBytes: PROBE_HEAD_BYTES, stopSourceWithTarget: true, highWaterMark: STREAM_PIPELINE_HIGH_WATER_MARK }, streamedCleanupStepTimeoutMs(request.archiveBytes)));
    if (probe.timedOut) return keepPreviousWay("Tonspuren nicht rechtzeitig lesbar");
    const streams = probe.targetCode === 0 ? parseFfprobeAudioStreams(probe.targetOutput) : [];
    if (streams.length === 0) {
      if (await request.isUnencrypted()) return keepPreviousWay("Tonspuren im Archiv nicht lesbar");
      continue;
    }
    const decision = pickAudioTrack(streams, request.cleanup.mode, looksLikeGermanRelease(finalName));
    if (decision.action !== "remux") {
      request.cleanup.skipCache?.resetStreak();
      return nothingToClean(decision.reason);
    }
    const plan = planMatroskaStream(probe.transfer.head, video.size);
    if (!plan.ok) {
      if (plan.code === "trailing_metadata") {
        request.cleanup.skipCache?.recordTrailingMetadataSkip(plan.reason);
      } else {
        request.cleanup.skipCache?.resetStreak();
      }
      return keepPreviousWay(plan.reason);
    }
    request.cleanup.skipCache?.resetStreak();
    return {
      password, entries, video,
      audioRelIndex: decision.audioRelIndex,
      audioReason: decision.reason,
      audioLanguages: streams.map(stream => stream.language.trim() || "und"),
      tailBytes: plan.tailBytes,
      hasTrailingTags: plan.hasTrailingTags,
      hasTrailingChapters: plan.hasTrailingChapters,
      expectTrailingChapters: plan.expectTrailingChapters,
      expectTrailingSeekHead: plan.expectTrailingSeekHead,
      tagsTailBytes: plan.tagsTailBytes,
      seconds: readDuration(probe.targetOutput),
      head: probe.transfer.head
    };
  }
  return keepPreviousWay("kein passendes Passwort");
}

export async function extractVideoWithSingleAudioTrack(request: StreamedExtractionRequest): Promise<StreamedExtractionResult | null> {
  const tooling = await resolveVideoTooling();
  if (!tooling) {
    request.onLog("INFO", describeSkippedAudioCleanup(request.archivePath, "ffmpeg nicht gefunden"));
    return null;
  }
  const timings: StepTimings = { listMs: 0, probeMs: 0, streamMs: 0, verifyMs: 0 };
  request.onPhase?.("audio_tracks");
  const selection = await selectStream(request, tooling.ffprobe, timings);
  if (!selection) return null;
  const { video, password } = selection;
  const archiveName = path.basename(request.archivePath);
  const finishAttempt = request.beginAttempt(password);
  request.onPhase?.("extracting");
  let outcome: StreamedExtractionOutcome = "error";
  const failed = (reason: string): null => {
    request.onLog("WARN", `Tonspur-Bereinigung beim Entpacken fehlgeschlagen, Archiv wird normal entpackt: archive=${archiveName}, Grund=${reason}, ${describeTimings(timings)}`);
    return null;
  };
  try {
    if (selection.entries.length > 1) {
      const others = await measureStep(timings, "streamMs", () => runVideoProcess(request.command, [
        "x", "-o+", "-scFr", "-cfg-", passwordSwitch(password), "-y", ...request.switches, "-@", `-x${video.name}`, "--", request.archivePath, `${request.outputDir}${path.sep}`
      ], { signal: request.signal, timeoutMs: request.timeoutMs, cpuPriority: request.cpuPriority }));
      if (others.aborted) throw new Error("aborted:extract");
      if (!others.ok) return failed(`übrige Dateien: Code ${String(others.exitCode)} ${lastMessage(others.stderr)}`);
    }

    const temporaryPath = path.join(request.outputDir, `~rd${process.pid.toString(36)}${crypto.randomBytes(3).toString("hex")}.mkv`);
    const isStoredArchive = video.compressionMethod === 0;
    const preserveTrailingTags = process.env.MDD_PRESERVE_TRAILING_MKV_TAGS === "1";
    const executeRemuxPass = async (useDirectPipe: boolean, tailBytes: number): Promise<PipelineRun> => {
      const affinity = acquireAffinitySlot();
      let progressTimer: NodeJS.Timeout | null = null;
      let progressPolling = false;
      if (useDirectPipe && video.size > 0 && request.onProgressPercent) {
        const reportProgress = request.onProgressPercent;
        const tempLongPath = toWindowsLongPathIfNeeded(temporaryPath);
        progressTimer = setInterval(() => {
          if (progressPolling) return;
          progressPolling = true;
          void fs.stat(tempLongPath).then((stat) => {
            const percent = Math.min(99, Math.floor((stat.size / video.size) * 100));
            if (percent > 0) reportProgress(percent);
          }, () => {}).finally(() => {
            progressPolling = false;
          });
        }, DIRECT_PIPE_PROGRESS_POLL_MS);
        progressTimer.unref?.();
      }
      try {
        return await measureStep(timings, "streamMs", () => runPipeline(request, printArguments(request, password, video.name, isStoredArchive ? affinity.mask : undefined), {
          command: tooling.ffmpeg,
          cpuPriority: request.cpuPriority,
          affinityMask: affinity.mask,
          args: ["-v", "error", ...buildFfmpegRemuxArgs({ input: "pipe:0", output: temporaryPath, audioRelIndex: selection.audioRelIndex, reproducible: true })]
        }, { tailBytes, highWaterMark: STREAM_PIPELINE_HIGH_WATER_MARK, directPipe: useDirectPipe }, request.timeoutMs, request.onExtractorOutput));
      } finally {
        if (progressTimer) clearInterval(progressTimer);
        affinity.release();
      }
    };
    const validatePassRun = async (run: PipelineRun): Promise<string | null> => {
      if (run.timedOut) {
        outcome = "timeout";
        return "Zeitüberschreitung";
      }
      if (run.targetCode !== 0) return `ffmpeg Code ${String(run.targetCode)} ${lastMessage(run.targetError)}`;
      if (run.sourceCode !== 0) {
        if (run.sourceCode === 3) outcome = "crc_error";
        return `Entpacker Code ${String(run.sourceCode)} ${lastMessage(run.sourceError)}`;
      }
      if (run.transfer.directPipe) {
        const staged = await fs.stat(toWindowsLongPathIfNeeded(temporaryPath)).catch(() => null);
        if (!staged || staged.size <= 0) {
          return "bereinigte Ausgabe ist leer";
        }
      } else if (run.transfer.bytes !== video.size || run.transfer.delivered !== video.size) {
        return `${run.transfer.delivered} von ${video.size} Bytes verarbeitet`;
      }
      return null;
    };

    const initialUseDirectPipe = selection.tailBytes === 0 && Number.isFinite(selection.seconds) && selection.seconds > 0;
    const initialTailBytes = initialUseDirectPipe ? 0 : selection.tailBytes;
    const shouldRestoreMetadata = selection.hasTrailingChapters || selection.expectTrailingSeekHead || (preserveTrailingTags && selection.hasTrailingTags);
    const restoreMetadataIfNeeded = async (passRun: PipelineRun): Promise<void> => {
      if (passRun.transfer.directPipe || !shouldRestoreMetadata) return;
      await restoreTrailingMatroskaMetadata(temporaryPath, selection.head, passRun.transfer.tail, selection.audioRelIndex, {
        restoreTags: preserveTrailingTags && selection.hasTrailingTags,
        restoreChapters: selection.hasTrailingChapters,
        expectChapters: selection.expectTrailingChapters,
        expectSeekHead: selection.expectTrailingSeekHead
      });
    };

    let run = await executeRemuxPass(initialUseDirectPipe, initialTailBytes);
    const initialRunFailure = await validatePassRun(run);
    if (initialRunFailure) return failed(initialRunFailure);

    request.onPhase?.("verify_output");
    await restoreMetadataIfNeeded(run);
    let keptTracksSeconds = readKeptTracksDuration(selection.head, run.transfer.tail, selection.audioRelIndex);
    let verification = await measureStep(timings, "verifyMs", () => verifyOutput(tooling.ffprobe, temporaryPath, selection.seconds, keptTracksSeconds, request));
    const retryTailBytes = Math.max(selection.tailBytes, selection.tagsTailBytes);
    if (
      verification.durationMismatch
      && initialTailBytes < selection.tagsTailBytes
      && selection.hasTrailingTags
      && retryTailBytes > 0
      && retryTailBytes <= MATROSKA_MAX_TAIL_BYTES
    ) {
      await fs.rm(toWindowsLongPathIfNeeded(temporaryPath), { force: true }).catch(() => {});
      request.onPhase?.("extracting");
      run = await executeRemuxPass(false, retryTailBytes);
      const retryRunFailure = await validatePassRun(run);
      if (retryRunFailure) return failed(retryRunFailure);
      request.onPhase?.("verify_output");
      await restoreMetadataIfNeeded(run);
      keptTracksSeconds = readKeptTracksDuration(selection.head, run.transfer.tail, selection.audioRelIndex);
      verification = await measureStep(timings, "verifyMs", () => verifyOutput(tooling.ffprobe, temporaryPath, selection.seconds, keptTracksSeconds, request));
    }
    if (verification.problem) return failed(verification.problem);

    const outputPath = path.join(request.outputDir, video.name);
    await fs.mkdir(toWindowsLongPathIfNeeded(path.dirname(outputPath)), { recursive: true });
    await renameWithRetry(temporaryPath, toWindowsLongPathIfNeeded(outputPath));
    if (video.modifiedAt) {
      await fs.utimes(toWindowsLongPathIfNeeded(outputPath), video.modifiedAt, video.modifiedAt).catch(() => {});
    }
    const stat = await fs.stat(toWindowsLongPathIfNeeded(outputPath), { bigint: true });
    outcome = "success";
    request.onLog("INFO", `Tonspur beim Entpacken bereinigt: archive=${archiveName}, Datei=${path.basename(video.name)}, Spur=${selection.audioRelIndex}, Spuren=${selection.audioLanguages.join(",")}, Archivinhalt=${video.size}, geschrieben=${stat.size}, directPipe=${run.transfer.directPipe === true}, ${describeTimings(timings)}`);
    return {
      password,
      outputPath,
      video: {
        fileName: path.basename(video.name),
        size: Number(stat.size),
        ino: stat.ino,
        keptTrackIndex: selection.audioRelIndex,
        totalAudioTracks: selection.audioLanguages.length,
        audioLanguages: selection.audioLanguages,
        reason: selection.audioReason
      }
    };
  } catch (error) {
    if (request.signal?.aborted) {
      outcome = "aborted";
      throw new Error("aborted:extract");
    }
    return failed(String((error as Error)?.message || error));
  } finally {
    finishAttempt(outcome);
  }
}
