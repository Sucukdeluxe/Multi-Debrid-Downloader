import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtractProgressUpdate } from "../src/main/extractor";
import { NestedOutcomes, nestedFailureNames, nestedFailureStatus } from "../src/main/nested-outcomes";
import { setItemStatus } from "../src/main/item-status";
import { itemStatusText, parseItemStatus } from "../src/shared/status-format";
import type { DownloadItem } from "../src/shared/types";

const EXTRACT_DIR = path.resolve("extracted");

function volume(fileName: string): DownloadItem {
  return { id: fileName, packageId: "show", fileName, targetPath: "", status: "completed", fullStatus: "Fertig", statusInfo: { phase: "finished" } } as DownloadItem;
}

function archiveEvent(archiveName: string, extra: Partial<ExtractProgressUpdate> = {}): ExtractProgressUpdate {
  return { current: 0, total: 1, percent: 0, archiveName, archivePercent: 50, phase: "extracting", ...extra } as ExtractProgressUpdate;
}

function nestedEvent(relativePath: string, extra: Partial<ExtractProgressUpdate> = {}): ExtractProgressUpdate {
  return archiveEvent(`nested: ${path.basename(relativePath)}`, { archivePath: path.join(EXTRACT_DIR, relativePath), ...extra });
}

const finished = { archiveDone: true, archiveSuccess: true, archivePercent: 100 };
const resumed = { ...finished, elapsedMs: 0 };

function observe(items: DownloadItem[], leftovers = true) {
  const seen: ExtractProgressUpdate[] = [];
  const outcomes = new NestedOutcomes({
    unfinishedRepairs: () => [],
    items,
    itemsOf: (archiveName) => items.filter((item) => item.fileName === archiveName),
    parentOf: (archivePath) => {
      const [folder, file] = path.relative(EXTRACT_DIR, archivePath ?? "").split(path.sep);
      const matched = file ? items.filter((item) => item.fileName === `${folder}.rar`) : [];
      return matched.length > 0 ? { key: folder, items: matched } : null;
    },
    hasLeftovers: async () => leftovers
  });
  return { seen, outcomes, report: outcomes.listen((progress) => seen.push(progress)) };
}

const doneNames = (seen: ExtractProgressUpdate[]): string[] => seen.filter((entry) => entry.archiveDone).map((entry) => `${entry.archiveName}:${entry.nestedFailedNames?.join("+") ?? "ok"}`);

describe("status of an archive whose nested archive failed", () => {
  it("names the nested archive, survives the text form and is recognised again", () => {
    const status = nestedFailureStatus(["x.rar", "y.rar"], true);
    expect(itemStatusText(status)).toMatch(/^Entpacken - Error.* \[x\.rar, y\.rar\]: Enthaltenes Archiv konnte nicht entpackt werden$/);
    expect(parseItemStatus(itemStatusText(status))).toMatchObject({ phase: "extract_error", reason: "nested_archive", name: "x.rar, y.rar", retryable: true });
    const item = volume("a.rar");
    expect(nestedFailureNames(item)).toBeUndefined();
    setItemStatus(item, status);
    expect(nestedFailureNames(item)).toEqual(["x.rar", "y.rar"]);
  });
});

describe("outcomes of nested archives", () => {
  it("passes a freshly unpacked archive on at once and keeps its nested failure until a later success", () => {
    const items = [volume("a.rar"), volume("b.rar")];
    const { seen, outcomes, report } = observe(items);
    report(archiveEvent("a.rar"));
    report(archiveEvent("a.rar", { ...finished, nestedFailed: 1, nestedFailedNames: ["x.part1.rar"] }));
    report(archiveEvent("b.rar"));
    report(archiveEvent("b.rar", finished));
    expect(doneNames(seen)).toEqual(["a.rar:x.part1.rar", "b.rar:ok"]);
    expect(outcomes.finish()).toEqual([{ archiveName: "a.rar", items: [items[0]], failedNames: [] }]);
  });

  it("does not resolve a nested failure that is still reported at the end", () => {
    const { outcomes, report } = observe([volume("a.rar")]);
    report(archiveEvent("a.rar"));
    report(archiveEvent("a.rar", { ...finished, nestedFailed: 1, nestedFailedNames: ["x.rar"] }));
    expect(outcomes.finish(["x.rar"])).toEqual([]);
  });

  it("holds a resumed archive back until its nested archives are finished", () => {
    const { seen, outcomes, report } = observe([volume("a.rar")]);
    report(archiveEvent("a.rar", resumed));
    expect(doneNames(seen)).toEqual([]);
    expect(seen[0]).toMatchObject({ archiveName: "a.rar", activity: "scanning", archivePercent: 99 });
    report(nestedEvent("a/x.rar"));
    report(archiveEvent("nested:done", { nestedPassDone: true, nestedFailed: 0, nestedFailedNames: [] }));
    expect(doneNames(seen)).toEqual(["a.rar:ok"]);
    outcomes.takeParentVerdicts([]);
    expect(outcomes.finish()).toEqual([]);
  });

  it("reports a resumed archive as failed when its nested archive failed again", () => {
    const items = [volume("a.rar"), volume("b.rar")];
    const { seen, outcomes, report } = observe(items);
    report(archiveEvent("a.rar", resumed));
    report(archiveEvent("b.rar", resumed));
    report(nestedEvent("a/x.rar"));
    outcomes.finish(["x.rar"]);
    expect(doneNames(seen)).toEqual(["a.rar:x.rar", "b.rar:ok"]);
  });

  it("blames every resumed archive when nobody knows where a failed nested archive came from", () => {
    const { seen, outcomes, report } = observe([volume("a.rar"), volume("b.rar")]);
    report(archiveEvent("a.rar", resumed));
    report(archiveEvent("b.rar", resumed));
    outcomes.finish(["unknown.rar"]);
    expect(doneNames(seen)).toEqual(["a.rar:unknown.rar", "b.rar:unknown.rar"]);
  });

  it("keeps a nested failure of this run when the same archive is offered again", () => {
    const { seen, outcomes, report } = observe([volume("a.rar"), volume("b.rar")]);
    report(archiveEvent("a.rar", { ...finished, nestedFailed: 1, nestedFailedNames: ["x.rar"] }));
    report(archiveEvent("a.rar", resumed));
    report(archiveEvent("b.rar", resumed));
    outcomes.finish(["x.rar"]);
    expect(doneNames(seen)).toEqual(["a.rar:x.rar", "a.rar:x.rar", "b.rar:ok"]);
  });

  it("releases resumed archives as soon as it is clear that nothing is left to unpack", async () => {
    const { seen, report } = observe([volume("a.rar")], false);
    report(archiveEvent("a.rar", resumed));
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(doneNames(seen)).toEqual(["a.rar:ok"]);
  });

  it("keeps quiet about resumed archives after the run was interrupted", async () => {
    const { seen, outcomes, report } = observe([volume("a.rar")], false);
    report(archiveEvent("a.rar", resumed));
    outcomes.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(doneNames(seen)).toEqual([]);
  });

  it("clears the failure of an earlier round once the nested archive worked", () => {
    const items = [volume("a.rar"), volume("b.rar")];
    setItemStatus(items[0], nestedFailureStatus(["x.rar"], true));
    setItemStatus(items[1], nestedFailureStatus(["y.rar"], true));
    const { outcomes, report } = observe(items);
    report(nestedEvent("x.rar"));
    report(nestedEvent("y.rar"));
    expect(outcomes.finish(["y.rar"])).toEqual([{ items: [items[0]], failedNames: [] }]);
  });

  it("keeps the failure of an earlier round when its nested archive was not tried", () => {
    const items = [volume("a.rar")];
    setItemStatus(items[0], nestedFailureStatus(["x.rar"], true));
    const { outcomes } = observe(items);
    expect(outcomes.finish()).toEqual([]);
  });

  it("decides leftovers in the folder of their outer archive separately", () => {
    const items = [volume("a.rar"), volume("b.rar")];
    const { outcomes, report } = observe(items);
    report(nestedEvent("a/x.rar"));
    report(nestedEvent("b/y.rar"));
    const verdicts = outcomes.takeParentVerdicts(["y.rar"]);
    expect(verdicts.map(({ items: parents, failedNames }) => [parents[0].fileName, failedNames])).toEqual([["a.rar", []], ["b.rar", ["y.rar"]]]);
    expect(outcomes.takeParentVerdicts([])).toEqual([]);
  });
});
