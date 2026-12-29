import { describe, expect, it, vi } from "vitest";
import {
  ITEM_STATUS,
  hasExtractedStatus,
  hasExtractErrorStatus,
  initialItemStatus,
  isDeletedExtractFailure,
  isDiskSpaceWait,
  isListCleanupDone,
  isPackageStoppedItem,
  isStoppedItem,
  isZeroByteItem,
  needsExtraction,
  setItemStatus,
  setPackageActivity,
  setPackageExtractProgress
} from "../src/main/item-status";
import { itemStatusText, packageActivityText, parseItemStatus, resolveItemStatus } from "../src/shared/status-format";
import type { ItemStatusInfo, PackageActivity } from "../src/shared/status-model";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

function item(overrides: Partial<DownloadItem> = {}): DownloadItem {
  return {
    id: "item-1",
    packageId: "package-1",
    url: "https://example.invalid/a",
    provider: null,
    status: "completed",
    retries: 0,
    speedBps: 0,
    downloadedBytes: 1024,
    totalBytes: 1024,
    progressPercent: 100,
    fileName: "a.rar",
    targetPath: "",
    resumable: true,
    attempts: 0,
    lastError: "",
    fullStatus: "Wartet",
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

function pkg(overrides: Partial<PackageEntry> = {}): PackageEntry {
  return {
    id: "package-1",
    name: "Paket",
    outputDir: "",
    extractDir: "",
    status: "queued",
    itemIds: ["item-1"],
    cancelled: false,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

describe("setItemStatus", () => {
  it("derives the text, marks dirty and sets the change time", () => {
    const target = item();
    const markDirty = vi.fn();
    const info: ItemStatusInfo = { phase: "extracting", percent: 42, name: "a.rar", since: 1000 };
    expect(setItemStatus(target, info, { now: 500, markDirty })).toBe(true);
    expect(target.statusInfo).toBe(info);
    expect(target.fullStatus).toBe(itemStatusText(info));
    expect(target.updatedAt).toBe(500);
    expect(markDirty).toHaveBeenCalledExactlyOnceWith("item-1", "package-1");
  });

  it("does nothing when an equal status is written again", () => {
    const target = item();
    const markDirty = vi.fn();
    setItemStatus(target, { phase: "extracting", percent: 42, name: "a.rar", nestedPercent: undefined }, { now: 500 });
    const stored = target.statusInfo;
    expect(setItemStatus(target, { phase: "extracting", percent: 42, name: "a.rar" }, { now: 900, markDirty })).toBe(false);
    expect(target.statusInfo).toBe(stored);
    expect(target.updatedAt).toBe(500);
    expect(markDirty).not.toHaveBeenCalled();
  });

  it("notices a change of typed data that leaves the text untouched", () => {
    const target = item();
    setItemStatus(target, { phase: "extract_disk" }, { now: 500 });
    expect(setItemStatus(target, { phase: "extract_disk", neededBytes: 5_000 }, { now: 900 })).toBe(true);
    expect(target.fullStatus).toBe("Warte auf Speicher");
    expect(target.updatedAt).toBe(900);
  });

  it("leaves the change time alone for a pure label sync", () => {
    const target = item({ updatedAt: 77 });
    expect(setItemStatus(target, { phase: "extract_parts", current: 1, total: 2 }, { now: 900, touch: false })).toBe(true);
    expect(target.updatedAt).toBe(77);
  });

  it("repairs a text that no longer belongs to the typed status", () => {
    const target = item({ statusInfo: ITEM_STATUS.queued, fullStatus: "Etwas anderes" });
    expect(setItemStatus(target, ITEM_STATUS.queued)).toBe(true);
    expect(target.fullStatus).toBe("Wartet");
  });

  it("starts new items with typed data and text", () => {
    expect(initialItemStatus()).toEqual({ statusInfo: { phase: "queued" }, fullStatus: "Wartet" });
  });
});

describe("setPackageActivity", () => {
  it("writes and clears activity and label together", () => {
    const target = pkg();
    const markDirty = vi.fn();
    const activity: PackageActivity = { phase: "extracting", percent: 45, completed: 4, active: 2, total: 10, names: ["a.rar", "b.rar"] };
    expect(setPackageActivity(target, activity, { now: 500, markDirty })).toBe(true);
    expect(target.postProcess).toBe(activity);
    expect(target.postProcessLabel).toBe(packageActivityText(activity));
    expect(target.updatedAt).toBe(500);
    expect(setPackageActivity(target, { ...activity, names: ["a.rar", "b.rar"] }, { now: 600, markDirty })).toBe(false);
    expect(setPackageActivity(target, { ...activity, names: ["b.rar"] }, { now: 700, markDirty })).toBe(true);
    expect(setPackageActivity(target, undefined, { now: 800, markDirty })).toBe(true);
    expect(target.postProcess).toBeUndefined();
    expect(target.postProcessLabel).toBeUndefined();
    expect(setPackageActivity(target, undefined, { now: 900, markDirty })).toBe(false);
    expect(target.updatedAt).toBe(800);
    expect(markDirty).toHaveBeenCalledTimes(3);
  });

  it("stores the package progress only when it changes", () => {
    const target = pkg();
    expect(setPackageExtractProgress(target, { percent: 10, completed: 0, active: 1, total: 4 }, { now: 5 })).toBe(true);
    expect(setPackageExtractProgress(target, { percent: 10, completed: 0, active: 1, total: 4 }, { now: 6 })).toBe(false);
    expect(target.updatedAt).toBe(5);
    expect(setPackageExtractProgress(target, undefined, { now: 7 })).toBe(true);
    expect(target.extractProgress).toBeUndefined();
  });

  it("names the general post-processing step", () => {
    const target = pkg();
    setPackageActivity(target, { phase: "postprocess" });
    expect(target.postProcessLabel).toBe("Nachbearbeitung");
  });
});

describe("status decisions", () => {
  const typed = (info: ItemStatusInfo, overrides: Partial<DownloadItem> = {}): DownloadItem => item({ statusInfo: info, fullStatus: itemStatusText(info), ...overrides });

  it("needs an extraction unless the archive is extracted or failed", () => {
    for (const info of [ITEM_STATUS.extractQueued, { phase: "finished", bytes: 5 }, { phase: "extracting", percent: 4 }, { phase: "extract_disk" }, { phase: "extract_paused" }] as ItemStatusInfo[]) {
      expect(needsExtraction(typed(info))).toBe(true);
    }
    for (const info of [{ phase: "extracted" }, { phase: "extracted", reason: "assumed" }, { phase: "extract_error" }, { phase: "extract_error", retryable: true }, { phase: "extract_error_deleted" }] as ItemStatusInfo[]) {
      expect(needsExtraction(typed(info))).toBe(false);
    }
    expect(needsExtraction(typed(ITEM_STATUS.extractQueued, { status: "queued" }))).toBe(false);
  });

  it("does not read file names inside the status", () => {
    const running = typed({ phase: "extracting", percent: 42, name: "Trial.and.Error.Entpackt.part1.rar" });
    expect(hasExtractErrorStatus(running)).toBe(false);
    expect(hasExtractedStatus(running)).toBe(false);
  });

  it("separates deleted, failed and finished archives", () => {
    const deleted = typed({ phase: "extract_error_deleted", name: "a.rar", detail: "CRC" });
    expect(isDeletedExtractFailure(deleted)).toBe(true);
    expect(isListCleanupDone(deleted)).toBe(true);
    expect(isListCleanupDone(typed({ phase: "extract_error", detail: "CRC" }))).toBe(false);
    expect(isListCleanupDone(typed({ phase: "extracted", reason: "assumed" }))).toBe(true);
  });

  it("reads stopped, disk wait and empty files from data", () => {
    expect(isStoppedItem(typed(ITEM_STATUS.stopped, { status: "cancelled" }))).toBe(true);
    expect(isStoppedItem(typed({ phase: "skipped" }, { status: "cancelled" }))).toBe(false);
    expect(isStoppedItem(item({ status: "cancelled", fullStatus: "Gestoppt" }))).toBe(true);
    expect(isPackageStoppedItem(typed(ITEM_STATUS.packageStopped, { status: "queued" }))).toBe(true);
    expect(isDiskSpaceWait(item({ fullStatus: "Warte auf Festplatte" }))).toBe(true);
    expect(isDiskSpaceWait(typed({ phase: "extract_disk", neededBytes: 5 }))).toBe(true);
    expect(isZeroByteItem(typed({ phase: "finished", bytes: 0 }, { downloadedBytes: 0 }))).toBe(true);
    expect(isZeroByteItem(typed({ phase: "finished", bytes: 5 }, { downloadedBytes: 5 }))).toBe(false);
    expect(isZeroByteItem(typed({ phase: "redownload", reason: "empty_file" }, { status: "failed" }))).toBe(true);
  });
});

describe("Real-Debrid waits in the stored text", () => {
  it("keeps provider, kind and cause readable without typed data", () => {
    const until = new Date(2026, 11, 24, 14, 30).getTime();
    const pool: ItemStatusInfo = { phase: "pause", park: "rd_pool", provider: "Real-Debrid", reason: "daily_limit", detail: "Real-Debrid: Tageslimit aller Accounts ausgeschöpft", until };
    expect(itemStatusText(pool)).toBe("Pause (bis 14:30) - Real-Debrid: Tageslimit aller Accounts ausgeschöpft, neuer Versuch um 14:30");
    expect(parseItemStatus(itemStatusText(pool))).toMatchObject({ phase: "pause", park: "rd_pool", provider: "Real-Debrid", reason: "daily_limit" });
    const fairUse: ItemStatusInfo = { ...pool, reason: undefined, detail: "Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use)" };
    expect(resolveItemStatus({ status: "queued", fullStatus: itemStatusText(fairUse) })).toMatchObject({ phase: "pause", park: "rd_pool", provider: "Real-Debrid" });
    expect(resolveItemStatus({ status: "queued", fullStatus: itemStatusText(fairUse) }).reason).toBeUndefined();
  });
});
