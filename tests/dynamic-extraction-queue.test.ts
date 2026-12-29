import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadItem } from "../src/shared/types";
import { completeItem, createArchivePackage, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";
import { createScheduledExtractor, type ScheduledExtractor } from "./support/scheduled-extractor";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

let extractor: ScheduledExtractor;

beforeEach(() => {
  extractor = createScheduledExtractor();
  extractorMock.mockReset().mockImplementation((options) => extractor.extract(options));
});

afterEach(async () => {
  await disposeFixtures();
});

const loading = (...names: string[]): ArchiveRow[] => names.map((name) => [name, "queued", { totalBytes: 20_480 }]);

function letPackageWait(fixture: ArchivePackage, id: string, status: DownloadItem["status"] = "completed", extra: Record<string, unknown> = {}): void {
  const itemId = `${id}.part1.rar`;
  fixture.session.items[itemId] = { ...fixture.item("A.rar"), id: itemId, packageId: id, fileName: itemId, targetPath: "", status, statusInfo: { phase: status === "completed" ? "extract_queued" : "queued" } };
  fixture.session.packages[id] = { ...fixture.pkg("show"), id, name: id, itemIds: [itemId], ...extra };
  fixture.internal.packagePostProcessWaiters.push({ packageId: id, resolve: () => extractor.events.push(id) });
}

const started = (): string[] => extractor.events.filter((event) => event.startsWith("start:")).map((event) => event.slice(6));

describe("archives of a package that is being unpacked", () => {
  it("starts C while A still runs", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.rar"], ...loading("C.rar", "D.rar")], { maxParallelExtract: 2 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 2);
    extractor.release("b.rar");
    await waitUntil(() => fixture.phases()["B.rar"] === "extracted");

    completeItem(fixture, "C.rar");
    await waitUntil(() => started().includes("c.rar"));

    expect(extractor.events).toEqual(["call:a.rar+b.rar", "start:a.rar", "start:b.rar", "done:b.rar", "start:c.rar"]);
    expect(fixture.phases()).toMatchObject({ "A.rar": "extracting", "C.rar": "extracting", "D.rar": "queued" });
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, active: 2, total: 4 });
    extractor.release("a.rar");
    extractor.release("c.rar");
    await fixture.settled();
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 3, active: 0, total: 4 });
  });

  it("lets an archive wait while both places are taken and starts it as soon as one is free", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.rar"], ...loading("C.rar", "D.rar")], { maxParallelExtract: 2 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 2);
    completeItem(fixture, "C.rar");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(started()).toEqual(["a.rar", "b.rar"]);
    expect(fixture.phases()["C.rar"]).toBe("extract_queued");
    extractor.release("a.rar");
    await waitUntil(() => started().includes("c.rar"));
    extractor.release("b.rar");
    extractor.release("c.rar");
    await fixture.settled();
  });

  it("unpacks an archive again that was damaged and arrived a second time while others still run", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.rar"], ...loading("C.rar")], { maxParallelExtract: 2 });
    fixture.internal.autoRecoverArchiveCrcFailure = async () => {
      Object.assign(fixture.item("A.rar"), { status: "queued", archiveRecoveryRedownloads: 1, completedAt: undefined, downloadedBytes: 0, statusInfo: { phase: "queued" }, fullStatus: "Wartet" });
      return 1;
    };
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 2);
    extractor.release("a.rar", false);
    await waitUntil(() => extractor.events.includes("failed:a.rar"));

    completeItem(fixture, "A.rar");
    await waitUntil(() => started().length === 3);

    expect(started()).toEqual(["a.rar", "b.rar", "a.rar:overwrite"]);
    extractor.release("a.rar");
    extractor.release("b.rar");
    await fixture.settled();
    expect(fixture.phases()).toMatchObject({ "A.rar": "extracted", "B.rar": "extracted" });
  });

  it("does not repeat an archive that failed for good", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.rar"], ...loading("C.rar", "D.rar")], { maxParallelExtract: 2 });
    fixture.internal.autoRecoverArchiveCrcFailure = async () => 0;
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 2);
    extractor.release("a.rar", false);
    await waitUntil(() => fixture.phases()["A.rar"] === "extract_error");
    completeItem(fixture, "C.rar");
    await waitUntil(() => started().includes("c.rar"));
    extractor.release("b.rar");
    extractor.release("c.rar");
    await fixture.settled();
    expect(started()).toEqual(["a.rar", "b.rar", "c.rar"]);
    expect(fixture.phases()["A.rar"]).toBe("extract_error");
  });

  it("takes links into account that were added to the package during the run", async () => {
    const fixture = createArchivePackage([["A.rar"], ...loading("B.rar")], { maxParallelExtract: 2 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 1);
    fixture.session.items["C.rar"] = { ...fixture.item("B.rar"), id: "C.rar", fileName: "C.rar" };
    fixture.pkg("show").itemIds.push("C.rar");
    completeItem(fixture, "C.rar");
    await waitUntil(() => started().includes("c.rar"));
    extractor.release("a.rar");
    extractor.release("c.rar");
    await fixture.settled();
    expect(fixture.phases()["C.rar"]).toBe("extracted");
  });

  it("does not give its place to a package that has to wait for the audio cleanup anyway", async () => {
    const names = ["B.rar", "C.rar", "D.rar"];
    const fixture = createArchivePackage([["A.rar"], ...loading(...names, "E.rar")], { maxParallelExtract: 1 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 1);
    fixture.internal.waitsForAudioBacklog = (packageId: string) => packageId === "other package";
    letPackageWait(fixture, "other package");
    for (const name of names) completeItem(fixture, name);
    for (const name of ["a.rar", "b.rar", "c.rar", "d.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await fixture.settled();
    expect(extractor.events.filter((event) => event === "end" || event === "other package")).toEqual(["end"]);
  });

  it("gives its place to a waiting package after a fair share and continues afterwards", async () => {
    const names = ["B.rar", "C.rar", "D.rar", "E.rar"];
    const fixture = createArchivePackage([["A.rar"], ...loading(...names, "F.rar")], { maxParallelExtract: 1 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 1);
    letPackageWait(fixture, "other package");
    for (const name of names) completeItem(fixture, name);
    extractor.release("a.rar");
    await waitUntil(() => started().length === 2);
    extractor.release("b.rar");
    await waitUntil(() => extractor.events.includes("other package"));
    expect(extractor.events).toEqual(["call:a.rar", "start:a.rar", "done:a.rar", "start:b.rar", "done:b.rar", "end", "other package"]);
    expect(fixture.pkg("show").postProcess).toEqual({ phase: "queued" });

    fixture.internal.releasePostProcessSlot();
    for (const name of ["c.rar", "d.rar", "e.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await fixture.settled();
    expect(started()).toEqual(["a.rar", "b.rar", "c.rar", "d.rar", "e.rar"]);
  });

  it.each<[string, DownloadItem["status"], Record<string, unknown>]>([
    ["is switched off", "completed", { enabled: false }],
    ["has nothing to unpack yet", "queued", {}]
  ])("keeps its place while a waiting package %s", async (_name, status, extra) => {
    const names = ["B.rar", "C.rar", "D.rar"];
    const fixture = createArchivePackage([["A.rar"], ...loading(...names, "E.rar")], { maxParallelExtract: 1 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 1);
    letPackageWait(fixture, "other package", status, extra);
    for (const name of names) completeItem(fixture, name);
    for (const name of ["a.rar", "b.rar", "c.rar", "d.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await fixture.settled();
    expect(extractor.events.filter((event) => event === "end" || event === "other package")).toEqual(["end", "other package"]);
  });

  it("goes on as soon as the waiting package has a place, even if packages without work are still in line", async () => {
    const fixture = createArchivePackage([["A.rar"], ["B.rar"], ...loading("C.rar", "D.rar", "E.rar", "F.rar", "G.rar")], { maxParallelExtract: 2 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 2);
    fixture.internal.packagePostProcessActive = 2;
    letPackageWait(fixture, "other package");
    letPackageWait(fixture, "idle package", "queued");
    for (const name of ["C.rar", "D.rar", "E.rar", "F.rar"]) completeItem(fixture, name);
    for (const name of ["b.rar", "c.rar", "d.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await waitUntil(() => extractor.events.includes("done:d.rar"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(started()).toEqual(["a.rar", "b.rar", "c.rar", "d.rar"]);

    fixture.internal.releasePostProcessSlot();
    await waitUntil(() => started().includes("e.rar"));
    expect(extractor.events).toContain("other package");
    expect(extractor.events).not.toContain("done:a.rar");
    for (const name of ["a.rar", "e.rar", "f.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await fixture.settled();
  });

  it("unpacks the rest of a package started by hand after it gave its place to another package", async () => {
    const names = ["B.rar", "C.rar", "D.rar"];
    const fixture = createArchivePackage([["A.rar"], ...loading(...names, "E.rar")], { maxParallelExtract: 1, autoExtract: false });
    expect((await fixture.manager.extractNow("show")).started).toBe(true);
    await waitUntil(() => started().length === 1);
    letPackageWait(fixture, "other package", "completed");
    for (const name of names) completeItem(fixture, name);
    for (const name of ["a.rar", "b.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await waitUntil(() => extractor.events.includes("other package"));
    fixture.internal.releasePostProcessSlot();
    for (const name of ["c.rar", "d.rar"]) {
      await waitUntil(() => started().includes(name));
      extractor.release(name);
    }
    await fixture.settled();
    expect(fixture.phases()).toMatchObject({ "A.rar": "extracted", "B.rar": "extracted", "C.rar": "extracted", "D.rar": "extracted" });
    expect(fixture.internal.forcedExtractionPackages.has("show")).toBe(false);
  });

  it.each(["findReadyArchiveSets", "buildHybridArchiveRetryMarker"])("comes back to an archive when %s failed once during the run", async (step) => {
    const fixture = createArchivePackage([["A.rar"], ...loading("B.rar", "C.rar")], { maxParallelExtract: 2 });
    void fixture.internal.runPackagePostProcessing("show");
    await waitUntil(() => started().length === 1);
    const original = fixture.internal[step].bind(fixture.internal);
    let failures = 0;
    fixture.internal[step] = async (...args: unknown[]) => {
      if (failures === 0) {
        failures += 1;
        throw new Error("EBUSY: resource busy or locked");
      }
      return original(...args);
    };
    completeItem(fixture, "B.rar");
    await waitUntil(() => failures === 1);
    extractor.release("a.rar");
    await waitUntil(() => started().includes("b.rar"));
    extractor.release("b.rar");
    await fixture.settled();
    expect(fixture.phases()).toMatchObject({ "A.rar": "extracted", "B.rar": "extracted" });
  });
});
