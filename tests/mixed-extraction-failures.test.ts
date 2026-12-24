import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import type { ItemStatusInfo } from "../src/shared/status-model";
import { createManagerFixture, disposeFixtures, waitUntil, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

const originalTimeout = process.env.RD_POST_EXTRACT_TIMEOUT_MS;

afterEach(async () => {
  extractorMock.mockReset();
  vi.restoreAllMocks();
  if (originalTimeout === undefined) delete process.env.RD_POST_EXTRACT_TIMEOUT_MS;
  else process.env.RD_POST_EXTRACT_TIMEOUT_MS = originalTimeout;
  await disposeFixtures();
});

const GIB = 1024 ** 3;
const CRC_ERROR = "Checksum error in the encrypted file";
const DISK_FULL = "Nicht genug Speicherplatz: 12.50 GB benötigt, 3.25 GB frei";
const DISK_WAIT: ItemStatusInfo = { phase: "extract_disk", neededBytes: 12.5 * GIB, freeBytes: 3.25 * GIB };

function createFixture(ids: string[], extraItems: ItemSpec[] = [], hybridExtract = false): ManagerFixture {
  const loadedAt = Date.now() - 60_000;
  const fixture = createManagerFixture({
    settings: { autoExtract: false, hybridExtract },
    files: Object.fromEntries(ids.map((id) => [`downloads/show/${id}.zip`, "PK\u0003\u0004archive"])),
    packages: [{
      id: "show",
      status: "downloading",
      items: [...ids.map((id): ItemSpec => ({ id, fileName: `${id}.zip`, status: "completed", completedAt: loadedAt, fullStatus: "Fertig (11 B)" })), ...extraItems]
    }]
  });
  for (const id of ids) fs.utimesSync(fixture.item(id).targetPath, loadedAt / 1000, loadedAt / 1000);
  fixture.internal.settings.autoExtract = true;
  fixture.internal.autoRecoverArchiveCrcFailure = vi.fn(async () => 0);
  fixture.internal.runDeferredPostExtraction = vi.fn(async () => undefined);
  return fixture;
}

async function reportFailure(options: ExtractOptions, archiveName: string, category: string, errorText: string): Promise<void> {
  await options.onArchiveFailure?.({ archiveName, category, errorText, suggestRedownload: false } as never);
  options.onProgress?.({ archiveName, current: 1, total: 2, phase: "extracting", percent: 100, archiveDone: true, archiveSuccess: false } as never);
}

function reportSuccess(options: ExtractOptions, archiveName: string): void {
  options.onProgress?.({ archiveName, current: 1, total: 1, phase: "extracting", percent: 100, archiveDone: true, archiveSuccess: true } as never);
}

function requestedArchives(call: number): string[] {
  const options = extractorMock.mock.calls[call][0] as ExtractOptions;
  return [...options.onlyArchives || []].map((archivePath) => path.basename(archivePath)).sort();
}

function expectDiskRetry(fixture: ManagerFixture): void {
  const retryAt = fixture.internal.packageDiskRetryAfterByPackage.get("show");
  expect(retryAt).toBeGreaterThan(Date.now());
  expect(fixture.manager.getSnapshot().diskWaitEvents).toEqual([expect.objectContaining({
    packageId: "show",
    requiredBytes: 12.5 * GIB,
    availableBytes: 3.25 * GIB,
    deficitBytes: 9.25 * GIB,
    retryAt
  })]);
}

describe("one extraction run with a damaged archive and an archive without disk space", () => {
  it.each([
    ["damaged archive last", [["full", "disk_full", DISK_FULL], ["broken", "crc_error", CRC_ERROR]]],
    ["full disk last", [["broken", "crc_error", CRC_ERROR], ["full", "disk_full", DISK_FULL]]]
  ])("keeps the failure and the wait apart and plans another attempt (%s)", async (_name, failures) => {
    const fixture = createFixture(["broken", "done", "full"]);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      reportSuccess(options, "done.zip");
      for (const [id, category, errorText] of failures) await reportFailure(options, `${id}.zip`, category, errorText);
      return { extracted: 1, failed: 2, lastError: failures[1][2] };
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("done").statusInfo).toEqual({ phase: "extracted", durationMs: expect.any(Number) });
    expect(fixture.item("broken").statusInfo).toEqual(expect.objectContaining({ phase: "extract_error", reason: "crc_error", name: "broken.zip" }));
    expect(fixture.item("broken").statusInfo?.retryable).toBeUndefined();
    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expect(fixture.item("full").fullStatus).toBe("Warte auf Speicher");
    expectDiskRetry(fixture);
    expect(fixture.pkg("show").status).toBe("queued");
    expect(fixture.pkg("show").postProcess).toMatchObject({ phase: "disk_space", neededBytes: 13421772800 });
    expect(fixture.internal.runDeferredPostExtraction).not.toHaveBeenCalled();
  });

  it("tries only the waiting archive again and finishes the package afterwards", async () => {
    const fixture = createFixture(["broken", "full"]);
    extractorMock.mockImplementationOnce(async (options: ExtractOptions) => {
      await reportFailure(options, "broken.zip", "crc_error", CRC_ERROR);
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      return { extracted: 0, failed: 2, lastError: DISK_FULL };
    }).mockImplementationOnce(async (options: ExtractOptions) => {
      reportSuccess(options, "full.zip");
      return { extracted: 1, failed: 0, lastError: "" };
    });
    await fixture.internal.handlePackagePostProcessing("show");
    const failure = fixture.item("broken").statusInfo;

    fixture.internal.retryDiskWaitingPackages(Date.now() + 60_000);
    await fixture.internal.packagePostProcessTasks.get("show");

    expect(extractorMock).toHaveBeenCalledTimes(2);
    expect(requestedArchives(0)).toEqual(["broken.zip", "full.zip"]);
    expect(requestedArchives(1)).toEqual(["full.zip"]);
    expect(fixture.item("full").statusInfo?.phase).toBe("extracted");
    expect(fixture.item("broken").statusInfo).toEqual(failure);
    expect(fixture.manager.getSnapshot().diskWaitEvents).toEqual([]);
    expect(fixture.pkg("show").status).toBe("failed");
    expect(fixture.internal.runDeferredPostExtraction).toHaveBeenCalledOnce();
  });

  it("still repeats a failed archive when the user asks for it", async () => {
    const fixture = createFixture(["broken"]);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "broken.zip", "crc_error", CRC_ERROR);
      return { extracted: 0, failed: 1, lastError: CRC_ERROR };
    });
    await fixture.internal.handlePackagePostProcessing("show");

    fixture.manager.retryExtraction("show");
    await fixture.internal.packagePostProcessTasks.get("show");

    expect(requestedArchives(1)).toEqual(["broken.zip"]);
  });

  it("plans another attempt when the damaged archive is downloaded again", async () => {
    const fixture = createFixture(["broken", "full"]);
    fixture.internal.autoRecoverArchiveCrcFailure = vi.fn(async () => {
      fixture.item("broken").status = "queued";
      return 1;
    });
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      await reportFailure(options, "broken.zip", "crc_error", CRC_ERROR);
      return { extracted: 0, failed: 2, lastError: CRC_ERROR };
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expectDiskRetry(fixture);
  });
});

describe("a package after its wait for disk space", () => {
  it.each([
    ["with a damaged archive", ["broken", "done", "full"], "failed"],
    ["with extracted archives only", ["done", "full"], "completed"]
  ])("is finished when the user removes the waiting link (%s)", async (_name, ids, status) => {
    const fixture = createFixture(ids);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      reportSuccess(options, "done.zip");
      if (ids.includes("broken")) await reportFailure(options, "broken.zip", "crc_error", CRC_ERROR);
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      return { extracted: 1, failed: ids.length - 1, lastError: DISK_FULL };
    });
    await fixture.internal.handlePackagePostProcessing("show");
    expect(fixture.pkg("show").status).toBe("queued");

    fixture.manager.removeItem("full");
    fixture.internal.retryDiskWaitingPackages(Date.now() + 60_000);

    await waitUntil(() => fixture.internal.runDeferredPostExtraction.mock.calls.length > 0);
    expect(fixture.pkg("show").status).toBe(status);
    expect(extractorMock).toHaveBeenCalledOnce();
    expect(fixture.internal.runDeferredPostExtraction).toHaveBeenCalledOnce();
  });

  it("stays switched off when it was switched off while waiting", async () => {
    const fixture = createFixture(["done", "full"]);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      reportSuccess(options, "done.zip");
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      return { extracted: 1, failed: 1, lastError: DISK_FULL };
    });
    await fixture.internal.handlePackagePostProcessing("show");
    fixture.manager.removeItem("full");
    fixture.internal.refreshExtractionDiskFloorForPackageAsync = vi.fn(async () => {
      fixture.manager.togglePackage("show");
      return 0;
    });

    fixture.internal.retryDiskWaitingPackages(Date.now() + 60_000);
    await waitUntil(() => !fixture.internal.diskWaitingNestedChecksInFlight.has("show"));

    expect(fixture.pkg("show").enabled).toBe(false);
    expect(fixture.internal.runDeferredPostExtraction).not.toHaveBeenCalled();
  });

  it("keeps companion files finished while the archive waits and when it turns out to be damaged", async () => {
    const fixture = createFixture(["full"], [{ id: "info", fileName: "full.nfo" }, { id: "loading", fileName: "loading.zip" }], true);
    Object.assign(fixture.item("info"), { status: "completed", downloadedBytes: 4, targetPath: fixture.file("downloads/show/full.nfo", "info") });
    fixture.internal.setItemStatus(fixture.item("info"), { phase: "finished", bytes: 4 });
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      return { extracted: 0, failed: 1, lastError: DISK_FULL };
    });
    await fixture.internal.handlePackagePostProcessing("show");
    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expect(fixture.item("info").statusInfo?.phase).toBe("finished");

    fixture.manager.removeItem("loading");
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "crc_error", CRC_ERROR);
      return { extracted: 0, failed: 1, lastError: CRC_ERROR };
    });
    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("full").statusInfo?.phase).toBe("extract_error");
    expect(fixture.item("info").statusInfo?.phase).toBe("finished");
    expect(fixture.pkg("show").status).toBe("failed");
  });
});

describe("a broken extraction run with an archive that waits for disk space", () => {
  it("keeps the wait when the run ends with an unexpected error", async () => {
    const fixture = createFixture(["full", "open"]);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      throw new Error("Entpacker unerwartet beendet");
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expect(fixture.item("open").statusInfo).toEqual(expect.objectContaining({ phase: "extract_error", detail: expect.stringContaining("Entpacker unerwartet beendet") }));
    expectDiskRetry(fixture);
    expect(fixture.pkg("show").status).toBe("queued");
    expect(fixture.pkg("show").postProcess).toMatchObject({ phase: "disk_space", neededBytes: 13421772800 });
  });

  it("keeps the wait when the run takes too long", async () => {
    process.env.RD_POST_EXTRACT_TIMEOUT_MS = "2000";
    const fixture = createFixture(["full", "open"]);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted:extract");
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expect(fixture.item("open").statusInfo).toEqual(expect.objectContaining({ phase: "extract_error", reason: "timeout" }));
    expectDiskRetry(fixture);
    expect(fixture.pkg("show").status).toBe("queued");
  });

  it("marks everything as failed when no archive waits", async () => {
    const fixture = createFixture(["first", "second"]);
    extractorMock.mockRejectedValue(new Error("Entpacker unerwartet beendet"));

    await fixture.internal.handlePackagePostProcessing("show");

    expect(["first", "second"].map((id) => fixture.item(id).statusInfo?.phase)).toEqual(["extract_error", "extract_error"]);
    expect(fixture.internal.packageDiskRetryAfterByPackage.has("show")).toBe(false);
    expect(fixture.pkg("show").status).toBe("failed");
  });

  it("keeps the wait while the package is still loading", async () => {
    const fixture = createFixture(["full", "open"], [{ id: "loading", fileName: "loading.zip", status: "queued" }], true);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      throw new Error("Entpacker unerwartet beendet");
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(extractorMock).toHaveBeenCalledOnce();
    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expect(fixture.item("open").statusInfo).toEqual(expect.objectContaining({ phase: "extract_error", retryable: true }));
    expectDiskRetry(fixture);
  });

  it("reports the missing space while another archive of a loading package is damaged", async () => {
    const fixture = createFixture(["broken", "full"], [{ id: "loading", fileName: "loading.zip", status: "queued" }], true);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      await reportFailure(options, "full.zip", "disk_full", DISK_FULL);
      await reportFailure(options, "broken.zip", "crc_error", CRC_ERROR);
      return { extracted: 0, failed: 2, lastError: CRC_ERROR };
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("full").statusInfo).toEqual(DISK_WAIT);
    expect(fixture.item("broken").statusInfo).toEqual(expect.objectContaining({ phase: "extract_error", retryable: true }));
    expectDiskRetry(fixture);
  });
});

describe("the failure texts of a finished extraction run", () => {
  it.each([
    ["with a damaged archive", new Map([["broken.zip", CRC_ERROR]]), "extract_error"],
    ["without a known archive", new Map<string, string>(), "extract_error"]
  ])("never replace the wait for disk space (%s)", (_name, errors, phase) => {
    const fixture = createFixture(["broken", "full"]);
    fixture.internal.setItemStatus(fixture.item("full"), DISK_WAIT);
    const items = [fixture.item("broken"), fixture.item("full")];

    fixture.internal.applyPackageExtractFailureStatuses(items, () => [items[0]], errors, CRC_ERROR, new Map());

    expect(items[0].statusInfo?.phase).toBe(phase);
    expect(items[1].statusInfo).toEqual(DISK_WAIT);
  });
});
