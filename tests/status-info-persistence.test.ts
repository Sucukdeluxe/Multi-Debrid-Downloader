import { afterEach, describe, expect, it } from "vitest";
import { itemStatusText, packageActivityText, resolveItemStatus } from "../src/shared/status-format";
import type { ItemStatusInfo } from "../src/shared/status-model";
import { createStoragePaths, emptySession, loadSession, saveSession } from "../src/main/storage";
import type { DownloadItem, PackageEntry, SessionState } from "../src/shared/types";
import { createTempRoot, disposeFixtures } from "./support/manager-fixture";

afterEach(disposeFixtures);

function storedItem(id: string, data: Partial<DownloadItem>): DownloadItem {
  return {
    id, packageId: "show", url: `https://hoster.example/${id}`, provider: null, status: "completed", retries: 0, speedBps: 0,
    downloadedBytes: 1, totalBytes: 1, progressPercent: 100, fileName: `${id}.rar`, targetPath: `C:\\Downloads\\show\\${id}.rar`, resumable: true,
    attempts: 1, lastError: "", fullStatus: "Fertig (1 B)", createdAt: 1, updatedAt: 1, ...data
  };
}

function reload(items: Record<string, Partial<DownloadItem>>, pkg: Partial<PackageEntry> = {}): SessionState {
  const session: SessionState = emptySession();
  session.packageOrder = ["show"];
  session.packages.show = {
    id: "show", name: "show", outputDir: "C:\\Downloads\\show", extractDir: "C:\\Extract\\show", status: "completed",
    itemIds: Object.keys(items), cancelled: false, enabled: true, createdAt: 1, updatedAt: 1, ...pkg
  };
  for (const [id, data] of Object.entries(items)) session.items[id] = storedItem(id, data);
  const paths = createStoragePaths(createTempRoot());
  saveSession(paths, session);
  return loadSession(paths);
}

function typed(info: ItemStatusInfo, data: Partial<DownloadItem> = {}): Partial<DownloadItem> {
  return { statusInfo: info, fullStatus: itemStatusText(info), ...data };
}

function restore(statusInfo: unknown, fullStatus: string): DownloadItem {
  return reload({ a: { statusInfo: statusInfo as ItemStatusInfo, fullStatus } }).items.a;
}

describe("the typed status of a link", () => {
  it("survives saving and loading, so an assumed extraction stays an assumption", () => {
    const info: ItemStatusInfo = { phase: "extracted", reason: "assumed", durationMs: 5_000 };

    const item = restore(info, itemStatusText(info));

    expect(item.statusInfo).toEqual(info);
    expect(item.fullStatus).toBe("Entpackt (angenommen, 5 s)");
  });

  it.each<[string, unknown, string]>([
    ["does not match the stored text", { phase: "extracted", reason: "assumed" }, "Entpackt - Done (3.0s)"],
    ["is not an object", "extracted", "Entpackt"],
    ["is a list", [{ phase: "extracted" }], "Entpackt"],
    ["has no phase", { reason: "assumed" }, "Entpackt"],
    ["has an unknown phase", { phase: "later" }, "Entpackt"],
    ["names an inherited property as phase", { phase: "constructor" }, "Entpackt"]
  ])("is dropped when it %s", (_name, info, text) => {
    const item = restore(info, text);

    expect(item.statusInfo).toBeUndefined();
    expect(item.fullStatus).toBe(text);
  });

  it("keeps known data and drops the start time, unknown keys and values of the wrong type", () => {
    const item = restore({ phase: "extract_disk", neededBytes: 12, freeBytes: "3", seconds: -4, since: 99, reason: "later", park: 7, retryable: "yes", script: "x" }, "Warte auf Speicher");

    expect(item.statusInfo).toEqual({ phase: "extract_disk", neededBytes: 12 });
  });

  it("keeps an extraction error with everything needed to decide about it", () => {
    const final: ItemStatusInfo = { phase: "extract_error", reason: "crc_error", name: "a.part1.rar", detail: "Checksum/CRC-Fehler im Archiv" };
    const retryable: ItemStatusInfo = { ...final, retryable: true };

    const { items } = reload({ final: typed(final), retryable: typed(retryable) });

    expect(items.final.statusInfo).toEqual(final);
    expect(items.retryable.statusInfo).toEqual(retryable);
    expect(items.final.fullStatus).toBe("Entpack-Fehler [a.part1.rar]: Checksum/CRC-Fehler im Archiv");
  });
});

describe("running steps in a stored list", () => {
  it("are reset on load while waits, errors and results stay", () => {
    const error: ItemStatusInfo = { phase: "extract_error", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv" };
    const { items, packages } = reload({
      extracting: typed({ phase: "extracting", percent: 40, since: 5 }),
      publishing: typed({ phase: "extract_publish" }),
      queued: typed({ phase: "extract_queued" }),
      disk: typed({ phase: "extract_disk", neededBytes: 5, freeBytes: 1 }),
      error: typed(error),
      loading: typed({ phase: "downloading", connections: 8 }, { status: "downloading", downloadedBytes: 0, progressPercent: 0 })
    }, { status: "extracting", postProcess: { phase: "extracting", percent: 40 }, postProcessLabel: packageActivityText({ phase: "extracting", percent: 40 }) });

    expect(items.extracting).toEqual(expect.objectContaining({ statusInfo: { phase: "extract_paused" }, fullStatus: "Entpacken pausiert" }));
    expect(items.publishing.statusInfo).toEqual({ phase: "extract_paused" });
    expect(items.queued.statusInfo).toEqual({ phase: "extract_queued" });
    expect(items.disk.statusInfo).toEqual({ phase: "extract_disk", neededBytes: 5, freeBytes: 1 });
    expect(items.error.statusInfo).toEqual(error);
    expect(items.loading).toEqual(expect.objectContaining({ status: "queued", statusInfo: { phase: "queued" }, fullStatus: "Wartet" }));
    expect([packages.show.postProcess, packages.show.postProcessLabel]).toEqual([undefined, undefined]);
  });

  it("are also recognised in lists of older versions that only contain texts", () => {
    const { items } = reload({
      extracting: { fullStatus: "Entpacken 42% (1/2) · show.part1.rar" },
      done: { fullStatus: "Entpackt - Done (3.0s)" },
      error: { fullStatus: "Entpack-Fehler [Show.Entpacken.rar]: Checksum/CRC-Fehler im Archiv" },
      verifying: { status: "integrity_check", fullStatus: "CRC-Check läuft" }
    });

    expect(resolveItemStatus(items.extracting).phase).toBe("extract_paused");
    expect(resolveItemStatus(items.done)).toEqual(expect.objectContaining({ phase: "extracted", durationMs: 3_000 }));
    expect(resolveItemStatus(items.error)).toEqual(expect.objectContaining({ phase: "extract_error", reason: "crc_error" }));
    expect(items.verifying).toEqual(expect.objectContaining({ status: "queued", fullStatus: "Wartet" }));
  });
});

describe("the other stored fields", () => {
  it("keep the completion time only for finished links and never in the future", () => {
    const { items } = reload({
      done: { completedAt: 1_234 },
      future: { completedAt: Date.now() + 86_400_000 },
      invalid: { completedAt: "soon" as unknown as number },
      open: { status: "queued", fullStatus: "Wartet", completedAt: 1_234 }
    });

    expect(items.done.completedAt).toBe(1_234);
    expect(items.future.completedAt).toBeLessThanOrEqual(Date.now());
    expect(items.invalid.completedAt).toBeUndefined();
    expect(items.open.completedAt).toBeUndefined();
  });

  it("keep package progress and extracted archives within valid limits", () => {
    const { packages } = reload({ a: {} }, {
      extractProgress: { percent: 140, completed: 9, active: 3, total: 4 },
      extractedArchives: { "show.part1.rar": 500, broken: Number.NaN, text: "5" as unknown as number, "": 4 }
    });

    expect(packages.show.extractProgress).toEqual({ percent: 100, completed: 4, active: 0, total: 4 });
    expect(packages.show.extractedArchives).toEqual({ "show.part1.rar": 500 });
  });

  it("drop unusable package data", () => {
    const { packages } = reload({ a: {} }, {
      extractProgress: { percent: 10, completed: 0, active: 0, total: 0 },
      extractedArchives: ["show.part1.rar"] as unknown as Record<string, number>
    });

    expect(packages.show.extractProgress).toBeUndefined();
    expect(packages.show.extractedArchives).toEqual(undefined);
  });
});

describe("going back to an older version", () => {
  it("finds the wordings that its decisions depend on", () => {
    const { items } = reload({
      extracted: typed({ phase: "extracted", durationMs: 5_000 }),
      error: typed({ phase: "extract_error", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv" }),
      waiting: typed({ phase: "extract_queued" }),
      done: typed({ phase: "finished", bytes: 1 })
    });

    expect(items.extracted.fullStatus).toMatch(/^Entpackt\b/);
    expect(items.error.fullStatus).toMatch(/^Entpack-Fehler\b/);
    expect(items.waiting.fullStatus).toMatch(/^Entpacken\b/);
    expect(items.done.fullStatus).toMatch(/^Fertig\b/);
  });
});
