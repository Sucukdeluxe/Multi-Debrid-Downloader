import { describe, expect, it, vi } from "vitest";
import { ArchiveFollowUp } from "../src/main/archive-follow-up";

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("work after an extracted archive", () => {
  it("renames first, then moves, and ends", async () => {
    const events: string[] = [];
    const followUp = new ArchiveFollowUp({
      prepareFiles: async () => { events.push("files"); return { needsAudioSlot: false }; },
      moveFiles: async () => { events.push("move"); },
      cleanAudio: async () => { events.push("audio"); },
      onError: () => {}
    });
    expect(followUp.request()).toBe(true);
    await followUp.finished;
    expect(events).toEqual(["files", "move"]);
    expect(followUp.request()).toBe(false);
  });

  it("combines archives that finish while it is working into one further pass", async () => {
    const first = gate();
    let passes = 0;
    const followUp = new ArchiveFollowUp({
      prepareFiles: async () => {
        passes += 1;
        if (passes === 1) await first.wait;
        return { needsAudioSlot: false };
      },
      moveFiles: async () => {},
      cleanAudio: async () => {},
      onError: () => {}
    });
    for (let index = 0; index < 5; index += 1) followUp.request();
    first.open();
    await followUp.finished;
    expect(passes).toBe(2);
  });

  it("goes on renaming and moving while a slow move and the audio cleanup are still running", async () => {
    const events: string[] = [];
    const audio = gate();
    const slowMove = gate();
    let moves = 0;
    const followUp = new ArchiveFollowUp({
      prepareFiles: async () => { events.push("files"); return { needsAudioSlot: events.length === 1 }; },
      moveFiles: async () => {
        moves += 1;
        if (moves === 1) await slowMove.wait;
      },
      cleanAudio: async () => { await audio.wait; events.push("audio"); },
      onError: () => {}
    });
    followUp.request();
    await settle();
    followUp.request();
    await settle();
    expect(events).toEqual(["files", "files"]);
    slowMove.open();
    await settle();
    expect(moves).toBe(2);
    audio.open();
    await followUp.finished;
    expect(events).toEqual(["files", "files", "audio"]);
    expect(moves).toBe(3);
  });

  it("waits only once for an audio place and runs a sequential follow-up pass for archives arriving during cleanup", async () => {
    const places = [gate(), gate()];
    const cleanups = [gate(), gate()];
    let asked = 0;
    let active = 0;
    let maxConcurrent = 0;
    const cleanAudio = vi.fn(async (slotAcquired: () => void) => {
      const index = asked;
      asked += 1;
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        await places[index].wait;
        slotAcquired();
        await cleanups[index].wait;
      } finally {
        active -= 1;
      }
    });
    const followUp = new ArchiveFollowUp({
      prepareFiles: async () => ({ needsAudioSlot: true }),
      moveFiles: async () => {},
      cleanAudio,
      onError: () => {}
    });
    followUp.request();
    await settle();
    followUp.request();
    await settle();
    expect(cleanAudio).toHaveBeenCalledTimes(1);
    places[0].open();
    await settle();
    followUp.request();
    followUp.request();
    await settle();
    expect(cleanAudio).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);
    cleanups[0].open();
    await settle();
    expect(cleanAudio).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);
    places[1].open();
    cleanups[1].open();
    await followUp.finished;
    expect(cleanAudio).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);
  });

  it("reports an error and still ends", async () => {
    const onError = vi.fn();
    const followUp = new ArchiveFollowUp({
      prepareFiles: async () => { throw new Error("kaputt"); },
      moveFiles: async () => {},
      cleanAudio: async () => {},
      onError
    });
    followUp.request();
    await followUp.finished;
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("still runs a queued follow-up audio pass when the first cleanAudio pass throws after acquiring its slot", async () => {
    const firstCleanup = gate();
    const onError = vi.fn();
    let calls = 0;
    const cleanAudio = vi.fn(async (slotAcquired: () => void) => {
      calls += 1;
      slotAcquired();
      if (calls === 1) {
        await firstCleanup.wait;
        throw new Error("transient_clean_audio_failure");
      }
    });
    const followUp = new ArchiveFollowUp({
      prepareFiles: async () => ({ needsAudioSlot: true }),
      moveFiles: async () => {},
      cleanAudio,
      onError
    });
    followUp.request();
    await settle();
    followUp.request();
    await settle();
    expect(cleanAudio).toHaveBeenCalledTimes(1);
    firstCleanup.open();
    await followUp.finished;
    expect(onError).toHaveBeenCalledTimes(1);
    expect(cleanAudio).toHaveBeenCalledTimes(2);
  });
});
