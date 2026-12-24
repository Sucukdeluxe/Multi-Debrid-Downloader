import { describe, expect, it } from "vitest";
import { mergeAudioStripSummaries } from "../src/main/audio-strip-summary";
import type { AudioStripSummary } from "../src/shared/types";

function summary(at: number, files: Array<[string, string]>): AudioStripSummary {
  const count = (action: string): number => files.filter((file) => file[1] === action).length;
  return {
    at,
    candidates: files.length,
    remuxed: count("remuxed"),
    keptSingle: count("kept-single"),
    skippedNoGerman: count("skipped-no-german"),
    skippedNoTool: count("skipped-no-tool"),
    failed: count("error") + count("skipped-no-space"),
    files: files.map(([name, action]) => ({ name, action, reason: "" }))
  };
}

describe("audio summary of a package that is cleaned episode by episode", () => {
  it("adds up the episodes", () => {
    const merged = mergeAudioStripSummaries(summary(1, [["E01.mkv", "remuxed"]]), summary(2, [["E02.mkv", "kept-single"]]));
    expect(merged).toMatchObject({ at: 2, candidates: 2, remuxed: 1, keptSingle: 1, failed: 0 });
    expect(merged.files.map((file) => file.name)).toEqual(["E01.mkv", "E02.mkv"]);
  });

  it("replaces an earlier failure of the same episode", () => {
    const merged = mergeAudioStripSummaries(
      summary(1, [["E01.mkv", "error"], ["E02.mkv", "skipped-no-space"]]),
      summary(2, [["e01.mkv", "remuxed"], ["E02.mkv", "remuxed"]])
    );
    expect(merged).toMatchObject({ candidates: 2, remuxed: 2, failed: 0 });
    expect(merged.files).toHaveLength(2);
  });

  it("starts with the first summary", () => {
    const first = summary(1, [["E01.mkv", "remuxed"]]);
    expect(mergeAudioStripSummaries(undefined, first)).toBe(first);
  });
});
