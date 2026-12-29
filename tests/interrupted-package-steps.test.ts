import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import type { ExtractOptions } from "../src/main/extractor";
import { completeItem, createArchivePackage, endItemWithoutFile, type ArchivePackage } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";
import { createScheduledExtractor, type ScheduledExtractor } from "./support/scheduled-extractor";

const extractorMock = vi.hoisted(() => vi.fn());
vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

let extractor: ScheduledExtractor;

beforeEach(() => {
  extractor = createScheduledExtractor({
    publish: async (options: ExtractOptions, archivePath: string) => {
      const filePath = path.join(options.targetDir, `${path.parse(archivePath).name}.mkv`);
      fs.mkdirSync(options.targetDir, { recursive: true });
      fs.writeFileSync(filePath, archivePath);
      await recordVerifiedExtractionOutput(options.targetDir, filePath);
    }
  });
  extractorMock.mockReset().mockImplementation((options) => extractor.extract(options));
});

afterEach(async () => {
  await disposeFixtures();
});

interface Hold { reached: () => boolean; release: () => void }

function holdStep(internal: Record<string, any>, method: string, matches: () => boolean = () => true): Hold {
  const original = internal[method].bind(internal);
  let reached = false;
  let release = (): void => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  internal[method] = async (...args: unknown[]) => {
    if (!reached && matches()) {
      reached = true;
      await released;
    }
    return original(...args);
  };
  return { reached: () => reached, release: () => release() };
}

function createShow(...furtherLinks: Parameters<typeof createArchivePackage>[0]): ArchivePackage & { library: () => string[] } {
  const fixture = createArchivePackage([["e01.rar"], ["e02.rar", "queued", { totalBytes: 20_480 }], ...furtherLinks], { maxParallelExtract: 1, collectMkvToLibrary: true, autoRename4sf4sj: false });
  fixture.internal.settings.mkvLibraryDir = path.join(fixture.root, "library");
  const library = (): string[] => fs.existsSync(path.join(fixture.root, "library")) ? fs.readdirSync(path.join(fixture.root, "library")).sort() : [];
  return Object.assign(fixture, { library });
}

const everythingExtracted = (fixture: ArchivePackage) => (): boolean => Object.values(fixture.phases()).every((phase) => phase === "extracted");
const everythingExceptTheOpenLink = (fixture: ArchivePackage) => (): boolean => Object.values(fixture.phases()).filter((phase) => phase === "extracted").length === 2;

async function extractAll(fixture: ArchivePackage): Promise<void> {
  void fixture.internal.runPackagePostProcessing("show");
  await waitUntil(() => extractor.events.includes("start:e01.rar"));
  if (fixture.item("e02.rar").status !== "completed") completeItem(fixture, "e02.rar");
  void fixture.internal.runPackagePostProcessing("show");
  for (const name of ["e01.rar", "e02.rar"]) {
    await waitUntil(() => extractor.events.includes(`start:${name}`));
    extractor.release(name);
  }
}

function keepVideosForTheFinalMove(fixture: ArchivePackage): void {
  fixture.internal.requestArchiveFollowUp = () => undefined;
}

const interruptions: Array<[string, (fixture: ArchivePackage) => Promise<void>]> = [
  ["switched off and on again", async (fixture) => {
    fixture.manager.togglePackage("show");
    fixture.manager.togglePackage("show");
  }],
  ["stopped and started again", async (fixture) => {
    fixture.manager.stop();
    await fixture.manager.start();
    fixture.internal.session.running = true;
  }]
];

describe("a package that is interrupted after its last archive", () => {
  it.each(interruptions)("still finishes when it is %s before the closing round", async (_name, interrupt) => {
    const fixture = createShow();
    keepVideosForTheFinalMove(fixture);
    const closingRound = holdStep(fixture.internal, "finishMetadataRenames", everythingExtracted(fixture));
    await extractAll(fixture);
    await waitUntil(closingRound.reached);
    expect(fixture.pkg("show").status).toBe("queued");
    await interrupt(fixture);
    closingRound.release();
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("completed");
  });

  it.each(interruptions)("still brings its videos into the library when it is %s during the final move", async (_name, interrupt) => {
    const fixture = createShow();
    keepVideosForTheFinalMove(fixture);
    const finalMove = holdStep(fixture.internal, "collectMkvFilesToLibrary");
    await extractAll(fixture);
    await waitUntil(finalMove.reached);
    await interrupt(fixture);
    finalMove.release();
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("completed");
  });

  const pauses: Array<[string, (fixture: ArchivePackage) => void, (fixture: ArchivePackage) => Promise<void>]> = [
    ["a pause of the package", (fixture) => fixture.manager.togglePackage("show"), async (fixture) => fixture.manager.togglePackage("show")],
    ["a stop of the queue", (fixture) => fixture.manager.stop(), async (fixture) => fixture.manager.start()]
  ];

  it.each(pauses)("does the final move only after %s has ended", async (_name, interrupt, resume) => {
    const fixture = createShow();
    keepVideosForTheFinalMove(fixture);
    const finalMove = holdStep(fixture.internal, "collectMkvFilesToLibrary");
    await extractAll(fixture);
    await waitUntil(finalMove.reached);
    interrupt(fixture);
    finalMove.release();
    await waitUntil(() => fixture.internal.interruptedDeferredPackages.has("show"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.library()).toEqual([]);
    await resume(fixture);
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("completed");
  });

  const failure = { status: "failed", statusInfo: { phase: "offline" } } as const;

  it("does the final move after a pause although a link failed", async () => {
    const fixture = createShow(["e03.rar", "failed", failure]);
    keepVideosForTheFinalMove(fixture);
    const finalMove = holdStep(fixture.internal, "collectMkvFilesToLibrary");
    await extractAll(fixture);
    await waitUntil(finalMove.reached);
    fixture.manager.togglePackage("show");
    finalMove.release();
    await waitUntil(() => fixture.internal.interruptedDeferredPackages.has("show"));
    fixture.manager.togglePackage("show");
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect([fixture.pkg("show").status, fixture.internal.interruptedDeferredPackages.size]).toEqual(["failed", 0]);
  });

  it("does the final move after a pause when another try of a failed link fails as well", async () => {
    const fixture = createShow(["e03.rar", "failed", failure]);
    keepVideosForTheFinalMove(fixture);
    const finalMove = holdStep(fixture.internal, "collectMkvFilesToLibrary");
    await extractAll(fixture);
    await waitUntil(finalMove.reached);
    fixture.manager.togglePackage("show");
    finalMove.release();
    await waitUntil(() => fixture.internal.interruptedDeferredPackages.has("show"));
    Object.assign(fixture.item("e03.rar"), { status: "queued", statusInfo: { phase: "queued" } });
    fixture.manager.togglePackage("show");
    await fixture.settled();
    endItemWithoutFile(fixture, "e03.rar");
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect([fixture.pkg("show").status, fixture.internal.interruptedDeferredPackages.size]).toEqual(["failed", 0]);
  });

  it("counts as finished when its last open link is removed from the list", async () => {
    const fixture = createShow(["e03.rar", "queued", {}]);
    await extractAll(fixture);
    await waitUntil(() => everythingExceptTheOpenLink(fixture)() && fixture.library().length === 2);
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("queued");
    fixture.manager.removeItem("e03.rar");
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("completed");
  });

  it.each(pauses)("does the closing round only after %s has ended", async (_name, interrupt, resume) => {
    const fixture = createShow();
    keepVideosForTheFinalMove(fixture);
    const closingRound = holdStep(fixture.internal, "finishMetadataRenames", everythingExtracted(fixture));
    await extractAll(fixture);
    await waitUntil(closingRound.reached);
    interrupt(fixture);
    closingRound.release();
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.library()).toEqual([]);
    await resume(fixture);
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("completed");
  });

  it("stays in the list while it is paused before its closing round and leaves it afterwards", async () => {
    const fixture = createShow();
    fixture.internal.settings.completedCleanupPolicy = "package_done";
    keepVideosForTheFinalMove(fixture);
    const closingRound = holdStep(fixture.internal, "finishMetadataRenames", everythingExtracted(fixture));
    await extractAll(fixture);
    await waitUntil(closingRound.reached);
    fixture.manager.togglePackage("show");
    closingRound.release();
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.pkg("show")).toBeDefined();
    expect(fixture.library()).toEqual([]);
    fixture.manager.togglePackage("show");
    await waitUntil(() => fixture.pkg("show") === undefined);
    expect(fixture.library()).toEqual(["e01.mkv", "e02.mkv"]);
  });

  it("stays in the list when it is paused before the last video was moved and its files leave the list at once", async () => {
    const fixture = createShow();
    fixture.internal.settings.completedCleanupPolicy = "immediate";
    const followUp = holdStep(fixture.internal, "autoRenameExtractedVideoFilesImpl", everythingExtracted(fixture));
    await extractAll(fixture);
    await waitUntil(followUp.reached);
    fixture.manager.togglePackage("show");
    followUp.release();
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.pkg("show")).toBeDefined();
    fixture.manager.togglePackage("show");
    await waitUntil(() => fixture.pkg("show") === undefined);
    expect(fixture.library()).toEqual(["e01.mkv", "e02.mkv"]);
  });

  it("does not go on with an archive that ends while the package is paused", async () => {
    const fixture = createShow();
    completeItem(fixture, "e02.rar");
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => extractor.events.includes("start:e01.rar"));
    extractor.release("e01.rar");
    await waitUntil(() => extractor.events.includes("start:e02.rar") && fixture.library().length === 1);
    fixture.manager.togglePackage("show");
    extractor.release("e02.rar");
    await waitUntil(everythingExtracted(fixture));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fixture.library()).toEqual(["e01.mkv"]);
    expect(fixture.internal.hasPostProcessWork("show")).toBe(false);
    fixture.manager.togglePackage("show");
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("completed");
  });

  it("waits for the paused run to end before it plans the next archives", async () => {
    const fixture = createShow();
    fixture.internal.settings.maxParallelExtract = 2;
    const completed: number[] = [];
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => extractor.events.includes("start:e01.rar"));
    const pausedRun = fixture.internal.packagePostProcessTasks.get("show");
    fixture.manager.togglePackage("show");
    fixture.manager.togglePackage("show");
    completeItem(fixture, "e02.rar");
    void fixture.internal.runPackagePostProcessing("show");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(extractor.events.filter((event) => event.startsWith("start:"))).toEqual(["start:e01.rar"]);
    expect(fixture.pkg("show").postProcessLabel).toBe("Entpacken wartet");
    extractor.release("e01.rar");
    await pausedRun;
    completed.push(fixture.pkg("show").extractProgress.completed);
    await waitUntil(() => extractor.events.includes("start:e02.rar"));
    completed.push(fixture.pkg("show").extractProgress.completed);
    extractor.release("e02.rar");
    await waitUntil(() => fixture.library().length === 2);
    await fixture.settled();
    expect(extractor.events.filter((event) => event.startsWith("start:"))).toEqual(["start:e01.rar", "start:e02.rar"]);
    expect(completed).toEqual([1, 1]);
  });

  it("does the final move after a pause although one link is offline", async () => {
    const fixture = createShow();
    fixture.pkg("show").itemIds.push("e03.rar");
    fixture.session.items["e03.rar"] = { ...fixture.item("e02.rar"), id: "e03.rar", fileName: "e03.rar" };
    endItemWithoutFile(fixture, "e03.rar");
    keepVideosForTheFinalMove(fixture);
    const finalMove = holdStep(fixture.internal, "collectMkvFilesToLibrary");
    await extractAll(fixture);
    await waitUntil(finalMove.reached);
    fixture.manager.togglePackage("show");
    finalMove.release();
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.library()).toEqual([]);
    fixture.manager.togglePackage("show");
    await waitUntil(() => fixture.library().length === 2);
    await waitUntil(() => (fixture.pkg("show").terminalAt || 0) > 0);
    expect(fixture.pkg("show").status).toBe("failed");
  });

  it("leaves the list after a pause when it has no archives", async () => {
    const fixture = createArchivePackage([["film.mkv"]], { completedCleanupPolicy: "package_done", autoRename4sf4sj: false });
    const closingStep = holdStep(fixture.internal, "executeDeferredPostExtraction");
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(closingStep.reached);
    fixture.manager.togglePackage("show");
    closingStep.release();
    await fixture.settled();
    fixture.manager.togglePackage("show");
    await waitUntil(() => fixture.pkg("show") === undefined);
  });

  it("does not count as failed when it was switched off right after the files of an unpacked archive were deleted", async () => {
    const fixture = createShow();
    fixture.internal.settings.cleanupMode = "delete";
    completeItem(fixture, "e02.rar");
    extractorMock.mockImplementationOnce(async (options: ExtractOptions) => {
      const archivePath = fixture.item("e01.rar").targetPath;
      options.onProgress?.({ current: 0, total: 2, percent: 0, archiveName: "e01.rar", archivePath, archivePercent: 10, percentKnown: true, activity: "extracting", phase: "extracting" });
      fs.mkdirSync(options.targetDir, { recursive: true });
      fs.writeFileSync(path.join(options.targetDir, "e01.mkv"), "e01");
      await recordVerifiedExtractionOutput(options.targetDir, path.join(options.targetDir, "e01.mkv"));
      fs.rmSync(archivePath);
      await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted:extract");
    });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => fixture.pkg("show").archiveOperations?.[0]?.status === "cancelled");
    await waitUntil(() => !fs.existsSync(fixture.item("e01.rar").targetPath));
    fixture.manager.togglePackage("show");
    await fixture.settled();
    fixture.manager.togglePackage("show");
    await waitUntil(() => extractor.events.includes("start:e02.rar"));
    extractor.release("e02.rar");
    await waitUntil(() => (fixture.pkg("show").terminalAt || 0) > 0);
    expect(fixture.phases()).toEqual({ "e01.rar": "extracted", "e02.rar": "extracted" });
    expect(fixture.pkg("show").archiveOperations?.map((operation) => operation.status)).toEqual(["completed", "completed"]);
    expect(fixture.pkg("show").status).toBe("completed");
    expect(fixture.library()).toEqual(["e01.mkv", "e02.mkv"]);
  });
});

describe("a package whose finished files leave the list at once", () => {
  it("does not unpack the kept archives again when its last file arrives", async () => {
    const fixture = createShow();
    Object.assign(fixture.internal.settings, { completedCleanupPolicy: "immediate", cleanupMode: "none" });
    const pkg = fixture.pkg("show");
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => extractor.events.includes("start:e01.rar"));
    extractor.release("e01.rar");
    await waitUntil(() => pkg.itemIds.length === 1);
    await fixture.settled();
    extractor.events.length = 0;
    completeItem(fixture, "e02.rar");
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => extractor.events.some((event) => event.startsWith("start:")));
    expect(extractor.events).toEqual(["call:e02.rar", "start:e02.rar"]);
    expect(pkg.extractProgress).toMatchObject({ completed: 1, active: 1, total: 2 });
    expect(fixture.phases()).toEqual({ "e02.rar": "extracting" });
    extractor.release("e02.rar");
    await waitUntil(() => fixture.internal.session.packages.show === undefined);
    expect(fixture.library()).toEqual(["e01.mkv", "e02.mkv"]);
  });
});
