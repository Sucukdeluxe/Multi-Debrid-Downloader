import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/main/video-processor", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/video-processor")>();
  return { ...actual, processVideoFile: vi.fn(actual.processVideoFile) };
});

import { defaultSettings } from "../src/main/constants";
import { DownloadManager } from "../src/main/download-manager";
import { extractPackageArchives } from "../src/main/extractor";
import { shutdownItemLogs } from "../src/main/item-log";
import { shutdownPackageLogs } from "../src/main/package-log";
import { shutdownRenameLog } from "../src/main/rename-log";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { processVideoFile } from "../src/main/video-processor";
import type { AppSettings } from "../src/shared/types";
import { createArchive, createMovie, describeMovie, mediaToolsAvailable } from "./support/dual-audio-archive";

const temporary: string[] = [];
const managers: DownloadManager[] = [];

afterEach(async () => {
  vi.mocked(processVideoFile).mockClear();
  for (const manager of managers.splice(0)) manager.prepareForShutdown();
  await shutdownItemLogs();
  await shutdownPackageLogs();
  shutdownRenameLog();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function setup(folder: string, settings: Partial<AppSettings> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-audio-extract-"));
  temporary.push(root);
  const stateDir = path.join(root, "state");
  const extractDir = path.join(root, "entpackt", folder);
  const outputDir = path.join(root, "downloads", folder);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const manager = new DownloadManager({
    ...defaultSettings(),
    token: "rd-token",
    keepGermanAudioOnly: true,
    germanAudioMode: "tag",
    autoRename4sf4sj: true,
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "entpackt"),
    mkvLibraryDir: path.join(root, "bibliothek"),
    ...settings
  }, emptySession(), createStoragePaths(stateDir)) as any;
  managers.push(manager);
  const pkg: any = {
    id: "paket", name: folder, outputDir, extractDir, status: "completed", itemIds: [], cancelled: false,
    enabled: true, priority: "normal", createdAt: 0, updatedAt: 0
  };
  return { root, manager, pkg, extractDir, outputDir };
}

const SERIES = "Test.Show.S01E02.German.DL.1080p.WEB.H264-GRP";

describe("file name used for the audio cleanup decision", () => {
  it("uses the name that the automatic renaming will assign", async () => {
    const { manager, pkg, extractDir } = setup(SERIES);
    const predicted = manager.predictAudioStripFileName(pkg, "grp-ts102.mkv", 1000);
    expect(predicted).toMatch(/\.DL\..*\.mkv$/);
    fs.writeFileSync(path.join(extractDir, "grp-ts102.mkv"), "x".repeat(1000));
    const { recordVerifiedExtractionOutput } = await import("../src/main/extraction-output");
    await recordVerifiedExtractionOutput(extractDir, path.join(extractDir, "grp-ts102.mkv"));
    await manager.autoRenameExtractedVideoFiles(extractDir, pkg);
    expect(fs.readdirSync(extractDir).filter(name => name.endsWith(".mkv"))).toEqual([predicted]);
  });

  it("keeps the archive name without automatic renaming", () => {
    const { manager, pkg } = setup(SERIES, { autoRename4sf4sj: false });
    expect(manager.predictAudioStripFileName(pkg, "grp-ts102.mkv", 1000)).toBe("grp-ts102.mkv");
  });

  it.each([`Sample${path.sep}${SERIES}.mkv`, "test.show.s01e02.sample.dl.mkv", "test.show.dl-s.mkv"])("ignores the sample %s", (relativePath) => {
    const { manager, pkg } = setup(SERIES);
    expect(manager.predictAudioStripFileName(pkg, relativePath, 1000)).toBeNull();
  });

  it("offers no cleanup while extracting when the setting is off", () => {
    const { manager, pkg } = setup(SERIES, { keepGermanAudioOnly: false });
    expect(manager.audioCleanupDuringExtraction(pkg)).toBeUndefined();
  });
});

describe.skipIf(!mediaToolsAvailable)("audio cleanup across extraction and post-processing", () => {
  async function extract(manager: any, pkg: any, enabled = true) {
    return extractPackageArchives({
      packageDir: pkg.outputDir, targetDir: pkg.extractDir, cleanupMode: "none", conflictMode: "overwrite",
      removeLinks: false, removeSamples: false, skipPostCleanup: true, packageId: pkg.id,
      audioCleanup: enabled ? manager.audioCleanupDuringExtraction(pkg) : undefined
    });
  }

  it("finishes the package without a second pass over the video", async () => {
    const { root, manager, pkg, extractDir } = setup(SERIES);
    const movie = path.join(root, "grp-ts102.mkv");
    createMovie(movie, { layout: "tags-at-end" });
    createArchive(path.join(pkg.outputDir, "film.rar"), root, ["grp-ts102.mkv"], ["-m0", "-v400k"]);
    expect(await extract(manager, pkg)).toMatchObject({ extracted: 1, failed: 0 });
    await manager.autoRenameExtractedVideoFiles(extractDir, pkg);
    const [renamed] = fs.readdirSync(extractDir).filter(name => name.endsWith(".mkv"));
    expect(renamed).toContain(".DL.");
    const before = fs.statSync(path.join(extractDir, renamed), { bigint: true });
    expect(await manager.needsAudioStripSlot([path.join(extractDir, renamed)])).toBe(false);
    const reserve = vi.spyOn(manager.diskReservations, "reserve");

    expect(await manager.keepGermanAudioOnlyImpl(extractDir, pkg)).toBe(1);

    expect(processVideoFile).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    const [finished] = fs.readdirSync(extractDir).filter(name => name.endsWith(".mkv"));
    expect(finished).toBe(renamed.replace(".DL.", "."));
    const after = fs.statSync(path.join(extractDir, finished), { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    const streams = describeMovie(path.join(extractDir, finished)).streams;
    expect(streams.map(stream => stream.codec_type)).toEqual(["video", "audio"]);
    expect(streams[1].tags.language).toBe("ger");
  }, 60_000);

  it("still cleans normally extracted videos afterwards", async () => {
    const { root, manager, pkg, extractDir } = setup(SERIES);
    createMovie(path.join(root, `${SERIES}.mkv`));
    createArchive(path.join(pkg.outputDir, "film.rar"), root, [`${SERIES}.mkv`], ["-m0"]);
    expect(await extract(manager, pkg, false)).toMatchObject({ extracted: 1, failed: 0 });
    const target = path.join(extractDir, `${SERIES}.mkv`);
    expect(await manager.needsAudioStripSlot([target])).toBe(true);
    expect(await manager.keepGermanAudioOnlyImpl(extractDir, pkg)).toBe(1);
    expect(processVideoFile).toHaveBeenCalledTimes(1);
    expect(describeMovie(path.join(extractDir, path.basename(target).replace(".DL.", "."))).streams).toHaveLength(2);
  }, 60_000);

  it("cleans a video again when it was replaced after the extraction", async () => {
    const { root, manager, pkg, extractDir } = setup(SERIES);
    createMovie(path.join(root, `${SERIES}.mkv`));
    createArchive(path.join(pkg.outputDir, "film.rar"), root, [`${SERIES}.mkv`], ["-m0"]);
    expect(await extract(manager, pkg)).toMatchObject({ extracted: 1, failed: 0 });
    const target = path.join(extractDir, `${SERIES}.mkv`);
    expect(await manager.needsAudioStripSlot([target])).toBe(false);
    fs.copyFileSync(path.join(root, `${SERIES}.mkv`), target);
    expect(await manager.needsAudioStripSlot([target])).toBe(true);
  }, 60_000);
});
