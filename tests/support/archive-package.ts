import path from "node:path";
import { vi } from "vitest";
import type { ExtractOptions, ExtractProgressUpdate } from "../../src/main/extractor";
import { resolveItemStatus } from "../../src/shared/status-format";
import type { AppSettings, DownloadItem } from "../../src/shared/types";
import { createManagerFixture, waitUntil, type ManagerFixture } from "./manager-fixture";

export const OPAQUE = "a9f8e7d6c5b4a3210987654321fedcba";
const PART_BYTES = 20_480;

export type ArchiveRow = [fileName: string, status?: DownloadItem["status"], extra?: Partial<DownloadItem>];

export interface ArchivePackage extends ManagerFixture {
  phases: () => Record<string, string>;
  settled: () => Promise<void>;
}

export function createArchivePackage(rows: ArchiveRow[], settings: Partial<AppSettings> = {}): ArchivePackage {
  const fixture = createManagerFixture({ packages: [{ id: "show", status: "downloading", items: rows.map(([fileName]) => ({ id: fileName, fileName })) }] });
  Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true, autoExtractWhenStopped: false, ...settings });
  fixture.internal.session.running = true;
  fixture.internal.ensureScheduler = async () => undefined;
  fixture.internal.waitForCompletedArchiveFilesToSettle = async () => true;
  const now = Date.now();
  for (const [fileName, status = "completed", extra = {}] of rows) {
    const loaded = status === "completed"
      ? { targetPath: fixture.file(`downloads/show/${fileName}`, Buffer.alloc(PART_BYTES, 1)), downloadedBytes: PART_BYTES, totalBytes: PART_BYTES, progressPercent: 100, completedAt: now - 60_000, fullStatus: "Fertig (20 KB)" }
      : { fullStatus: status === "failed" ? "Fehler" : status === "cancelled" ? "Übersprungen" : "Wartet" };
    const item = Object.assign(fixture.item(fileName), { status, statusInfo: undefined, ...(status === "failed" ? { onlineStatus: "offline" as const } : {}), ...loaded, ...extra });
    if (!extra.statusInfo) item.statusInfo = resolveItemStatus(item);
  }
  return Object.assign(fixture, {
    phases: () => Object.fromEntries(Object.values(fixture.session.items).map((item) => [item.id, resolveItemStatus(item).phase])),
    settled: () => waitUntil(() => fixture.internal.packagePostProcessTasks.size === 0
      && fixture.internal.packageDeferredPostProcessTasks.size === 0 && fixture.internal.packageHybridPostProcessTasks.size === 0)
  });
}

export function completeItem(fixture: ManagerFixture, id: string, fileName = id): void {
  const item = fixture.item(id);
  Object.assign(item, { status: "completed", fileName, targetPath: fixture.file(`downloads/show/${fileName}`, Buffer.alloc(PART_BYTES, 1)), downloadedBytes: PART_BYTES, totalBytes: PART_BYTES, progressPercent: 100 });
  fixture.internal.noteItemDownloadCompleted(item, fixture.pkg("show"));
}

export function endItemWithoutFile(fixture: ManagerFixture, id: string): void {
  const item = fixture.item(id);
  Object.assign(item, { status: "failed", onlineStatus: "offline", statusInfo: { phase: "offline" }, fullStatus: "Offline" });
  fixture.internal.noteItemEndedWithoutFile(fixture.pkg("show"));
}

export function archiveNames(options: ExtractOptions): string[] {
  return [...options.onlyArchives ?? []].map((archive) => path.basename(archive)).sort();
}

export function finishArchive(options: ExtractOptions, archivePath: string, archiveSuccess: boolean, current = 1, total = 1): void {
  options.onProgress?.({
    current, total, percent: Math.round((current / total) * 100), archiveName: path.basename(archivePath), archivePath, archivePercent: 100, phase: "extracting", archiveDone: true, archiveSuccess
  } as ExtractProgressUpdate);
}

export function extractEverythingExcept(failing: readonly string[] = []) {
  return vi.fn(async (options: ExtractOptions) => {
    let failed = 0;
    let extracted = 0;
    for (const archivePath of options.onlyArchives ?? []) {
      const archiveName = path.basename(archivePath);
      const succeeds = !failing.includes(archiveName);
      if (!succeeds) {
        failed += 1;
        await options.onArchiveFailure?.({ archiveName, category: "unsupported_format", errorText: "Archivformat nicht unterstützt", suggestRedownload: false } as never);
      } else {
        extracted += 1;
      }
      finishArchive(options, archivePath, succeeds);
    }
    return { extracted, failed, lastError: failed > 0 ? "Archivformat nicht unterstützt" : "" };
  });
}
