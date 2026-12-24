import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import type { AppSettings, DownloadItem } from "../src/shared/types";
import { createArchivePackage, endItemWithoutFile, extractEverythingExcept, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { createManagerFixture, disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

beforeEach(() => {
  extractorMock.mockReset().mockImplementation(extractEverythingExcept());
});

afterEach(async () => {
  await disposeFixtures();
});

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 120));
const PAUSED: Partial<DownloadItem> = { statusInfo: { phase: "extract_paused" }, fullStatus: "Entpacken pausiert" };

async function startEndlessExtraction(rows: ArchiveRow[]): Promise<ArchivePackage> {
  extractorMock.mockImplementation((options: ExtractOptions) => new Promise((_resolve, reject) => {
    options.signal?.addEventListener("abort", () => reject(new Error("aborted:extract")), { once: true });
  }));
  const fixture = createArchivePackage(rows);
  fixture.internal.notePackageReadinessChanged("show");
  await waitUntil(() => extractorMock.mock.calls.length === 1);
  return fixture;
}

describe("the text of a loaded part after its extraction was interrupted", () => {
  it("names the wait for the part that is loaded again and its loss afterwards", async () => {
    const fixture = await startEndlessExtraction([["A.part1.rar"], ["A.part2.rar"], ["B.rar", "queued"]]);

    await fixture.manager.resetItems(["A.part2.rar"]);
    await pause();
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Warte auf Parts (1/2)");

    endItemWithoutFile(fixture, "A.part2.rar");
    await pause();
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Archivteil fehlt");
  });

  it("stays paused after a stop while the archive is complete", async () => {
    const fixture = await startEndlessExtraction([["A.part1.rar"], ["A.part2.rar"], ["B.rar", "queued"]]);

    fixture.manager.stop();
    await pause();

    expect(fixture.item("A.part1.rar").fullStatus).toBe("Entpacken pausiert");
  });

  it("follows a part that ends later although the archive was paused", () => {
    const fixture = createArchivePackage([["A.part1.rar", "completed", PAUSED], ["A.part2.rar", "queued"], ["B.rar", "queued"]]);
    fixture.internal.session.running = false;

    fixture.internal.updatePackageReadiness(fixture.pkg("show"));
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Warte auf Parts (1/2)");
  });
});

describe("a stored 'Entpacken pausiert' after a restart", () => {
  function restart(rows: Array<[fileName: string, status: DownloadItem["status"]]>, settings: Partial<AppSettings>): Record<string, string> {
    const { session } = createManagerFixture({
      files: Object.fromEntries(rows.filter(([, status]) => status === "completed").map(([fileName]) => [`downloads/show/${fileName}`, "Rar!".repeat(400)])),
      packages: [{ id: "show", items: rows.map(([fileName, status]) => ({ id: fileName, fileName, status, ...(status === "completed" ? PAUSED : {}) })) }],
      settings: { autoExtract: true, hybridExtract: true, autoExtractWhenStopped: false, ...settings }
    });
    return Object.fromEntries(rows.filter(([, status]) => status === "completed").map(([fileName]) => [fileName, session.items[fileName].fullStatus]));
  }

  it("becomes the wait for a part that is still open", () => {
    expect(restart([["A.part1.rar", "completed"], ["A.part2.rar", "queued"]], {})).toEqual({ "A.part1.rar": "Warte auf Parts (1/2)" });
  });

  it("disappears when automatic extraction is off", () => {
    expect(restart([["A.rar", "completed"]], { autoExtract: false })["A.rar"]).toMatch(/^Fertig/);
  });

  it("disappears when a failed link keeps the end of the package from extracting", () => {
    expect(restart([["A.rar", "completed"], ["B.rar", "failed"]], { hybridExtract: false })["A.rar"]).toMatch(/^Fertig/);
  });

  it("stays for a complete archive that continues at the next start", () => {
    expect(restart([["A.rar", "completed"], ["B.rar", "queued"]], {})).toEqual({ "A.rar": "Entpacken pausiert" });
  });
});
