import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerFixture, disposeFixtures, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";
import { resolveItemStatus } from "../src/shared/status-format";
import type { ItemStatusInfo } from "../src/shared/status-model";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

type Row = [fileName: string, status: ItemSpec["status"], fullStatus?: string, extra?: Partial<ItemSpec>];

function createPackage(rows: Row[], settings = {}): ManagerFixture {
  const fixture = createManagerFixture({ packages: [{ id: "show", status: "downloading", items: rows.map(([fileName]) => ({ id: fileName, fileName })) }] });
  Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true, ...settings });
  for (const [fileName, status, fullStatus = status === "completed" ? "Fertig (4 B)" : "Wartet", extra = {}] of rows) {
    const item = Object.assign(fixture.item(fileName), {
      status, fullStatus, statusInfo: undefined, ...(status === "completed" ? { targetPath: path.join(fixture.pkg("show").outputDir, fileName), downloadedBytes: 10, progressPercent: 100 } : {}), ...extra
    });
    item.statusInfo = resolveItemStatus(item);
  }
  return fixture;
}

function sync(fixture: ManagerFixture): void {
  fixture.internal.syncArchiveSetLabels(fixture.pkg("show"));
}

function texts(fixture: ManagerFixture): Record<string, string> {
  return Object.fromEntries(Object.values(fixture.session.items).map((item) => [item.id, item.fullStatus]));
}

const KING = "Example.Show.S04";
const kingPart = (episode: string, part: number): string => `${KING}${episode}.German.DL.1080p.WEB.h264-WvF.part${part}.rar`;

describe("the text of loaded archive parts", () => {
  it("follows the parts of the own episode while other episodes extract", () => {
    const fixture = createPackage([
      [kingPart("E02", 1), "completed", "Entpacken 40%"], [kingPart("E02", 2), "completed", "Entpacken 40%"],
      [kingPart("E04", 1), "completed", "Entpacken 7%"], [kingPart("E04", 2), "completed", "Entpacken 7%"],
      [kingPart("E07", 1), "downloading", "Download läuft", { totalBytes: 1_000_000_000 }],
      [kingPart("E07", 2), "completed", "Fertig (735 MB)", { downloadedBytes: 735_000_000, totalBytes: 735_000_000 }]
    ]);
    fixture.internal.packagePostProcessTasks.set("show", new Promise(() => undefined));

    sync(fixture);
    expect(fixture.item(kingPart("E07", 2)).fullStatus).toBe("Warte auf Parts (1/2)");

    fixture.item(kingPart("E07", 1)).status = "completed";
    fixture.internal.noteItemDownloadCompleted(fixture.item(kingPart("E07", 1)), fixture.pkg("show"));
    expect(fixture.item(kingPart("E07", 1)).fullStatus).toBe("Entpacken wartet");
    expect(fixture.item(kingPart("E07", 2)).fullStatus).toBe("Entpacken wartet");
    expect(fixture.item(kingPart("E02", 1)).fullStatus).toBe("Entpacken 40%");
    fixture.internal.packagePostProcessTasks.clear();
  });

  it("leaves videos, info files and texts of other steps alone", () => {
    const rows: Row[] = [
      ["Film.mkv", "completed", "Fertig (1 GB)"], ["Other.nfo", "completed", "Fertig (1 KB)"], ["A.sfv", "completed", "Fertig (1 KB)"],
      ["B.part1.rar", "completed", "Entpackt - Done (3s)"], ["C.part1.rar", "completed", "Entpack-Fehler: Checksum/CRC-Fehler im Archiv"],
      ["D.part1.rar", "completed", "Warten auf Speicherplatz zum Entpacken"], ["E.part1.rar", "completed", "Passwort prüfen (1/6)"],
      ["A.part2.rar", "queued"], ["B.part2.rar", "queued"], ["C.part2.rar", "queued"], ["D.part2.rar", "queued"], ["E.part2.rar", "queued"]
    ];
    const fixture = createPackage(rows);
    const before = Object.fromEntries(rows.map(([name]) => [name, fixture.item(name).statusInfo]));
    const textBefore = texts(fixture);

    sync(fixture);

    expect(texts(fixture)).toEqual(textBefore);
    for (const [name] of rows) expect(fixture.item(name).statusInfo).toBe(before[name]);
  });

  it("repairs files of older versions that waited although they are no archives", () => {
    const fixture = createPackage([["Film.mkv", "completed", "Entpacken - Warten auf Parts"], ["Film.nfo", "completed", "Entpacken - Ausstehend"], ["A.part1.rar", "queued"]]);
    sync(fixture);
    expect(fixture.item("Film.mkv").statusInfo).toEqual({ phase: "finished", bytes: 10 });
    expect(fixture.item("Film.nfo").statusInfo).toEqual({ phase: "finished", bytes: 10 });
  });

  it("names a missing part after a failure and takes it back when the part is loaded again", () => {
    const fixture = createPackage([["A.part1.rar", "completed", "Warte auf Parts (1/3)"], ["A.part2.rar", "failed", "Fehler"], ["A.part3.rar", "queued"], ["B.part1.rar", "completed"], ["B.part2.rar", "completed"]]);
    sync(fixture);
    expect(fixture.item("A.part1.rar").statusInfo).toEqual({ phase: "extract_part_missing" });
    expect(fixture.item("B.part1.rar").statusInfo).toEqual({ phase: "extract_queued" });

    fixture.item("A.part2.rar").status = "queued";
    sync(fixture);
    expect(fixture.item("A.part1.rar").statusInfo).toEqual({ phase: "extract_parts", current: 1, total: 3 });
  });

  it("stays silent when nothing is extracted automatically", () => {
    const fixture = createPackage([["A.part1.rar", "completed"], ["A.part2.rar", "queued"], ["B.part1.rar", "completed", "Warte auf Parts (1/2)"], ["B.part2.rar", "queued"]], { autoExtract: false });
    sync(fixture);
    expect(texts(fixture)).toMatchObject({ "A.part1.rar": "Fertig (4 B)", "B.part1.rar": "Fertig (10 B)" });
  });

  it("never waits for parts when every link is loaded", () => {
    const names = ["A.part1.rar", "A.part3.rar", "B.rar", "B.r00", "C.zip", "C.z02", "D.7z.002", "a9f8e7d6c5b4a3210987654321fedcba", "x.nfo"];
    for (let mask = 1; mask < 2 ** names.length; mask += 7) {
      const fixture = createPackage(names.filter((_name, index) => mask & (1 << index)).map((name) => [name, "completed", "Warte auf Parts (1/2)"]));
      sync(fixture);
      expect(Object.values(fixture.session.items).map((item) => item.statusInfo?.phase)).not.toContain("extract_parts");
    }
  });

  it("reaches the window with the next change although the change time stays the same", () => {
    const fixture = createPackage([["A.part1.rar", "completed", "Fertig (4 B)", { updatedAt: 1234 }], ["A.part2.rar", "queued"]]);
    fixture.manager.getSnapshotForEmit(true);

    sync(fixture);
    const delta = fixture.manager.getSnapshotForEmit(false);

    expect(delta.payloadKind).toBe("delta");
    expect(delta.session.items["A.part1.rar"]).toMatchObject({ updatedAt: 1234, fullStatus: "Warte auf Parts (1/2)", statusInfo: { phase: "extract_parts", current: 1, total: 2 } });
    sync(fixture);
    expect(fixture.manager.getSnapshotForEmit(false).session.items).toEqual({});
  });

  it("is computed without file access and quickly for hundreds of links", () => {
    const rows: Row[] = [];
    for (let episode = 1; episode <= 80; episode += 1) {
      for (let part = 1; part <= 10; part += 1) rows.push([kingPart(`E${String(episode).padStart(2, "0")}`, part), part === 10 ? "queued" : "completed"]);
    }
    const fixture = createPackage(rows);
    const accesses = [vi.spyOn(fs, "statSync"), vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "readdirSync"), vi.spyOn(fs, "openSync"), vi.spyOn(fs.promises, "stat"), vi.spyOn(fs.promises, "readdir")];
    sync(fixture);
    const startedAt = performance.now();
    for (let round = 0; round < 10; round += 1) sync(fixture);
    expect((performance.now() - startedAt) / 10).toBeLessThan(40);
    for (const access of accesses) expect(access).not.toHaveBeenCalled();
    expect(fixture.item(kingPart("E01", 1)).fullStatus).toBe("Warte auf Parts (9/10)");
  });
});

describe("the text right after a download ends", () => {
  it.each<[string, ItemStatusInfo]>([
    ["A.part1.rar", { phase: "extract_parts", current: 1, total: 2 }],
    ["B.rar", { phase: "extract_queued" }],
    ["Film.mkv", { phase: "finished", bytes: 20_480 }],
    ["Film.nfo", { phase: "finished", bytes: 20_480 }]
  ])("of %s matches its archive", async (fileName, expected) => {
    const fixture = createPackage([[fileName, "queued"], ["A.part2.rar", "queued"], ["C.rar", "queued"]]);
    const targetPath = fixture.file(`downloads/show/${fileName}`, Buffer.alloc(20_480, 1));
    Object.assign(fixture.item(fileName), { targetPath, downloadedBytes: 20_480, totalBytes: 20_480, progressPercent: 100 });

    expect(await fixture.internal.tryFinalizeItemFromDiskAsync(fixture.pkg("show"), fixture.item(fileName), "Test", "")).toBe(true);

    expect(fixture.item(fileName).statusInfo).toEqual(expected);
  });
});
