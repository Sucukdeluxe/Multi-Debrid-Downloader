import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerFixture, disposeFixtures, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";

const OPAQUE = "a9f8e7d6c5b4a3210987654321fedcba";
const MULTI_VOLUME_RAR = Buffer.from("526172211a070000007301000d00", "hex");
const SINGLE_RAR = Buffer.from("526172211a070000007300000d00", "hex");

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

type Row = [fileName: string, status?: ItemSpec["status"], extra?: Partial<ItemSpec> & { content?: Buffer | string }];

function createPackage(rows: Row[], settings = {}): ManagerFixture {
  const files: Record<string, Buffer | string> = {};
  const items = rows.map(([fileName, status = "completed", { content, ...extra } = {}]) => {
    if (status === "completed") files[`downloads/show/${fileName}`] = content ?? "Rar!";
    return { id: fileName, fileName, status, fullStatus: status === "completed" ? "Entpacken wartet" : "Wartet", ...(status === "failed" ? { onlineStatus: "offline" as const } : {}), ...extra };
  });
  const fixture = createManagerFixture({ files, packages: [{ id: "show", status: "downloading", items }] });
  Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true, ...settings });
  return fixture;
}

async function readyNames(fixture: ManagerFixture): Promise<string[]> {
  const ready: Set<string> = await fixture.internal.findReadyArchiveSets(fixture.pkg("show"));
  return [...ready].map((entry) => path.basename(entry)).sort();
}

describe("complete archives of a package that is still loading", () => {
  it.each<[string, Row]>([
    ["proof.jpg", ["proof.jpg", "queued"]],
    ["Show.srr", ["Show.srr", "queued"]],
    ["a checksum file", ["A.sfv", "queued"]],
    ["a skipped link without a name", [OPAQUE, "cancelled", { fullStatus: "Übersprungen" }]],
    ["a failed link without a name", [OPAQUE, "failed", { fullStatus: "Fehler" }]]
  ])("are ready although the package still holds %s", async (_name, row) => {
    expect(await readyNames(createPackage([["A.part1.rar"], ["A.part2.rar"], row]))).toEqual(["a.part1.rar"]);
  });

  it.each<[string, ItemSpec["status"], string]>([
    [OPAQUE, "queued", "Wartet"], [OPAQUE, "downloading", "Download läuft"], [OPAQUE, "cancelled", "Gestoppt"], ["download.bin", "reconnect_wait", "Wartet"]
  ])("wait while the link %s is %s with the text '%s'", async (fileName, status, fullStatus) => {
    expect(await readyNames(createPackage([["A.part1.rar"], ["A.part2.rar"], [fileName, status, { fullStatus }]]))).toEqual([]);
  });

  it("wait for a drifted part although a checksum file lies next to them", async () => {
    const fixture = createPackage([["A.B.part1.rar"], ["A.B.part2.rar"], ["A_B.part4.rar", "downloading"]]);
    expect(await readyNames(fixture)).toEqual([]);

    fixture.file("downloads/show/A.B.sfv");
    expect(await readyNames(fixture)).toEqual([]);

    fixture.item("A_B.part4.rar").fileName = "A_B.part3.rar";
    expect(await readyNames(fixture)).toEqual([]);
    Object.assign(fixture.item("A_B.part4.rar"), { status: "completed", targetPath: fixture.file("downloads/show/A_B.part3.rar", "Rar!"), downloadedBytes: 4, totalBytes: 4 });
    expect(await readyNames(fixture)).toEqual(["a.b.part1.rar"]);
  });

  it("wait for the volumes of a split ZIP", async () => {
    const fixture = createPackage([["Data.zip"], ["Data.z01", "queued"]]);
    expect(await readyNames(fixture)).toEqual([]);

    Object.assign(fixture.item("Data.z01"), { status: "completed", targetPath: fixture.file("downloads/show/Data.z01") });
    expect(await readyNames(fixture)).toEqual(["data.zip"]);
  });

  it("start a lone .rar only when its header rules out further volumes", async () => {
    const open: Row = [OPAQUE, "queued"];
    expect(await readyNames(createPackage([["Data.rar", "completed", { content: MULTI_VOLUME_RAR }], open]))).toEqual([]);
    expect(await readyNames(createPackage([["Data.rar", "completed", { content: SINGLE_RAR }], open]))).toEqual(["data.rar"]);
  });

  it("read the header of a lone .rar only once", async () => {
    const fixture = createPackage([["Data.rar", "completed", { content: SINGLE_RAR }], [OPAQUE, "queued"]]);
    const open = vi.spyOn(fs.promises, "open");
    await readyNames(fixture);
    await readyNames(fixture);
    expect(open.mock.calls.filter(([target]) => String(target).toLowerCase().endsWith("data.rar"))).toHaveLength(1);
  });

  it("are not started with a part that vanished from the disk", async () => {
    const fixture = createPackage([["A.part1.rar"], ["A.part2.rar"], ["B.part1.rar", "queued"]]);
    fs.rmSync(path.join(fixture.outputDir, "show", "A.part2.rar"));
    expect(await readyNames(fixture)).toEqual([]);
  });

  it("use a part that the user put into the folder", async () => {
    const fixture = createPackage([["A.part1.rar"], ["A.part2.rar", "failed", { fullStatus: "Fehler", totalBytes: 4 }], ["B.part1.rar", "queued"]]);
    expect(await readyNames(fixture)).toEqual([]);

    fixture.file("downloads/show/A.part2.rar", "Rar!");
    expect(await readyNames(fixture)).toEqual(["a.part1.rar"]);
  });

  it("do not use the empty reserved file of a failed download", async () => {
    const fixture = createPackage([["A.part1.rar"], ["A.part2.rar", "failed", { fullStatus: "Fehler", totalBytes: 20_480 }], ["B.part1.rar", "queued"]]);
    fixture.file("downloads/show/A.part2.rar", Buffer.alloc(20_480));
    expect(await readyNames(fixture)).toEqual([]);
  });

  it("do not use files of another package in the same folder", async () => {
    const fixture = createManagerFixture({
      files: { "downloads/shared/A.part1.rar": "Rar!", "downloads/shared/A.part2.rar": "Rar!" },
      packages: ["one", "two"].map((id, index) => ({
        id,
        outputDir: "",
        items: [{ id, fileName: `A.part${index + 1}.rar`, status: index === 0 ? "completed" as const : "downloading" as const, targetPath: "" }]
      }))
    });
    const shared = path.join(fixture.outputDir, "shared");
    fixture.pkg("one").outputDir = shared;
    fixture.pkg("two").outputDir = shared;
    fixture.item("one").targetPath = path.join(shared, "A.part1.rar");
    fixture.item("two").targetPath = path.join(shared, "A.part2.rar");
    Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true });

    const ready: Set<string> = await fixture.internal.findReadyArchiveSets(fixture.pkg("one"));
    expect([...ready].map((entry) => path.basename(entry))).toEqual(["a.part1.rar"]);
    expect(fixture.internal.planPackageArchives(fixture.pkg("one")).sets[0].totalParts).toBe(1);
  });
});

describe("the last extraction of a finished package", () => {
  async function fullSet(fixture: ManagerFixture): Promise<string[]> {
    const completed = Object.values(fixture.session.items).filter((item) => item.status === "completed");
    const found: Set<string> = await fixture.internal.findFullExtractArchiveSet(fixture.pkg("show"), completed);
    return [...found].map((entry) => path.basename(entry)).sort();
  }

  it("leaves out an archive with a skipped volume", async () => {
    const fixture = createPackage([["A.part1.rar"], ["A.part2.rar"], ["A.part3.rar", "cancelled", { fullStatus: "Übersprungen", totalBytes: 4 }], ["B.rar"]]);
    expect(await fullSet(fixture)).toEqual(["b.rar"]);

    fixture.file("downloads/show/A.part3.rar", "Rar!");
    expect(await fullSet(fixture)).toEqual(["a.part1.rar", "b.rar"]);
  });

  it("still tries an archive whose numbering has a gap only when the missing file lies in the folder", async () => {
    const fixture = createPackage([["A.part1.rar"], ["A.part3.rar"]]);
    expect(await fullSet(fixture)).toEqual([]);

    fixture.file("downloads/show/A.part2.rar", "Rar!");
    expect(await fullSet(fixture)).toEqual(["a.part1.rar"]);
  });
});

describe("the disk space reserved for the next extraction", () => {
  const sized = (bytes: number): Partial<ItemSpec> & { content: Buffer } => ({ downloadedBytes: bytes, totalBytes: bytes, content: Buffer.concat([Buffer.from("526172211a0700", "hex"), Buffer.alloc(bytes - 7, 1)]) });

  it.each<[string, Row[], string[]]>([
    ["generic split with an unnamed link", [["A.001", "completed", sized(12_000)], ["A.002", "completed", sized(12_000)], [OPAQUE, "queued"]], []],
    ["generic split", [["A.001", "completed", sized(12_000)], ["A.002", "completed", sized(12_000)], ["B.rar", "queued"]], ["a.001"]],
    ["ZIP with an open volume", [["Data.zip", "completed", sized(12_000)], ["Data.z01", "queued"]], []],
    ["complete ZIP", [["Data.zip", "completed", sized(12_000)], ["Data.z01", "completed", sized(12_000)], ["B.rar", "queued"]], ["data.zip"]],
    ["failed sibling", [["A.part1.rar", "completed", sized(12_000)], ["A.part2.rar", "failed", { fullStatus: "Fehler" }]], []],
    ["complete archive next to a failed one", [["A.rar", "completed", sized(24_000)], ["B.part1.rar", "failed", { fullStatus: "Fehler" }]], ["a.rar"]]
  ])("agrees with the archives that can start: %s", async (_name, rows, expected) => {
    const fixture = createPackage(rows);
    const bytes = expected.length > 0 ? 26_400 : 0;

    expect(await readyNames(fixture)).toEqual(expected);
    expect(await fixture.internal.estimatePackageReadyOuterArchiveFloorBytesAsync(fixture.pkg("show"))).toBe(bytes);
    expect(fixture.internal.estimatePackageReadyOuterArchiveFloorBytesSync(fixture.pkg("show"))).toBe(bytes);
  });
});
