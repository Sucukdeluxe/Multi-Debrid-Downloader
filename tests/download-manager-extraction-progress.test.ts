import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { formatItemStatus } from "../src/shared/status-format";
import type { ExtractOptions, ExtractProgressUpdate } from "../src/main/extractor";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

const tempDirs: string[] = [];

afterEach(() => {
  extractorMock.mockReset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFixture(mode: "hybrid" | "full") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-extract-progress-"));
  tempDirs.push(root);
  const session = emptySession();
  const manager = new DownloadManager({
    ...defaultSettings(),
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extract"),
    autoExtract: true,
    hybridExtract: mode === "hybrid"
  }, session, createStoragePaths(path.join(root, "state")));
  const internal = manager as any;
  internal.emitState = () => undefined;
  internal.persistSoon = () => undefined;
  internal.waitForCompletedArchiveFilesToSettle = async () => undefined;
  const packageId = "progress-pkg";
  const outputDir = path.join(root, "downloads", packageId);
  const extractDir = path.join(root, "extract", packageId);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  const createdAt = Date.now() - 20_000;
  session.packageOrder = [packageId];
  session.packages[packageId] = {
    id: packageId,
    name: packageId,
    outputDir,
    extractDir,
    status: "queued",
    itemIds: ["success", "pending"],
    cancelled: false,
    enabled: true,
    createdAt,
    updatedAt: createdAt
  };
  for (const id of ["success", "pending"]) {
    const archivePath = path.join(outputDir, `${id}.zip`);
    const zip = new AdmZip();
    zip.addFile(`${id}.txt`, Buffer.from(id));
    zip.writeZip(archivePath);
    const size = fs.statSync(archivePath).size;
    session.items[id] = {
      id,
      packageId,
      url: `https://example.invalid/${id}`,
      provider: "realdebrid",
      status: "completed",
      retries: 0,
      speedBps: 0,
      downloadedBytes: size,
      totalBytes: size,
      progressPercent: 100,
      fileName: `${id}.zip`,
      targetPath: archivePath,
      resumable: true,
      attempts: 1,
      lastError: "",
      fullStatus: "Entpacken - Ausstehend",
      createdAt,
      updatedAt: createdAt
    };
  }
  return {
    session,
    run: async () => {
      if (mode === "hybrid") {
        await internal.runHybridExtraction(packageId, session.packages[packageId], Object.values(session.items));
        await Promise.all([...internal.packageHybridPostProcessTasks.get(packageId) || []]);
      } else {
        await internal.handlePackagePostProcessing(packageId);
      }
    }
  };
}

function progress(archiveName: string, current: number, overrides: Partial<ExtractProgressUpdate> = {}): ExtractProgressUpdate {
  return { archiveName, current, total: 2, phase: "extracting", percent: current * 50, archivePercent: 50, ...overrides };
}

describe.each(["hybrid", "full"] as const)("%s extraction progress", (mode) => {
  it("does not finish another active archive when the aggregate completion counter advances", async () => {
    const fixture = createFixture(mode);
    fixture.session.items.success.lastError = "Previous extraction CRC failure";
    fixture.session.items.pending.lastError = "Unresolved extraction failure";
    let activeLabel = "";
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      options.onProgress?.(progress("success.zip", 0));
      options.onProgress?.(progress("pending.zip", 1));
      activeLabel = fixture.session.items.pending.fullStatus;
      options.onProgress?.(progress("success.zip", 1, { archiveDone: true, archiveSuccess: true }));
      await options.onArchiveFailure?.({
        archiveName: "pending.zip",
        category: "unknown",
        errorText: "Extractor backend failure",
        suggestRedownload: false
      });
      options.onProgress?.(progress("pending.zip", 2, { archiveDone: true, archiveSuccess: false }));
      options.onProgress?.({ archiveName: "", current: 2, total: 2, phase: "done", percent: 100 });
      return { extracted: 1, failed: 1, lastError: "Extractor backend failure" };
    });

    await fixture.run();

    expect(extractorMock).toHaveBeenCalledOnce();
    expect(activeLabel).toContain("Entpacken 50%");
    expect(fixture.session.items.success.fullStatus).toMatch(/^Entpackt\b/);
    expect(fixture.session.items.success.lastError).toBe("");
    expect(fixture.session.items.pending.lastError).toBe(mode === "hybrid" ? "Extractor backend failure" : "Unresolved extraction failure");
    expect(fixture.session.items.pending.fullStatus).not.toMatch(/^Entpackt\b/);
    expect(fixture.session.items.pending.fullStatus).toMatch(mode === "hybrid" ? /^Entpacken - Error/ : /^Entpack-Fehler/);
    const shown = formatItemStatus(fixture.session.items.pending, "de");
    expect(shown.label).toBe("Entpack-Fehler");
    expect(shown.tooltip).toContain("Extractor backend failure");
  });

  it("accepts explicit resumed and skipped terminal events without an initial progress pulse", async () => {
    const fixture = createFixture(mode);
    const terminalLabels: string[] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      options.onProgress?.(progress("success.zip", 1, { archiveDone: true, archiveSuccess: true, archivePercent: 100 }));
      terminalLabels.push(fixture.session.items.success.fullStatus);
      options.onProgress?.(progress("pending.zip", 2, { archiveDone: true, archiveSkipped: true, archivePercent: 100 }));
      terminalLabels.push(fixture.session.items.pending.fullStatus);
      options.onProgress?.({ archiveName: "", current: 2, total: 2, phase: "done", percent: 100 });
      return { extracted: 2, failed: 0 };
    });

    await fixture.run();

    expect(extractorMock).toHaveBeenCalledOnce();
    expect(terminalLabels).toHaveLength(2);
    expect(terminalLabels.every((label) => /^Entpackt\b/.test(label))).toBe(true);
    expect(Object.values(fixture.session.items).every((item) => /^Entpackt\b/.test(item.fullStatus))).toBe(true);
  });
});
