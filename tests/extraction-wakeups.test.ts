import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { resolveItemStatus } from "../src/shared/status-format";
import { isActiveExtractPhase } from "../src/shared/status-model";
import { archiveNames, completeItem, createArchivePackage, endItemWithoutFile, extractEverythingExcept, OPAQUE, type ArchivePackage } from "./support/archive-package";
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

const pause = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function extractedArchives(): string[] {
  return extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));
}

describe("a complete archive starts as soon as nothing can belong to it any more", () => {
  it.each<[string, (fixture: ArchivePackage) => void]>([
    ["is removed", (fixture) => fixture.manager.removeItem(OPAQUE)],
    ["is removed together with others", (fixture) => fixture.manager.removeItems([OPAQUE])],
    ["is skipped", (fixture) => fixture.manager.skipItems([OPAQUE])],
    ["turns out to be another archive", (fixture) => fixture.internal.applyKnownFileName(fixture.item(OPAQUE), "Other.part1.rar")],
    ["is offline", (fixture) => endItemWithoutFile(fixture, OPAQUE)]
  ])("when the link without a name %s", async (_name, change) => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"], [OPAQUE, "queued"], ["B.part1.rar", "queued"]]);
    fixture.internal.notePackageReadinessChanged("show");
    await pause();
    expect(extractorMock).not.toHaveBeenCalled();
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Warte auf Parts");

    change(fixture);

    await waitUntil(() => fixture.phases()["A.part1.rar"] === "extracted");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar"]);
  });

  it("extracts the other archives when the last event of the package is a failure", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar"], ["B.part1.rar"], ["B.part2.rar", "downloading"], ["C.rar"]]);

    endItemWithoutFile(fixture, "B.part2.rar");

    await waitUntil(() => fixture.pkg("show").status === "failed");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.part1.rar", "c.rar"]);
    expect(fixture.phases()).toEqual({ "A.part1.rar": "extracted", "A.part2.rar": "extracted", "B.part1.rar": "extract_part_missing", "B.part2.rar": "offline", "C.rar": "extracted" });
  });

  it("extracts complete archives while a failed link keeps another one incomplete and downloads go on", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar"], ["B.part2.rar", "failed"], ["C.part1.rar"], ["C.part2.rar", "queued"]]);

    fixture.internal.notePackageReadinessChanged("show");

    await waitUntil(() => fixture.phases()["A.rar"] === "extracted");
    await fixture.settled();
    expect(extractedArchives()).toEqual(["a.rar"]);
    expect(fixture.item("B.part1.rar").fullStatus).toBe("Archivteil fehlt");
    expect(fixture.item("C.part1.rar").fullStatus).toBe("Warte auf Parts (1/2)");
  });
});

describe("a change does not start anything", () => {
  it.each<[string, (fixture: ArchivePackage) => void]>([
    ["while the downloads are stopped", (fixture) => { fixture.internal.session.running = false; }],
    ["while automatic extraction is off", (fixture) => { fixture.internal.settings.autoExtract = false; }],
    ["for a disabled package", (fixture) => { fixture.pkg("show").enabled = false; }],
    ["for a package that is being removed", (fixture) => { fixture.pkg("show").cancelled = true; }],
    ["when only the end of the package may extract", (fixture) => { fixture.internal.settings.hybridExtract = false; }]
  ])("%s", async (_name, prepare) => {
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar", "queued"]]);
    const rounds = vi.spyOn(fixture.internal, "runPackagePostProcessing");
    prepare(fixture);

    fixture.internal.notePackageReadinessChanged("show");
    await pause();

    expect(rounds).not.toHaveBeenCalled();
  });

  it("while every loaded archive still waits for parts", async () => {
    const fixture = createArchivePackage([["A.part1.rar"], ["A.part2.rar", "queued"], ["Film.mkv"]]);
    const rounds = vi.spyOn(fixture.internal, "runPackagePostProcessing");
    for (let change = 0; change < 5; change += 1) fixture.internal.notePackageReadinessChanged("show");
    await pause();
    expect(rounds).not.toHaveBeenCalled();
    expect(fixture.item("A.part1.rar").fullStatus).toBe("Warte auf Parts (1/2)");
  });

  it("for an archive whose extraction failed and that did not change", async () => {
    extractorMock.mockImplementation(extractEverythingExcept(["a.rar"]));
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar"], ["B.part2.rar", "queued"], [OPAQUE, "queued"]]);
    fixture.item(OPAQUE).fileName = "C.rar";
    await fixture.internal.runPackagePostProcessing("show");
    expect(extractorMock).toHaveBeenCalledTimes(1);

    fixture.manager.removeItem(OPAQUE);
    await pause();

    expect(extractorMock).toHaveBeenCalledTimes(1);
    expect(fixture.item("A.rar").fullStatus).toMatch(/^Entpacken - Error/);
  });
});

describe("a change during a running round", () => {
  function createCountedRounds(fixture: ArchivePackage): { rounds: () => number; finishRound: () => void } {
    let rounds = 0;
    let finish: () => void = () => undefined;
    fixture.internal.handlePackagePostProcessing = async () => {
      rounds += 1;
      if (rounds === 1) await new Promise<void>((resolve) => { finish = resolve; });
    };
    return { rounds: () => rounds, finishRound: () => finish() };
  }

  it.each<[string, (fixture: ArchivePackage) => void]>([
    ["two files ended", (fixture) => {
      for (const name of ["B.part1.rar", "B.part2.rar"]) {
        completeItem(fixture, name);
        void fixture.internal.runPackagePostProcessing("show");
      }
    }],
    ["one file ended", (fixture) => completeItem(fixture, "B.part1.rar")],
    ["the last open link was removed", (fixture) => fixture.manager.removeItem("B.part2.rar")]
  ])("leads to exactly one more round when %s", async (_name, change) => {
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar", "queued"], ["B.part2.rar", "queued"], ["C.rar", "queued"]]);
    const { rounds, finishRound } = createCountedRounds(fixture);
    const task = fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => rounds() === 1);

    change(fixture);
    finishRound();
    await task;
    await pause();

    expect(rounds()).toBe(2);
    expect(fixture.internal.packagePostProcessTasks.size).toBe(0);
  });

  it("does not repeat a round without any change", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar", "queued"]]);
    const { rounds, finishRound } = createCountedRounds(fixture);
    const task = fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => rounds() === 1);
    finishRound();
    await task;
    await pause();
    expect(rounds()).toBe(1);
  });
});

describe("an extraction that was stopped because another file is loaded again", () => {
  it("continues with the complete archives", async () => {
    let calls = 0;
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      calls += 1;
      if (calls > 1) return extractEverythingExcept()(options);
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted:extract")), { once: true });
      });
    });
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar"], ["B.part2.rar", "queued"]]);
    fixture.internal.notePackageReadinessChanged("show");
    await waitUntil(() => calls === 1);

    fixture.manager.resetItems(["B.part1.rar"]);

    await waitUntil(() => fixture.phases()["A.rar"] === "extracted");
    await fixture.settled();
    expect(calls).toBe(2);
    expect(fixture.item("B.part1.rar").status).toBe("queued");
  });

  it.each<[string, (fixture: ArchivePackage) => void]>([
    ["the package is switched off", (fixture) => fixture.manager.togglePackage("show")],
    ["the downloads are stopped", (fixture) => fixture.manager.stop()]
  ])("shows no running extraction any more when %s", async (_name, interrupt) => {
    extractorMock.mockImplementation((options: ExtractOptions) => {
      options.onProgress?.({ current: 0, total: 1, percent: 40, archiveName: "A.rar", archivePercent: 40, percentKnown: true, phase: "extracting", activity: "extracting" });
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted:extract")), { once: true });
      });
    });
    const fixture = createArchivePackage([["A.rar"], ["B.part1.rar"], ["B.part2.rar", "queued"]]);
    fixture.internal.notePackageReadinessChanged("show");
    await waitUntil(() => fixture.phases()["A.rar"] === "extracting");

    interrupt(fixture);
    await pause(200);
    await fixture.settled();

    expect(extractorMock).toHaveBeenCalledTimes(1);
    expect(isActiveExtractPhase(resolveItemStatus(fixture.item("A.rar")).phase)).toBe(false);
    expect(fixture.phases()["A.rar"]).not.toMatch(/^(extracted|extract_error)/);
    expect(fixture.phases()["B.part1.rar"]).toBe("extract_parts");
  });
});
