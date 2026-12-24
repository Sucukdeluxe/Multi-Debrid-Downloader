import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import type { ExtractOptions } from "../src/main/extractor";
import type { AppSettings } from "../src/shared/types";
import { completeItem, createArchivePackage, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";
import { createScheduledExtractor, type ScheduledExtractor } from "./support/scheduled-extractor";

const extractorMock = vi.hoisted(() => vi.fn());
const processVideo = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

vi.mock("../src/main/video-processor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/video-processor")>(),
  processVideoFile: processVideo,
  resolveVideoTooling: async () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" })
}));

let extractor: ScheduledExtractor;
let contents: Record<string, string[]>;

async function publish(options: ExtractOptions, archivePath: string): Promise<void> {
  for (const name of contents[path.basename(archivePath)] ?? [`${path.parse(archivePath).name}.mkv`]) {
    const filePath = path.join(options.targetDir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `content of ${name}`);
    await recordVerifiedExtractionOutput(options.targetDir, filePath);
  }
}

beforeEach(() => {
  contents = {};
  extractor = createScheduledExtractor({ publish });
  extractorMock.mockReset().mockImplementation((options) => extractor.extract(options));
  processVideo.mockReset().mockResolvedValue({ action: "remuxed", reason: "test", keptTrackIndex: 1, totalAudioTracks: 2, audioLanguages: ["ger", "eng"] });
});

afterEach(async () => {
  await disposeFixtures();
});

function create(rows: ArchiveRow[], settings: Partial<AppSettings> = {}): ArchivePackage & { library: () => string[]; started: (count: number) => Promise<void> } {
  const fixture = createArchivePackage(rows, { maxParallelExtract: 2, collectMkvToLibrary: true, autoRename4sf4sj: false, ...settings });
  fixture.internal.settings.mkvLibraryDir = path.join(fixture.root, "library");
  fixture.manager.setFileStabilizeMinAgeMsForTests(2000);
  const library = (): string[] => fs.existsSync(path.join(fixture.root, "library")) ? fs.readdirSync(path.join(fixture.root, "library")).sort() : [];
  const started = (count: number): Promise<void> => waitUntil(() => extractor.events.filter((event) => event.startsWith("start:")).length === count);
  return Object.assign(fixture, { library, started });
}

const extracted = (fixture: ArchivePackage, name: string): string => path.join(fixture.pkg("show").extractDir, name);

describe("work after an archive of a package that is still busy", () => {
  it("brings a finished video into the library while the next archive runs and later parts are still loading", async () => {
    const fixture = create([["e01.rar"], ["e02.rar"], ["e03.rar", "queued", { totalBytes: 20_480 }]]);
    void fixture.internal.runPackagePostProcessing("show");
    await fixture.started(2);
    extractor.release("e02.rar");
    await waitUntil(() => fixture.library().includes("e02.mkv"));
    expect(fixture.phases()).toMatchObject({ "e01.rar": "extracting", "e02.rar": "extracted", "e03.rar": "queued" });
    extractor.release("e01.rar");
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
  });

  it("does the same when everything is loaded", async () => {
    const fixture = create([["e01.rar"], ["e02.rar"]]);
    void fixture.internal.runPackagePostProcessing("show");
    await fixture.started(2);
    extractor.release("e01.rar");
    await waitUntil(() => fixture.library().includes("e01.mkv"));
    expect(fixture.phases()["e02.rar"]).toBe("extracting");
    expect(fixture.pkg("show").status).toBe("extracting");
    extractor.release("e02.rar");
    await fixture.settled();
    expect(fixture.library()).toEqual(["e01.mkv", "e02.mkv"]);
    expect(fixture.pkg("show").status).toBe("completed");
  });

  it("starts the next archives while a finished video is copied to another drive", async () => {
    const fixture = create([["e01.rar"], ["e02.rar"], ["e03.rar"], ["e04.rar", "queued", { totalBytes: 20_480 }]], { maxParallelExtract: 1 });
    let finishCopy: () => void = () => {};
    const copies: string[] = [];
    Object.assign(fixture.internal.libraryTransfers.tools, {
      volumeOf: async (file: string) => file.includes("library") ? 2 : 1,
      copyFile: async (source: string, target: string) => {
        copies.push(path.basename(source));
        if (copies.length === 1) await new Promise<void>((resolve) => { finishCopy = resolve; });
        await fs.promises.copyFile(source, target);
      }
    });
    void fixture.internal.runPackagePostProcessing("show");
    await fixture.started(1);
    extractor.release("e01.rar");
    await waitUntil(() => copies.length === 1);
    await fixture.started(2);
    extractor.release("e02.rar");
    await fixture.started(3);
    expect(fixture.library().filter((name) => name.endsWith(".mkv"))).toEqual([]);
    extractor.release("e03.rar");
    finishCopy();
    await fixture.settled();
    expect(fixture.library()).toEqual(["e01.mkv", "e02.mkv", "e03.mkv"]);
    expect(copies).toEqual(["e01.mkv", "e02.mkv", "e03.mkv"]);
    expect(fs.existsSync(extracted(fixture, "e01.mkv"))).toBe(false);
  });

  it("moves finished videos and keeps subtitles while other videos still wait for the audio cleanup", async () => {
    contents = {
      "e01.rar": ["Show.S01E01.German.DL.720p.mkv", "Show.S01E01.German.DL.720p.srt"],
      "e02.rar": ["Show.S01E02.German.720p.mkv"]
    };
    const fixture = create([["e01.rar"], ["e02.rar"], ["e03.rar", "queued", { totalBytes: 20_480 }]], { keepGermanAudioOnly: true });
    const releaseAudio = await fixture.internal.deferredAudioStripLimiter.acquire(1);
    void fixture.internal.runPackagePostProcessing("show");
    await fixture.started(2);
    extractor.release("e01.rar");
    await waitUntil(() => fixture.internal.deferredAudioStripLimiter.snapshot().waiting === 1);
    extractor.release("e02.rar");
    await waitUntil(() => fixture.library().includes("Show.S01E02.German.720p.mkv"));
    expect(fixture.internal.deferredAudioStripLimiter.snapshot().waiting).toBe(1);
    expect(fs.existsSync(extracted(fixture, "Show.S01E01.German.DL.720p.srt"))).toBe(true);
    releaseAudio();
    await fixture.settled();
    expect(fixture.library()).toEqual(["Show.S01E01.German.720p.mkv", "Show.S01E01.German.720p.srt", "Show.S01E02.German.720p.mkv"]);
    expect(processVideo).toHaveBeenCalledTimes(1);
  });

  it("examines a video without a German track only once until the package is complete", async () => {
    contents = { "e01.rar": ["Show.S01E01.DL.mkv"], "e02.rar": ["Show.S01E02.DL.mkv"] };
    processVideo.mockResolvedValue({ action: "skipped-no-german", reason: "test" });
    const fixture = create([["e01.rar"], ["e02.rar"], ["e03.rar", "queued", { totalBytes: 20_480 }]], { keepGermanAudioOnly: true });
    void fixture.internal.runPackagePostProcessing("show");
    await fixture.started(2);
    extractor.release("e01.rar");
    await waitUntil(() => processVideo.mock.calls.length === 1);
    extractor.release("e02.rar");
    await fixture.settled();
    expect(processVideo.mock.calls.map(([file]) => path.basename(file))).toEqual(["Show.S01E01.DL.mkv", "Show.S01E02.DL.mkv"]);
    expect(fixture.pkg("show").audioStripSummary).toMatchObject({ candidates: 2, skippedNoGerman: 2 });
  });

  it("never moves a video that is still being downloaded", async () => {
    const fixture = create([["e01.rar"], ["Bonusfilm.mkv", "downloading", { totalBytes: 20_480 }], ["e02.rar", "queued", { totalBytes: 20_480 }]]);
    const video = fixture.file("downloads/show/Bonusfilm.mkv", "half a file");
    fixture.item("Bonusfilm.mkv").targetPath = video;
    void fixture.internal.runPackagePostProcessing("show");
    await fixture.started(1);
    extractor.release("e01.rar");
    await waitUntil(() => fixture.library().includes("e01.mkv"));
    await fixture.settled();
    expect(fixture.library()).toEqual(["e01.mkv"]);
    expect(fs.existsSync(video)).toBe(true);
    completeItem(fixture, "Bonusfilm.mkv");
  });
});
