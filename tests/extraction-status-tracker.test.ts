import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DownloadItem } from "../src/shared/types";
import { ExtractionStatusTracker, reconcileStaleExtractionItemsAsync, reconcileStaleExtractionItemsSync } from "../src/main/extraction-status-tracker";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeItem(id: string, fileName: string, targetDir: string, fullStatus: string): DownloadItem {
  return {
    id,
    packageId: "pkg-cf",
    url: `https://ddownload.com/${id}`,
    provider: "ddownload",
    status: "completed",
    retries: 0,
    speedBps: 0,
    downloadedBytes: 2_000_000_000,
    totalBytes: 2_000_000_000,
    progressPercent: 100,
    fileName,
    targetPath: path.join(targetDir, fileName),
    resumable: true,
    attempts: 1,
    lastError: "",
    fullStatus,
    createdAt: 1,
    updatedAt: 1
  };
}

describe("ExtractionStatusTracker and stale status reconciliation", () => {
  it("counts finished archives of the package and names the active ones", () => {
    const tracker = new ExtractionStatusTracker(3);
    const update = (archiveName: string, archivePercent: number, now: number, extra = {}) => tracker.update(archiveName, {
      current: 0, total: 3, percent: 0, archiveName, archivePercent, phase: "extracting", activity: "extracting", ...extra
    }, now);

    const first = update("108BD-CFS13.part01.rar", 55, 1000);
    expect(first.itemStatus).toEqual({ phase: "extracting", percent: 55, name: "108BD-CFS13.part01.rar", since: 1000 });
    expect(first.packageActivity).toEqual({ phase: "extracting", percent: 18, completed: 0, active: 1, total: 3, names: ["108BD-CFS13.part01.rar"] });

    const second = update("108BD-CFS14.part01.rar", 10, 1100);
    expect(second.itemStatus.percent).toBe(10);
    expect(second.packageLabel).toBe("Entpacken - 21% (0/3)");
    expect(second.packageActivity?.names).toEqual(["108BD-CFS13.part01.rar", "108BD-CFS14.part01.rar"]);

    expect(update("108BD-CFS13.part01.rar", 80, 1200).packageLabel).toBe("Entpacken - 30% (0/3)");
    const done = update("108BD-CFS13.part01.rar", 100, 1300, { archiveDone: true, archiveSuccess: true, passwordFound: true });
    expect(done.packageLabel).toBe("Entpacken - 36% (1/3)");
    expect(done.extractProgress).toEqual({ percent: 36, completed: 1, active: 1, total: 3 });
  });

  it("carries the episode counter and episode percent of a nested extraction", () => {
    const res = new ExtractionStatusTracker(1).update("108BD-CFS12.part01.rar", {
      current: 0, total: 1, percent: 42, archiveName: "nested: 108BD-ChicagoFireS12E08.part1.rar", parentArchiveName: "108BD-CFS12.part01.rar",
      nestedCurrent: 8, nestedTotal: 19, nestedItemPercent: 64, archivePercent: 42, phase: "extracting", activity: "extracting"
    }, 2000);
    expect(res.itemStatus).toEqual({ phase: "extracting", percent: 42, current: 8, total: 19, nestedPercent: 64, name: "108BD-ChicagoFireS12E08.part1.rar", since: 2000 });
    expect(res.packageLabel).toBe("Entpacken - 42%");
  });

  it("weights the package percent by archive size and keeps earlier archives across rounds", () => {
    const tracker = new ExtractionStatusTracker(1);
    tracker.setPlan([{ key: "a", bytes: 900, done: true }, { key: "b", bytes: 50 }, { key: "c", bytes: 50 }], 1000);
    expect(tracker.snapshot()).toEqual({ packageActivity: undefined, extractProgress: { percent: 90, completed: 1, active: 0, total: 3 } });
    const progress = tracker.update("b", { current: 0, total: 1, percent: 0, archiveName: "b.rar", archivePercent: 50, phase: "extracting", activity: "extracting" }, 2000);
    expect(progress.extractProgress).toEqual({ percent: 92, completed: 1, active: 1, total: 3 });
    expect(progress.packageLabel).toBe("Entpacken - 92% (1/3)");
  });

  it("releases the percent floor only when the package gains archives", () => {
    const tracker = new ExtractionStatusTracker(1);
    tracker.setPlan([{ key: "a", bytes: 100, done: true }, { key: "b", bytes: 100 }], 1000);
    expect(tracker.snapshot().extractProgress.percent).toBe(50);
    tracker.setPlan([{ key: "a", bytes: 100, done: true }, { key: "b", bytes: 100 }, { key: "c", bytes: 200 }], 1000);
    expect(tracker.snapshot().extractProgress.percent).toBe(25);
  });

  it("shows a repair without a percent and keeps other work in front of it", () => {
    const tracker = new ExtractionStatusTracker(3);
    const update = (name: string, extra: object) => tracker.update(name, { current: 0, total: 3, percent: 0, archiveName: name, phase: "extracting", ...extra }, 1000);
    update("a.rar", { archivePercent: 99, activity: "extracting" });
    const waiting = update("a.rar", { archivePercent: 0, percentKnown: false, activity: "repair_wait" });
    expect(waiting.itemStatus).toEqual({ phase: "extract_repair_wait", name: "a.rar", since: 1000 });
    expect(waiting.packageActivity).toEqual({ phase: "repair_wait", completed: 0, active: 0, total: 3, names: ["a.rar"] });
    expect(update("b.rar", { archivePercent: 5, activity: "opening" }).packageActivity).toMatchObject({ phase: "preparing", active: 1 });
    update("b.rar", { archiveDone: true, archiveSuccess: true });
    const repairing = update("a.rar", { archivePercent: 0, percentKnown: false, activity: "repairing" });
    expect(repairing.itemStatus).toEqual({ phase: "extract_repair", name: "a.rar", since: 1000 });
    expect(repairing.packageActivity).toMatchObject({ phase: "repair", completed: 1, active: 1, total: 3 });
    expect(repairing.packageActivity?.percent).toBeUndefined();
    expect(repairing.packageLabel).toBe("Archiv reparieren (1/3)");
  });

  it("starts the archive percent again for a new attempt and never invents one", () => {
    const tracker = new ExtractionStatusTracker(1);
    const update = (extra: object) => tracker.update("a.rar", { current: 0, total: 1, percent: 0, archiveName: "a.rar", phase: "extracting", ...extra }, 1000);
    expect(update({ archivePercent: 97, activity: "extracting" }).itemStatus.percent).toBe(97);
    expect(update({ archivePercent: 0, activity: "password", passwordAttempt: 2, passwordTotal: 4 }).itemStatus).toMatchObject({ phase: "extract_password", attempt: 2, maxAttempts: 4 });
    expect(update({ archivePercent: 0, percentKnown: false, activity: "extracting" }).itemStatus).toEqual({ phase: "extracting", name: "a.rar", since: 1000 });
    expect(update({ archivePercent: 3, activity: "extracting" }).itemStatus.percent).toBe(3);
    expect(update({ archivePercent: 2, activity: "extracting" }).itemStatus.percent).toBe(3);
    expect(update({ archivePercent: 3, activity: "publishing" }).itemStatus.phase).toBe("extract_publish");
    expect(update({ archivePercent: 3, activity: "scanning" }).itemStatus).toMatchObject({ phase: "extract_finalize", reason: "scan_nested" });
  });

  it("reconciles zombie extraction items to Done when neither source nor nested archives remain, and resets stale live labels when archives remain", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-reconcile-"));
    tempDirs.push(root);
    const dlDir = path.join(root, "dl");
    const outDir = path.join(root, "out");
    fs.mkdirSync(dlDir, { recursive: true });
    fs.mkdirSync(path.join(outDir, "108BD-CFS12"), { recursive: true });

    fs.writeFileSync(path.join(outDir, "108BD-CFS12", "108BD-ChicagoFireS12E01.part1.rar"), "nested");
    fs.writeFileSync(path.join(dlDir, "108BD-CFS13.part01.rar"), "outer");

    const zombieCfs11 = makeItem("i11", "108BD-CFS11.part01.rar", dlDir, "Entpacken 1% (1/22) · 108BD-ChicagoFireS11E01-AIDA.part1.rar");
    const resumedCfs12 = makeItem("i12", "108BD-CFS12.part01.rar", dlDir, "Entpacken 45% (5/18) · S12E05.rar");
    const staleCfs13 = makeItem("i13", "108BD-CFS13.part01.rar", dlDir, "Passwort prüfen (1/6) · 108BD-CFS13.part01.rar");
    const alreadyDoneCfs10 = makeItem("i10", "108BD-CFS10.part01.rar", dlDir, "Entpackt - Done (318s)");

    const result = reconcileStaleExtractionItemsSync(
      [alreadyDoneCfs10, zombieCfs11, resumedCfs12, staleCfs13],
      dlDir,
      outDir,
      { now: 5000 }
    );

    expect(result.markedDoneIds).toEqual(["i11"]);
    expect(result.resetToPendingIds.sort()).toEqual(["i12", "i13"]);
    expect(zombieCfs11.fullStatus).toBe("Entpackt (angenommen)");
    expect(zombieCfs11.statusInfo).toEqual(expect.objectContaining({ phase: "extracted", reason: "assumed" }));
    expect(resumedCfs12.statusInfo).toEqual({ phase: "extract_queued" });
    expect(staleCfs13.statusInfo).toEqual({ phase: "extract_queued" });
    expect(alreadyDoneCfs10.fullStatus).toBe("Entpackt - Done (318s)");
  });

  it("does not mark in-progress items as Done when neither outputDir nor extractDir exists", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-reconcile-missing-"));
    tempDirs.push(root);
    const missingDl = path.join(root, "offline-dl");
    const missingOut = path.join(root, "offline-out");

    const syncItem = makeItem("i-sync", "extract-stop.part01.rar", missingDl, "Entpacken 40%");
    const syncResult = reconcileStaleExtractionItemsSync([syncItem], missingDl, missingOut, { now: 6000 });
    expect(syncResult.markedDoneIds).toEqual([]);
    expect(syncResult.resetToPendingIds).toEqual([]);
    expect(syncItem.fullStatus).toBe("Entpacken 40%");

    const asyncItem = makeItem("i-async", "extract-stop.part01.rar", missingDl, "Entpacken 40%");
    const asyncResult = await reconcileStaleExtractionItemsAsync([asyncItem], missingDl, missingOut, { now: 6000 });
    expect(asyncResult.markedDoneIds).toEqual([]);
    expect(asyncResult.resetToPendingIds).toEqual([]);
    expect(asyncItem.fullStatus).toBe("Entpacken 40%");
  });
});
