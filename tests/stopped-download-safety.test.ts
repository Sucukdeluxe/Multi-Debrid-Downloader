import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerFixture, disposeFixtures, type ItemSpec, type ManagerFixture, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn(async () => ({ extracted: 1, failed: 0, lastError: "" })));

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

afterEach(async () => {
  extractorMock.mockClear();
  vi.restoreAllMocks();
  await disposeFixtures();
});

function stopWhileLoading(fixture: ManagerFixture, itemId: string): void {
  const item = fixture.item(itemId);
  const abortController = new AbortController();
  Object.assign(item, { status: "downloading", fullStatus: "Download läuft" });
  fixture.session.running = true;
  fixture.internal.activeTasks.set(itemId, {
    itemId, packageId: item.packageId, abortController, abortReason: "none", resumable: true, nonResumableCounted: false, blockedOnDiskWrite: false, blockedOnDiskSince: 0
  });
  fixture.manager.stop();
  fixture.internal.activeTasks.delete(itemId);
  Object.assign(item, { status: "cancelled" });
  fixture.internal.setItemStatus(item, { phase: "stopped" });
}

describe("a download the user stopped", () => {
  it("keeps its package in the list when finished packages are removed", async () => {
    const fixture = createManagerFixture({
      settings: { completedCleanupPolicy: "package_done" },
      files: { "downloads/show/Show.E01.rar": "1" },
      packages: [{
        id: "show",
        items: [
          { id: "e1", fileName: "Show.E01.rar", status: "completed", statusInfo: { phase: "extracted", durationMs: 1_000 }, fullStatus: "Entpackt (1 s)" },
          { id: "e2", fileName: "Show.E02.rar" }
        ]
      }]
    });

    stopWhileLoading(fixture, "e2");
    fixture.internal.applyPackageDoneCleanup("show");
    fixture.internal.applyRetroactiveCleanupPolicy();
    await fixture.internal.cleanupQueue;

    expect(fixture.pkg("show")).toBeDefined();
    expect(fixture.item("e2")).toEqual(expect.objectContaining({ url: "https://hoster.example/e2" }));
  });

  it("does not let an incomplete archive be extracted or deleted when another package starts", async () => {
    const fixture = createManagerFixture({
      settings: { failedExtractionCleanupMinutes: 10 },
      files: { "downloads/show/Show.part1.rar": "Rar!part1" },
      packages: [
        { id: "show", items: [{ id: "p1", fileName: "Show.part1.rar", status: "completed", fullStatus: "Fertig (9 B)" }, { id: "p2", fileName: "Show.part2.rar" }] },
        { id: "other", items: [{ id: "o1", fileName: "Other.rar" }] }
      ]
    });
    fixture.internal.settings.autoExtract = true;
    fixture.internal.ensureScheduler = vi.fn(async () => undefined);

    stopWhileLoading(fixture, "p2");
    await fixture.manager.startPackages(["other"]);
    await fixture.internal.triggerPendingExtractionsAsync();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    await fixture.manager.cleanupFailedExtractionArchives();

    expect(extractorMock).not.toHaveBeenCalled();
    expect(fixture.item("p1").statusInfo?.phase).not.toBe("extract_error");
    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.part1.rar"))).toBe(true);
  });

  it("does not hold back the archive once all its parts are there", async () => {
    const fixture = createManagerFixture({
      files: { "downloads/show/Show.part1.rar": "Rar!part1", "downloads/show/Show.part2.rar": "Rar!part2" },
      packages: [{ id: "show", items: [1, 2].map((part): ItemSpec => ({ id: `p${part}`, fileName: `Show.part${part}.rar`, status: "completed", fullStatus: "Fertig (9 B)" })) }]
    });
    fixture.internal.settings.autoExtract = true;

    await fixture.internal.triggerPendingExtractionsAsync();
    await waitUntil(() => extractorMock.mock.calls.length > 0);

    expect(extractorMock).toHaveBeenCalled();
  });
});

describe("a shared extraction folder", () => {
  it("proves nothing: an archive that was never extracted stays although the folder has files", async () => {
    const items: ItemSpec[] = [{ id: "e1", fileName: "Show.E01.rar", status: "completed", fullStatus: "Fertig (1 B)" }];
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Show.E01.rar": "1", "extract/Foreign.mkv": "video" },
      packages: [{ id: "show", status: "completed", items }]
    });
    fixture.pkg("show").extractDir = fixture.extractDir;

    fixture.internal.cleanupExistingExtractedArchives();
    await fixture.internal.cleanupQueue;

    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.E01.rar"))).toBe(true);
  });
});

describe("an assumed extraction", () => {
  it("lets its package leave the list but keeps the archive", async () => {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Show.E01.rar": "1" },
      packages: [{
        id: "show",
        status: "completed",
        items: [{ id: "e1", fileName: "Show.E01.rar", status: "completed", statusInfo: { phase: "extracted", reason: "assumed" }, fullStatus: "Entpackt (angenommen)" }]
      }]
    });
    fixture.internal.settings.autoExtract = true;
    fixture.internal.settings.completedCleanupPolicy = "package_done";

    fixture.internal.cleanupExistingExtractedArchives();
    fixture.internal.applyPackageDoneCleanup("show");
    await fixture.internal.cleanupQueue;

    expect(fixture.pkg("show")).toBeUndefined();
    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.E01.rar"))).toBe(true);
  });
});
