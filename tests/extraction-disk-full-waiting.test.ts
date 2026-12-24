import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { itemStatusText } from "../src/shared/status-format";
import type { ItemStatusInfo } from "../src/shared/status-model";
import { createManagerFixture, disposeFixtures, waitUntil, type ItemSpec } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

afterEach(async () => {
  extractorMock.mockReset();
  vi.restoreAllMocks();
  await disposeFixtures();
});

const DISK_FULL = "Nicht genug Speicherplatz: 12.50 GB benötigt, 3.25 GB frei";

function completed(id: string, fullStatus: string): ItemSpec {
  return { id, fileName: `${id}.zip`, status: "completed", fullStatus };
}

function createFixture(items: ItemSpec[]) {
  const fixture = createManagerFixture({
    settings: { autoExtract: false },
    files: Object.fromEntries(items.map((item) => [`downloads/show/${item.id}.zip`, "PK\u0003\u0004archive"])),
    packages: [{ id: "show", status: "downloading", items: items.map((item) => ({ ...item, fullStatus: "Fertig (11 B)" })) }]
  });
  fixture.internal.settings.autoExtract = true;
  for (const item of items) {
    fixture.item(item.id).fullStatus = item.fullStatus || "";
  }
  return fixture;
}

async function reportDiskFull(options: ExtractOptions, archiveName: string): Promise<{ extracted: number; failed: number; lastError: string }> {
  await options.onArchiveFailure?.({ archiveName, category: "disk_full", errorText: DISK_FULL, suggestRedownload: false } as never);
  options.onProgress?.({ archiveName, current: 1, total: 1, phase: "extracting", percent: 100, archiveDone: true, archiveSuccess: false } as never);
  return { extracted: 0, failed: 1, lastError: DISK_FULL };
}

describe("an extraction that runs out of disk space", () => {
  it("lets the extractor decide, reports the wait and leaves finished links alone", async () => {
    const fixture = createFixture([
      completed("done", "Entpackt - Done (3.0s)"),
      completed("waiting", "Entpacken - Ausstehend")
    ]);
    const reserve = vi.spyOn(fixture.internal.diskReservations, "reserve");
    extractorMock.mockImplementation((options: ExtractOptions) => reportDiskFull(options, "waiting.zip"));
    const before = Date.now();

    await fixture.internal.handlePackagePostProcessing("show");

    expect(extractorMock).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(fixture.item("done").fullStatus).toBe("Entpackt - Done (3.0s)");
    expect(fixture.item("waiting")).toEqual(expect.objectContaining({
      status: "completed",
      fullStatus: "Warte auf Speicher",
      statusInfo: { phase: "extract_disk", neededBytes: 12.5 * 1024 ** 3, freeBytes: 3.25 * 1024 ** 3 },
      lastError: ""
    }));
    const retryAt = fixture.internal.packageDiskRetryAfterByPackage.get("show");
    expect(retryAt).toBeGreaterThanOrEqual(before + 15_000);
    const gib = 1024 ** 3;
    expect(fixture.manager.getSnapshot().diskWaitEvents).toEqual([{
      phase: "extract",
      ownerId: "show",
      packageId: "show",
      volumeKey: path.parse(fixture.root).root.toLowerCase(),
      requiredBytes: 12.5 * gib,
      availableBytes: 3.25 * gib,
      deficitBytes: 9.25 * gib,
      retryAt
    }]);
  });

  it("keeps finished and failed links as they are after a restart and tries the waiting one again", async () => {
    const failure: ItemStatusInfo = { phase: "extract_error", reason: "wrong_password", name: "broken.zip", detail: "Falsches Passwort" };
    extractorMock.mockImplementation((options: ExtractOptions) => reportDiskFull(options, "waiting.zip"));
    const fixture = createManagerFixture({
      settings: { autoExtract: true },
      files: Object.fromEntries(["done", "broken", "waiting"].map((id) => [`downloads/show/${id}.zip`, "PK\u0003\u0004archive"])),
      packages: [{
        id: "show",
        items: [
          { ...completed("done", "Entpackt (3 s)"), statusInfo: { phase: "extracted", durationMs: 3_000 } },
          { ...completed("broken", itemStatusText(failure)), statusInfo: failure },
          { ...completed("waiting", "Warte auf Speicher"), statusInfo: { phase: "extract_disk", neededBytes: 5, freeBytes: 1 } }
        ]
      }]
    });

    await waitUntil(() => extractorMock.mock.calls.length > 0 && fixture.item("waiting").statusInfo?.neededBytes === 12.5 * 1024 ** 3);

    expect(fixture.item("done").statusInfo).toEqual({ phase: "extracted", durationMs: 3_000 });
    expect(fixture.item("broken").statusInfo).toEqual(failure);
    expect(fixture.item("waiting").statusInfo?.phase).toBe("extract_disk");
  });

  it("removes the wait notice once the package is tried again", async () => {
    const fixture = createFixture([completed("waiting", "Entpacken - Ausstehend")]);
    extractorMock.mockImplementation((options: ExtractOptions) => reportDiskFull(options, "waiting.zip"));
    await fixture.internal.handlePackagePostProcessing("show");
    fixture.internal.runPackagePostProcessing = vi.fn(async () => undefined);

    fixture.internal.retryDiskWaitingPackages(Date.now() + 60_000, true);

    expect(fixture.internal.runPackagePostProcessing).toHaveBeenCalledWith("show");
    expect(fixture.manager.getSnapshot().diskWaitEvents).toEqual([]);
  });
});

describe("an interrupted or broken extraction", () => {
  it("keeps error and finished links when the run is aborted", async () => {
    const fixture = createFixture([
      completed("done", "Entpackt - Done (3.0s)"),
      completed("broken", "Entpacken - Ausstehend"),
      completed("running", "Entpacken - Ausstehend")
    ]);
    const abort = new AbortController();
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      options.onProgress?.({ archiveName: "broken.zip", current: 1, total: 2, phase: "extracting", percent: 50, archiveDone: true, archiveSuccess: false } as never);
      options.onProgress?.({ archiveName: "running.zip", current: 1, total: 2, phase: "extracting", percent: 50, archivePercent: 40 } as never);
      abort.abort("reset");
      throw new Error("aborted:extract");
    });

    await fixture.internal.handlePackagePostProcessing("show", abort.signal).catch(() => undefined);

    expect(fixture.item("done").fullStatus).toBe("Entpackt - Done (3.0s)");
    expect(fixture.item("broken").statusInfo).toEqual(expect.objectContaining({ phase: "extract_error", retryable: true, name: "broken.zip" }));
    expect(fixture.item("running").statusInfo).toEqual({ phase: "extract_paused" });
  });

  it("marks links without their own result as assumed, not as proven", async () => {
    const fixture = createFixture([completed("first", "Entpacken - Ausstehend"), completed("second", "Entpacken - Ausstehend")]);
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      options.onProgress?.({ archiveName: "first.zip", current: 1, total: 2, phase: "extracting", percent: 50, archiveDone: true, archiveSuccess: true } as never);
      return { extracted: 1, failed: 0, lastError: "" };
    });

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.item("first").statusInfo).toEqual({ phase: "extracted", durationMs: expect.any(Number) });
    expect(fixture.item("second").statusInfo).toEqual(expect.objectContaining({ phase: "extracted", reason: "assumed" }));
  });
});
