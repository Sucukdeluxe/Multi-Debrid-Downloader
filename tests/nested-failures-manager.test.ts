import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions, ExtractProgressUpdate } from "../src/main/extractor";
import { resolveItemStatus } from "../src/shared/status-format";
import { completeItem, createArchivePackage, type ArchivePackage } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

beforeEach(() => {
  extractorMock.mockReset();
});

afterEach(async () => {
  await disposeFixtures();
});

const WAITING = ["queued", { totalBytes: 20_480 }] as const;

function report(options: ExtractOptions, archivePath: string, extra: Partial<ExtractProgressUpdate>): void {
  options.onProgress?.({ current: 0, total: 1, percent: 0, archiveName: path.basename(archivePath), archivePath, archivePercent: 50, phase: "extracting", activity: "extracting", ...extra } as ExtractProgressUpdate);
}

function finish(options: ExtractOptions, archivePath: string, nestedFailedNames: string[] = [], extra: Partial<ExtractProgressUpdate> = {}): void {
  report(options, archivePath, {
    archivePercent: 100, archiveDone: true, archiveSuccess: true,
    ...(nestedFailedNames.length > 0 ? { nestedFailed: nestedFailedNames.length, nestedFailedNames } : {}), ...extra
  });
}

function onDisk(fixture: ArchivePackage, name: string): boolean {
  return fs.existsSync(path.join(fixture.pkg("show").outputDir, name));
}

function addNested(fixture: ArchivePackage, relativePath: string): string {
  const target = path.join(fixture.pkg("show").extractDir, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.alloc(2048, 7));
  return target;
}

describe("archives whose nested archives fail", () => {
  it("shows the parent as failed, keeps its files and does not try it again in the next round", async () => {
    const calls: string[][] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      const archives = [...options.onlyArchives ?? []];
      calls.push(archives.map((entry) => path.basename(entry)));
      for (const archivePath of archives) {
        const damaged = path.basename(archivePath) === "a.rar";
        report(options, archivePath, {});
        await options.onOuterArchiveExtracted?.(archivePath, { pending: damaged, failedNames: [] });
        finish(options, archivePath, damaged ? ["inner.rar"] : []);
      }
      const failed = archives.some((entry) => path.basename(entry) === "a.rar") ? 1 : 0;
      return { extracted: archives.length, failed, lastError: failed ? "CRC" : "", ...(failed ? { nestedFailedNames: ["inner.rar"] } : {}) };
    });
    const fixture = createArchivePackage([["A.rar"], ["B.rar", ...WAITING], ["C.rar", ...WAITING]], { cleanupMode: "delete" });

    await fixture.internal.runPackagePostProcessing("show");
    expect(resolveItemStatus(fixture.item("A.rar"))).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "inner.rar", retryable: true });
    expect(fixture.item("A.rar").fullStatus).toContain("Enthaltenes Archiv konnte nicht entpackt werden");
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 0, active: 0, total: 3 });

    completeItem(fixture, "B.rar");
    await fixture.internal.runPackagePostProcessing("show");
    expect(fixture.phases()["B.rar"]).toBe("extracted");
    expect(onDisk(fixture, "B.rar")).toBe(false);

    expect(calls.filter((names) => names.length > 0)).toEqual([["a.rar"], ["b.rar"]]);
    expect(fixture.phases()["A.rar"]).toBe("extract_error");
    expect(onDisk(fixture, "A.rar")).toBe(true);
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, total: 3 });
  });

  it("counts the parent as extracted and deletes it when a later archive completed the nested set", async () => {
    let filesAtArchiveEnd = false;
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      const archives = [...options.onlyArchives ?? []];
      if (archives.length === 0) return { extracted: 0, failed: 0, lastError: "" };
      for (const archivePath of archives) {
        report(options, archivePath, {});
        await options.onOuterArchiveExtracted?.(archivePath, { pending: true, failedNames: [] });
        finish(options, archivePath, path.basename(archivePath) === "a.rar" ? ["inner.part1.rar"] : []);
      }
      filesAtArchiveEnd = onDisk(fixture, "A.rar") && onDisk(fixture, "B.rar");
      return { extracted: 3, failed: 0, lastError: "" };
    });
    const fixture = createArchivePackage([["A.rar"], ["B.rar"], ["C.rar", ...WAITING]], { cleanupMode: "delete" });

    await fixture.internal.runPackagePostProcessing("show");

    expect(filesAtArchiveEnd).toBe(true);
    expect(fixture.phases()).toMatchObject({ "A.rar": "extracted", "B.rar": "extracted" });
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 2, total: 3 });
    await waitUntil(() => !onDisk(fixture, "A.rar") && !onDisk(fixture, "B.rar"));
  });

  it("deletes an archive without nested archives while the extraction still runs", async () => {
    const deletedInTime: boolean[] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      for (const archivePath of options.onlyArchives ?? []) {
        report(options, archivePath, {});
        await options.onOuterArchiveExtracted?.(archivePath, { pending: false, failedNames: [] });
        deletedInTime.push(!fs.existsSync(archivePath));
        finish(options, archivePath);
      }
      return { extracted: options.onlyArchives?.size ?? 0, failed: 0, lastError: "" };
    });
    const fixture = createArchivePackage([["A.rar"], ["B.rar", ...WAITING]], { cleanupMode: "delete" });
    await fixture.internal.runPackagePostProcessing("show");
    expect(deletedInTime).toEqual([true]);
  });

  it("fails the finished package and keeps the archive files", async () => {
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      const archives = [...options.onlyArchives ?? []];
      for (const archivePath of archives) {
        report(options, archivePath, {});
        await options.onOuterArchiveExtracted?.(archivePath, { pending: true, failedNames: [] });
        finish(options, archivePath, path.basename(archivePath) === "a.rar" ? ["inner.rar"] : []);
      }
      return { extracted: archives.length, failed: 1, lastError: "CRC", nestedFailedNames: ["inner.rar"] };
    });
    const fixture = createArchivePackage([["A.rar"], ["B.rar"]], { cleanupMode: "delete" });
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(fixture.pkg("show").status).toBe("failed");
    expect(resolveItemStatus(fixture.item("A.rar"))).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "inner.rar" });
    expect(fixture.phases()["B.rar"]).toBe("extracted");
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, total: 2 });
    expect(onDisk(fixture, "A.rar")).toBe(true);
  });

  it("does not finish an archive of an interrupted run before its nested archives are unpacked", async () => {
    const seen: string[] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      const [archivePath] = [...options.onlyArchives ?? []];
      if (!archivePath) return { extracted: 0, failed: 0, lastError: "" };
      finish(options, archivePath, [], { elapsedMs: 0 });
      seen.push(fixture.phases()["A.rar"]);
      const nested = path.join(fixture.pkg("show").extractDir, "inner.rar");
      report(options, nested, { archiveName: "nested: inner.rar" });
      await new Promise((resolve) => setTimeout(resolve, 60));
      seen.push(fixture.phases()["A.rar"], onDisk(fixture, "A.rar") ? "kept" : "deleted");
      return { extracted: 1, failed: 1, lastError: "CRC", nestedFailedNames: ["inner.rar"] };
    });
    const fixture = createArchivePackage([["A.rar"], ["B.rar", ...WAITING]], { cleanupMode: "delete" });
    addNested(fixture, "inner.rar");
    await fixture.internal.runPackagePostProcessing("show");
    expect(seen).toEqual(["extract_finalize", "extract_finalize", "kept"]);
    expect(resolveItemStatus(fixture.item("A.rar"))).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "inner.rar" });
    expect(onDisk(fixture, "A.rar")).toBe(true);
  });

  it("marks the parent folder of a leftover nested archive as failed and does not repeat an unchanged failure", async () => {
    const drains: number[] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      if (!options.drainNestedOnly) return { extracted: 0, failed: 0, lastError: "" };
      drains.push(drains.length + 1);
      options.onProgress?.({ current: 0, total: 0, percent: 0, archiveName: "Archive scannen...", phase: "preparing" });
      expect(fixture.pkg("show").postProcess?.names ?? []).not.toContain("Archive scannen...");
      report(options, nested, { archiveName: "nested: inner.rar" });
      return { extracted: 0, failed: 1, lastError: "CRC", nestedFailedNames: ["inner.rar"] };
    });
    const fixture = createArchivePackage([["A.rar", "completed", { statusInfo: { phase: "extracted" }, fullStatus: "Entpackt" }], ["B.rar", ...WAITING]]);
    const nested = addNested(fixture, path.join("A", "inner.rar"));
    fs.rmSync(path.join(fixture.pkg("show").outputDir, "A.rar"));
    await fixture.internal.runPackagePostProcessing("show");
    expect(resolveItemStatus(fixture.item("A.rar"))).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "inner.rar" });
    await fixture.internal.runPackagePostProcessing("show");
    expect(drains).toEqual([1]);
    fs.writeFileSync(nested, Buffer.alloc(4096, 8));
    await fixture.internal.runPackagePostProcessing("show");
    expect(drains).toEqual([1, 2]);
  });

  it("completes the package when the deferred pass unpacks the nested archive after all", async () => {
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      const archives = [...options.onlyArchives ?? []];
      if (options.packageDir === fixture.pkg("show").extractDir) {
        for (const archivePath of archives) finish(options, archivePath);
        return { extracted: archives.length, failed: 0, lastError: "" };
      }
      for (const archivePath of archives) {
        report(options, archivePath, {});
        finish(options, archivePath, ["inner.rar"]);
      }
      return { extracted: archives.length, failed: 0, lastError: "", nestedFailedNames: ["inner.rar"] };
    });
    const fixture = createArchivePackage([["A.rar"]], { cleanupMode: "none" });
    addNested(fixture, "inner.rar");
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(fixture.phases()["A.rar"]).toBe("extracted");
    expect(fixture.pkg("show").status).toBe("completed");
    expect(fixture.pkg("show").extractProgress).toEqual({ percent: 100, completed: 1, active: 0, total: 1 });
  });

  it("completes the package when the archives of the deferred pass contain archives too", async () => {
    const shown: unknown[] = [];
    extractorMock.mockImplementation(async (options: ExtractOptions) => {
      const archives = [...options.onlyArchives ?? []].sort();
      const deferred = options.packageDir === fixture.pkg("show").extractDir;
      for (const archivePath of archives) {
        report(options, archivePath, {});
        if (deferred) finish(options, path.join(options.targetDir, "deep.rar"), [], { archiveName: "nested: deep.rar", parentArchiveName: path.basename(archivePath) });
        if (deferred) shown.push([fixture.pkg("show").postProcess?.current, fixture.pkg("show").postProcess?.currentTotal]);
        finish(options, archivePath);
      }
      if (deferred) report(options, "", { archiveName: "nested:done", archivePath: undefined, archivePercent: 100, nestedPassDone: true, nestedFailed: 0, nestedFailedNames: [] });
      return { extracted: archives.length, failed: 0, lastError: "" };
    });
    const fixture = createArchivePackage([["A.rar"]], { cleanupMode: "none" });
    addNested(fixture, "inner1.rar");
    addNested(fixture, "inner2.rar");
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(shown).toEqual([[1, 2], [2, 2]]);
    expect(fixture.pkg("show").archiveOperations?.filter((operation) => operation.status !== "completed")).toEqual([]);
    expect(fixture.pkg("show").status).toBe("completed");
  });
});
