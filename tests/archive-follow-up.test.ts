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

  it("waits only once for an audio place and asks again for archives that arrive during the cleanup", async () => {
    const places = [gate(), gate()];
    const cleanups = [gate(), gate()];
    let asked = 0;
    const cleanAudio = vi.fn(async (slotAcquired: () => void) => {
      const index = asked;
      asked += 1;
      await places[index].wait;
      slotAcquired();
      await cleanups[index].wait;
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
    await settle();
    expect(cleanAudio).toHaveBeenCalledTimes(2);
    places[1].open();
    cleanups.forEach((entry) => entry.open());
    await followUp.finished;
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
});
