import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { formatItemStatus } from "../src/shared/status-format";
import { createManagerFixture, disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

import { classifyExtractionError } from "../src/main/extractor";

const GB = 1024 ** 3;

afterEach(async () => {
  extractorMock.mockReset();
  vi.restoreAllMocks();
  await disposeFixtures();
});

async function failDownloadWith(error: Error, options: { onStat?: () => Promise<number>; downloadedBytes?: number } = {}) {
  const fixture = createManagerFixture({
    packages: [{ id: "pkg", items: [{ id: "a", totalBytes: 10 * GB }] }],
    settings: { downloadDiskReserveGb: 0 }
  });
  const item = fixture.item("a");
  const coordinator = fixture.internal.diskReservations;
  coordinator.statVolume = async (path: string) => ({ path, volumeKey: "d", freeBytes: 100 * GB, totalBytes: 200 * GB });
  fixture.internal.debridService.unrestrictLink = async () => ({
    fileName: "a.bin",
    directUrl: "https://dummy.invalid/a",
    fileSize: 10 * GB,
    retriesUsed: 0,
    provider: "realdebrid",
    providerLabel: "Real-Debrid"
  });
  fixture.internal.downloadToFile = async () => {
    item.downloadedBytes = options.downloadedBytes ?? 0;
    coordinator.statVolume = async (path: string) => ({
      path,
      volumeKey: "d",
      freeBytes: options.onStat ? await options.onStat() : GB,
      totalBytes: 200 * GB
    });
    throw error;
  };
  const active = {
    itemId: "a",
    packageId: "pkg",
    abortController: new AbortController(),
    abortReason: "none",
    resumable: true,
    nonResumableCounted: false,
    blockedOnDiskWrite: false,
    blockedOnDiskSince: 0
  };
  fixture.session.running = true;
  fixture.internal.activeTasks.set("a", active);
  await fixture.internal.processItem(active);
  fixture.internal.activeTasks.delete("a");
  return { fixture, item };
}

function diskError(code: string, message = `write ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

describe("downloads that wait for the disk", () => {
  it.each(["ENOSPC", "EDQUOT"])("reports missing space with needed and free bytes after %s", async (code) => {
    const { item } = await failDownloadWith(diskError(code), { downloadedBytes: 4 * GB });
    expect(item.statusInfo).toMatchObject({ phase: "waiting_disk_space", neededBytes: 6 * GB });
    await waitUntil(() => item.statusInfo?.freeBytes !== undefined);
    expect(item.status).toBe("queued");
    expect(item.statusInfo).toMatchObject({ phase: "waiting_disk_space", neededBytes: 6 * GB, freeBytes: GB });
    const shown = formatItemStatus(item, "de");
    expect(shown.label).toBe("Warte auf Speicher");
    expect(shown.tooltip).toContain("benötigt: 6,00 GB, frei: 1,00 GB");
  });

  it.each([
    ["EBUSY", diskError("EBUSY")],
    ["write_drain_timeout", new Error("write_drain_timeout")]
  ])("reports a busy disk after %s", async (_name, error) => {
    const { item } = await failDownloadWith(error);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(item.status).toBe("queued");
    expect(item.statusInfo).toEqual({ phase: "waiting_disk_io" });
    expect(formatItemStatus(item, "de").label).toBe("Festplatte belegt");
  });

  it("never writes the measured space over a newer status", async () => {
    let answer!: (bytes: number) => void;
    const measured = new Promise<number>((resolve) => { answer = resolve; });
    const { fixture, item } = await failDownloadWith(diskError("ENOSPC"), { onStat: () => measured });
    expect(item.statusInfo?.phase).toBe("waiting_disk_space");
    fixture.manager.togglePackage("pkg");
    const newer = item.statusInfo;
    expect(newer?.phase).toBe("package_stopped");
    answer(GB);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(item.statusInfo).toBe(newer);
  });
});

describe("extractions that run out of space", () => {
  it.each([
    "EDQUOT: disk quota exceeded, write",
    "Speicher-Kontingent erschöpft (EDQUOT)",
    "write failed (ENOSPC)",
    "ENOSPC: no space left on device, write"
  ])("classifies '%s' as missing space", (text) => {
    expect(classifyExtractionError(text)).toBe("disk_full");
  });

  async function extractWith(errorText: string) {
    const fixture = createManagerFixture({
      settings: { autoExtract: false },
      files: { "downloads/show/a.zip": "PK\u0003\u0004archive" },
      packages: [{ id: "show", status: "downloading", items: [{ id: "a", fileName: "a.zip", status: "completed", fullStatus: "Entpacken - Ausstehend" }] }]
    });
    fixture.internal.settings.autoExtract = true;
    extractorMock.mockImplementation(async (_options: ExtractOptions) => { throw new Error(errorText); });
    await fixture.internal.handlePackagePostProcessing("show");
    return fixture.item("a");
  }

  it("waits for space after a used up quota instead of reporting an error", async () => {
    const item = await extractWith("EDQUOT: disk quota exceeded, write");
    expect(item.status).toBe("completed");
    expect(item.statusInfo).toEqual({ phase: "extract_disk" });
  });

  it("names the free space even when nothing is left", async () => {
    const item = await extractWith("Nicht genug Speicherplatz: 12.50 GB benötigt, 0.00 GB frei");
    expect(item.statusInfo).toEqual({ phase: "extract_disk", neededBytes: 12.5 * GB, freeBytes: 0 });
    expect(formatItemStatus(item, "de").tooltip).toContain("frei: 0 B");
  });
});
