import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerFixture, disposeFixtures, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

function createFixture(item: Partial<ItemSpec>): ManagerFixture {
  return createManagerFixture({
    files: { "downloads/show/Show.rar": "Rar!content" },
    packages: [{ id: "show", items: [{ id: "a", fileName: "Show.rar", status: "completed", fullStatus: "Fertig (11 B)", ...item }] }]
  });
}

async function settle(fixture: ManagerFixture): Promise<boolean> {
  const log = vi.spyOn(fixture.internal, "logPackageForPackage");
  const abort = new AbortController();
  abort.abort();
  await fixture.internal.waitForCompletedArchiveFilesToSettle(fixture.pkg("show"), [fixture.item("a")], abort.signal, "full");
  return log.mock.calls.some((call) => call[2] === "Archiv-Stabilisierung wartet");
}

describe("the completion time of a download", () => {
  it("is set when a complete file on disk finishes the download and is not moved afterwards", async () => {
    const fixture = createFixture({ status: "downloading", targetPath: undefined });
    const item = fixture.item("a");
    Object.assign(item, { targetPath: `${fixture.outputDir}\\show\\Show.rar`, downloadedBytes: 11, totalBytes: 11, progressPercent: 100 });
    const before = Date.now();

    expect(await fixture.internal.tryFinalizeItemFromDiskAsync(fixture.pkg("show"), item, "Test", "")).toBe(true);
    const completedAt = item.completedAt as number;
    fixture.internal.noteItemDownloadCompleted(item, fixture.pkg("show"), completedAt + 60_000);
    fixture.internal.setItemStatus(item, { phase: "extract_queued" }, { now: completedAt + 90_000 });

    expect(completedAt).toBeGreaterThanOrEqual(before);
    expect(item.completedAt).toBe(completedAt);
    expect(item.updatedAt).toBe(completedAt + 90_000);
  });

  it("is forgotten when the link is loaded again", async () => {
    const fixture = createFixture({ completedAt: 1_000 });

    await fixture.manager.resetItems(["a"]);

    expect(fixture.item("a").status).toBe("queued");
    expect(fixture.item("a").completedAt).toBeUndefined();
  });

  it.each<[string, Partial<ItemSpec>, boolean]>([
    ["does not wait for a file that finished long ago although its label just changed", { completedAt: Date.now() - 60_000, updatedAt: Date.now() + 5_000 }, false],
    ["waits for a file that has just finished", { completedAt: Date.now() + 5_000, updatedAt: 1 }, true],
    ["uses the change time for lists of older versions", { updatedAt: Date.now() + 5_000 }, true]
  ])("decides about the settle time before extracting: %s", async (_name, times, waits) => {
    const fixture = createFixture({});
    Object.assign(fixture.item("a"), times);

    expect(await settle(fixture)).toBe(waits);
  });
});
