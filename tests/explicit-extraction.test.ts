import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import type { ExtractionRequestResult } from "../src/shared/types";
import { archiveNames, createArchivePackage, extractEverythingExcept, OPAQUE, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";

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

const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));

describe.each(["extractNow", "retryExtraction"] as const)("%s", (action) => {
  const request = (fixture: ArchivePackage): Promise<ExtractionRequestResult> => fixture.manager[action]("show");

  it.each<[string, ArchiveRow[]]>([
    ["automatic extraction is off", [["A.part1.rar"], ["A.part2.rar"]]],
    ["another archive misses a part", [["A.part1.rar"], ["A.part2.rar"], ["B.part1.rar"], ["B.part2.rar", "failed"]]],
    ["other files are still open", [["A.part1.rar"], ["A.part2.rar"], ["B.part1.rar"], ["B.part2.rar", "queued"]]]
  ])("extracts the complete archive although %s", async (_name, rows) => {
    const fixture = createArchivePackage(rows, { autoExtract: false, hybridExtract: false });
    fixture.internal.session.running = false;

    expect(await request(fixture)).toEqual({ started: true });

    await waitUntil(() => fixture.phases()["A.part1.rar"] === "extracted");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
    expect(fixture.phases()["A.part2.rar"]).toBe("extracted");
    expect(fixture.phases()["B.part1.rar"]).not.toBe("extracted");
  });

  it("repeats a failed archive that did not change", async () => {
    const fixture = createArchivePackage([["A.rar", "completed", { fullStatus: "Entpack-Fehler: Archivformat nicht unterstützt", lastError: "alt" }], ["B.part1.rar"], ["B.part2.rar", "queued"]]);

    expect(await request(fixture)).toEqual({ started: true });

    await waitUntil(() => fixture.phases()["A.rar"] === "extracted");
    await fixture.settled();
    expect(fixture.item("A.rar").lastError).toBe("");
  });

  it.each<[string, ArchiveRow[]]>([
    ["Es fehlt mindestens ein Archivteil", [["A.part1.rar", "completed", { fullStatus: "Archivteil fehlt" }], ["A.part2.rar", "failed"]]],
    ["Noch kein Archiv ist vollständig geladen", [["A.part1.rar", "completed", { fullStatus: "Entpack-Fehler: CRC", lastError: "CRC" }], ["A.part2.rar", "queued"]]],
    ["Noch kein Archiv ist vollständig geladen", [["A.part1.rar"], ["A.part2.rar"], [OPAQUE, "queued"]]],
    ["Das Paket enthält kein Archiv, das entpackt werden kann", [["Film.mkv"], ["Film.nfo"]]],
    ["Noch keine Datei ist fertig geladen", [["A.rar", "queued"]]],
    ["Alle geladenen Dateien sind bereits entpackt", [["A.rar", "completed", { fullStatus: "Entpackt - Done (3s)" }], ["B.rar", "queued"]]]
  ])("answers '%s' and changes nothing", async (reason, rows) => {
    const fixture = createArchivePackage(rows, { autoExtract: false });
    fixture.pkg("show").status = "failed";
    fixture.pkg("show").enabled = false;
    const before = structuredClone({ items: fixture.session.items, status: fixture.pkg("show").status, enabled: fixture.pkg("show").enabled });

    expect(await request(fixture)).toEqual({ started: false, reason });

    expect({ items: fixture.session.items, status: fixture.pkg("show").status, enabled: fixture.pkg("show").enabled }).toEqual(before);
    expect(extractorMock).not.toHaveBeenCalled();
    expect(fixture.internal.forcedExtractionPackages.size).toBe(0);
  });

  it("does not start a second time while the package is processed", async () => {
    const fixture = createArchivePackage([["A.rar"]]);
    fixture.internal.packagePostProcessTasks.set("show", new Promise(() => undefined));
    expect(await request(fixture)).toEqual({ started: false, reason: "Das Paket wird bereits verarbeitet" });
    fixture.internal.packagePostProcessTasks.clear();
    expect(await fixture.manager[action]("unbekannt")).toEqual({ started: false, reason: "Paket nicht gefunden" });
  });
});

it("extractNow enables a disabled package again, a repetition does not", async () => {
  for (const [action, enabled] of [["extractNow", true], ["retryExtraction", false]] as const) {
    const fixture = createArchivePackage([["A.rar"]]);
    fixture.pkg("show").enabled = false;
    void fixture.manager[action]("show");
    expect(fixture.pkg("show").enabled).toBe(enabled);
    await fixture.settled();
  }
});
