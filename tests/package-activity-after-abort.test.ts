import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import type { PackageActivity } from "../src/shared/status-model";
import { createManagerFixture, disposeFixtures, waitUntil, type ManagerFixture } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

afterEach(async () => {
  extractorMock.mockReset();
  vi.restoreAllMocks();
  await disposeFixtures();
});

interface HeldStep {
  entered: Promise<void>;
  release: () => void;
}

function holdStep(fixture: ManagerFixture, method: string, result?: unknown): HeldStep {
  let enter = (): void => undefined;
  let release = (): void => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const original = fixture.internal[method];
  fixture.internal[method] = vi.fn(async () => {
    fixture.internal[method] = original;
    enter();
    await released;
    return result;
  });
  return { entered, release };
}

function createFixture(settings: Record<string, unknown> = {}): ManagerFixture {
  const fixture = createManagerFixture({
    settings: { cleanupMode: "none", autoExtractWhenStopped: false, ...settings },
    files: { "downloads/show/a.rar": "1", "extract/show/a.mkv": "video", "downloads/other/b.rar": "2" },
    packages: [
      { id: "show", status: "completed", items: [{ id: "a", status: "completed", fullStatus: "Entpackt (3 s)", statusInfo: { phase: "extracted", durationMs: 3_000 } }] },
      { id: "other", status: "completed", items: [{ id: "b", status: "completed", fullStatus: "Fertig (1 B)" }] }
    ]
  });
  fixture.internal.canPostProcessMediaFile = vi.fn(async () => true);
  fixture.internal.autoRenameExtractedVideoFiles = vi.fn(async () => 0);
  fixture.internal.collectMkvFilesToLibrary = vi.fn(async () => undefined);
  return fixture;
}

function startDeferredRun(fixture: ManagerFixture): Promise<void> {
  return fixture.internal.runDeferredPostExtraction("show", fixture.pkg("show"), 1, 0, false, 1);
}

function activity(fixture: ManagerFixture, packageId = "show"): PackageActivity | undefined {
  const pkg = fixture.pkg(packageId);
  expect(Boolean(pkg.postProcess)).toBe(Boolean(pkg.postProcessLabel));
  return pkg.postProcess;
}

const ABORTS: [string, (fixture: ManagerFixture) => unknown][] = [
  ["switched off", (fixture) => fixture.manager.togglePackage("show")],
  ["reset", (fixture) => fixture.manager.resetPackage("show")],
  ["stopped with all others", (fixture) => fixture.manager.stop()]
];

describe("the activity of a package whose post-processing was aborted", () => {
  it.each(ABORTS)("disappears while its files were being moved: %s", async (_name, abort) => {
    const fixture = createFixture();
    const step = holdStep(fixture, "collectMkvFilesToLibrary");
    const run = startDeferredRun(fixture);
    await step.entered;
    expect(activity(fixture)).toEqual({ phase: "move" });

    const aborted = abort(fixture);
    step.release();
    await Promise.all([run, aborted]);

    expect(activity(fixture)).toBeUndefined();
  });

  it("disappears at once when the package is switched off, not only after the running step", async () => {
    const fixture = createFixture();
    const step = holdStep(fixture, "collectMkvFilesToLibrary");
    const run = startDeferredRun(fixture);
    await step.entered;

    fixture.manager.togglePackage("show");

    expect(fixture.pkg("show").enabled).toBe(false);
    expect(activity(fixture)).toBeUndefined();
    step.release();
    await run;
  });

  it("does not come back when the aborted run reaches its next step", async () => {
    const fixture = createFixture({ cleanupMode: "delete" });
    fixture.internal.settings.autoExtract = true;
    const step = holdStep(fixture, "canPostProcessMediaFile", true);
    const run = startDeferredRun(fixture);
    await step.entered;

    fixture.manager.togglePackage("show");
    step.release();
    await run;

    expect(activity(fixture)).toBeUndefined();
  });

  it("belongs to the new run when the package was switched on again", async () => {
    const fixture = createFixture();
    const first = holdStep(fixture, "autoRenameExtractedVideoFiles", 0);
    const firstRun = startDeferredRun(fixture);
    await first.entered;
    fixture.manager.togglePackage("show");
    fixture.manager.togglePackage("show");
    const second = holdStep(fixture, "collectMkvFilesToLibrary");
    const secondRun = startDeferredRun(fixture);
    await second.entered;

    first.release();
    await firstRun;

    expect(activity(fixture)).toEqual({ phase: "move" });
    second.release();
    await secondRun;
    expect(activity(fixture)).toBeUndefined();
  });

  it("belongs to the new run when it replaced the old one", async () => {
    const fixture = createFixture();
    const first = holdStep(fixture, "autoRenameExtractedVideoFiles", 0);
    const firstRun = startDeferredRun(fixture);
    await first.entered;
    const second = holdStep(fixture, "collectMkvFilesToLibrary");
    const secondRun = startDeferredRun(fixture);
    await second.entered;

    first.release();
    await firstRun;

    expect(activity(fixture)).toEqual({ phase: "move" });
    second.release();
    await secondRun;
    expect(activity(fixture)).toBeUndefined();
  });
});

describe("the activity of a package that waits for its turn", () => {
  it.each(ABORTS)("disappears together with the wait: %s", async (_name, abort) => {
    const fixture = createFixture();
    const blocker = holdStep(fixture, "handlePackagePostProcessing");
    fixture.internal.effectivePostProcessConcurrency = () => 1;
    const blocking = fixture.internal.runPackagePostProcessing("other");
    await blocker.entered;
    const waiting = fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => Boolean(fixture.pkg("show").postProcess));
    expect(activity(fixture)).toEqual({ phase: "queued" });

    const aborted = abort(fixture);
    blocker.release();
    await Promise.all([blocking, waiting, aborted]);

    expect(activity(fixture)).toBeUndefined();
  });
});

describe("the activity of a package whose processing broke off", () => {
  it("disappears when the run ends with an unexpected error", async () => {
    const fixture = createManagerFixture({
      settings: { hybridExtract: true },
      files: { "downloads/show/a.rar": "1" },
      packages: [{ id: "show", items: [{ id: "a", status: "completed", fullStatus: "Fertig (1 B)" }, { id: "b" }] }]
    });
    fixture.internal.settings.autoExtract = true;
    fixture.internal.runHybridExtraction = vi.fn(async () => {
      expect(activity(fixture)).toEqual({ phase: "preparing" });
      throw new Error("Ordner nicht lesbar");
    });

    await fixture.internal.runPackagePostProcessing("show");

    expect(fixture.internal.runHybridExtraction).toHaveBeenCalledOnce();
    expect(activity(fixture)).toBeUndefined();
  });
});

describe("an aborted extraction whose package is processed again already", () => {
  function createExtractionFixture(hybridExtract: boolean): ManagerFixture {
    const loadedAt = Date.now() - 60_000;
    const fixture = createManagerFixture({
      settings: { hybridExtract, maxParallelExtract: 2 },
      files: { "downloads/show/a.zip": "PK archive" },
      packages: [{
        id: "show",
        status: "downloading",
        items: [
          { id: "a", fileName: "a.zip", status: "completed", completedAt: loadedAt, fullStatus: "Fertig (10 B)" },
          ...(hybridExtract ? [{ id: "b", fileName: "b.zip" }] : [])
        ]
      }]
    });
    fs.utimesSync(fixture.item("a").targetPath, loadedAt / 1000, loadedAt / 1000);
    fixture.internal.settings.autoExtract = true;
    fixture.internal.runDeferredPostExtraction = vi.fn(async () => undefined);
    return fixture;
  }

  const DISK_FULL = "Zu wenig Speicherplatz zum Entpacken: benötigt 50.0 GB, frei 1.0 GB";

  function startExtraction(fixture: ManagerFixture): { run: Promise<void>; fail: (error: Error) => void; started: () => Promise<void> } {
    let fail: ((error: Error) => void) | undefined;
    extractorMock.mockImplementation((options: ExtractOptions) => new Promise((_resolve, reject) => {
      options.onProgress?.({ archiveName: "a.zip", current: 0, total: 1, phase: "extracting", percent: 10 } as never);
      fail = reject;
    }));
    return {
      run: fixture.internal.runPackagePostProcessing("show"),
      fail: (error) => fail?.(error),
      started: () => waitUntil(() => fail !== undefined)
    };
  }

  it.each([["whole package", false], ["package that still loads", true]])("starts the new run only after the old one has ended (%s)", async (_name, hybridExtract) => {
    const fixture = createExtractionFixture(hybridExtract);
    const runs: { options: ExtractOptions; end: (error?: Error) => void }[] = [];
    extractorMock.mockImplementation((options: ExtractOptions) => new Promise((resolve, reject) => {
      options.onProgress?.({ archiveName: "a.zip", current: 0, total: 1, phase: "extracting", percent: 10 } as never);
      runs.push({ options, end: (error) => error ? reject(error) : resolve({ extracted: 1, failed: 0, lastError: "" }) });
    }));
    const first = fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => runs.length === 1);
    fixture.manager.togglePackage("show");
    fixture.manager.togglePackage("show");
    const second = fixture.internal.runPackagePostProcessing("show");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(runs).toHaveLength(1);
    expect(activity(fixture)).toEqual({ phase: "queued" });

    runs[0].end(new Error("aborted:extract"));
    await first;
    await waitUntil(() => runs.length === 2);

    expect({ status: fixture.pkg("show").status, activity: activity(fixture), item: fixture.item("a").statusInfo }).toEqual({
      status: "extracting",
      activity: expect.objectContaining({ phase: "extracting" }),
      item: expect.objectContaining({ phase: "extracting" })
    });
    runs[1].options.onProgress?.({ archiveName: "a.zip", current: 1, total: 1, phase: "extracting", percent: 100, archiveDone: true, archiveSuccess: true } as never);
    runs[1].end();
    await second;
    expect(fixture.item("a").statusInfo?.phase).toBe("extracted");
    expect(activity(fixture)).toBeUndefined();
    expect(fixture.internal.packagePostProcessActive).toBe(0);
  });

  it("shows the pause when the new run was switched off before it got a slot", async () => {
    const fixture = createExtractionFixture(false);
    fixture.internal.settings.maxParallelExtract = 1;
    const extraction = startExtraction(fixture);
    await extraction.started();
    fixture.manager.togglePackage("show");
    fixture.manager.togglePackage("show");
    const second = fixture.internal.runPackagePostProcessing("show");
    fixture.manager.togglePackage("show");
    extraction.fail(new Error("aborted:extract"));
    await extraction.run;
    await second;

    expect(extractorMock).toHaveBeenCalledOnce();
    expect(fixture.pkg("show").status).toBe("paused");
    expect(fixture.item("a").statusInfo).toEqual({ phase: "extract_paused" });
    expect(activity(fixture)).toBeUndefined();
    expect(fixture.internal.packagePostProcessActive).toBe(0);
    expect(fixture.internal.packagePostProcessWaiters).toEqual([]);
  });

  it("shows the pause when no new run took over", async () => {
    const fixture = createExtractionFixture(false);
    let end = (): void => undefined;
    extractorMock.mockImplementation((options: ExtractOptions) => new Promise((_resolve, reject) => {
      options.onProgress?.({ archiveName: "a.zip", current: 0, total: 1, phase: "extracting", percent: 10 } as never);
      end = () => reject(new Error("aborted:extract"));
    }));
    const run = fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => extractorMock.mock.calls.length === 1);

    fixture.manager.togglePackage("show");
    end();
    await run;

    expect(fixture.item("a").statusInfo).toEqual({ phase: "extract_paused" });
    expect(activity(fixture)).toBeUndefined();
  });

  function diskWait(fixture: ManagerFixture): unknown {
    return {
      retries: fixture.internal.packageDiskRetryAfterByPackage.size,
      needed: fixture.internal.extractionDiskNeededBytesByPackage.size,
      events: fixture.internal.diskWaitEvents.length,
      blocksDownloads: fixture.internal.downloadDiskBlockedUntil > Date.now()
    };
  }

  const NO_DISK_WAIT = { retries: 0, needed: 0, events: 0, blocksDownloads: false };

  it.each([
    ["stopped", "aborted:extract", "extract_paused"],
    ["out of disk space", DISK_FULL, "extract_disk"]
  ])("is no failed result when the package was switched off (%s)", async (_name, error, phase) => {
    const fixture = createExtractionFixture(false);
    const history = vi.fn();
    fixture.internal.onHistoryEntryCallback = history;
    const extraction = startExtraction(fixture);
    await extraction.started();

    fixture.manager.togglePackage("show");
    extraction.fail(new Error(error));
    await extraction.run;

    expect(fixture.pkg("show").status).toBe("paused");
    expect(fixture.pkg("show").terminalAt || 0).toBe(0);
    expect(fixture.item("a").statusInfo?.phase).toBe(phase);
    expect(history).not.toHaveBeenCalled();
    expect(diskWait(fixture)).toEqual(NO_DISK_WAIT);
  });

  it("does not hold back the result of a finished run", async () => {
    const fixture = createExtractionFixture(false);
    const extraction = startExtraction(fixture);
    await extraction.started();
    const alone = fixture.internal.createRunContext(["show"], Date.now(), true);
    const shared = fixture.internal.createRunContext(["show", "other"], Date.now(), false);

    fixture.manager.togglePackage("show");
    extraction.fail(new Error("aborted:extract"));
    await extraction.run;

    expect(fixture.internal.runContexts.has(alone.id)).toBe(false);
    expect([...shared.packageGenerations.keys()]).toEqual(["other"]);
  });

  it("leaves no disk wait behind for a removed package", async () => {
    const fixture = createExtractionFixture(false);
    const extraction = startExtraction(fixture);
    await extraction.started();

    fixture.internal.removePackageFromSession("show", ["a"]);
    extraction.fail(new Error(DISK_FULL));
    await extraction.run;

    expect(diskWait(fixture)).toEqual(NO_DISK_WAIT);
  });
});
