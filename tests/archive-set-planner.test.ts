import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { isUnresolvedArchiveName, planArchiveSets, type ArchivePlanItem, type ArchiveSetPlan } from "../src/main/archive-set-planner";
import { canonicalizeArchiveStem } from "../src/main/archive-volume-names";
import { canonicalArchiveStem, groupArchiveVolumes, resolveOfflineArchiveItemsFromList } from "../src/shared/offline-archive-items";
import type { DownloadItem } from "../src/shared/types";

type Spec = [name: string, status?: ArchivePlanItem["status"], bytes?: number];

function plan(specs: Spec[], options?: Parameters<typeof planArchiveSets>[1]) {
  return planArchiveSets(specs.map(([name, status = "ready", bytes]) => ({ id: name, name, status, bytes })), options);
}

function only(specs: Spec[], options?: Parameters<typeof planArchiveSets>[1]): ArchiveSetPlan {
  const { sets } = plan(specs, options);
  expect(sets).toHaveLength(1);
  return sets[0];
}

const OPAQUE = "a9f8e7d6c5b4a3210987654321fedcba";
const SHOW_E07 = "Example.Show.S04E07.German.DL.1080p.WEB.h264-GROUP";

describe("archive sets of a package", () => {
  it("keeps the episodes of the season apart and counts only the parts of each one", () => {
    const { sets, setByItemId } = plan([
      ["Example.Show.S04E02.German.DL.1080p.WEB.h264-GROUP.part1.rar", "ready", 1000],
      ["Example.Show.S04E02.German.DL.1080p.WEB.h264-GROUP.part2.rar", "ready", 700],
      [`${SHOW_E07}.part1.rar`, "open", 1000],
      [`${SHOW_E07}.part2.rar`, "ready", 735]
    ]);

    expect(sets.map((set) => [set.entryName, set.state, set.readyParts, set.totalParts])).toEqual([
      ["Example.Show.S04E02.German.DL.1080p.WEB.h264-GROUP.part1.rar", "ready", 2, 2],
      [`${SHOW_E07}.part1.rar`, "waiting", 1, 2]
    ]);
    expect(setByItemId.get(`${SHOW_E07}.part2.rar`)).toBe(sets[1]);
    expect(sets[0].bytes).toBe(1700);
  });

  it.each<[string, string[], string]>([
    ["numbered RAR", ["Movie.part01.rar", "Movie.part02.rar", "Movie.part10.rar"], "Movie.part01.rar"],
    ["old style RAR", ["Movie.r00", "Movie.rar", "Movie.r01"], "Movie.rar"],
    ["split ZIP", ["Data.zip.002", "Data.zip.001"], "Data.zip.001"],
    ["ZIP with volumes", ["Data.z01", "Data.zip", "Data.z02"], "Data.zip"],
    ["split 7-Zip", ["Data.7z.001", "Data.7z.002"], "Data.7z.001"],
    ["generic split", ["video.mkv.001", "video.mkv.002"], "video.mkv.001"],
    ["single 7-Zip", ["Data.7z"], "Data.7z"],
    ["compressed tar", ["Data.tar.gz"], "Data.tar.gz"]
  ])("joins a %s archive and names its entry file", (_name, names, entry) => {
    const set = only(names.map((name) => [name]));
    expect(set.entryName).toBe(entry);
    expect(set.itemIds).toEqual(names);
  });

  it("ignores files that are no archives", () => {
    expect(plan([["Film.mkv"], ["Film.nfo"], ["proof.jpg"], ["Film.srr"], ["movie.264"], ["Film.S01E01.gz"], [""], [OPAQUE]]).sets).toEqual([]);
  });

  it("joins a title-prefixed continuation, keeps split ZIP and 7-Zip apart and accepts a duplicate suffix", () => {
    expect(only([["S01E01.German.720p-GRP.part1.rar"], ["xyz.S01E01.German.720p-GRP.part2.rar"]])).toMatchObject({ state: "ready", readyParts: 2, totalParts: 2 });
    expect(plan([["A.zip.001"], ["A.7z.001"]]).sets.map((set) => set.itemIds)).toEqual([["A.zip.001"], ["A.7z.001"]]);
    expect(only([["A.part1 (1).rar"], ["A.part2.rar"]])).toMatchObject({ state: "ready", readyParts: 2, totalParts: 2, entryName: "A.part1 (1).rar" });
  });

  it.each([[".", "_", "-"], ["_", "-", "."], ["-", ".", "_"]])("joins the parts 1 to 3 written with %s, %s and %s", (first, second, third) => {
    const set = only([
      [`Show${first}S01E01${first}GRP.part1.rar`],
      [`Show${second}S01E01${second}GRP.part2.rar`],
      [`Show${third}S01E01${third}GRP.part3.rar`]
    ]);
    expect(set).toMatchObject({ state: "ready", readyParts: 3, totalParts: 3 });
  });

  it("keeps two complete releases apart although only their separators differ", () => {
    const { sets } = plan([["A.B.part1.rar"], ["A.B.part2.rar"], ["A_B.part1.rar"], ["A_B.part2.rar"]]);
    expect(sets.map((set) => [set.entryName, set.state, set.itemIds.length])).toEqual([["A.B.part1.rar", "ready", 2], ["A_B.part1.rar", "ready", 2]]);
    expect(new Set(sets.map((set) => set.key)).size).toBe(2);
  });

  it("keeps an archive with a gap as one incomplete set", () => {
    expect(only([["A.B.part1.rar"], ["A_B.part3.rar"]])).toMatchObject({ state: "missing", readyParts: 2, totalParts: 3 });
    expect(only([["A.part1.rar"], ["A.part3.rar", "open"]])).toMatchObject({ state: "missing" });
    expect(plan([["A.part1.rar"], ["A.part3.rar"], [OPAQUE, "open"]]).sets[0]).toMatchObject({ state: "unknown", reason: "unresolved_names" });
    expect(only([["A.part2.rar"]])).toMatchObject({ state: "missing", entryName: "", readyParts: 1, totalParts: 2 });
    expect(only([["A.r00"], ["A.r01"]])).toMatchObject({ state: "missing", entryName: "" });
  });

  it("waits for open parts and gives up when a part failed for good", () => {
    expect(only([["A.part1.rar"], ["A.part2.rar", "open"], ["A.part3.rar", "open"]])).toMatchObject({ state: "waiting", readyParts: 1, totalParts: 3 });
    expect(only([["A.part1.rar"], ["A.part2.rar", "gone"], ["A.part3.rar", "open"]])).toMatchObject({ state: "missing", reason: "gone_part" });
    expect(only([["Data.zip"], ["Data.z01", "open"]])).toMatchObject({ state: "waiting", readyParts: 1, totalParts: 2 });
    expect(only([["Data.rar"], ["Data.r00", "open"]])).toMatchObject({ state: "waiting" });
  });

  it("does not wait for a second copy of a loaded part", () => {
    expect(only([["A.part1.rar"], ["A.part2.rar"], ["A.part2 (1).rar", "open"]])).toMatchObject({ state: "ready", readyParts: 2, totalParts: 2 });
  });

  it("never waits for checksum, info or recovery files", () => {
    const set = plan([["A.part1.rar"], ["A.part2.rar"], ["A.sfv", "open"], ["A.nfo", "gone"], ["A.part3.rev", "open"], ["proof.jpg", "open"], ["A.srr", "open"]]).sets[0];
    expect(set).toMatchObject({ state: "ready", readyParts: 2, totalParts: 2, companionIds: ["A.sfv", "A.nfo", "A.srr"], recoveryIds: ["A.part3.rev"] });
  });
});

describe("links without a known name", () => {
  it("block numbered archives only while they can still bring a part", () => {
    expect(plan([["A.part1.rar"], ["A.part2.rar"], [OPAQUE, "open"]]).sets[0]).toMatchObject({ state: "unknown", totalKnown: false });
    expect(plan([["A.part1.rar"], ["A.part2.rar"], [OPAQUE, "gone"]]).sets[0]).toMatchObject({ state: "ready", totalKnown: true });
    expect(plan([["A.001"], ["A.002"], [OPAQUE, "open"]]).sets[0].state).toBe("unknown");
    expect(plan([["Data.7z"], [OPAQUE, "open"]]).sets[0].state).toBe("ready");
  });

  it("do not block an archive whose smaller last part proves that it is complete", () => {
    expect(plan([["A.part1.rar", "ready", 1000], ["A.part2.rar", "ready", 1000], ["A.part3.rar", "ready", 400], [OPAQUE, "open"]]).sets[0].state).toBe("ready");
    expect(plan([["A.rar", "ready", 1000], ["A.r00", "ready", 1000], ["A.r01", "ready", 400], [OPAQUE, "open"]]).sets[0].state).toBe("ready");
    expect(plan([["A.part1.rar", "ready", 1000], ["A.part2.rar", "ready", 1000], [OPAQUE, "open"]]).sets[0].state).toBe("unknown");
    expect(plan([["A.part1.rar", "ready", 900], ["A.part2.rar", "ready", 1000], ["A.part3.rar", "ready", 400], [OPAQUE, "open"]]).sets[0].state).toBe("unknown");
    expect(plan([["A.part1.rar", "ready", 400], [OPAQUE, "open"]]).sets[0].state).toBe("unknown");
  });

  it.each(["Data.rar", "Data.zip"])("make a lone %s depend on its header", (name) => {
    const specs: Spec[] = [[name], [OPAQUE, "open"]];
    expect(plan(specs).sets[0]).toMatchObject({ state: "unknown", reason: "header_unchecked" });
    expect(plan(specs, { multiVolumeArchives: new Map([[name.toLowerCase(), true]]) }).sets[0]).toMatchObject({ state: "unknown", reason: "unresolved_names" });
    expect(plan(specs, { multiVolumeArchives: new Map([[name.toLowerCase(), false]]) }).sets[0]).toMatchObject({ state: "ready" });
    expect(only([[name]])).toMatchObject({ state: "ready" });
  });

  it("include open parts that no archive owns yet", () => {
    expect(plan([["Show.S01E01.part1.rar"], ["show-ger-101.part2.rar", "open"]]).sets[0]).toMatchObject({ state: "unknown", totalKnown: false });
    expect(plan([["Show.S01E01.part1.rar"], ["Other.S01E02.part1.rar", "open"], ["Other.S01E02.part2.rar", "open"]]).sets[0].state).toBe("ready");
    expect(plan([["A.part1.rar", "ready", 1000], ["A.part2.rar", "ready", 400], ["x.part3.rar", "open"]]).sets[0].state).toBe("ready");
    expect(plan([["A.part1.rar"], ["A.part2.rar"], ["x.part3.rar", "ready"]]).sets[0].state).toBe("ready");
  });

  it("explain a gap while a loaded file still waits for its real name", () => {
    expect(plan([["A.part1.rar"], ["A.part3.rar"], [OPAQUE, "ready"], ["B.part1.rar", "open"]]).sets[0].state).toBe("unknown");
    expect(plan([["A.part1.rar"], ["A.part3.rar"], [OPAQUE, "ready"]]).sets[0].state).toBe("missing");
  });

  it.each<[string, boolean]>([
    ["", true], [OPAQUE, true], ["download.bin", true], ["rgfile_9876543210abcdef", true], ["Show.S01E01.German.1080p", true],
    ["Show.S01E01.x264-GRP", true], ["Name.html", true], ["Some.Movie.2023", true],
    ["proof.jpg", false], ["Show.srr", false], ["Show.sfv", false], ["Show.m2ts", false], ["Show.par2", false], ["Show.ass", false],
    ["Show.part1.rar", false], ["Show.part1 (1).rar", false], ["Show.z01", false], ["Show.7z.002", false], ["Show.tar.gz", false]
  ])("knows whether %j is a real file name", (name, unresolved) => {
    expect(isUnresolvedArchiveName(name)).toBe(unresolved);
  });
});

describe("archive sets of finished packages", () => {
  it("never wait for a part when nothing is left to load", () => {
    const names = ["A.part1.rar", "A.part2.rar", "A.part4.rar", "B.rar", "B.r00", "B.r02", "C.zip", "C.z02", "D.7z.002", "E.zip.001", "F.001", "G.part1.rar", OPAQUE, "x.nfo"];
    for (let mask = 1; mask < 2 ** names.length; mask += 1) {
      const { sets } = plan(names.filter((_name, index) => mask & (1 << index)).map((name) => [name]));
      expect(sets.every((set) => set.state === "ready" || set.state === "missing")).toBe(true);
    }
  });

  it("are planned quickly for packages with hundreds of links", () => {
    const specs: Spec[] = [];
    for (let episode = 1; episode <= 120; episode += 1) {
      for (let part = 1; part <= 8; part += 1) {
        specs.push([`${part % 2 ? "" : "grp."}s01e${String(episode).padStart(2, "0")}.german.1080p.web.h264-grp.part${part}.rar`, part === 8 && episode % 2 ? "open" : "ready", 1000]);
      }
    }
    plan(specs);
    const startedAt = performance.now();
    for (let round = 0; round < 5; round += 1) plan(specs);
    expect((performance.now() - startedAt) / 5).toBeLessThan(60);
    expect(plan(specs).sets).toHaveLength(120);
  });
});

describe("archive names shared with the window", () => {
  it("use the same spelling rules as the extractor", () => {
    for (const stem of ["Example.-.Series_Title - S11E19", "..A__B--C", "Ä b\u0308.c", ""]) {
      expect(canonicalArchiveStem(stem)).toBe(canonicalizeArchiveStem(stem));
    }
  });

  it("find the drifted parts of an offline archive and nothing else", () => {
    const items = ["A.B.part1.rar", "A_B.part3.rar", "A.C.part2.rar", "A.B.rar", "A.B.nfo"].map((fileName) => ({ id: fileName, fileName })) as DownloadItem[];
    expect(resolveOfflineArchiveItemsFromList("A_B.part3.rar", items).map((item) => item.id)).toEqual(["A.B.part1.rar", "A_B.part3.rar"]);
    expect(resolveOfflineArchiveItemsFromList("A.B.rar", items).map((item) => item.id)).toEqual(["A.B.rar"]);
    expect(resolveOfflineArchiveItemsFromList("A.B.nfo", items).map((item) => item.id)).toEqual(["A.B.nfo"]);
  });

  it("find the volumes of a ZIP from each of its links", () => {
    const items = ["Data.zip", "Data.z01", "Data.z02", "Other.zip"].map((fileName) => ({ id: fileName, fileName })) as DownloadItem[];
    expect(resolveOfflineArchiveItemsFromList("Data.z02", items)).toHaveLength(3);
    expect(resolveOfflineArchiveItemsFromList("Data.zip", items)).toHaveLength(3);
  });

  it("group values in their given order", () => {
    const groups = groupArchiveVolumes(["B.part2.rar", "A.rar", "B.part1.rar"], (name) => name);
    expect(groups.map((group) => group.members.map((member) => member.value))).toEqual([["B.part2.rar", "B.part1.rar"], ["A.rar"]]);
  });
});
