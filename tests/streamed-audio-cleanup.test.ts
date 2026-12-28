import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { extractPackageArchives, type ExtractOptions } from "../src/main/extractor";
import { isVerifiedExtractionOutput } from "../src/main/extraction-output";
import { parseRarListing, StreamedAudioSkipCache, type AudioCleanupDuringExtraction, type CleanedVideo } from "../src/main/streamed-audio-cleanup";
import { processVideoFile } from "../src/main/video-processor";
import { createArchive, createMovie, describeMovie, mediaToolsAvailable, packetHash } from "./support/dual-audio-archive";

const faults = vi.hoisted(() => ({ ffmpeg: false, stopAfterSeconds: 0 }));
vi.mock("../src/main/video-processor", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/video-processor")>();
  return {
    ...actual,
    buildFfmpegRemuxArgs: (options: Parameters<typeof actual.buildFfmpegRemuxArgs>[0]) => {
      if (faults.ffmpeg) return ["-kein-gueltiger-schalter"];
      const args = actual.buildFfmpegRemuxArgs(options);
      return faults.stopAfterSeconds ? [...args.slice(0, -1), "-t", String(faults.stopAfterSeconds), ...args.slice(-1)] : args;
    }
  };
});

const MOVIE = "Test.Film.2026.German.DL.1080p.WEB.H264-GRP.mkv";
let shared = "";
let isolatedTemp = "";
const temporary: string[] = [];

beforeAll(() => {
  isolatedTemp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-stream-temp-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, isolatedTemp);
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(isolatedTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function workspace(): { root: string; packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-stream-"));
  temporary.push(root);
  const packageDir = path.join(root, "paket");
  const targetDir = path.join(root, "_entpackt", "film");
  fs.mkdirSync(packageDir, { recursive: true });
  return { root, packageDir, targetDir };
}

function run(dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}) {
  const cleaned: CleanedVideo[] = [];
  const log: string[] = [];
  const failures: string[] = [];
  const audioCleanup: AudioCleanupDuringExtraction = {
    mode: "tag",
    resolveFinalName: relativePath => path.basename(relativePath),
    onCleaned: video => cleaned.push(video)
  };
  const result = extractPackageArchives({
    ...dirs,
    cleanupMode: "none",
    conflictMode: "overwrite",
    removeLinks: false,
    removeSamples: false,
    skipPostCleanup: true,
    audioCleanup,
    onLog: (_level, message) => log.push(message),
    onArchiveFailure: failure => { failures.push(failure.category); },
    ...options
  });
  return { result, cleaned, log, failures };
}

function audioLanguages(filePath: string): string[] {
  return describeMovie(filePath).streams.filter(stream => stream.codec_type === "audio").map(stream => stream.tags?.language);
}

function filesBelow(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
}

function damage(filePath: string, position: number): void {
  const handle = fs.openSync(filePath, "r+");
  fs.writeSync(handle, Buffer.from("beschädigt"), 0, 10, position);
  fs.closeSync(handle);
}

it("reads names, sizes and times from localized archive listings", () => {
  const listing = [
    "", "UNRAR 7.23 x64 Freeware", "", "Archiv: film.part1.rar", "Details: RAR 5, Volume 1", "",
    "        Name: Ordner\\Film: Teil.mkv", "         Art: Datei", "       Größe: 154801622", "     Gepackt: 20971273", "    Geändert: 2026-12-23 04:27:56,865020400", "",
    "Archive: film.part2.rar", "",
    "        Name: Ordner\\Film: Teil.mkv", "        Type: File", "        Size: 154801622", " Packed size: 1", "       mtime: 2026-12-23 04:27:56,865020400", "",
    "        Name: Ordner", "         Art: Verzeichnis", "    Geändert: 2026-12-23 04:27:56,865020400", "",
    "        Name: info.nfo", "        Type: File", "        Size: 9", ""
  ].join("\r\n");
  expect(parseRarListing(listing)).toEqual([
    { name: "Ordner\\Film: Teil.mkv", size: 154801622, modifiedAt: new Date(2026, 11, 23, 4, 27, 56, 865) },
    { name: "info.nfo", size: 9, modifiedAt: null }
  ]);
});

it("reads RAR compression methods (-m0 vs -m3) across German and English listings", () => {
  const listing = [
    "        Name: store.mkv", "         Art: Datei", "       Größe: 1000", " Gepackt mit: RAR 5.0(v50) -m0 -md=128k", "",
    "        Name: comp.mkv", "        Type: File", "        Size: 1000", " Compression: RAR 5.0(v50) -m3 -md=128k", ""
  ].join("\r\n");
  expect(parseRarListing(listing)).toEqual([
    { name: "store.mkv", size: 1000, modifiedAt: null, compressionMethod: 0 },
    { name: "comp.mkv", size: 1000, modifiedAt: null, compressionMethod: 3 }
  ]);
});

it("arms StreamedAudioSkipCache only after 2 consecutive identical trailing-metadata skips", () => {
  const cache = new StreamedAudioSkipCache();
  expect(cache.getCachedReason()).toBeNull();
  cache.recordTrailingMetadataSkip("Kapitel oder Verzeichnis stehen am Ende der Videodatei");
  expect(cache.getCachedReason()).toBeNull();
  cache.resetStreak();
  cache.recordTrailingMetadataSkip("Kapitel oder Verzeichnis stehen am Ende der Videodatei");
  expect(cache.getCachedReason()).toBeNull();
  cache.recordTrailingMetadataSkip("Angaben am Ende der Videodatei sind nicht zwischenspeicherbar");
  expect(cache.getCachedReason()).toBeNull();
  cache.recordTrailingMetadataSkip("Angaben am Ende der Videodatei sind nicht zwischenspeicherbar");
  expect(cache.getCachedReason()).toBe("Angaben am Ende der Videodatei sind nicht zwischenspeicherbar");
});

describe.skipIf(!mediaToolsAvailable)("audio cleanup while extracting", () => {
  beforeAll(() => {
    shared = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-stream-shared-"));
    for (const layout of ["ffmpeg", "tags-at-end", "chapters-at-end"] as const) {
      fs.mkdirSync(path.join(shared, layout));
      createMovie(path.join(shared, layout, MOVIE), { layout });
      fs.writeFileSync(path.join(shared, layout, "info.nfo"), "nfo");
      fs.utimesSync(path.join(shared, layout, MOVIE), new Date(2026, 5, 1, 12, 30, 15), new Date(2026, 5, 1, 12, 30, 15));
    }
  }, 60_000);

  afterEach(() => {
    faults.ffmpeg = false;
    faults.stopAfterSeconds = 0;
    for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  afterAll(() => {
    if (shared) fs.rmSync(shared, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it.each([
    { name: "multi-part archive", layout: "ffmpeg", switches: ["-m0", "-v400k"], files: [MOVIE, "info.nfo"], password: "" },
    { name: "multi-part archive with password", layout: "tags-at-end", switches: ["-m0", "-v400k", "-pgeheim"], files: [MOVIE, "info.nfo"], password: "geheim" },
    { name: "archive with encrypted headers", layout: "tags-at-end", switches: ["-m0", "-v400k", "-hpgeheim"], files: [MOVIE], password: "geheim" },
    { name: "compressed solid archive", layout: "tags-at-end", switches: ["-m3", "-s"], files: ["info.nfo", MOVIE], password: "" }
  ] as const)("matches the previous two-step result for a $name", async ({ layout, switches, files, password }) => {
    const source = path.join(shared, layout);
    const next = workspace();
    createArchive(path.join(next.packageDir, "film.rar"), source, [...files], [...switches]);
    const streamed = run(next, { passwordList: password });
    expect(await streamed.result).toMatchObject({ extracted: 1, failed: 0 });
    const output = path.join(next.targetDir, MOVIE);
    expect(streamed.cleaned).toHaveLength(1);
    expect(streamed.cleaned[0]).toMatchObject({ fileName: MOVIE, keptTrackIndex: 1, totalAudioTracks: 2, audioLanguages: ["eng", "ger"], size: fs.statSync(output).size, ino: fs.statSync(output, { bigint: true }).ino });

    const previousDir = path.join(next.root, "bisher");
    const previous = run({ packageDir: next.packageDir, targetDir: previousDir }, { passwordList: password, audioCleanup: undefined, packageId: "bisher" });
    expect(await previous.result).toMatchObject({ extracted: 1, failed: 0 });
    const reference = path.join(previousDir, MOVIE);
    expect(audioLanguages(reference)).toEqual(["eng", "ger"]);
    expect(await processVideoFile(reference, { mode: "tag" })).toMatchObject({ action: "remuxed", keptTrackIndex: 1 });

    const comparable = (filePath: string) => {
      const { streams, chapters, format } = describeMovie(filePath);
      return {
        chapters,
        duration: format.duration,
        title: format.tags?.title,
        streams: streams.map(({ codec_name, codec_type, start_time, disposition, avg_frame_rate, tags }) => {
          const { ENCODER: _encoder, ...rest } = tags || {};
          return { codec_name, codec_type, start_time, disposition, avg_frame_rate, tags: rest };
        })
      };
    };
    expect(comparable(output)).toEqual(comparable(reference));
    expect(describeMovie(output).chapters).toHaveLength(2);
    expect(packetHash(output)).toBe(packetHash(reference));
    expect(packetHash(output, 4.2)).toBe(packetHash(reference, 4.2));
    expect(filesBelow(next.targetDir).filter(name => !name.startsWith(".rd_")).sort()).toEqual([...files].sort());
    expect(await isVerifiedExtractionOutput(next.targetDir, output)).toBe(true);
    expect(fs.statSync(output).mtimeMs).toBe(new Date(2026, 5, 1, 12, 30, 15).getTime());
    expect(fs.readdirSync(path.dirname(next.targetDir)).filter(name => name.startsWith(".mdd-extract-"))).toEqual([]);
  }, 60_000);

  it.each([
    { name: "with track lengths at the beginning", options: { layout: "ffmpeg" } },
    { name: "with track lengths at the end", options: { layout: "tags-at-end", taggedDuration: "00:00:06.000000000" } }
  ] as const)("cleans a film whose removed track runs longer than the picture, $name", async ({ options }) => {
    const dirs = workspace();
    const source = path.join(dirs.root, "quelle");
    fs.mkdirSync(source);
    createMovie(path.join(source, MOVIE), { ...options, foreignSeconds: 12 });
    createArchive(path.join(dirs.packageDir, "film.rar"), source, [MOVIE], ["-m0"]);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned).toHaveLength(1);
    const output = path.join(dirs.targetDir, MOVIE);
    expect(audioLanguages(output)).toEqual(["ger"]);
    expect(Number(describeMovie(output).format.duration)).toBeCloseTo(6, 0);
    expect(attempt.log.filter(line => line.includes("fehlgeschlagen"))).toEqual([]);

    const reference = path.join(dirs.root, "bisher.German.DL.mkv");
    fs.copyFileSync(path.join(source, MOVIE), reference);
    expect(await processVideoFile(reference, { mode: "tag" })).toMatchObject({ action: "remuxed" });
    expect(packetHash(output)).toBe(packetHash(reference));
  }, 60_000);

  it.each([
    { name: "ffmpeg stops early", stopAfterSeconds: 2, options: { layout: "ffmpeg", foreignSeconds: 12 } },
    { name: "ffmpeg stops early and the track lengths are at the end", stopAfterSeconds: 2, options: { layout: "tags-at-end", foreignSeconds: 12, taggedDuration: "00:00:06.000000000" } },
    { name: "ffmpeg stops early and all tracks are equally long", stopAfterSeconds: 2, options: { layout: "tags-at-end" } },
    { name: "the length of the kept tracks is unknown", stopAfterSeconds: 0, options: { layout: "tags-at-end", foreignSeconds: 12 } },
    { name: "the kept tracks should be longer", stopAfterSeconds: 0, options: { layout: "tags-at-end", foreignSeconds: 12, taggedDuration: "00:00:09.000000000" } }
  ] as const)("extracts normally when $name", async ({ stopAfterSeconds, options }) => {
    const dirs = workspace();
    const source = path.join(dirs.root, "quelle");
    fs.mkdirSync(source);
    createMovie(path.join(source, MOVIE), options);
    createArchive(path.join(dirs.packageDir, "film.rar"), source, [MOVIE], ["-m0"]);
    faults.stopAfterSeconds = stopAfterSeconds;
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned).toEqual([]);
    expect(audioLanguages(path.join(dirs.targetDir, MOVIE))).toEqual(["eng", "ger"]);
  }, 60_000);

  it("cleans audio during extraction for nested episode RAR archives inside an outer RAR", async () => {
    const dirs = workspace();
    const nestedSource = path.join(dirs.root, "nested-src");
    const epFolder = path.join(nestedSource, "Episode.01.German.DL.1080p");
    fs.mkdirSync(epFolder, { recursive: true });
    createArchive(path.join(epFolder, "episode01.rar"), path.join(shared, "tags-at-end"), [MOVIE, "info.nfo"], ["-m0"]);
    createArchive(path.join(dirs.packageDir, "season.rar"), nestedSource, ["Episode.01.German.DL.1080p"], ["-m0", "-r"]);

    const attempt = run(dirs, { extractNested: true });
    expect(await attempt.result).toMatchObject({ extracted: 2, failed: 0 });
    expect(attempt.cleaned).toHaveLength(1);
    const output = path.join(dirs.targetDir, "Episode.01.German.DL.1080p", MOVIE);
    expect(fs.existsSync(output)).toBe(true);
    expect(audioLanguages(output)).toEqual(["ger"]);
    expect(await isVerifiedExtractionOutput(dirs.targetDir, output)).toBe(true);
    expect(attempt.cleaned[0]).toMatchObject({
      fileName: MOVIE,
      keptTrackIndex: 1,
      totalAudioTracks: 2,
      size: fs.statSync(output).size,
      ino: fs.statSync(output, { bigint: true }).ino
    });
  }, 60_000);

  it("falls back cleanly to normal extraction for nested RAR when ffmpeg fails", async () => {
    const dirs = workspace();
    const nestedSource = path.join(dirs.root, "nested-fallback");
    fs.mkdirSync(nestedSource, { recursive: true });
    createArchive(path.join(nestedSource, "episode01.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0"]);
    createArchive(path.join(dirs.packageDir, "season.rar"), nestedSource, ["episode01.rar"], ["-m0"]);
    faults.ffmpeg = true;

    const attempt = run(dirs, { extractNested: true });
    expect(await attempt.result).toMatchObject({ extracted: 2, failed: 0 });
    expect(attempt.cleaned).toEqual([]);
    const output = path.join(dirs.targetDir, MOVIE);
    expect(fs.existsSync(output)).toBe(true);
    expect(audioLanguages(output)).toEqual(["eng", "ger"]);
  }, 60_000);

  it("handles folders and umlauts in archive names", async () => {
    const dirs = workspace();
    const folder = path.join(dirs.root, "quelle", "Größe & Maß");
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(path.join(shared, "ffmpeg", MOVIE), path.join(folder, "Grüße.aus.Köln.German.DL.mkv"));
    fs.writeFileSync(path.join(folder, "größe.nfo"), "nfo");
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(dirs.root, "quelle"), ["Größe & Maß"], ["-m0", "-r"]);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned.map(video => video.fileName)).toEqual(["Grüße.aus.Köln.German.DL.mkv"]);
    expect(audioLanguages(path.join(dirs.targetDir, "Größe & Maß", "Grüße.aus.Köln.German.DL.mkv"))).toEqual(["ger"]);
    expect(fs.readFileSync(path.join(dirs.targetDir, "Größe & Maß", "größe.nfo"), "utf8")).toBe("nfo");
  }, 60_000);

  it("creates identical output twice so a repeated extraction does not conflict", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, "tags-at-end"), [MOVIE], ["-m0"]);
    expect(await run(dirs, { conflictMode: "skip" }).result).toMatchObject({ extracted: 1, failed: 0 });
    const first = fs.readFileSync(path.join(dirs.targetDir, MOVIE));
    for (const name of fs.readdirSync(dirs.packageDir)) if (name.startsWith(".rd_extract_progress")) fs.rmSync(path.join(dirs.packageDir, name));
    const repeated = run(dirs, { conflictMode: "skip" });
    expect(await repeated.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(repeated.cleaned).toHaveLength(1);
    expect(fs.readFileSync(path.join(dirs.targetDir, MOVIE)).equals(first)).toBe(true);
  }, 60_000);

  it("keeps an existing untouched extraction when conflicts are skipped", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0"]);
    fs.mkdirSync(dirs.targetDir, { recursive: true });
    fs.copyFileSync(path.join(shared, "ffmpeg", MOVIE), path.join(dirs.targetDir, MOVIE));
    const attempt = run(dirs, { conflictMode: "skip" });
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned).toEqual([]);
    expect(audioLanguages(path.join(dirs.targetDir, MOVIE))).toEqual(["eng", "ger"]);
  }, 60_000);

  it("publishes nothing from a damaged archive and reports the checksum error", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0"]);
    damage(path.join(dirs.packageDir, "film.rar"), 900_000);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 0, failed: 1 });
    expect(attempt.failures).toEqual(["crc_error"]);
    expect(attempt.cleaned).toEqual([]);
    expect(attempt.log.some(line => line.startsWith("Tonspur-Bereinigung beim Entpacken fehlgeschlagen") && line.includes("Entpacker Code 3"))).toBe(true);
    expect(filesBelow(dirs.targetDir)).toEqual([]);
  }, 60_000);

  it("repairs a damaged archive with a recovery record on the previous way", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0", "-rr10p"]);
    damage(path.join(dirs.packageDir, "film.rar"), 900_000);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned).toEqual([]);
    expect(fs.readFileSync(path.join(dirs.targetDir, MOVIE)).equals(fs.readFileSync(path.join(shared, "ffmpeg", MOVIE)))).toBe(true);
  }, 60_000);

  it("reports a missing volume like before", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0", "-v400k"]);
    fs.rmSync(path.join(dirs.packageDir, "film.part3.rar"));
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 0, failed: 1 });
    expect(attempt.failures).toEqual(["missing_parts"]);
    expect(filesBelow(dirs.targetDir)).toEqual([]);
  }, 60_000);

  it("stops both processes on abort and leaves no output behind", async () => {
    const dirs = workspace();
    const large = path.join(dirs.root, "gross");
    fs.mkdirSync(large);
    createMovie(path.join(large, MOVIE), { seconds: 20, bitrate: "60M" });
    createArchive(path.join(dirs.packageDir, "film.rar"), large, [MOVIE], ["-m0", "-v5m"]);
    const controller = new AbortController();
    let stagedFile = "";
    const attempt = run(dirs, {
      signal: controller.signal,
      onProgress: (update) => {
        if (stagedFile || !(Number(update.archivePercent) > 0)) return;
        stagedFile = filesBelow(path.dirname(dirs.targetDir)).find(name => name.startsWith("~rd")) || "";
        controller.abort();
      }
    });
    await expect(attempt.result).rejects.toThrow("aborted:extract");
    expect(stagedFile).toMatch(/^~rd.+\.mkv$/);
    expect(attempt.cleaned).toEqual([]);
    expect(filesBelow(path.dirname(dirs.targetDir))).toEqual([]);
    expect(fs.readdirSync(path.dirname(dirs.targetDir)).filter(name => name.startsWith(".mdd-extract-"))).toEqual([]);
  }, 60_000);

  it("extracts normally when ffmpeg fails", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0"]);
    faults.ffmpeg = true;
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned).toEqual([]);
    expect(attempt.log.some(line => line.startsWith("Tonspur-Bereinigung beim Entpacken fehlgeschlagen") && line.includes("ffmpeg Code"))).toBe(true);
    expect(audioLanguages(path.join(dirs.targetDir, MOVIE))).toEqual(["eng", "ger"]);
  }, 60_000);

  it.each([
    { name: "the final name has no .DL. marker", layout: "ffmpeg", finalName: "Film.German.1080p.mkv", extra: "" },
    { name: "the archive contains a second video", layout: "ffmpeg", finalName: MOVIE, extra: "zweites.mkv" },
    { name: "the chapters are stored at the end", layout: "chapters-at-end", finalName: MOVIE, extra: "" }
  ] as const)("keeps the previous way when $name", async ({ layout, finalName, extra }) => {
    const dirs = workspace();
    const files = [MOVIE];
    if (extra) {
      fs.copyFileSync(path.join(shared, layout, MOVIE), path.join(shared, layout, extra));
      files.push(extra);
    }
    createArchive(path.join(dirs.packageDir, "film.rar"), path.join(shared, layout), files, ["-m0"]);
    const cleaned: CleanedVideo[] = [];
    const attempt = run(dirs, { audioCleanup: { mode: "tag", resolveFinalName: () => finalName, onCleaned: video => cleaned.push(video) } });
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(cleaned).toEqual([]);
    expect(audioLanguages(path.join(dirs.targetDir, MOVIE))).toEqual(["eng", "ger"]);
  }, 60_000);

  it("caches trailing-metadata skips per package after 2 consecutive skips so remaining episodes skip listing and probing", async () => {
    const dirs = workspace();
    const src = path.join(shared, "chapters-at-end");
    for (const ep of ["ep01.rar", "ep02.rar", "ep03.rar"]) {
      createArchive(path.join(dirs.packageDir, ep), src, [MOVIE], ["-m0"]);
    }
    const skipCache = new StreamedAudioSkipCache();
    const attempt = run(dirs, {
      maxParallel: 1,
      audioCleanup: { mode: "tag", resolveFinalName: () => MOVIE, onCleaned: () => {}, skipCache }
    });
    expect(await attempt.result).toMatchObject({ extracted: 3, failed: 0 });
    const skipLines = attempt.log.filter(line => line.includes("Tonspur-Bereinigung beim Entpacken nicht genutzt"));
    expect(skipLines).toHaveLength(3);
    expect(skipLines[0]).not.toContain("(Paket-Cache)");
    expect(skipLines[1]).not.toContain("(Paket-Cache)");
    expect(skipLines[2]).toContain("(Paket-Cache)");
    expect(skipLines[2]).toContain("listMs=0, probeMs=0, streamMs=0, verifyMs=0");
  }, 60_000);

  it("uses directPipe=true when tailBytes === 0, directPipe=false when tailBytes > 0, and reports live progress", async () => {
    const directDirs = workspace();
    createArchive(path.join(directDirs.packageDir, "direct.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0"]);
    const percents: number[] = [];
    const directRun = run(directDirs, {
      onProgress: (update) => {
        if (typeof update.archivePercent === "number" && update.archivePercent > 0) {
          percents.push(update.archivePercent);
        }
      }
    });
    expect(await directRun.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(directRun.cleaned).toHaveLength(1);
    expect(directRun.log.some(line => line.includes("Tonspur beim Entpacken bereinigt") && line.includes("directPipe=true"))).toBe(true);
    expect(percents.length).toBeGreaterThan(0);

    const tailDirs = workspace();
    createArchive(path.join(tailDirs.packageDir, "tail.rar"), path.join(shared, "tags-at-end"), [MOVIE], ["-m0"]);
    const tailRun = run(tailDirs);
    expect(await tailRun.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(tailRun.cleaned).toHaveLength(1);
    expect(tailRun.log.some(line => line.includes("Tonspur beim Entpacken bereinigt") && line.includes("directPipe=false"))).toBe(true);

    vi.stubEnv("MDD_DISABLE_DIRECT_PIPE", "1");
    try {
      const disabledDirs = workspace();
      createArchive(path.join(disabledDirs.packageDir, "disabled.rar"), path.join(shared, "ffmpeg"), [MOVIE], ["-m0"]);
      const disabledRun = run(disabledDirs);
      expect(await disabledRun.result).toMatchObject({ extracted: 1, failed: 0 });
      expect(disabledRun.cleaned).toHaveLength(1);
      expect(disabledRun.log.some(line => line.includes("Tonspur beim Entpacken bereinigt") && line.includes("directPipe=false"))).toBe(true);
    } finally {
      vi.stubEnv("MDD_DISABLE_DIRECT_PIPE", "");
    }
  }, 60_000);
});
