import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completeItem, createArchivePackage, type ArchivePackage, type ArchiveRow } from "./support/archive-package";
import { disposeFixtures } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

function duringNextListing(fixture: ArchivePackage, change: () => void): void {
  const directory = path.join(fixture.outputDir, "show").toLowerCase();
  const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
  let changed = false;
  vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: unknown[]) => {
    const entries = await readdir(...args);
    if (!changed && String(args[0]).toLowerCase() === directory) {
      changed = true;
      change();
    }
    return entries;
  }) as never);
}

const ROWS: ArchiveRow[] = [["B.part1.rar"], ["B.part2.rar", "downloading"], ["C.part1.rar", "queued"]];

describe("a part that is finished while the folder is being listed", () => {
  it("is not reported as missing", async () => {
    const fixture = createArchivePackage(ROWS);
    duringNextListing(fixture, () => completeItem(fixture, "B.part2.rar"));

    const ready: Set<string> = await fixture.internal.findReadyArchiveSets(fixture.pkg("show"));
    fixture.internal.syncArchiveSetLabels(fixture.pkg("show"));

    expect([...ready].map((entry) => path.basename(entry))).toEqual(["b.part1.rar"]);
    expect(fixture.phases()).toMatchObject({ "B.part1.rar": "extract_queued", "B.part2.rar": "extract_queued" });
  });

  it("is not reported as missing when it gets its final name in that moment", async () => {
    const fixture = createArchivePackage([["B.part1.rar"], ["B.part2.rar"], ["C.part1.rar", "queued"]]);
    const item = fixture.item("B.part2.rar");
    const finalPath = item.targetPath;
    const temporaryPath = path.join(path.dirname(finalPath), "a9f8e7d6c5b4a3210987654321fedcba");
    fs.renameSync(finalPath, temporaryPath);
    item.targetPath = temporaryPath;
    duringNextListing(fixture, () => {
      fs.renameSync(temporaryPath, finalPath);
      item.targetPath = finalPath;
    });

    await fixture.internal.findReadyArchiveSets(fixture.pkg("show"));
    fixture.internal.syncArchiveSetLabels(fixture.pkg("show"));

    expect(fixture.phases()).toMatchObject({ "B.part1.rar": "extract_queued", "B.part2.rar": "extract_queued" });
  });

  it("is still reported as missing when its file really vanished", async () => {
    const fixture = createArchivePackage([["B.part1.rar"], ["B.part2.rar"], ["C.part1.rar", "queued"]]);
    fs.rmSync(fixture.item("B.part2.rar").targetPath);

    await fixture.internal.findReadyArchiveSets(fixture.pkg("show"));
    fixture.internal.syncArchiveSetLabels(fixture.pkg("show"));

    expect(fixture.phases()).toMatchObject({ "B.part1.rar": "extract_part_missing" });
  });
});
