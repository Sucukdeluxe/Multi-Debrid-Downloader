import { describe, expect, it } from "vitest";
import {
  ArchiveProgress,
  createProgressParser,
  mapBatchPercent,
  NestedProgressGroup,
  type ArchiveProgressState,
  type NestedProgressReport
} from "../src/main/extraction-progress";
import { ExtractionStatusTracker } from "../src/main/extraction-status-tracker";

function parseAll(chunks: string[]): Array<number | null> {
  const parse = createProgressParser();
  return chunks.map(chunk => parse(chunk));
}

function recordedProgress(): { progress: ArchiveProgress; states: ArchiveProgressState[] } {
  const states: ArchiveProgressState[] = [];
  return { progress: new ArchiveProgress(state => states.push(state)), states };
}

describe("percent parser of the extraction tools", () => {
  it("reads the percent that Rar writes over its own output", () => {
    expect(parseAll([
      "\r\nUNRAR 7.23 x64 freeware\r\n\r\nEntpacken von film.part1.rar\r\n",
      "\r\nEntpacke    out\\a.mkv                    ",
      "\b\b\b\b  1%", "\b\b\b\b 42%", "\b\b\b\b100%", "\b\b\b\b\b  OK "
    ])).toEqual([null, null, 1, 42, 100, 100]);
  });

  it("ignores percent signs in file names, folder names and comments", () => {
    expect(parseAll([
      "\r\nEntpacke    out\\100% Wolf 2013.mkv        ",
      "\r\nErstelle    out\\75%                                               OK",
      "\r\nEntpacke    50% off.nfo        ",
      "\r\nArchivkommentar:\r\n100% complete\r\n 75% faster\r\n100%\r\n",
      "\b\b\b\b  3%"
    ])).toEqual([null, null, null, null, 3]);
  });

  it("ignores a percent inside a file name when the output is split at that point", () => {
    expect(parseAll(["\r\nEntpacke    out\\", "100% Wolf.mkv", "\b\b\b\b", "  7%"])).toEqual([null, null, null, 7]);
  });

  it("joins a percent that arrives in several pieces", () => {
    expect(parseAll(["\b\b\b\b 9", "7", "%", "\b\b\b\b1", "00%"])).toEqual([null, null, 97, 97, 100]);
  });

  it("reads the progress line of 7-Zip and not the file name behind it", () => {
    expect(parseAll([
      "  0M Scan", "\r         \r", "  0%", "\r    \r", "  1% - 100% Wolf.nfo",
      "\r                    \r 50% 3 - a 90%.mkv", "\r                    \r100% 4 - b.mkv"
    ])).toEqual([null, null, 0, 0, 1, 50, 100]);
  });

  it("accepts a percent at the start of the output and at the end of a padded line", () => {
    expect(parseAll(["98%"])).toEqual([98]);
    expect(parseAll(["10%", "20%", "30%"])).toEqual([10, 20, 30]);
    expect(parseAll(["99% Checksum error"])).toEqual([99]);
    expect(parseAll(["Extracting episode.mkv   67%\r\n"])).toEqual([67]);
    expect(parseAll(["Extracting episode 67%\r\n"])).toEqual([null]);
  });

  it("rejects numbers outside of 0 to 100 and recovers after a very long line", () => {
    expect(parseAll(["\b\b\b\b250%"])).toEqual([null]);
    expect(parseAll(["x".repeat(200_000), "55% x", "\b\b\b\b 12%"])).toEqual([null, null, 12]);
  });
});

describe("progress state of one archive", () => {
  it("knows no percent until the tool reports one and then switches to extracting", () => {
    const { progress, states } = recordedProgress();
    progress.enter("opening");
    progress.startAttempt(1, 3);
    progress.report(0);
    progress.report(4);
    progress.report(4);
    progress.report(3);
    progress.report(9);
    expect(states).toEqual([
      { activity: "opening", percent: 0, percentKnown: false },
      { activity: "password", percent: 0, percentKnown: false, passwordAttempt: 1, passwordTotal: 3 },
      { activity: "extracting", percent: 4, percentKnown: true },
      { activity: "extracting", percent: 9, percentKnown: true }
    ]);
  });

  it("starts at zero for every attempt and keeps the reason of a single repeated attempt", () => {
    const { progress, states } = recordedProgress();
    progress.enter("opening");
    progress.startAttempt(1, 2);
    progress.report(99);
    progress.startAttempt(2, 2);
    progress.report(5);
    progress.enter("retrying");
    progress.startAttempt(1, 1);
    progress.report(6);
    progress.startAttempt(1, 1);
    expect(states.map(state => [state.activity, state.percent, state.percentKnown])).toEqual([
      ["opening", 0, false], ["password", 0, false], ["extracting", 99, true], ["password", 0, false],
      ["extracting", 5, true], ["retrying", 0, false], ["extracting", 6, true], ["opening", 0, false]
    ]);
  });

  it("keeps the percent through the end phases and never sends the same state twice", () => {
    const { progress, states } = recordedProgress();
    progress.enter("extracting");
    progress.report(60);
    progress.enter("verify_output");
    progress.complete();
    for (const activity of ["publish_wait", "publishing", "publishing", "cleaning", "scanning"] as const) progress.enter(activity);
    expect(states.map(state => [state.activity, state.percent])).toEqual([
      ["extracting", 0], ["extracting", 60], ["verify_output", 60],
      ["publish_wait", 100], ["publishing", 100], ["cleaning", 100], ["scanning", 100]
    ]);
  });

  it("continues with the finished part of an archive that is unpacked in batches", () => {
    const { progress, states } = recordedProgress();
    progress.setBase(33);
    progress.enter("opening");
    progress.startAttempt(1, 2);
    progress.report(33);
    progress.report(50);
    progress.startAttempt(2, 2);
    expect(states.map(state => [state.activity, state.percent, state.percentKnown])).toEqual([
      ["opening", 33, true], ["password", 33, true], ["extracting", 33, true], ["extracting", 50, true], ["password", 33, true]
    ]);
  });

  it("shows a repeated archive as running again after it was finished with an error", () => {
    const tracker = new ExtractionStatusTracker(3);
    const update = (extra: object) => tracker.update("a.rar", { current: 0, total: 3, percent: 0, archiveName: "a.rar", phase: "extracting", ...extra }, 1000);
    update({ archivePercent: 40, activity: "extracting" });
    update({ archivePercent: 40, archiveDone: true, archiveSuccess: false });
    const repeated = update({ archivePercent: 5, activity: "extracting" });
    expect(repeated.itemStatus).toMatchObject({ phase: "extracting", percent: 5 });
    expect(repeated.packageActivity).toMatchObject({ phase: "extracting", completed: 0, active: 1 });
  });
});

describe("percent of a batch inside the whole archive", () => {
  const gigabyte = 1024 ** 3;

  it("keeps the position that Rar reports for the whole archive within the batch", () => {
    const batch = { completedBytes: gigabyte, batchBytes: gigabyte, totalBytes: 3 * gigabyte, completedGroups: 1, batchGroups: 1, totalGroups: 3 };
    expect([0, 34, 50, 66, 100].map(percent => mapBatchPercent(percent, batch))).toEqual([33, 34, 50, 66, 66]);
    expect(mapBatchPercent(0, { ...batch, completedBytes: 0, completedGroups: 0 })).toBe(0);
    expect(mapBatchPercent(100, { ...batch, completedBytes: 2 * gigabyte, completedGroups: 2 })).toBe(100);
  });

  it("falls back to the number of groups when the sizes are unknown", () => {
    const batch = { completedBytes: 0, batchBytes: 0, totalBytes: 0, completedGroups: 1, batchGroups: 2, totalGroups: 4 };
    expect([0, 50, 100].map(percent => mapBatchPercent(percent, batch))).toEqual([25, 50, 75]);
  });
});

describe("progress of nested archives", () => {
  function group(total: number, parentArchiveName?: string): { nested: NestedProgressGroup; reports: NestedProgressReport[] } {
    const reports: NestedProgressReport[] = [];
    return { nested: new NestedProgressGroup(total, parentArchiveName, report => reports.push(report)), reports };
  }

  it("never invents a percent for a single nested archive without one", () => {
    const { nested, reports } = group(1, "outer.rar");
    const inner = nested.begin("inner.rar", "C:\\out\\inner.rar", true);
    inner.progress.enter("opening");
    inner.progress.startAttempt(1, 3);
    inner.progress.enter("extracting");
    expect(reports.map(report => [report.activity, report.percent, report.percentKnown, report.itemPercent])).toEqual([
      ["opening", 0, false, undefined], ["password", 0, false, undefined], ["extracting", 0, false, undefined]
    ]);
    expect(reports[1]).toMatchObject({ passwordAttempt: 1, passwordTotal: 3, current: 1, total: 1 });
  });

  it("counts finished and failed archives and weights the running one", () => {
    const { nested, reports } = group(4, "outer.rar");
    const first = nested.begin("a.rar", "C:\\out\\a.rar", true);
    first.progress.enter("opening");
    first.progress.complete();
    nested.end(first);
    const second = nested.begin("b.rar", "C:\\out\\b.rar", true);
    second.progress.enter("opening");
    second.progress.report(50);
    expect(reports.at(-2)).toMatchObject({ activity: "opening", percent: 25, percentKnown: true, current: 2, total: 4 });
    expect(reports.at(-2)).not.toHaveProperty("itemPercent");
    expect(reports.at(-1)).toMatchObject({ activity: "extracting", percent: 37, percentKnown: true, itemPercent: 50, current: 2, total: 4 });
  });

  it("shows one leading archive below a parent instead of switching between parallel ones", () => {
    const { nested, reports } = group(2, "outer.rar");
    const first = nested.begin("a.rar", "C:\\out\\a.rar", true);
    const second = nested.begin("b.rar", "C:\\out\\b.rar", true);
    first.progress.enter("opening");
    second.progress.enter("opening");
    first.progress.report(10);
    second.progress.report(20);
    first.progress.report(30);
    second.progress.enter("publishing");
    expect(reports.map(report => report.name)).toEqual(["a.rar", "a.rar", "a.rar", "a.rar"]);
    expect(reports.map(report => report.percent)).toEqual([0, 5, 15, 25]);
  });

  it("reports parallel archives separately when no parent is known", () => {
    const { nested, reports } = group(2);
    const first = nested.begin("a.rar", "C:\\out\\a.rar", true);
    const second = nested.begin("b.rar", "C:\\out\\b.rar", true);
    first.progress.enter("opening");
    second.progress.enter("opening");
    second.progress.report(20);
    first.progress.report(10);
    expect(reports.map(report => [report.name, report.itemPercent])).toEqual([["a.rar", undefined], ["b.rar", undefined], ["b.rar", 20], ["a.rar", 10]]);
  });

  it("prefers a deeper archive that is being unpacked over its waiting container", () => {
    const { nested, reports } = group(1, "outer.rar");
    const container = nested.begin("container.zip", "C:\\out\\container.zip", true);
    container.progress.enter("extracting");
    container.progress.complete();
    container.progress.enter("scanning");
    const child = nested.begin("child.rar", "C:\\out\\child.rar", false);
    child.progress.enter("opening");
    child.progress.report(12);
    expect(reports.at(-1)).toMatchObject({ name: "child.rar", activity: "extracting", percent: 99, itemPercent: 12, current: 1, total: 1 });
    nested.end(child);
    nested.end(container);
    expect(nested.completed).toBe(1);
  });

  it.each(["outer.rar", undefined])("ignores output that a stopped tool still delivers after its archive ended (parent %s)", parentArchiveName => {
    const { nested, reports } = group(2, parentArchiveName);
    const inner = nested.begin("inner.rar", "C:\\out\\inner.rar", true);
    inner.progress.report(20);
    nested.end(inner);
    inner.progress.report(40);
    inner.progress.enter("extracting");
    expect(reports.map(report => report.itemPercent)).toEqual([20]);
  });
});
