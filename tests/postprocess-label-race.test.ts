import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { buildDownloadsViewModel } from "../src/renderer/views/downloads/downloads-model";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { shutdownItemLogs } from "../src/main/item-log";
import { shutdownPackageLogs } from "../src/main/package-log";
import { shutdownRenameLog } from "../src/main/rename-log";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  await shutdownItemLogs();
  await shutdownPackageLogs();
  shutdownRenameLog();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createTestContext() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-postprocess-label-"));
  roots.push(root);
  const downloadsRoot = path.join(root, "downloads");
  const extractRoot = path.join(root, "_entpackt");
  const mkvDir = path.join(root, "_mkv");
  fs.mkdirSync(downloadsRoot, { recursive: true });
  fs.mkdirSync(extractRoot, { recursive: true });
  fs.mkdirSync(mkvDir, { recursive: true });
  const session = emptySession();
  const manager = new DownloadManager(
    {
      ...defaultSettings(),
      token: "rd-token",
      outputDir: downloadsRoot,
      extractDir: extractRoot,
      mkvLibraryDir: mkvDir,
      autoExtract: true,
      hybridExtract: true,
      cleanupMode: "none",
      keepGermanAudioOnly: false,
      collectMkvToLibrary: false,
      autoRename4sf4sj: false
    } as never,
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internals = manager as unknown as Record<string, any>;
  return { manager, internals, session, downloadsRoot, extractRoot };
}

function addTestPackage(
  session: ReturnType<typeof emptySession>,
  downloadsRoot: string,
  extractRoot: string,
  id: string,
  items: Array<Partial<DownloadItem> & { id: string; fileName: string }>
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
    status: "downloading",
    itemIds: items.map((item) => item.id),
    cancelled: false,
    enabled: true,
    createdAt: now,
    updatedAt: now
  };
  session.packageOrder.push(id);
  session.packages[id] = pkg;
  for (const spec of items) {
    session.items[spec.id] = {
      id: spec.id,
      packageId: id,
      url: `https://rapidgator.net/file/${spec.id}/${spec.fileName}`,
      provider: "realdebrid",
      status: spec.status ?? "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: 1024,
      totalBytes: 1024,
      progressPercent: spec.status === "downloading" ? 50 : 100,
      fileName: spec.fileName,
      targetPath: path.join(outputDir, spec.fileName),
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: spec.fullStatus ?? "Entpackt",
      createdAt: now,
      updatedAt: now
    };
  }
  return pkg;
}

describe("postProcessLabel hybrid/deferred visibility and delta dirty sync", () => {
  it("marks package dirty immediately on a new post-processing step so delta snapshot emits label changes", () => {
    const { internals, session, downloadsRoot, extractRoot } = createTestContext();
    const pkg = addTestPackage(session, downloadsRoot, extractRoot, "Delta.Label.S01", [
      { id: "i1", fileName: "Delta.Label.S01E01.rar", status: "completed" }
    ]);
    pkg.status = "completed";
    session.running = true;
    internals.getSnapshotForEmit(true);
    internals.lastDeltaSweepAt = Date.now();

    internals.showPostProcessActivity(pkg.id, pkg, { phase: "audio", current: 2, currentTotal: 6 });

    const delta = internals.getSnapshotForEmit(false);
    expect(delta.payloadKind).toBe("delta");
    expect(delta.session.packages[pkg.id]?.postProcess).toEqual({ phase: "audio", current: 2, currentTotal: 6 });
    expect(delta.session.packages[pkg.id]?.postProcessLabel).toBe("Tonspur (2/6)");
  });

  it("carries active hybrid audio-strip queue and progress labels into deferred post-extraction without falling back to Nachbearbeitung", async () => {
    const { internals, session, downloadsRoot, extractRoot } = createTestContext();
    const pkg = addTestPackage(session, downloadsRoot, extractRoot, "Hybrid.Queue.S01", [
      { id: "h1", fileName: "Hybrid.Queue.S01E01.rar", status: "completed" },
      { id: "h2", fileName: "Hybrid.Queue.S01E02.rar", status: "downloading", fullStatus: "Download läuft" }
    ]);

    const hybridController = new AbortController();
    let releaseHybrid!: () => void;
    const hybridGate = new Promise<void>((resolve) => {
      releaseHybrid = resolve;
    });
    internals.packageHybridPostProcessTasks.set(pkg.id, new Set([hybridGate]));

    internals.setHybridPostProcessActivity(pkg.id, pkg, hybridController, { phase: "audio_queued" });
    expect(pkg.postProcessLabel).toBeUndefined();

    session.items.h2.status = "completed";
    session.items.h2.progressPercent = 100;
    session.items.h2.fullStatus = "Entpackt";
    pkg.status = "completed";

    const deferredTask = internals.runDeferredPostExtraction(pkg.id, pkg, 2, 0, true, 2);
    expect(pkg.postProcess).toEqual({ phase: "audio_queued" });

    internals.setHybridPostProcessActivity(pkg.id, pkg, hybridController, { phase: "audio", current: 1, currentTotal: 2 });
    expect(pkg.postProcess).toEqual({ phase: "audio", current: 1, currentTotal: 2 });

    internals.setHybridPostProcessActivity(pkg.id, pkg, hybridController, undefined);
    internals.packageHybridPostProcessTasks.delete(pkg.id);
    releaseHybrid();

    await deferredTask;
    expect(pkg.postProcessLabel).toBeUndefined();
  });

  it("sets Nachbearbeitung and marks package dirty when no specific hybrid label is active", async () => {
    const { internals, session, downloadsRoot, extractRoot } = createTestContext();
    const pkg = addTestPackage(session, downloadsRoot, extractRoot, "Plain.Deferred.S01", [
      { id: "p1", fileName: "Plain.Deferred.S01E01.rar", status: "completed" }
    ]);
    pkg.status = "completed";
    session.running = true;
    internals.getSnapshotForEmit(true);
    internals.lastDeltaSweepAt = Date.now();

    let releaseHybrid!: () => void;
    const hybridGate = new Promise<void>((resolve) => {
      releaseHybrid = resolve;
    });
    internals.packageHybridPostProcessTasks.set(pkg.id, new Set([hybridGate]));

    const deferredTask = internals.runDeferredPostExtraction(pkg.id, pkg, 1, 0, true, 1);
    expect(pkg.postProcessLabel).toBe("Nachbearbeitung");
    const delta = internals.getSnapshotForEmit(false);
    expect(delta.payloadKind).toBe("delta");
    expect(delta.session.packages[pkg.id]?.postProcessLabel).toBe("Nachbearbeitung");

    internals.packageHybridPostProcessTasks.delete(pkg.id);
    releaseHybrid();

    await deferredTask;
    expect(pkg.postProcessLabel).toBeUndefined();
  });

  it("does not overwrite an active extraction label while pkg.status is extracting", () => {
    const { internals, session, downloadsRoot, extractRoot } = createTestContext();
    const pkg = addTestPackage(session, downloadsRoot, extractRoot, "Extract.Collision.S01", [
      { id: "e1", fileName: "Extract.Collision.S01E01.rar", status: "completed", fullStatus: "Entpacken - Ausstehend" }
    ]);
    pkg.status = "extracting";
    pkg.postProcessLabel = "Entpacken 45% (1/1)";

    const hybridController = new AbortController();
    internals.setHybridPostProcessActivity(pkg.id, pkg, hybridController, { phase: "audio", current: 1, currentTotal: 1 });
    expect(pkg.postProcessLabel).toBe("Entpacken 45% (1/1)");
    expect(internals.getActiveHybridPostProcessActivity(pkg.id)).toEqual({ phase: "audio", current: 1, currentTotal: 1 });
  });

  it("clears pkg.postProcessLabel when the last hybrid task ends without pending deferred work so hideExtractedItems and sidebar counts stay accurate", () => {
    const { internals, session, downloadsRoot, extractRoot } = createTestContext();
    const pkg = addTestPackage(session, downloadsRoot, extractRoot, "Zombie.Clear.S01", [
      { id: "z1", fileName: "Zombie.Clear.S01E01.rar", status: "completed", fullStatus: "Entpackt" }
    ]);
    pkg.status = "completed";

    const hybridController = new AbortController();
    internals.setHybridPostProcessActivity(pkg.id, pkg, hybridController, { phase: "move" });
    expect(pkg.postProcessLabel).toBe("Videos verschieben");

    internals.setHybridPostProcessActivity(pkg.id, pkg, hybridController, undefined);
    expect(pkg.postProcessLabel).toBeUndefined();

    const vm = buildDownloadsViewModel({
      packages: { [pkg.id]: pkg },
      items: { z1: session.items.z1 },
      packageOrder: [pkg.id],
      filter: "all",
      providerFilter: "",
      query: "",
      displayMode: "packages",
      hideExtractedItems: true,
      collapsedPackageIds: [],
      selectedIds: [],
      showAllPackages: true,
      renderLimit: 100
    });
    expect(vm.packageRows).toHaveLength(0);
    expect(vm.counts.active).toBe(0);
    expect(vm.counts.completed).toBe(0);
  });

  it("does not carry a finished hybrid label into runDeferredPostExtraction when no hybrid phase is active", async () => {
    const { internals, session, downloadsRoot, extractRoot } = createTestContext();
    const pkg = addTestPackage(session, downloadsRoot, extractRoot, "Stale.Deferred.S01", [
      { id: "s1", fileName: "Stale.Deferred.S01E01.rar", status: "completed", fullStatus: "Entpackt" }
    ]);
    pkg.status = "completed";
    pkg.postProcessLabel = "Videos verschieben";

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    internals.packageHybridPostProcessTasks.set(pkg.id, new Set([gate]));

    const deferredTask = internals.runDeferredPostExtraction(pkg.id, pkg, 1, 0, true, 1);
    expect(pkg.postProcessLabel).toBe("Nachbearbeitung");

    internals.packageHybridPostProcessTasks.delete(pkg.id);
    releaseGate();
    await deferredTask;
    expect(pkg.postProcessLabel).toBeUndefined();
  });
});
