import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extractPackageArchives, type ExtractOptions } from "../src/main/extractor";
import { streamedCleanupStepTimeoutMs, type CleanedVideo } from "../src/main/streamed-audio-cleanup";
import { createArchive, createMovie, describeMovie, mediaToolsAvailable } from "./support/dual-audio-archive";

const faults = vi.hoisted(() => ({
  hangingListing: false,
  verifyTimeouts: 0,
  verifyRuns: 0,
  streams: 0,
  streamAffinities: [] as Array<{ source?: number; target?: number }>
}));

vi.mock("../src/main/video-processor", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/video-processor")>();
  return {
    ...actual,
    runVideoProcess: async (...args: Parameters<typeof actual.runVideoProcess>) => {
      if (!args[1].includes("stream=codec_type:format=duration")) return actual.runVideoProcess(...args);
      faults.verifyRuns += 1;
      if (faults.verifyRuns > faults.verifyTimeouts) return actual.runVideoProcess(...args);
      return { ok: false, aborted: false, timedOut: true, missing: false, exitCode: null, stdout: "", stderr: "" };
    }
  };
});

vi.mock("../src/main/process-host", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/process-host")>();
  return {
    ...actual,
    execFileHosted: ((file, args, options, callback) => faults.hangingListing && args[0] === "lt"
      ? actual.execFileHosted(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options, callback)
      : actual.execFileHosted(file, args, options, callback)) as typeof actual.execFileHosted,
    spawnHostedPipeline: ((source, target, options) => {
      if (target.args.includes("-map")) {
        faults.streams += 1;
        faults.streamAffinities.push({ source: source.affinityMask, target: target.affinityMask });
      }
      return actual.spawnHostedPipeline(source, target, options);
    }) as typeof actual.spawnHostedPipeline
  };
});

const MOVIE = "Test.Film.2026.German.DL.1080p.WEB.H264-GRP.mkv";
const roots: string[] = [];
let shared = "";
let isolatedTemp = "";

beforeAll(() => {
  isolatedTemp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-hit-temp-"));
  shared = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-hit-shared-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, isolatedTemp);
  if (!mediaToolsAvailable) return;
  createMovie(path.join(shared, MOVIE), { seconds: 4 });
  createMovie(path.join(shared, "test.film.german.dl.1080p-sample.mkv"), { seconds: 2 });
  fs.mkdirSync(path.join(shared, "Sample"));
  fs.copyFileSync(path.join(shared, "test.film.german.dl.1080p-sample.mkv"), path.join(shared, "Sample", "grp-film.dl.mkv"));
  createMovie(path.join(shared, "Test.Film.2026.German.1080p.WEB.H264-GRP.mkv"), { seconds: 2 });
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  for (const directory of [shared, isolatedTemp]) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  Object.assign(faults, { hangingListing: false, verifyTimeouts: 0, verifyRuns: 0, streams: 0 });
  faults.streamAffinities.length = 0;
});

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function workspace(): { packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-hit-"));
  roots.push(root);
  const packageDir = path.join(root, "paket");
  fs.mkdirSync(packageDir);
  return { packageDir, targetDir: path.join(root, "ziel") };
}

function run(dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}) {
  const cleaned: CleanedVideo[] = [];
  const log: string[] = [];
  const result = extractPackageArchives({
    ...dirs, cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, skipPostCleanup: true, maxParallel: 1,
    audioCleanup: { mode: "tag", resolveFinalName: relativePath => path.basename(relativePath), onCleaned: video => cleaned.push(video) },
    onLog: (_level, message) => log.push(message),
    ...options
  });
  return { result, cleaned, summaries: () => log.filter(line => line.startsWith("Tonspur")) };
}

const audioTracks = (filePath: string): number => describeMovie(filePath).streams.filter(stream => stream.codec_type === "audio").length;

it("gives large archives more time and stays within ten minutes", () => {
  const gibibyte = 1024 ** 3;
  expect([0, 1, 4, 20, 100].map(size => streamedCleanupStepTimeoutMs(size * gibibyte))).toEqual([60_000, 75_000, 120_000, 360_000, 600_000]);
  expect(streamedCleanupStepTimeoutMs(Number.NaN)).toBe(60_000);
});

describe.skipIf(!mediaToolsAvailable)("use of the audio cleanup while extracting", () => {
  it.each([
    ["next to the film", "test.film.german.dl.1080p-sample.mkv"],
    ["in a sample folder", path.join("Sample", "grp-film.dl.mkv")]
  ])("cleans the film and keeps the sample %s", async (_place, sample) => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), shared, [MOVIE, sample], ["-m0"]);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned.map(video => video.fileName)).toEqual([MOVIE]);
    expect(audioTracks(path.join(dirs.targetDir, MOVIE))).toBe(1);
    expect(audioTracks(path.join(dirs.targetDir, sample))).toBe(2);
    expect(attempt.summaries()).toEqual([
      expect.stringMatching(/^Tonspur beim Entpacken bereinigt: archive=film\.rar, .*directPipe=true, listMs=\d+, probeMs=\d+, streamMs=\d+, verifyMs=\d+$/)
    ]);
  }, 60_000);

  it("repeats only the check when it ran out of time once", async () => {
    faults.verifyTimeouts = 1;
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), shared, [MOVIE], ["-m0"]);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect({ cleaned: attempt.cleaned.length, checks: faults.verifyRuns, streams: faults.streams }).toEqual({ cleaned: 1, checks: 2, streams: 1 });
  }, 60_000);

  it("names the check as the reason when it runs out of time twice", async () => {
    faults.verifyTimeouts = 2;
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), shared, [MOVIE], ["-m0"]);
    const attempt = run(dirs);
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.cleaned).toEqual([]);
    expect(attempt.summaries()).toEqual([expect.stringContaining("Grund=Prüfung der Ausgabe nicht rechtzeitig fertig")]);
    expect(audioTracks(path.join(dirs.targetDir, MOVIE))).toBe(2);
  }, 60_000);

  it("ends at once when the package is stopped while the archive is listed", async () => {
    faults.hangingListing = true;
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), shared, [MOVIE], ["-m0"]);
    const controller = new AbortController();
    const attempt = run(dirs, { signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const startedAt = Date.now();
    await expect(attempt.result).rejects.toThrow("aborted:extract");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 30_000);

  it("leaves an unchanged film from an earlier run alone before reading any audio track", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "film.rar"), shared, [MOVIE], ["-m0"]);
    fs.mkdirSync(dirs.targetDir);
    fs.copyFileSync(path.join(shared, MOVIE), path.join(dirs.targetDir, MOVIE));
    const attempt = run(dirs, { conflictMode: "skip" });
    expect(await attempt.result).toMatchObject({ extracted: 1, failed: 0 });
    expect(attempt.summaries()).toEqual([expect.stringMatching(/Grund=unbereinigte Ausgabe bereits vorhanden, .*probeMs=0, streamMs=0/)]);
  }, 60_000);

  it("writes one line with the reason for every archive that is unpacked normally", async () => {
    const dirs = workspace();
    createArchive(path.join(dirs.packageDir, "a.rar"), shared, ["Test.Film.2026.German.1080p.WEB.H264-GRP.mkv"], ["-m0"]);
    const zip = new AdmZip();
    zip.addLocalFile(path.join(shared, MOVIE));
    zip.writeZip(path.join(dirs.packageDir, "b.zip"));
    const attempt = run(dirs);
    await attempt.result;
    expect(attempt.summaries().filter(line => line.includes("archive=a.rar"))).toEqual([
      expect.stringMatching(/^Tonspur-Bereinigung beim Entpacken nicht nötig: archive=a\.rar, Grund=Zielname ohne \.DL\.-Kennung, listMs=/)
    ]);
    expect(attempt.summaries().filter(line => line.includes("archive=b.zip"))).toEqual([
      "Tonspur-Bereinigung beim Entpacken nicht genutzt: archive=b.zip, Grund=kein RAR-Archiv"
    ]);
  }, 60_000);

  it("pins both Rar p and ffmpeg to the same core for -m0 store archives, and only ffmpeg for compressed -m3 archives", async () => {
    const storeDirs = workspace();
    createArchive(path.join(storeDirs.packageDir, "store.rar"), shared, [MOVIE], ["-m0"]);
    expect(await run(storeDirs).result).toMatchObject({ extracted: 1, failed: 0 });

    const compDirs = workspace();
    createArchive(path.join(compDirs.packageDir, "comp.rar"), shared, [MOVIE], ["-m3"]);
    expect(await run(compDirs).result).toMatchObject({ extracted: 1, failed: 0 });

    expect(faults.streamAffinities).toHaveLength(2);
    if (process.platform === "win32" && os.cpus().length >= 2) {
      expect(faults.streamAffinities[0].target).toBeGreaterThan(0);
      expect(faults.streamAffinities[0].source).toBe(faults.streamAffinities[0].target);
      expect(faults.streamAffinities[1].target).toBeGreaterThan(0);
      expect(faults.streamAffinities[1].source).toBeUndefined();
    }
  }, 60_000);
});
