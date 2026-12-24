import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { archiveOperationId, archiveOperationIdentity } from "../src/main/extracted-archive-targets";
import { needsExtraction } from "../src/main/item-status";
import type { AppSettings } from "../src/shared/types";
import { createManagerFixture, createTempRoot, disposeFixtures, type ItemSpec } from "./support/manager-fixture";

afterEach(disposeFixtures);

const DONE = "Entpackt - Done (1.2s)";
const PENDING = "Entpacken - Ausstehend";

async function runCleanup(fixture: ReturnType<typeof createManagerFixture>): Promise<void> {
  fixture.internal.cleanupExistingExtractedArchives();
  await fixture.internal.cleanupQueue;
}

function episodes(second: Partial<ItemSpec>): ItemSpec[] {
  return [
    { id: "e1", fileName: "Show.E01.rar", status: "completed", fullStatus: DONE },
    { id: "e2", fileName: "Show.E02.rar", status: "completed", fullStatus: PENDING, ...second }
  ];
}

describe("archives of finished packages", () => {
  it.each<[string, Partial<AppSettings>, Partial<{ enabled: boolean }>]>([
    ["with automatic extraction switched off", { autoExtract: false }, {}],
    ["when the package was disabled", { autoExtract: true }, { enabled: false }]
  ])("keeps the archive that still waits for extraction %s", async (_name, settings, pkg) => {
    const fixture = createManagerFixture({
      settings: { ...settings, cleanupMode: "delete" },
      files: { "downloads/show/Show.E01.rar": "1", "downloads/show/Show.E02.rar": "2", "extract/show/Show.E01.mkv": "video" },
      packages: [{ id: "show", status: "completed", items: episodes({}), ...pkg }]
    });

    expect(needsExtraction(fixture.item("e2"))).toBe(true);
    await runCleanup(fixture);

    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.E01.rar"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.E02.rar"))).toBe(true);
  });

  it("does not take an assumed extraction as proof", async () => {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Show.E02.rar": "2" },
      packages: [{
        id: "show",
        status: "completed",
        items: [{ id: "e2", fileName: "Show.E02.rar", status: "completed", fullStatus: "Entpackt (angenommen)", statusInfo: { phase: "extracted", reason: "assumed" } }]
      }]
    });

    await runCleanup(fixture);

    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.E02.rar"))).toBe(true);
  });

  it("keeps every volume while one part of the set is not extracted, even if that part is missing on disk", async () => {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Show.part1.rar": "1" },
      packages: [{
        id: "show",
        status: "completed",
        items: [
          { id: "p1", fileName: "Show.part1.rar", status: "completed", fullStatus: DONE },
          { id: "p2", fileName: "Show.part2.rar", status: "queued", fullStatus: "Wartet" }
        ]
      }]
    });

    await runCleanup(fixture);

    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.part1.rar"))).toBe(true);
  });

  it("removes a complete set with its companions but not a companion that is still loading", async () => {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Show.E01.rar": "1", "downloads/show/Show.E01.r00": "2", "downloads/show/Show.E01.sfv": "3", "downloads/show/readme.txt": "4" },
      packages: [{
        id: "show",
        status: "downloading",
        items: [
          { id: "e1", fileName: "Show.E01.rar", status: "completed", fullStatus: DONE },
          { id: "sfv", fileName: "Show.E01.sfv", status: "downloading", fullStatus: "Download läuft", targetPath: "" }
        ]
      }]
    });

    await runCleanup(fixture);

    expect(fs.readdirSync(path.join(fixture.outputDir, "show")).sort()).toEqual(["Show.E01.sfv", "readme.txt"]);
  });

  it("removes archives without a list entry only when their extraction was recorded", async () => {
    const root = createTempRoot();
    const recorded = path.join(root, "downloads", "show", "Recorded.rar");
    const fixture = createManagerFixture({
      root,
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Recorded.rar": "1", "downloads/show/Unknown.rar": "2" },
      packages: [{
        id: "show",
        status: "completed",
        archiveOperations: [{
          id: archiveOperationId("show", archiveOperationIdentity(recorded)),
          name: "Recorded.rar", itemIds: [], partCount: 1, startedAt: 1, completedAt: 2, durationMs: 1, status: "completed", errorCategory: ""
        }],
        items: [{ id: "extra", fileName: "note.txt", status: "completed", fullStatus: "Fertig (1 B)" }]
      }]
    });

    await runCleanup(fixture);

    expect(fs.existsSync(recorded)).toBe(false);
    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Unknown.rar"))).toBe(true);
  });
});

describe("shared folders", () => {
  it("never deletes from a package whose download folder is its extraction folder", async () => {
    const root = createTempRoot();
    const shared = path.join(root, "downloads", "show");
    const fixture = createManagerFixture({
      root,
      settings: { cleanupMode: "delete" },
      files: { "downloads/show/Show.E01.rar": "1" },
      packages: [{ id: "show", status: "completed", outputDir: shared, extractDir: shared, items: [{ id: "e1", fileName: "Show.E01.rar", status: "completed", fullStatus: DONE }] }]
    });

    await runCleanup(fixture);

    expect(fs.existsSync(path.join(shared, "Show.E01.rar"))).toBe(true);
  });

  it("keeps a volume that belongs to another package in the same folder", async () => {
    const root = createTempRoot();
    const shared = path.join(root, "downloads", "shared");
    const fixture = createManagerFixture({
      root,
      settings: { cleanupMode: "delete" },
      files: { "downloads/shared/Show.part1.rar": "1", "downloads/shared/Show.part2.rar": "2", "downloads/shared/Other.rar": "3" },
      packages: [
        {
          id: "first",
          status: "completed",
          outputDir: shared,
          items: [
            { id: "p1", fileName: "Show.part1.rar", status: "completed", fullStatus: DONE },
            { id: "other", fileName: "Other.rar", status: "completed", fullStatus: DONE }
          ]
        },
        { id: "second", status: "queued", outputDir: shared, items: [{ id: "p2", fileName: "Show.part2.rar", status: "queued", fullStatus: "Wartet" }] }
      ]
    });

    await runCleanup(fixture);

    expect(fs.readdirSync(shared).sort()).toEqual(["Show.part1.rar", "Show.part2.rar"]);
  });
});

describe("recycle folder mode", () => {
  it("moves archives of a finished package into the trash folder instead of deleting them", async () => {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "trash" },
      files: { "downloads/show/Show.E01.rar": "1", "downloads/show/keep.txt": "2" },
      packages: [{ id: "show", status: "completed", items: [{ id: "e1", fileName: "Show.E01.rar", status: "completed", fullStatus: DONE }] }]
    });

    await runCleanup(fixture);

    const packageDir = path.join(fixture.outputDir, "show");
    expect(fs.existsSync(path.join(packageDir, "Show.E01.rar"))).toBe(false);
    expect(fs.readdirSync(path.join(packageDir, ".rd-trash"))).toHaveLength(1);
  });
});

describe("a manually stopped download", () => {
  it("does not count as finished, so its package keeps the complete parts", async () => {
    const fixture = createManagerFixture({
      settings: { autoExtract: true, cleanupMode: "delete", completedCleanupPolicy: "package_done" },
      files: { "downloads/show/Show.part1.rar": "1" },
      packages: [{
        id: "show",
        items: [
          { id: "p1", fileName: "Show.part1.rar", status: "completed", fullStatus: "Fertig (10 B)" },
          { id: "p2", fileName: "Show.part2.rar", status: "cancelled", fullStatus: "Gestoppt" }
        ]
      }]
    });

    fixture.internal.applyPackageDoneCleanup("show");
    fixture.internal.applyRetroactiveCleanupPolicy();
    await fixture.internal.cleanupQueue;

    expect(fixture.pkg("show")).toBeDefined();
    expect(fixture.internal.areAllPackageItemRefsFinished(fixture.pkg("show"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.outputDir, "show", "Show.part1.rar"))).toBe(true);
  });
});
