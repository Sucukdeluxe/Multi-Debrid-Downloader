import { describe, expect, it, vi } from "vitest";
import { ArchiveFeed } from "../src/main/archive-feed";

function createFeed(rounds: string[][], options: { waits?: () => boolean; share?: number; skip?: string[] } = {}) {
  const findArchives = vi.fn(async () => rounds.shift() ?? []);
  const feed = new ArchiveFeed({
    findArchives,
    prepareArchive: async (key) => options.skip?.includes(key) ? null : `C:/${key}`,
    othersWait: options.waits ?? (() => false),
    fairShare: () => options.share ?? 2
  });
  return { feed, findArchives };
}

async function takeAll(feed: ArchiveFeed): Promise<string[]> {
  const taken: string[] = [];
  for (let next = await feed.take(); next; next = await feed.take()) taken.push(next);
  return taken;
}

describe("archives that become ready while the package is being unpacked", () => {
  it("hands out one archive after the other and none twice", async () => {
    const { feed } = createFeed([["a", "b"], ["b", "c"]]);
    expect(await takeAll(feed)).toEqual(["C:/a", "C:/b", "C:/c"]);
  });

  it("skips archives that turn out to be finished already", async () => {
    const { feed } = createFeed([["a", "b"]], { skip: ["a"] });
    expect(await takeAll(feed)).toEqual(["C:/b"]);
  });

  it("wakes the extraction only while it listens", () => {
    const { feed } = createFeed([]);
    const listener = vi.fn();
    const stop = feed.subscribe(listener);
    feed.notify();
    stop();
    feed.notify();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("takes everything while no other package waits", async () => {
    const { feed } = createFeed([["a", "b", "c", "d", "e"]]);
    expect(await takeAll(feed)).toHaveLength(5);
    expect(feed.close()).toBe(false);
  });

  it("stops after its fair share when another package waits and continues when nobody waits any more", async () => {
    let waits = false;
    const { feed } = createFeed([["a", "b", "c", "d", "e", "f", "g"]], { waits: () => waits });
    expect(await feed.take()).toBe("C:/a");
    waits = true;
    expect(await feed.take()).toBe("C:/b");
    expect(await takeAll(feed)).toEqual(["C:/c"]);
    waits = false;
    expect(await feed.take()).toBe("C:/d");
    waits = true;
    expect(await takeAll(feed)).toEqual(["C:/e", "C:/f"]);
    expect(feed.close()).toBe(true);
    expect(await feed.take()).toBeNull();
  });

  it("reports open work when an archive could not be prepared or searched", async () => {
    const broken = new ArchiveFeed({
      findArchives: async () => ["a"],
      prepareArchive: async () => { throw new Error("EBUSY"); },
      othersWait: () => false,
      fairShare: () => 1
    });
    await expect(broken.take()).rejects.toThrow("EBUSY");
    expect(broken.close()).toBe(true);
  });
});
