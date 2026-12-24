import type { AudioStripFileResult, AudioStripSummary } from "../shared/types";

type AudioCounter = "remuxed" | "keptSingle" | "skippedNoGerman" | "skippedNoTool" | "failed";

const MAX_FILES = 100;
const COUNTERS: Readonly<Record<string, AudioCounter>> = {
  "remuxed": "remuxed",
  "kept-single": "keptSingle",
  "skipped-no-german": "skippedNoGerman",
  "skipped-no-tool": "skippedNoTool"
};

const counterOf = (file: AudioStripFileResult): AudioCounter => COUNTERS[file.action] ?? "failed";

export function mergeAudioStripSummaries(previous: AudioStripSummary | undefined, next: AudioStripSummary): AudioStripSummary {
  if (!previous) return next;
  const renewed = new Set(next.files.map((file) => file.name.toLowerCase()));
  const kept = previous.files.filter((file) => !renewed.has(file.name.toLowerCase()));
  const merged: AudioStripSummary = {
    ...next,
    candidates: previous.candidates + next.candidates - (previous.files.length - kept.length),
    remuxed: previous.remuxed + next.remuxed,
    keptSingle: previous.keptSingle + next.keptSingle,
    skippedNoGerman: previous.skippedNoGerman + next.skippedNoGerman,
    skippedNoTool: previous.skippedNoTool + next.skippedNoTool,
    failed: previous.failed + next.failed,
    files: [...kept, ...next.files].slice(-MAX_FILES)
  };
  for (const file of previous.files) {
    if (!renewed.has(file.name.toLowerCase())) continue;
    const counter = counterOf(file);
    merged[counter] = Math.max(0, merged[counter] - 1);
  }
  return merged;
}
