import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/main/video-processor", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/video-processor")>();
  return { ...actual, processVideoFile: vi.fn(), resolveVideoTooling: vi.fn() };
});

vi.mock("../src/main/extractor", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/extractor")>();
  return { ...actual, extractPackageArchives: vi.fn(actual.extractPackageArchives) };
});

import { DownloadManager, getAuthoritativeRealDebridTotal } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { recordVerifiedExtractionOutput } from "../src/main/extraction-output";
import { crc32Buffer, validateFileAgainstManifest } from "../src/main/integrity";
import { extractPackageArchives } from "../src/main/extractor";
import { processVideoFile, resolveVideoTooling, type VideoProcessResult } from "../src/main/video-processor";
import { shutdownItemLogs } from "../src/main/item-log";
import { shutdownPackageLogs } from "../src/main/package-log";
import { shutdownRenameLog } from "../src/main/rename-log";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const mockedProcess = processVideoFile as unknown as ReturnType<typeof vi.fn>;
const mockedTooling = resolveVideoTooling as unknown as ReturnType<typeof vi.fn>;
const mockedExtract = extractPackageArchives as unknown as ReturnType<typeof vi.fn>;

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  mockedProcess.mockReset();
  mockedTooling.mockReset();
  mockedExtract.mockReset();
  vi.restoreAllMocks();
  await shutdownItemLogs();
  await shutdownPackageLogs();
  shutdownRenameLog();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(prefix = "mdd-throughput-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function createManager(root: string, overrides: Record<string, unknown> = {}, session = emptySession()) {
  const downloadsRoot = path.join(root, "downloads");
  const extractRoot = path.join(root, "_entpackt");
  const mkvDir = path.join(root, "_mkv");
  fs.mkdirSync(downloadsRoot, { recursive: true });
  fs.mkdirSync(extractRoot, { recursive: true });
  fs.mkdirSync(mkvDir, { recursive: true });
  const manager = new DownloadManager(
    {
      ...defaultSettings(),
      token: "rd-token",
      outputDir: downloadsRoot,
      extractDir: extractRoot,
      mkvLibraryDir: mkvDir,
      autoExtract: true,
      hybridExtract: true,
      cleanupMode: "delete",
      keepGermanAudioOnly: true,
      collectMkvToLibrary: true,
      autoRename4sf4sj: false,
      extractCpuPriority: "low",
      ...overrides
    } as never,
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internals = manager as unknown as Record<string, any>;
  internals.fileStabilizeMinAgeMs = 0;
  return { manager, internals, session, downloadsRoot, extractRoot, mkvDir };
}

function addPackage(
  session: ReturnType<typeof emptySession>,
  downloadsRoot: string,
  extractRoot: string,
  id: string,
  status: PackageEntry["status"] = "completed",
  itemSpecs: Array<Partial<DownloadItem> & { id: string; fileName: string }> = []
): PackageEntry {
  const now = Date.now();
  const outputDir = path.join(downloadsRoot, id);
  const extractDir = path.join(extractRoot, id);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  const pkg: PackageEntry = {
    id,
    name: id,
    outputDir,
    extractDir,
    status,
    itemIds: itemSpecs.map((spec) => spec.id),
    cancelled: false,
    enabled: true,
    createdAt: now,
    updatedAt: now
  };
  session.packageOrder.push(id);
  session.packages[id] = pkg;
  for (const spec of itemSpecs) {
    const targetPath = spec.targetPath ?? path.join(outputDir, spec.fileName);
    session.items[spec.id] = {
      id: spec.id,
      packageId: id,
      url: spec.url ?? `https://rapidgator.net/file/${spec.id}/${spec.fileName}`,
      provider: spec.provider ?? "realdebrid",
      status: spec.status ?? "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: spec.downloadedBytes ?? 1024,
      totalBytes: spec.totalBytes ?? 1024,
      progressPercent: spec.progressPercent ?? 100,
      fileName: spec.fileName,
      targetPath,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: spec.fullStatus ?? "Entpacken - Ausstehend",
      createdAt: now,
      updatedAt: now
    };
  }
  return pkg;
}

describe("postprocess throughput, lock inversion, fast-path, streaming, priority, crc32, and pre-alloc", () => {
  it("keeps chainPackageFileOp unblocked while hybrid post-extract waits on deferredAudioStripLimiter and runs processVideoFile", async () => {
    const root = createRoot();
    const { internals, session, downloadsRoot, extractRoot, mkvDir } = createManager(root);
    const rarBytes = Buffer.from("Rar!\x1a\x07\x01\x00test-rar-bytes");
    const pkg = addPackage(session, downloadsRoot, extractRoot, "Hybrid.Lock.S01", "downloading", [
      { id: "h1", fileName: "Hybrid.Lock.S01E01.rar", status: "completed", fullStatus: "Entpacken - Ausstehend", downloadedBytes: rarBytes.length, totalBytes: rarBytes.length },
      { id: "h2", fileName: "Hybrid.Lock.S01E02.rar", status: "downloading", fullStatus: "Download läuft" }
    ]);
    const rar1 = path.join(pkg.outputDir, "Hybrid.Lock.S01E01.rar");
    fs.writeFileSync(rar1, rarBytes);
    const ep1 = path.join(pkg.extractDir, "Hybrid.Lock.S01E01.German.DL.720p.mkv");

    mockedExtract.mockImplementation(async (opts: any) => {
      fs.writeFileSync(ep1, "episode-one-payload");
      await opts.publishOutput(async () => {
        await recordVerifiedExtractionOutput(pkg.extractDir, ep1);
      });
      return { extracted: 1, failed: 0 };
    });

    let releaseRemux: (() => void) | null = null;
    let enteredRemux = false;
    mockedTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    mockedProcess.mockImplementation(async () => {
      enteredRemux = true;
      await new Promise<void>((resolve) => {
        releaseRemux = resolve;
      });
      return { action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 } as VideoProcessResult;
    });

    const releaseBlocker = await internals.deferredAudioStripLimiter.acquire(1);
    const items = pkg.itemIds.map((id) => session.items[id]);
    const extracted = await internals.runHybridExtraction(pkg.id, pkg, items);
    expect(extracted).toBe(1);

    await vi.waitFor(() => expect(internals.deferredAudioStripLimiter.snapshot().waiting).toBe(1), { timeout: 3000 });

    const publishWhileWaiting = await Promise.race([
      internals.chainPackageFileOp(pkg.id, async () => "unblocked-while-waiting"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 500))
    ]);
    expect(publishWhileWaiting).toBe("unblocked-while-waiting");

    releaseBlocker();
    await vi.waitFor(() => expect(enteredRemux).toBe(true), { timeout: 3000 });

    const publishWhileRemuxing = await Promise.race([
      internals.chainPackageFileOp(pkg.id, async () => "unblocked-while-remuxing"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 500))
    ]);
    expect(publishWhileRemuxing).toBe("unblocked-while-remuxing");

    releaseRemux!();
    const hybridTasks = [...(internals.packageHybridPostProcessTasks.get(pkg.id) || [])];
    await Promise.all(hybridTasks);

    expect(fs.existsSync(path.join(mkvDir, "Hybrid.Lock.S01E01.German.720p.mkv"))).toBe(true);
    expect(fs.existsSync(ep1)).toBe(false);
  });

  it("fast-paths non-DL packages past deferredAudioStripLimiter without queuing or triggering backpressure", async () => {
    const root = createRoot();
    const { internals, session, downloadsRoot, extractRoot, mkvDir } = createManager(root, {
      maxParallelExtract: 2
    });
    const pkg = addPackage(session, downloadsRoot, extractRoot, "Pure.German.S01", "completed", [
      { id: "ng1", fileName: "Pure.German.S01E01.rar", status: "completed", fullStatus: "Entpackt - Done (1.0s)" }
    ]);
    const mkvPath = path.join(pkg.extractDir, "Pure.German.S01E01.GERMAN.720p.mkv");
    fs.writeFileSync(mkvPath, "german-only-mkv");
    await recordVerifiedExtractionOutput(pkg.extractDir, mkvPath);

    const holdActive = await internals.deferredAudioStripLimiter.acquire(1);
    const waitingHolders: Array<Promise<() => void>> = [];
    for (let i = 0; i < 5; i += 1) {
      waitingHolders.push(internals.deferredAudioStripLimiter.acquire(1));
    }
    expect(internals.deferredAudioStripLimiter.snapshot().waiting).toBe(5);
    expect(internals.effectivePostProcessConcurrency()).toBe(2);

    const observedLabels: string[] = [];
    const origEmitState = internals.emitState.bind(internals);
    vi.spyOn(internals, "emitState").mockImplementation((...args: any[]) => {
      if (pkg.postProcessLabel) observedLabels.push(pkg.postProcessLabel);
      return origEmitState(...args);
    });

    const finished = await Promise.race([
      internals.runDeferredPostExtraction(pkg.id, pkg, 1, 0, true, 1).then(() => "done"),
      new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 1000))
    ]);

    expect(finished).toBe("done");
    expect(internals.deferredAudioStripLimiter.snapshot().waiting).toBe(5);
    expect(internals.effectivePostProcessConcurrency()).toBe(2);
    expect(observedLabels).not.toContain("Tonspur wartet");
    expect(mockedProcess).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(mkvDir, "Pure.German.S01E01.GERMAN.720p.mkv"))).toBe(true);
    expect(fs.existsSync(mkvPath)).toBe(false);

    holdActive();
    for (const waiter of waitingHolders) {
      (await waiter)();
    }
  });

  it("fast-paths non-DL hybrid extractions past deferredAudioStripLimiter directly to mkvLibraryDir", async () => {
    const root = createRoot();
    const { internals, session, downloadsRoot, extractRoot, mkvDir } = createManager(root);
    const rarBytes = Buffer.from("Rar!\x1a\x07\x01\x00non-dl-hybrid");
    const pkg = addPackage(session, downloadsRoot, extractRoot, "Hybrid.German.Only", "downloading", [
      { id: "hg1", fileName: "Hybrid.German.Only.S01E01.rar", status: "completed", fullStatus: "Entpacken - Ausstehend", downloadedBytes: rarBytes.length, totalBytes: rarBytes.length },
      { id: "hg2", fileName: "Hybrid.German.Only.S01E02.rar", status: "queued", fullStatus: "Wartet" }
    ]);
    fs.writeFileSync(path.join(pkg.outputDir, "Hybrid.German.Only.S01E01.rar"), rarBytes);
    const mkvPath = path.join(pkg.extractDir, "Hybrid.German.Only.S01E01.GERMAN.720p.mkv");

    mockedExtract.mockImplementation(async (opts: any) => {
      fs.writeFileSync(mkvPath, "german-hybrid-payload");
      await opts.publishOutput(async () => {
        await recordVerifiedExtractionOutput(pkg.extractDir, mkvPath);
      });
      return { extracted: 1, failed: 0 };
    });

    const holdActive = await internals.deferredAudioStripLimiter.acquire(1);
    const extracted = await internals.runHybridExtraction(pkg.id, pkg, pkg.itemIds.map((id) => session.items[id]));
    expect(extracted).toBe(1);

    const hybridTasks = [...(internals.packageHybridPostProcessTasks.get(pkg.id) || [])];
    const finished = await Promise.race([
      Promise.all(hybridTasks).then(() => "done"),
      new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 1000))
    ]);

    expect(finished).toBe("done");
    expect(internals.deferredAudioStripLimiter.snapshot().waiting).toBe(0);
    expect(mockedProcess).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(mkvDir, "Hybrid.German.Only.S01E01.GERMAN.720p.mkv"))).toBe(true);
    expect(fs.existsSync(mkvPath)).toBe(false);

    holdActive();
  });

  it("streams each completed episode individually to mkvLibraryDir while later episodes are still remuxing", async () => {
    const root = createRoot();
    const { internals, session, downloadsRoot, extractRoot, mkvDir } = createManager(root);
    const pkg = addPackage(session, downloadsRoot, extractRoot, "Stream.Show.S01", "completed", [
      { id: "s1", fileName: "Stream.Show.S01.rar", status: "completed", fullStatus: "Entpackt - Done (1.0s)" }
    ]);

    const ep0NonDl = path.join(pkg.extractDir, "Stream.Show.S01E00.German.720p.mkv");
    const ep1Dl = path.join(pkg.extractDir, "Stream.Show.S01E01.German.DL.720p.mkv");
    const ep2Dl = path.join(pkg.extractDir, "Stream.Show.S01E02.German.DL.720p.mkv");
    const ep3Dl = path.join(pkg.extractDir, "Stream.Show.S01E03.German.DL.720p.mkv");
    for (const file of [ep0NonDl, ep1Dl, ep2Dl, ep3Dl]) {
      fs.writeFileSync(file, `payload-${path.basename(file)}`);
      await recordVerifiedExtractionOutput(pkg.extractDir, file);
    }

    const gates = new Map<string, { started: boolean; release: () => void }>();
    const mkGate = (name: string) => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entry = { started: false, release };
      gates.set(name, entry);
      return { entry, promise };
    };
    const g1 = mkGate("Stream.Show.S01E01.German.DL.720p.mkv");
    const g2 = mkGate("Stream.Show.S01E02.German.DL.720p.mkv");
    const g3 = mkGate("Stream.Show.S01E03.German.DL.720p.mkv");
    const gatePromises = new Map([
      ["Stream.Show.S01E01.German.DL.720p.mkv", g1.promise],
      ["Stream.Show.S01E02.German.DL.720p.mkv", g2.promise],
      ["Stream.Show.S01E03.German.DL.720p.mkv", g3.promise]
    ]);

    mockedTooling.mockResolvedValue({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    mockedProcess.mockImplementation(async (filePath: string) => {
      const name = path.basename(filePath);
      const gate = gates.get(name);
      if (gate) gate.started = true;
      await gatePromises.get(name);
      return { action: "remuxed", reason: "german-tag", totalAudioTracks: 2, keptTrackIndex: 0 } as VideoProcessResult;
    });

    const deferredTask = internals.runDeferredPostExtraction(pkg.id, pkg, 1, 0, true, 1);

    await vi.waitFor(() => expect(g1.entry.started).toBe(true), { timeout: 3000 });
    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E00.German.720p.mkv"))).toBe(true);
    expect(fs.existsSync(ep0NonDl)).toBe(false);
    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E01.German.720p.mkv"))).toBe(false);

    g1.entry.release();
    await vi.waitFor(() => expect(g2.entry.started).toBe(true), { timeout: 3000 });
    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E01.German.720p.mkv"))).toBe(true);
    expect(fs.existsSync(ep1Dl)).toBe(false);
    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E02.German.720p.mkv"))).toBe(false);

    g2.entry.release();
    await vi.waitFor(() => expect(g3.entry.started).toBe(true), { timeout: 3000 });
    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E02.German.720p.mkv"))).toBe(true);
    expect(fs.existsSync(ep2Dl)).toBe(false);
    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E03.German.720p.mkv"))).toBe(false);

    g3.entry.release();
    await deferredTask;

    expect(fs.existsSync(path.join(mkvDir, "Stream.Show.S01E03.German.720p.mkv"))).toBe(true);
    expect(fs.existsSync(pkg.extractDir)).toBe(false);
    expect(pkg.remuxOperations?.map((op) => op.fileName)).toEqual([
      "Stream.Show.S01E01.German.720p.mkv",
      "Stream.Show.S01E02.German.720p.mkv",
      "Stream.Show.S01E03.German.720p.mkv"
    ]);
  });

  it("passes configured extractCpuPriority and falls back to the middle level for hybrid and full extraction", async () => {
    const root = createRoot();
    const { internals, session, downloadsRoot, extractRoot } = createManager(root, {
      extractCpuPriority: "low",
      keepGermanAudioOnly: false,
      collectMkvToLibrary: false
    });
    const rar1Bytes = Buffer.from("Rar!\x1a\x07\x01\x00rar-1");
    const rar2Bytes = Buffer.from("Rar!\x1a\x07\x01\x00rar-2");
    const hybridPkg = addPackage(session, downloadsRoot, extractRoot, "Prio.Hybrid", "downloading", [
      { id: "ph1", fileName: "Prio.Hybrid.rar", status: "completed", fullStatus: "Entpacken - Ausstehend", downloadedBytes: rar1Bytes.length, totalBytes: rar1Bytes.length },
      { id: "ph2", fileName: "Prio.Hybrid.ep2.rar", status: "queued", fullStatus: "Wartet" }
    ]);
    fs.writeFileSync(path.join(hybridPkg.outputDir, "Prio.Hybrid.rar"), rar1Bytes);

    const fullPkg = addPackage(session, downloadsRoot, extractRoot, "Prio.Full", "completed", [
      { id: "pf1", fileName: "Prio.Full.rar", status: "completed", fullStatus: "Entpacken - Ausstehend", downloadedBytes: rar2Bytes.length, totalBytes: rar2Bytes.length }
    ]);
    fs.writeFileSync(path.join(fullPkg.outputDir, "Prio.Full.rar"), rar2Bytes);

    const seenPriorities: Array<string | undefined> = [];
    mockedExtract.mockImplementation(async (opts: any) => {
      seenPriorities.push(opts.extractCpuPriority);
      return { extracted: 0, failed: 0 };
    });

    await internals.runHybridExtraction(hybridPkg.id, hybridPkg, hybridPkg.itemIds.map((id) => session.items[id]));
    internals.settings.extractCpuPriority = "" as never;
    await internals.handlePackagePostProcessing(fullPkg.id);

    expect(seenPriorities).toEqual(["low", "middle"]);
  });

  it("computes native zlib.crc32 identically for single and chunked buffers and validates SFV manifests quickly", async () => {
    expect(crc32Buffer(Buffer.from("123456789")) >>> 0).toBe(0xcbf43926);

    const payload = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 4096) {
      payload[i] = (i >>> 12) & 0xff;
    }
    const expected = zlib.crc32(payload) >>> 0;

    const t0 = performance.now();
    let rolling = 0;
    const chunkSize = 256 * 1024;
    for (let off = 0; off < payload.length; off += chunkSize) {
      rolling = crc32Buffer(payload.subarray(off, off + chunkSize), rolling);
    }
    const elapsedMs = performance.now() - t0;

    expect(rolling >>> 0).toBe(expected);
    expect(crc32Buffer(Buffer.from("6789"), crc32Buffer(Buffer.from("12345")) | 0) >>> 0).toBe(0xcbf43926);
    expect(elapsedMs).toBeLessThan(250);

    const root = createRoot("mdd-crc-sfv-");
    const filePath = path.join(root, "sample.bin");
    fs.writeFileSync(filePath, payload.subarray(0, 512 * 1024));
    const expectedHex = (zlib.crc32(payload.subarray(0, 512 * 1024)) >>> 0).toString(16).padStart(8, "0");
    fs.writeFileSync(path.join(root, "sample.sfv"), `sample.bin ${expectedHex}\n`);

    const validation = await validateFileAgainstManifest(filePath, root);
    expect(validation).toEqual({ ok: true, checked: true, message: "CRC32 ok" });
  });

  it("handles pre-alloc recovery in handlePackagePostProcessing asynchronously without fs.truncateSync or fs.rmSync", async () => {
    const root = createRoot();
    const { internals, session, downloadsRoot, extractRoot } = createManager(root, {
      autoExtract: false
    });
    const pkg = addPackage(session, downloadsRoot, extractRoot, "Async.Recovery", "downloading", [
      {
        id: "ar1",
        fileName: "part1.rar",
        status: "queued",
        downloadedBytes: 512,
        totalBytes: 20 * 1024 * 1024,
        progressPercent: 0,
        fullStatus: "Wartet"
      },
      {
        id: "ar2",
        fileName: "part2.rar",
        status: "queued",
        downloadedBytes: 0,
        totalBytes: 20 * 1024 * 1024,
        progressPercent: 0,
        fullStatus: "Wartet"
      }
    ]);
    const file1 = path.join(pkg.outputDir, "part1.rar");
    const file2 = path.join(pkg.outputDir, "part2.rar");
    const fd1 = fs.openSync(file1, "w");
    fs.ftruncateSync(fd1, 20 * 1024 * 1024);
    fs.closeSync(fd1);
    const fd2 = fs.openSync(file2, "w");
    fs.ftruncateSync(fd2, 20 * 1024 * 1024);
    fs.closeSync(fd2);

    const truncateSyncSpy = vi.spyOn(fs, "truncateSync");
    const rmSyncSpy = vi.spyOn(fs, "rmSync");

    await internals.handlePackagePostProcessing(pkg.id);

    expect(truncateSyncSpy).not.toHaveBeenCalled();
    expect(rmSyncSpy).not.toHaveBeenCalled();
    expect(fs.statSync(file1).size).toBe(512);
    expect(fs.existsSync(file2)).toBe(false);
    expect(session.items.ar1.statusInfo).toEqual({ phase: "redownload", reason: "partial_file" });
    expect(session.items.ar2.statusInfo).toEqual({ phase: "redownload", reason: "partial_file" });
  });

  it("prefers exact HTTP 200 Content-Length over rounded knownTotal on initial attempts without pre-alloc underflow", async () => {
    expect(
      getAuthoritativeRealDebridTotal("realdebrid", 4_771_020, 0, 200, 4_770_526, null, false)
    ).toEqual({
      totalBytes: 4_770_526,
      source: "content-length",
      mismatchBytes: 494
    });

    expect(
      getAuthoritativeRealDebridTotal("realdebrid", 4_771_020, 65_536, 200, 4_770_526, null, false)
    ).toBeNull();

    expect(
      getAuthoritativeRealDebridTotal("realdebrid", 4_771_020, 65_536, 200, 4_770_526, null, true)
    ).toEqual({
      totalBytes: 4_770_526,
      source: "content-length",
      mismatchBytes: 494
    });

    const cases = [
      { id: "underflow", announced: 262_638, actual: 262_144 },
      { id: "overflow", announced: 261_650, actual: 262_144 }
    ];

    for (const testCase of cases) {
      const payload = Buffer.alloc(testCase.actual, 0x42);
      const server = http.createServer((_req, res) => {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(payload.length)
        });
        res.end(payload);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;

      try {
        const root = createRoot(`mdd-prealloc-${testCase.id}-`);
        const { internals, session, downloadsRoot, extractRoot } = createManager(root, {
          autoExtract: false,
          proxyDownloadEnabled: false
        });
        const pkg = addPackage(session, downloadsRoot, extractRoot, `Pkg.${testCase.id}`, "downloading", [
          {
            id: `item-${testCase.id}`,
            fileName: `${testCase.id}.part7.rar`,
            status: "downloading",
            downloadedBytes: 0,
            totalBytes: testCase.announced,
            progressPercent: 0,
            fullStatus: "Download läuft"
          }
        ]);
        const item = session.items[`item-${testCase.id}`];
        const targetPath = path.join(pkg.outputDir, `${testCase.id}.part7.rar`);
        item.targetPath = targetPath;

        const active = {
          itemId: item.id,
          packageId: pkg.id,
          abortController: new AbortController(),
          abortReason: "",
          phase: "downloading",
          phaseStartedAt: Date.now(),
          phaseDeadlineAt: 0,
          nonResumableCounted: false,
          blockedOnDiskWrite: false,
          blockedOnDiskSince: 0,
          unrestrictRetries: 0,
          resumeHardResetUsed: false
        };

        await internals.downloadToFile(
          active,
          `http://127.0.0.1:${port}/${testCase.id}.part7.rar`,
          targetPath,
          testCase.announced
        );

        expect(item.totalBytes).toBe(testCase.actual);
        expect(item.downloadedBytes).toBe(testCase.actual);
        expect(fs.statSync(targetPath).size).toBe(testCase.actual);
      } finally {
        server.close();
        await once(server, "close");
      }
    }
  });
});
