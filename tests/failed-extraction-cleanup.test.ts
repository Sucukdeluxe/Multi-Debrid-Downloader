import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DownloadManager, archiveSetStem } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { formatItemStatus } from "../src/shared/status-format";
import type { DownloadItem, DownloadStatus } from "../src/shared/types";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function setup(options: { minutes?: number; otherStatus?: DownloadStatus; failedMinutesAgo?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-failed-cleanup-"));
  roots.push(root);
  const outputDir = path.join(root, "downloads", "pkg");
  fs.mkdirSync(outputDir, { recursive: true });
  const session = emptySession();
  const now = Date.now();
  const failedAt = now - (options.failedMinutesAgo ?? 11) * 60_000;
  session.packageOrder = ["pkg"];
  session.packages.pkg = { id: "pkg", name: "Show.S01", outputDir, extractDir: path.join(root, "extract"), status: "completed", itemIds: [], cancelled: false, enabled: true, createdAt: now, updatedAt: now } as never;
  const add = (id: string, fileName: string, status: DownloadStatus, fullStatus: string) => {
    const targetPath = path.join(outputDir, fileName);
    fs.writeFileSync(targetPath, Buffer.alloc(1024, 1));
    session.items[id] = { id, packageId: "pkg", url: `https://example.invalid/${id}`, provider: "realdebrid", status, retries: 0, speedBps: 0, downloadedBytes: 1024, totalBytes: 1024, progressPercent: 100, fileName, targetPath, resumable: true, attempts: 1, lastError: "", fullStatus, createdAt: failedAt, updatedAt: failedAt } as DownloadItem;
    session.packages.pkg.itemIds.push(id);
    return targetPath;
  };
  const failure = "Entpack-Fehler [show.s01e01.part1.rar]: Checksum/CRC-Fehler im Archiv";
  const partOne = add("e01-1", "show.s01e01.part1.rar", "completed", failure);
  const partTwo = add("e01-2", "show.s01e01.part2.rar", options.otherStatus ?? "completed", options.otherStatus && options.otherStatus !== "completed" ? "Wartet" : failure);
  const healthy = add("e02-1", "show.s01e02.part1.rar", "completed", "Entpackt - Done (2.1s)");
  const manager = new DownloadManager(
    { ...defaultSettings(), token: "rd-token", outputDir: path.join(root, "downloads"), extractDir: path.join(root, "extract"), failedExtractionCleanupMinutes: options.minutes ?? 10 },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  return { manager, session, partOne, partTwo, healthy, root };
}

describe("automatic removal of archives after a final extraction error", () => {
  it("deletes all parts of the failed archive after the wait time and keeps the entries visible", async () => {
    const { manager, session, partOne, partTwo, healthy } = setup();
    expect(await manager.cleanupFailedExtractionArchives()).toBe(2);
    expect(fs.existsSync(partOne)).toBe(false);
    expect(fs.existsSync(partTwo)).toBe(false);
    expect(fs.existsSync(healthy)).toBe(true);
    expect(session.items["e01-1"].fullStatus).toBe("Entpack-Fehler - gelöscht [show.s01e01.part1.rar]: Checksum/CRC-Fehler im Archiv");
    expect(session.items["e01-1"].status).toBe("completed");
    expect(formatItemStatus(session.items["e01-1"], "de").label).toBe("Fehler (gelöscht)");
    expect(await manager.cleanupFailedExtractionArchives()).toBe(0);
  });

  it("does not download deleted archives again after an app restart", async () => {
    const { manager, session, root } = setup();
    expect(await manager.cleanupFailedExtractionArchives()).toBe(2);
    const restarted = new DownloadManager(
      { ...defaultSettings(), token: "rd-token", outputDir: path.join(root, "downloads"), extractDir: path.join(root, "extract"), failedExtractionCleanupMinutes: 10 },
      session,
      createStoragePaths(path.join(root, "state"))
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const id of ["e01-1", "e01-2"]) {
      expect(session.items[id].status).toBe("completed");
      expect(session.items[id].fullStatus.startsWith("Entpack-Fehler - gelöscht")).toBe(true);
    }
    expect(restarted.getSnapshot().session.items["e01-1"].status).toBe("completed");
  });

  it("waits the configured time before deleting", async () => {
    const { manager, partOne } = setup({ failedMinutesAgo: 4 });
    expect(await manager.cleanupFailedExtractionArchives()).toBe(0);
    expect(fs.existsSync(partOne)).toBe(true);
  });

  it("keeps the archive while another part of it is still downloading", async () => {
    const { manager, partOne } = setup({ otherStatus: "downloading" });
    expect(await manager.cleanupFailedExtractionArchives()).toBe(0);
    expect(fs.existsSync(partOne)).toBe(true);
  });

  it("does nothing when the setting is 0", async () => {
    const { manager, partOne } = setup({ minutes: 0 });
    expect(await manager.cleanupFailedExtractionArchives()).toBe(0);
    expect(fs.existsSync(partOne)).toBe(true);
  });

  it("groups multi-volume archive names into one set", () => {
    expect(archiveSetStem("Show.S01E01.part01.rar")).toBe(archiveSetStem("show.s01e01.part12.rar"));
    expect(archiveSetStem("movie.r00")).toBe(archiveSetStem("movie.rar"));
    expect(archiveSetStem("pack.7z.001")).toBe(archiveSetStem("pack.7z.002"));
    expect(archiveSetStem("show.s01e01.part1.rar")).not.toBe(archiveSetStem("show.s01e02.part1.rar"));
  });
});
