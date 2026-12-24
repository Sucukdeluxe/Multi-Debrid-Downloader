import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import type { ExtractOptions } from "../src/main/extractor";
import { resolvePackageActivity } from "../src/shared/status-format";
import type { PackageActivity } from "../src/shared/status-model";
import { completeItem, createArchivePackage, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";
import { createScheduledExtractor, type ScheduledExtractor } from "./support/scheduled-extractor";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

vi.mock("../src/main/video-processor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/video-processor")>(),
  processVideoFile: async () => ({ action: "remuxed", reason: "test", keptTrackIndex: 1, totalAudioTracks: 2, audioLanguages: ["ger", "eng"] }),
  resolveVideoTooling: async () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" })
}));

const loading = (...names: string[]): ArchiveRow[] => names.map((name) => [name, "queued", { totalBytes: 20_480 }]);
let extractor: ScheduledExtractor;
let stopWatching: () => void = () => {};

beforeEach(() => {
  extractor = createScheduledExtractor({
    publish: async (options: ExtractOptions, archivePath: string) => {
      const filePath = path.join(options.targetDir, `Show.${path.parse(archivePath).name}.German.DL.720p.mkv`);
      fs.mkdirSync(options.targetDir, { recursive: true });
      fs.writeFileSync(filePath, archivePath);
      await recordVerifiedExtractionOutput(options.targetDir, filePath);
    }
  });
  extractorMock.mockReset().mockImplementation((options) => extractor.extract(options));
});

afterEach(async () => {
  stopWatching();
  await disposeFixtures();
});

interface Observation {
  finished: boolean;
  activity: PackageActivity | undefined;
}

function watch(fixture: ArchivePackage): Observation[] {
  const observations: Observation[] = [];
  let active = true;
  stopWatching = () => { active = false; };
  const observe = (): void => {
    if (!active) return;
    const pkg = fixture.pkg("show");
    const next = { finished: pkg.itemIds.every((id) => fixture.item(id).status === "completed"), activity: resolvePackageActivity(pkg) };
    if (JSON.stringify(next) !== JSON.stringify(observations.at(-1))) observations.push(next);
    setImmediate(observe);
  };
  observe();
  return observations;
}

function withLibrary(fixture: ArchivePackage): ArchivePackage {
  Object.assign(fixture.internal.settings, { collectMkvToLibrary: true, mkvLibraryDir: path.join(fixture.root, "library") });
  return fixture;
}

const started = (count: number): Promise<void> => waitUntil(() => extractor.events.filter((event) => event.startsWith("start:")).length === count);

function expectNoGap(observations: Observation[]): void {
  const first = observations.findIndex((entry) => entry.finished);
  const last = observations.length - 1;
  expect(observations.slice(first === 0 ? 1 : first, last).filter((entry) => !entry.activity)).toEqual([]);
  expect(observations[last].activity).toBeUndefined();
}

describe("what a package shows while it is being processed", () => {
  it("never loses its text when the last parts arrive during the extraction", async () => {
    const fixture = withLibrary(createArchivePackage([["a.rar"], ...loading("b.rar")], { maxParallelExtract: 2, autoRename4sf4sj: false }));
    void fixture.internal.runPackagePostProcessing("show");
    await started(1);
    const observations = watch(fixture);
    completeItem(fixture, "b.rar");
    await started(2);
    extractor.release("a.rar");
    await waitUntil(() => fixture.phases()["a.rar"] === "extracted");
    extractor.release("b.rar");
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expectNoGap(observations);
  });

  it("names every step from the first archive to the library", async () => {
    const fixture = withLibrary(createArchivePackage([["a.rar"], ["b.rar"]], { maxParallelExtract: 1, keepGermanAudioOnly: true, removeSamplesAfterExtract: true, cleanupMode: "delete" }));
    const releaseAudio = await fixture.internal.deferredAudioStripLimiter.acquire(1);
    const observations = watch(fixture);
    void fixture.internal.runPackagePostProcessing("show");
    await started(1);
    extractor.release("a.rar");
    await started(2);
    extractor.release("b.rar");
    await waitUntil(() => fixture.pkg("show").postProcess?.phase === "audio_queued");
    releaseAudio();
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expectNoGap(observations);
    const phases = observations.map((entry) => entry.activity?.phase).filter((phase, index, all) => phase && phase !== all[index - 1]);
    const order = ["preparing", "extracting", "audio_queued", "audio", "move"];
    expect(order.map((phase) => phases.indexOf(phase as never)).every((position, index, all) => position >= 0 && (index === 0 || position > all[index - 1]))).toBe(true);
    expect(observations.some((entry) => entry.activity?.phase === "audio" && entry.activity.currentTotal === 2)).toBe(true);
  });

  it("says that it waits for a place and starts with the preparation", async () => {
    const fixture = createArchivePackage([["a.rar"]], { maxParallelExtract: 1 });
    fixture.internal.packagePostProcessActive = 1;
    const observations = watch(fixture);
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => observations.some((entry) => entry.activity?.phase === "queued"));
    fixture.internal.releasePostProcessSlot();
    await started(1);
    extractor.release("a.rar");
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expectNoGap(observations);
    expect(observations.filter((entry) => entry.activity).slice(0, 3).map((entry) => entry.activity!.phase)).toEqual(["queued", "preparing", "extracting"]);
  });

  it("shows the wait for a place of a package that is still loading and removes it afterwards", async () => {
    const fixture = createArchivePackage([["a.rar"], ...loading("b.rar")], { maxParallelExtract: 1 });
    fixture.internal.packagePostProcessActive = 1;
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => fixture.pkg("show").postProcess?.phase === "queued");
    fixture.internal.releasePostProcessSlot();
    await started(1);
    extractor.release("a.rar");
    await fixture.settled();
    expect(fixture.pkg("show").postProcess).toBeUndefined();
  });

  it("shows every step of a package that is still loading, also when it passes its place on in between", async () => {
    const names = ["b.rar", "c.rar", "d.rar"];
    const fixture = createArchivePackage([["a.rar"], ...loading(...names, "e.rar")], { maxParallelExtract: 1 });
    fixture.internal.packagePostProcessActive = 1;
    const observations = watch(fixture);
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => observations.some((entry) => entry.activity?.phase === "queued"));
    fixture.internal.releasePostProcessSlot();
    await started(1);
    let othersTurn = false;
    fixture.session.packages.other = { ...fixture.pkg("show"), id: "other", name: "other", itemIds: [] };
    fixture.internal.packagePostProcessWaiters.push({ packageId: "other", resolve: () => { othersTurn = true; } });
    for (const name of names) completeItem(fixture, name);
    extractor.release("a.rar");
    await started(2);
    extractor.release("b.rar");
    await waitUntil(() => othersTurn);
    await new Promise((resolve) => setTimeout(resolve, 30));
    fixture.internal.releasePostProcessSlot();
    await started(3);
    extractor.release("c.rar");
    await started(4);
    extractor.release("d.rar");
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const phases = observations.map((entry) => entry.activity?.phase);
    expect(phases.slice(1, -1)).not.toContain(undefined);
    expect(phases.filter((phase, index) => index === 0 || phase !== phases[index - 1])).toEqual([undefined, "queued", "preparing", "extracting", "queued", "preparing", "extracting", undefined]);
  });

  it("names the running step at once when the last file arrives while an earlier video is being moved", async () => {
    const fixture = withLibrary(createArchivePackage([["a.rar"], ...loading("b.rar")], { maxParallelExtract: 1, autoRename4sf4sj: false }));
    const { internal } = fixture;
    const perform = internal.libraryTransfers.perform.bind(internal.libraryTransfers);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let moving = false;
    internal.libraryTransfers.perform = async (...args: unknown[]) => {
      moving = true;
      await held;
      return perform(...args);
    };
    void internal.runPackagePostProcessing("show");
    await started(1);
    extractor.release("a.rar");
    await waitUntil(() => moving && internal.packagePostProcessTasks.size === 0);
    expect(fixture.pkg("show").postProcess).toBeUndefined();
    completeItem(fixture, "b.rar");
    expect(fixture.pkg("show").postProcess).toMatchObject({ phase: "move" });
    void internal.runPackagePostProcessing("show");
    await started(2);
    release();
    extractor.release("b.rar");
    await fixture.settled();
  });

  it("stays quiet when a loaded part completes no archive", async () => {
    const fixture = createArchivePackage(loading("a.part1.rar", "a.part2.rar"), { maxParallelExtract: 1 });
    const observations = watch(fixture);
    completeItem(fixture, "a.part1.rar");
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(observations).toEqual([{ finished: false, activity: undefined }]);
    expect(extractorMock).not.toHaveBeenCalled();
  });

  it("names the needed and the free space until the space is there", async () => {
    const fixture = createArchivePackage([["a.rar"]], { maxParallelExtract: 1 });
    extractorMock.mockImplementationOnce(async () => {
      throw new Error("Nicht genug Speicherplatz: 40.0 GB benötigt, 12.5 GB frei");
    });
    const observations = watch(fixture);
    await fixture.internal.runPackagePostProcessing("show");
    const gib = 1024 ** 3;
    expect(fixture.pkg("show").postProcess).toEqual({ phase: "disk_space", neededBytes: 40 * gib, freeBytes: 12.5 * gib });
    fixture.internal.retryDiskWaitingPackages(Date.now(), true);
    await started(1);
    extractor.release("a.rar");
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expectNoGap(observations);
    expect(fixture.pkg("show").status).toBe("completed");
  });

  it("shows the most important of several steps", () => {
    const fixture = createArchivePackage([["a.rar"]]);
    const pkg = fixture.pkg("show");
    pkg.status = "completed";
    const steps: PackageActivity[] = [
      { phase: "audio_queued" }, { phase: "rename" }, { phase: "cleanup" }, { phase: "move" }, { phase: "audio" }, { phase: "audio", current: 1, currentTotal: 3 }
    ];
    const sources = steps.map(() => ({}));
    steps.forEach((step, index) => {
      fixture.internal.setHybridPostProcessActivity("show", pkg, sources[index], step);
      expect(pkg.postProcess).toEqual(step);
    });
    steps.slice(0, -1).reverse().forEach((step, index) => {
      fixture.internal.setHybridPostProcessActivity("show", pkg, sources[steps.length - 1 - index], undefined);
      expect(pkg.postProcess).toEqual(step);
    });
  });

  it("holds back only packages with audio work while many videos wait for the audio cleanup", async () => {
    const fixture = createArchivePackage([["a.rar"]], { maxParallelExtract: 2, keepGermanAudioOnly: true });
    const { internal } = fixture;
    const releases = [await internal.deferredAudioStripLimiter.acquire(1)];
    const waiting = Array.from({ length: 6 }, () => internal.deferredAudioStripLimiter.acquire(1).then((release: () => void) => releases.push(release)));
    fixture.pkg("show").name = "Show.S01.German.720p.WEB.x264-GRP";
    await internal.acquirePostProcessSlot("show");
    internal.releasePostProcessSlot();

    fixture.pkg("show").name = "Show.S01.German.DL.720p.WEB.x264-GRP";
    let admitted = false;
    void internal.acquirePostProcessSlot("show").then(() => { admitted = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(admitted).toBe(false);
    expect(fixture.pkg("show").postProcess).toEqual({ phase: "queued" });
    releases[0]();
    await waiting[0];
    internal.drainPostProcessWaiters();
    await waitUntil(() => admitted);
    for (const release of releases.slice(1)) release();
    for (const [index, entry] of waiting.entries()) {
      await entry;
      releases[index + 1]();
    }
  });
});
