import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { SAMPLE_VIDEO_EXTENSIONS } from "./constants";
import { toWindowsLongPathIfNeeded } from "./fs-retry";
import { planMatroskaStream, restoreTrailingMatroskaTags } from "./matroska-metadata";
import { execFileHosted, spawnHostedPipeline, type HostedChildProcess, type HostedPipelineCommand, type HostedPipelineOptions, type HostedPipelineTransfer } from "./process-host";
import { beginBackgroundDiskWork } from "./processing-budget";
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
const PROBE_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = 60_000;
const LIST_MAX_BYTES = 16 * 1024 * 1024;
const CLOSE_GRACE_MS = 10_000;
const OUTPUT_TEXT_LIMIT = 16 * 1024;

export interface RarListingEntry {
  name: string;
  size: number;
  modifiedAt: Date | null;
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
}

export type StreamedExtractionOutcome = "success" | "crc_error" | "error" | "aborted" | "timeout";

export interface StreamedExtractionRequest {
  command: string;
  switches: string[];
  archivePath: string;
  outputDir: string;
  relativeRoot: string;
  passwords: string[];
  cleanup: AudioCleanupDuringExtraction;
  timeoutMs: number;
  signal?: AbortSignal;
  cpuPriority?: string;
  isUnencrypted: () => Promise<boolean>;
  prioritize: (child: HostedChildProcess) => void;
  terminate: (child: HostedChildProcess) => void;
  onExtractorOutput: (text: string) => void;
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
    entries.set(name, {
      name,
      size: Number(size),
      modifiedAt: details.map(parseModifiedAt).find(Boolean) ?? null
    });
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

async function listArchive(request: StreamedExtractionRequest, password: string): Promise<RarListingEntry[] | null> {
  const args = ["lt", "-v", "-scFr", "-cfg-", passwordSwitch(password), "-y", "-@", "--", request.archivePath];
  return await new Promise((resolve) => {
    execFileHosted(request.command, args, { windowsHide: true, timeout: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BYTES, encoding: "utf8" }, (error, stdout) => {
      resolve(error ? null : parseRarListing(stdout));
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
    child.once("spawn", () => request.prioritize(child));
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
    const [sourceCode, targetCode, transfer] = result ?? [null, null, { bytes: 0, delivered: 0, head: Buffer.alloc(0), tail: Buffer.alloc(0) }];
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

function lastMessage(text: string): string {
  const lines = text.replace(/[\b]+/g, "\n").split(/\r?\n/)
    .map(line => line.replace(/\s*\d{1,3}%/g, "").trim())
    .filter(line => line && !/^\.{3}/.test(line));
  return lines.slice(-2).join(" | ").slice(0, 400);
}

async function verifyOutput(ffprobe: string, filePath: string, expectedSeconds: number, request: StreamedExtractionRequest): Promise<string> {
  const probe = await runVideoProcess(ffprobe, [
    "-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", filePath
  ], { signal: request.signal, timeoutMs: PROBE_TIMEOUT_MS, cpuPriority: request.cpuPriority });
  if (probe.aborted) throw new Error("aborted:extract");
  if (!probe.ok) return `Ausgabe nicht lesbar: ${lastMessage(probe.stderr)}`;
  const types = ((JSON.parse(probe.stdout) as { streams?: Array<{ codec_type?: string }> }).streams || []).map(stream => stream.codec_type);
  if (types.join(",") !== "video,audio") return `unerwartete Spuren in der Ausgabe: ${types.join(",")}`;
  const seconds = readDuration(probe.stdout);
  if (Number.isFinite(expectedSeconds) && !(Math.abs(seconds - expectedSeconds) <= Math.max(2, expectedSeconds * 0.01))) {
    return `Laufzeit weicht ab: ${seconds} statt ${expectedSeconds} Sekunden`;
  }
  return "";
}

type StreamSelection = {
  password: string;
  entries: RarListingEntry[];
  video: RarListingEntry;
  audioRelIndex: number;
  audioReason: string;
  audioLanguages: string[];
  tailBytes: number;
  seconds: number;
  head: Buffer;
};

function printArguments(request: StreamedExtractionRequest, password: string, name: string): HostedPipelineCommand {
  return {
    command: request.command,
    args: ["p", "-ierr", "-scFr", "-cfg-", passwordSwitch(password), "-y", ...request.switches, "-@", "--", request.archivePath, name]
  };
}

async function selectStream(request: StreamedExtractionRequest, ffprobe: string): Promise<StreamSelection | null> {
  const archiveName = path.basename(request.archivePath);
  const keepPreviousWay = (reason: string): null => {
    request.onLog("INFO", `Tonspur-Bereinigung beim Entpacken nicht genutzt: archive=${archiveName}, Grund=${reason}`);
    return null;
  };
  let entries: RarListingEntry[] | null = null;
  for (const password of request.passwords) {
    entries ??= await listArchive(request, password);
    if (request.signal?.aborted) throw new Error("aborted:extract");
    if (!entries) {
      if (await request.isUnencrypted()) return keepPreviousWay("Archivliste nicht lesbar");
      continue;
    }
    const videos = entries.filter(entry => SAMPLE_VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()));
    const video = videos[0];
    if (videos.length !== 1 || path.extname(video.name).toLowerCase() !== ".mkv" || video.size <= 0) return null;
    const finalName = request.cleanup.resolveFinalName(path.join(request.relativeRoot, video.name), video.size);
    if (!finalName || !isRemuxableVideoFile(finalName) || !hasDualLangMarker(finalName)) return null;
    if (!isSafeArchiveName(video.name)) return keepPreviousWay("Dateiname im Archiv nicht unterstützt");

    const probe = await runPipeline(request, printArguments(request, password, video.name), {
      command: ffprobe,
      args: ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index:stream_tags=language,title:format=duration", "-of", "json", "-i", "pipe:0"]
    }, { headBytes: PROBE_HEAD_BYTES, stopSourceWithTarget: true, highWaterMark: STREAM_PIPELINE_HIGH_WATER_MARK }, PROBE_TIMEOUT_MS);
    if (probe.timedOut) return keepPreviousWay("Tonspuren nicht rechtzeitig lesbar");
    const streams = probe.targetCode === 0 ? parseFfprobeAudioStreams(probe.targetOutput) : [];
    if (streams.length === 0) {
      if (await request.isUnencrypted()) return keepPreviousWay("Tonspuren im Archiv nicht lesbar");
      continue;
    }
    const decision = pickAudioTrack(streams, request.cleanup.mode, looksLikeGermanRelease(finalName));
    if (decision.action !== "remux") return keepPreviousWay(decision.reason);
    const plan = planMatroskaStream(probe.transfer.head, video.size);
    if (!plan.ok) return keepPreviousWay(plan.reason);
    return {
      password, entries, video,
      audioRelIndex: decision.audioRelIndex,
      audioReason: decision.reason,
      audioLanguages: streams.map(stream => stream.language.trim() || "und"),
      tailBytes: plan.tailBytes,
      seconds: readDuration(probe.targetOutput),
      head: probe.transfer.head
    };
  }
  return keepPreviousWay("kein passendes Passwort");
}

export async function extractVideoWithSingleAudioTrack(request: StreamedExtractionRequest): Promise<StreamedExtractionResult | null> {
  const tooling = await resolveVideoTooling();
  if (!tooling) return null;
  const selection = await selectStream(request, tooling.ffprobe);
  if (!selection) return null;
  const { video, password } = selection;
  const archiveName = path.basename(request.archivePath);
  const startedAt = Date.now();
  const finishAttempt = request.beginAttempt(password);
  const releaseDiskWork = beginBackgroundDiskWork();
  let outcome: StreamedExtractionOutcome = "error";
  const failed = (reason: string): null => {
    request.onLog("WARN", `Tonspur-Bereinigung beim Entpacken fehlgeschlagen, Archiv wird normal entpackt: archive=${archiveName}, Grund=${reason}`);
    return null;
  };
  try {
    if (selection.entries.length > 1) {
      const others = await runVideoProcess(request.command, [
        "x", "-o+", "-scFr", "-cfg-", passwordSwitch(password), "-y", ...request.switches, "-@", `-x${video.name}`, "--", request.archivePath, `${request.outputDir}${path.sep}`
      ], { signal: request.signal, timeoutMs: request.timeoutMs, cpuPriority: request.cpuPriority });
      if (others.aborted) throw new Error("aborted:extract");
      if (!others.ok) return failed(`übrige Dateien: Code ${String(others.exitCode)} ${lastMessage(others.stderr)}`);
    }

    const temporaryPath = path.join(request.outputDir, `~rd${process.pid.toString(36)}${crypto.randomBytes(3).toString("hex")}.mkv`);
    const run = await runPipeline(request, printArguments(request, password, video.name), {
      command: tooling.ffmpeg,
      args: ["-v", "error", ...buildFfmpegRemuxArgs({ input: "pipe:0", output: temporaryPath, audioRelIndex: selection.audioRelIndex, reproducible: true })]
    }, { tailBytes: selection.tailBytes, highWaterMark: STREAM_PIPELINE_HIGH_WATER_MARK }, request.timeoutMs, request.onExtractorOutput);
    if (run.timedOut) {
      outcome = "timeout";
      return failed("Zeitüberschreitung");
    }
    if (run.targetCode !== 0) return failed(`ffmpeg Code ${String(run.targetCode)} ${lastMessage(run.targetError)}`);
    if (run.sourceCode !== 0) {
      if (run.sourceCode === 3) outcome = "crc_error";
      return failed(`Entpacker Code ${String(run.sourceCode)} ${lastMessage(run.sourceError)}`);
    }
    if (run.transfer.bytes !== video.size || run.transfer.delivered !== video.size) {
      return failed(`${run.transfer.delivered} von ${video.size} Bytes verarbeitet`);
    }
    if (selection.tailBytes > 0) {
      await restoreTrailingMatroskaTags(temporaryPath, selection.head, run.transfer.tail, selection.audioRelIndex);
    }
    const problem = await verifyOutput(tooling.ffprobe, temporaryPath, selection.seconds, request);
    if (problem) return failed(problem);

    const outputPath = path.join(request.outputDir, video.name);
    await fs.mkdir(toWindowsLongPathIfNeeded(path.dirname(outputPath)), { recursive: true });
    await renameWithRetry(temporaryPath, toWindowsLongPathIfNeeded(outputPath));
    if (video.modifiedAt) {
      await fs.utimes(toWindowsLongPathIfNeeded(outputPath), video.modifiedAt, video.modifiedAt).catch(() => {});
    }
    const stat = await fs.stat(toWindowsLongPathIfNeeded(outputPath), { bigint: true });
    outcome = "success";
    request.onLog("INFO", `Tonspur beim Entpacken bereinigt: archive=${archiveName}, Datei=${path.basename(video.name)}, Spur=${selection.audioRelIndex}, Spuren=${selection.audioLanguages.join(",")}, Archivinhalt=${video.size}, geschrieben=${stat.size}, ms=${Date.now() - startedAt}`);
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
    releaseDiskWork();
    finishAttempt(outcome);
  }
}
