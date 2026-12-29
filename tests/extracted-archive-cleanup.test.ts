import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import * as extractor from "../src/main/extractor";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Zeitlimit");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function setup(cleanupMode: "delete" | "trash" | "none" = "delete") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-arch-clean-"));
  roots.push(root);
  const packageDir = path.join(root, "downloads", "Show.S01");
  fs.mkdirSync(packageDir, { recursive: true });
  const file = (name: string) => {
    const target = path.join(packageDir, name);
    fs.writeFileSync(target, name);
    return target;
  };
  const files = {
    ep1: file("Show.S01E01.rar"),
    ep1Volume: file("Show.S01E01.r00"),
    ep1Sfv: file("Show.S01E01.sfv"),
    ep2Part1: file("Show.S01E02.part1.rar"),
    ep2Part2: file("Show.S01E02.part2.rar"),
    other: file("keep.txt")
  };
  const now = Date.now();
  const session = emptySession();
  const packageId = "pkg";
  const items = [
    { id: "ep1", fileName: "Show.S01E01.rar", targetPath: files.ep1, status: "completed", fullStatus: "Entpackt - Done (1.2s)" },
    { id: "ep2a", fileName: "Show.S01E02.part1.rar", targetPath: files.ep2Part1, status: "completed", fullStatus: "Entpackt - Done (0.8s)" },
    { id: "ep2b", fileName: "Show.S01E02.part2.rar", targetPath: files.ep2Part2, status: "completed", fullStatus: "Entpacken - Ausstehend" },
    { id: "ep3", fileName: "Show.S01E03.rar", targetPath: "", status: "queued", fullStatus: "Warte auf Festplatte" }
  ];
  session.packageOrder = [packageId];
  session.packages[packageId] = {
    id: packageId, name: "Show.S01", outputDir: packageDir, extractDir: path.join(root, "extract", "Show.S01"),
    status: "downloading", itemIds: items.map((item) => item.id), cancelled: false, enabled: true, createdAt: now, updatedAt: now
  } as never;
  for (const item of items) {
    session.items[item.id] = {
      ...item, packageId, url: `https://hoster.example/${item.id}`, provider: "realdebrid", retries: 0, speedBps: 0,
      downloadedBytes: 10, totalBytes: 10, progressPercent: item.status === "completed" ? 100 : 0, resumable: true,
      attempts: 1, lastError: "", createdAt: now, updatedAt: now
    } as never;
  }
  const manager = new DownloadManager(
    { ...defaultSettings(), token: "rd-token", outputDir: path.join(root, "downloads"), extractDir: path.join(root, "extract"), autoExtract: true, cleanupMode },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  return { manager, files, internals: manager as unknown as Record<string, any>, packageId, session };
}

describe("archives of an unfinished package", () => {
  it("are removed on startup once their archive set is fully extracted", async () => {
    const { files } = setup();

    await waitFor(() => !fs.existsSync(files.ep1));
    await waitFor(() => !fs.existsSync(files.ep1Volume) && !fs.existsSync(files.ep1Sfv));
    expect(fs.existsSync(files.ep2Part1)).toBe(true);
    expect(fs.existsSync(files.ep2Part2)).toBe(true);
    expect(fs.existsSync(files.other)).toBe(true);
  });

  it("are removed right after a hybrid extraction finished their set", async () => {
    const { files, internals, packageId, session } = setup();
    await waitFor(() => !fs.existsSync(files.ep1));
    session.items.ep2b.fullStatus = "Entpackt - Done (2.0s)";

    internals.queueExtractedArchiveCleanup(packageId);

    await waitFor(() => !fs.existsSync(files.ep2Part1) && !fs.existsSync(files.ep2Part2));
    expect(fs.existsSync(files.other)).toBe(true);
  });

  it.each(["trash", "none"] as const)("stay in place with cleanup mode %s", async (mode) => {
    const { files, internals } = setup(mode);
    await internals.cleanupQueue;
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(fs.existsSync(files.ep1)).toBe(true);
    expect(fs.existsSync(files.ep1Volume)).toBe(true);
  });

  it("free their disk space while other archives are extracted and the audio cleanup is still waiting", async () => {
    const { files, internals, packageId, session } = setup();
    await waitFor(() => !fs.existsSync(files.ep1));
    fs.writeFileSync(files.ep1, "Show.S01E01.rar");
    session.items.ep1.fullStatus = "Entpacken - Ausstehend";
    session.items.ep2a.fullStatus = "Entpacken - Ausstehend";
    internals.settings.keepGermanAudioOnly = true;
    internals.findReadyArchiveSets = async () => new Set([files.ep1, files.ep2Part1].map((file) => path.resolve(file).toLowerCase()));
    internals.waitForCompletedArchiveFilesToSettle = async () => {};
    internals.findAudioStripTargets = async () => ["Show.S01E01.mkv"];
    let finishSecondArchive: () => void = () => {};
    const secondArchive = new Promise<void>((resolve) => { finishSecondArchive = resolve; });
    let releaseAudio: () => void = () => {};
    let audioWaiting = false;
    internals.deferredAudioStripLimiter.acquire = () => new Promise((_resolve, reject) => {
      audioWaiting = true;
      releaseAudio = () => reject(new Error("aborted:deferred"));
    });
    vi.spyOn(extractor, "extractPackageArchives").mockImplementation(async (options) => {
      const done = (archivePath: string, current: number) => options.onProgress?.({
        current, total: 2, percent: current * 50, archiveName: path.basename(archivePath), archivePath,
        archivePercent: 100, phase: "extracting", archiveDone: true, archiveSuccess: true
      } as never);
      done(files.ep1, 1);
      await secondArchive;
      done(files.ep2Part1, 2);
      return { extracted: 2, failed: 0, lastError: "" };
    });

    const items = session.packages[packageId].itemIds.map((id: string) => session.items[id]);
    const extraction = internals.runHybridExtraction(packageId, session.packages[packageId], items);
    await waitFor(() => !fs.existsSync(files.ep1));
    expect(fs.existsSync(files.ep2Part1)).toBe(true);
    expect(fs.existsSync(files.ep2Part2)).toBe(true);

    finishSecondArchive();
    await extraction;
    await waitFor(() => audioWaiting && !fs.existsSync(files.ep2Part1) && !fs.existsSync(files.ep2Part2));
    expect(internals.packageHybridPostProcessTasks.get(packageId)?.size).toBe(1);
    expect(fs.existsSync(files.other)).toBe(true);
    releaseAudio();
    await Promise.allSettled([...(internals.packageHybridPostProcessTasks.get(packageId) || [])]);
  });

  it("is triggered from the hybrid extraction step", () => {
    const source = fs.readFileSync(path.join(__dirname, "../src/main/download-manager.ts"), "utf8");
    const hybridEnd = source.slice(source.indexOf("await this.collectMkvFilesToLibrary(packageId, pkg, hybridShouldAbort, true, { skipFreshCheck: true });"), source.indexOf("hybridHandle.task = hybridTask;"));
    expect(hybridEnd).toContain("this.queueExtractedArchiveCleanup(packageId);");
  });
});
