import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";

function recoveredManager(status: string, terminalAt = 100, postProcessCompletedAt = 100) {
  const manager = Object.create(DownloadManager.prototype) as any;
  const pkg = { id: "package", name: "Package", status, enabled: true, cancelled: false, itemIds: ["item"], terminalAt, postProcessCompletedAt, updatedAt: 100 };
  manager.settings = { ...defaultSettings(), autoExtract: true, keepGermanAudioOnly: true };
  manager.session = { packageOrder: [pkg.id], packages: { [pkg.id]: pkg }, items: { item: { id: "item", packageId: pkg.id, status: "completed", fullStatus: "Entpackt" } } };
  manager.packagePostProcessTasks = new Map();
  manager.dirtyItemIds = new Set();
  manager.dirtyPackageIds = new Set();
  manager.activeTasks = new Map();
  manager.archiveHintsByPackage = new Map();
  manager.removedPartsByPackage = new Map();
  manager.archivePlanners = new WeakMap();
  manager.forcedExtractionPackages = new Set();
  manager.hasDeferredPostProcessPending = vi.fn(() => false);
  manager.runDeferredPostExtraction = vi.fn(async () => {});
  manager.runPackagePostProcessing = vi.fn(async () => {});
  manager.persistSoon = vi.fn();
  manager.emitState = vi.fn();
  manager.resetSessionTotalsIfQueueEmpty = vi.fn();
  return { manager, pkg };
}

it.each(["completed", "failed"])("does not rerun already finalized %s package work on startup", status => {
  const { manager, pkg } = recoveredManager(status);
  manager.recoverPostProcessingOnStartup();
  expect(manager.runDeferredPostExtraction).not.toHaveBeenCalled();
  expect(manager.runPackagePostProcessing).not.toHaveBeenCalled();
  expect(pkg.status).toBe(status);
  expect(pkg.terminalAt).toBe(100);
  expect(manager.persistSoon).not.toHaveBeenCalled();
});

it.each([[0, 0], [100, 0], [0, 100]])("still resumes unfinished postprocessing with markers %s/%s", (terminalAt, completedAt) => {
  const { manager } = recoveredManager("queued", terminalAt, completedAt);
  manager.recoverPostProcessingOnStartup();
  expect(manager.runDeferredPostExtraction).toHaveBeenCalledOnce();
});

it("still retries explicitly pending extraction even if stale terminal markers exist", () => {
  const { manager } = recoveredManager("failed");
  manager.session.items.item.fullStatus = "Entpacken - Ausstehend";
  manager.recoverPostProcessingOnStartup();
  expect(manager.runPackagePostProcessing).toHaveBeenCalledOnce();
});

it.each(["archive", "remux", "cleanup", "postprocess"])("retains %s errors across normalization and recovery without replay", phase => {
  const { manager, pkg } = recoveredManager("completed");
  if (phase === "archive") Object.assign(pkg, { archiveOperations: [{ id: "archive", name: "archive.rar", itemIds: ["item"], partCount: 1, startedAt: 1, completedAt: 2, durationMs: 1, status: "failed", errorCategory: "Entpacken" }] });
  if (phase === "remux") Object.assign(pkg, { remuxOperations: [{ id: "remux", fileName: "video.mkv", startedAt: 1, completedAt: 2, durationMs: 1, status: "failed", errorCategory: "Remux" }] });
  if (phase === "cleanup") Object.assign(pkg, { cleanupErrorCategory: "Cleanup" });
  if (phase === "postprocess") Object.assign(pkg, { postProcessErrorCategory: "Nachbearbeitung" });
  manager.normalizeSessionStatuses();
  manager.recoverPostProcessingOnStartup();
  expect(pkg.status).toBe("failed");
  expect(pkg.terminalAt).toBe(100);
  expect(manager.runDeferredPostExtraction).not.toHaveBeenCalled();
});

it("retains legacy extraction-error labels without operation telemetry", () => {
  const { manager, pkg } = recoveredManager("completed");
  manager.session.items.item.fullStatus = "Entpack-Fehler [archive.rar]: CRC";
  manager.normalizeSessionStatuses();
  expect(pkg.status).toBe("failed");
});

it.each([
  ["EBUSY: resource busy or locked, unlink 'C:\\out\\.mdd-extract-0123456789ab-AbCdEf\\show.mkv'", 1],
  ["Checksum/CRC-Fehler im Archiv", 0]
])("repeats an extraction only when closing the app interrupted it: %s", (detail, runs) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-interrupted-"));
  try {
    const targetPath = path.join(outputDir, "show.part01.rar");
    fs.writeFileSync(targetPath, "archive");
    const { manager, pkg } = recoveredManager("failed");
    Object.assign(pkg, { outputDir, extractDir: path.join(outputDir, "out") });
    Object.assign(manager.session.items.item, { fileName: "show.part01.rar", targetPath, fullStatus: `Entpacken - Error (neuer Versuch möglich) [show.part01.rar]: ${detail}` });
    manager.recoverPostProcessingOnStartup();
    expect(manager.runPackagePostProcessing).toHaveBeenCalledTimes(runs);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});
