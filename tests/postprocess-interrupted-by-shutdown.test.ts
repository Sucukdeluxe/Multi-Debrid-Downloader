import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import { createStoragePaths, emptySession, loadSession } from "../src/main/storage";

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    (manager as any).skipShutdownPersist = true;
    (manager as any).blockAllPersistence = true;
    manager.prepareForShutdown();
  }
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-postprocess-shutdown-"));
  roots.push(root);
  const outputDir = path.join(root, "downloads");
  const extractDir = path.join(root, "extract");
  const mkvLibraryDir = path.join(root, "library");
  const packageExtractDir = path.join(extractDir, "Show.S03");
  const video = path.join(packageExtractDir, "Show.S03E01.German.720p.WEB.x264-GRP.mkv");
  fs.mkdirSync(path.join(outputDir, "Show.S03"), { recursive: true });
  fs.mkdirSync(packageExtractDir, { recursive: true });
  fs.mkdirSync(mkvLibraryDir, { recursive: true });
  fs.writeFileSync(video, Buffer.alloc(4096, 7));
  await recordVerifiedExtractionOutput(packageExtractDir, video);
  const session = emptySession();
  const now = Date.now();
  session.packageOrder = ["pkg"];
  session.packages.pkg = { id: "pkg", name: "Show.S03", outputDir: path.join(outputDir, "Show.S03"), extractDir: packageExtractDir, status: "completed", itemIds: ["a"], cancelled: false, enabled: true, createdAt: now, updatedAt: now } as never;
  session.items.a = { id: "a", packageId: "pkg", url: "https://example.invalid/a", provider: "realdebrid", status: "completed", retries: 0, speedBps: 0, downloadedBytes: 1024, totalBytes: 1024, progressPercent: 100, fileName: "show.s03e01.rar", targetPath: path.join(outputDir, "Show.S03", "show.s03e01.rar"), resumable: true, attempts: 1, lastError: "", fullStatus: "Entpackt - Done (89.8s)", createdAt: now, updatedAt: now } as never;
  const settings = { ...defaultSettings(), token: "rd-token", outputDir, extractDir, mkvLibraryDir, autoExtract: true, collectMkvToLibrary: true, keepGermanAudioOnly: false, completedCleanupPolicy: "package_done" as const };
  const storagePaths = createStoragePaths(path.join(root, "state"));
  return { session, settings, storagePaths, video, target: path.join(mkvLibraryDir, path.basename(video)) };
}

function launch(context: Awaited<ReturnType<typeof setup>>, session = context.session) {
  const manager = new DownloadManager(context.settings, session, context.storagePaths);
  managers.push(manager);
  return manager;
}

function holdMoveUntilAborted(errorFor: (reason: string) => Error) {
  let reached: () => void = () => undefined;
  const moving = new Promise<void>((resolve) => { reached = resolve; });
  vi.spyOn(DownloadManager.prototype as any, "collectMkvFilesToLibrary").mockImplementation(async function (this: any, packageId: unknown) {
    const signal: AbortSignal = this.packageDeferredPostProcessAbortControllers.get(packageId).signal;
    reached();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw errorFor(String(signal.reason));
  });
  return moving;
}

function holdInAudioQueue(video: string) {
  let reached: () => void = () => undefined;
  const queued = new Promise<void>((resolve) => { reached = resolve; });
  vi.spyOn(DownloadManager.prototype as any, "streamNonDlMkvFilesToLibrary").mockResolvedValue(undefined);
  vi.spyOn(DownloadManager.prototype as any, "findAudioStripTargets").mockImplementation(async function (this: any) {
    for (let slot = 0; slot < 4; slot += 1) await this.deferredAudioStripLimiter.acquire(4);
    setTimeout(reached, 20);
    return [video];
  });
  return queued;
}

const settle = async (manager: DownloadManager): Promise<void> => {
  await Promise.all([...((manager as any).packageDeferredPostProcessTasks.get("pkg") ?? [])]);
};

describe("post-processing interrupted before the videos were moved", () => {
  for (const [name, errorFor] of [
    ["an abort error", (reason: string) => new Error(`aborted:${reason}`)],
    ["a plain shutdown error", (reason: string) => new Error(reason)]
  ] as const) {
    it(`keeps the package when shutdown ends in ${name} and finishes it after the restart`, async () => {
      const context = await setup();
      const moving = holdMoveUntilAborted(errorFor);
      const first = launch(context);
      await moving;
      const running = settle(first);
      first.prepareForShutdown();
      await running;
      expect(first.getSession().packages.pkg).toBeDefined();
      expect(first.getSession().packages.pkg.terminalAt).toBeUndefined();
      expect(first.getSession().packages.pkg.postProcessErrorCategory).toBeUndefined();
      (first as any).persistNow();
      vi.restoreAllMocks();

      const second = launch(context, loadSession(context.storagePaths));
      await settle(second);
      await vi.waitFor(() => expect(fs.existsSync(context.target)).toBe(true));
      expect(fs.existsSync(context.video)).toBe(false);
      await vi.waitFor(() => expect(second.getSession().packages.pkg).toBeUndefined());
    });
  }

  for (const reason of ["shutdown", "stop"] as const) {
    it(`keeps a package waiting for its audio slot on ${reason} and finishes it after the restart`, async () => {
      const context = await setup();
      const queued = holdInAudioQueue(context.video);
      context.settings.keepGermanAudioOnly = true;
      const first = launch(context);
      await queued;
      expect((first as any).deferredAudioStripLimiter.snapshot().waiting).toBe(1);
      const running = settle(first);
      if (reason === "shutdown") first.prepareForShutdown();
      else (first as any).abortPostProcessing("stop");
      await running;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(first.getSession().packages.pkg).toBeDefined();
      expect(first.getSession().items.a).toBeDefined();
      first.prepareForShutdown();
      vi.restoreAllMocks();

      context.settings.keepGermanAudioOnly = false;
      const second = launch(context, loadSession(context.storagePaths));
      await settle(second);
      await vi.waitFor(() => expect(fs.existsSync(context.target)).toBe(true));
      expect(fs.existsSync(context.video)).toBe(false);
    });
  }

  function addBrokenEpisode(context: Awaited<ReturnType<typeof setup>>) {
    const broken = path.join(context.session.packages.pkg.outputDir, "show.s03e02.rar");
    fs.writeFileSync(broken, Buffer.alloc(1024, 1));
    context.session.packages.pkg.itemIds.push("b");
    context.session.items.b = { ...context.session.items.a, id: "b", url: "https://example.invalid/b", fileName: "show.s03e02.rar", targetPath: broken, fullStatus: "Entpack-Fehler [show.s03e02.rar]: Checksum/CRC-Fehler im Archiv", updatedAt: Date.now() - 3_600_000 };
    context.settings.failedExtractionCleanupMinutes = 10;
    return broken;
  }

  it("still moves the good episodes of a package with a broken archive after the restart", async () => {
    const context = await setup();
    addBrokenEpisode(context);
    const moving = holdMoveUntilAborted((reason) => new Error(`aborted:${reason}`));
    const first = launch(context);
    await moving;
    const running = settle(first);
    first.prepareForShutdown();
    await running;
    vi.restoreAllMocks();
    const second = launch(context, loadSession(context.storagePaths));
    await settle(second);
    await vi.waitFor(() => expect(fs.existsSync(context.target)).toBe(true));
    expect(second.getSession().items.b.fullStatus).toContain("Entpack-Fehler");
  });

  it("does not drop an interrupted package when its broken archive is cleaned up", async () => {
    const context = await setup();
    const broken = addBrokenEpisode(context);
    const moving = holdMoveUntilAborted((reason) => new Error(`aborted:${reason}`));
    const manager = launch(context);
    await moving;
    const running = settle(manager);
    (manager as any).abortPostProcessing("stop");
    await running;
    vi.restoreAllMocks();
    await manager.cleanupFailedExtractionArchives();
    expect(fs.existsSync(broken)).toBe(false);
    expect(manager.getSession().packages.pkg).toBeDefined();
    (manager as any).triggerPendingExtractions();
    await settle(manager);
    await vi.waitFor(() => expect(fs.existsSync(context.target)).toBe(true));
    await vi.waitFor(() => expect(manager.getSession().packages.pkg).toBeUndefined());
  });

  it("finishes the package when a newer run replaces a slower one", async () => {
    const context = await setup();
    const moving = holdMoveUntilAborted((reason) => new Error(reason));
    const manager = launch(context);
    await moving;
    vi.restoreAllMocks();
    const pkg = manager.getSession().packages.pkg;
    await (manager as any).runDeferredPostExtraction("pkg", pkg, 1, 0, true, 0);
    await vi.waitFor(() => expect(fs.existsSync(context.target)).toBe(true));
    await vi.waitFor(() => expect(manager.getSession().packages.pkg).toBeUndefined());
  });

  it("keeps the package when the newest run is interrupted after replacing another", async () => {
    const context = await setup();
    const moving = holdMoveUntilAborted((reason) => new Error(reason));
    const manager = launch(context);
    await moving;
    const pkg = manager.getSession().packages.pkg;
    const secondMoving = holdMoveUntilAborted((reason) => new Error(reason));
    void (manager as any).runDeferredPostExtraction("pkg", pkg, 1, 0, true, 0);
    await secondMoving;
    const running = settle(manager);
    (manager as any).abortPostProcessing("stop");
    await running;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.getSession().packages.pkg).toBeDefined();
    expect(fs.existsSync(context.video)).toBe(true);
  });

  it("continues after stop and start without a restart", async () => {
    const context = await setup();
    const moving = holdMoveUntilAborted((reason) => new Error(`aborted:${reason}`));
    const manager = launch(context);
    await moving;
    const running = settle(manager);
    (manager as any).abortPostProcessing("stop");
    await running;
    vi.restoreAllMocks();
    (manager as any).triggerPendingExtractions();
    await settle(manager);
    await vi.waitFor(() => expect(fs.existsSync(context.target)).toBe(true));
    await vi.waitFor(() => expect(manager.getSession().packages.pkg).toBeUndefined());
  });

  it("keeps the package in the list when the user stops the run", async () => {
    const context = await setup();
    const moving = holdMoveUntilAborted((reason) => new Error(`aborted:${reason}`));
    const manager = launch(context);
    await moving;
    const running = settle(manager);
    (manager as any).abortPostProcessing("stop");
    await running;
    expect(manager.getSession().packages.pkg).toBeDefined();
    expect(fs.existsSync(context.video)).toBe(true);
  });
});
