import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as boolean[]);
vi.mock("../src/main/processing-budget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/main/processing-budget")>();
  return {
    ...actual,
    setDownloadsWriting: (active: boolean) => {
      calls.push(active);
      actual.setDownloadsWriting(active);
    }
  };
});

import { getDownloadsWritingState, setProcessingBudget } from "../src/main/processing-budget";
import { createManagerFixture, disposeFixtures, waitUntil } from "./support/manager-fixture";

interface FakeDownload {
  itemId: string;
  finish: () => void;
  receive: (bytes: number) => void;
}

function createDownloads(itemIds: string[]) {
  const fixture = createManagerFixture({
    packages: [{ id: "pkg", items: itemIds.map((id) => ({ id })) }],
    settings: { maxParallel: itemIds.length, autoReconnect: false, retryLimit: 1 }
  });
  const downloads = new Map<string, FakeDownload>();
  fixture.internal.debridService = {
    unrestrictLink: async (link: string) => ({
      fileName: `${link.split("/").pop()}.bin`,
      directUrl: `${link}/direct`,
      fileSize: 10,
      retriesUsed: 0,
      provider: "realdebrid",
      providerLabel: "Real-Debrid"
    }),
    setSettings: () => {}
  };
  fixture.internal.downloadToFile = (active: { itemId: string; packageId: string; abortController: AbortController }) =>
    new Promise((_resolve, reject) => {
      active.abortController.signal.addEventListener("abort", () => reject(new Error(`aborted:${active.abortController.signal.reason}`)), { once: true });
      downloads.set(active.itemId, {
        itemId: active.itemId,
        finish: () => reject(new Error("HTTP 404")),
        receive: (bytes) => fixture.internal.recordSpeed(bytes, active.packageId, active.itemId)
      });
    });
  return { fixture, downloads, internal: fixture.internal };
}

beforeEach(() => {
  calls.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  await disposeFixtures();
  setProcessingBudget({ downloadWrites: 3, remux: 1 });
});

describe("signal for downloads that really write", () => {
  it("reports a quiet disk as soon as the manager exists", () => {
    createManagerFixture();
    expect(calls).toEqual([false]);
  });

  it("starts with the first received bytes and ends with the last active download", async () => {
    const { fixture, downloads } = createDownloads(["a", "b"]);
    calls.length = 0;
    await fixture.manager.start();
    await waitUntil(() => downloads.size === 2);
    expect(calls).toEqual([]);

    downloads.get("a")!.receive(100);
    downloads.get("a")!.receive(100);
    downloads.get("b")!.receive(100);
    expect(calls).toEqual([true]);
    expect(getDownloadsWritingState()).toBe("writing");

    downloads.get("a")!.finish();
    await waitUntil(() => !fixture.internal.activeTasks.has("a"));
    expect(calls).toEqual([true]);

    downloads.get("b")!.finish();
    await waitUntil(() => !fixture.internal.activeTasks.has("b"));
    expect(calls).toEqual([true, false]);
  });

  it("ends with the transfer and not with the checks that follow it", async () => {
    const { fixture, downloads, internal } = createDownloads(["a"]);
    internal.downloadToFile = (active: { itemId: string; packageId: string }) => new Promise((resolve) => {
      downloads.set(active.itemId, {
        itemId: active.itemId,
        finish: () => resolve({ resumable: true }),
        receive: (bytes) => internal.recordSpeed(bytes, active.packageId, active.itemId)
      });
    });
    internal.settings.enableIntegrityCheck = true;
    const statuses: string[] = [];
    internal.setItemStatus = new Proxy(internal.setItemStatus, {
      apply: (target, self, args) => {
        statuses.push(`${args[1].phase}:${calls.at(-1)}`);
        return Reflect.apply(target, self, args);
      }
    });
    await fixture.manager.start();
    await waitUntil(() => downloads.size === 1);
    downloads.get("a")!.receive(100);
    downloads.get("a")!.finish();
    await waitUntil(() => statuses.some((entry) => entry.startsWith("verifying")));
    expect(statuses.find((entry) => entry.startsWith("verifying"))).toBe("verifying:false");
  });

  it("ends at once on pause and starts again with the next bytes after it", async () => {
    const { fixture, downloads } = createDownloads(["a"]);
    await fixture.manager.start();
    await waitUntil(() => downloads.size === 1);
    downloads.get("a")!.receive(100);
    calls.length = 0;

    fixture.manager.togglePause();
    expect(calls).toEqual([false]);
    downloads.get("a")!.receive(100);
    expect(calls).toEqual([false]);

    fixture.manager.togglePause();
    expect(calls).toEqual([false]);
    downloads.get("a")!.receive(100);
    expect(calls).toEqual([false, true]);
  });

  it("ends at once on stop", async () => {
    const { fixture, downloads } = createDownloads(["a"]);
    await fixture.manager.start();
    await waitUntil(() => downloads.size === 1);
    const download = downloads.get("a")!;
    download.receive(100);
    calls.length = 0;

    fixture.manager.stop();
    download.receive(100);
    expect(calls).toEqual([false]);
  });

  it("ends at once when the program quits", async () => {
    const { fixture, downloads } = createDownloads(["a"]);
    await fixture.manager.start();
    await waitUntil(() => downloads.size === 1);
    const download = downloads.get("a")!;
    download.receive(100);
    calls.length = 0;

    fixture.manager.prepareForShutdown();
    download.receive(100);
    expect(calls).toEqual([false]);
  });

  it("ignores late bytes of a download that no longer exists", () => {
    const { internal } = createDownloads(["a"]);
    internal.session.running = true;
    calls.length = 0;
    internal.recordSpeed(100, "pkg", "a");
    expect(calls).toEqual([]);
    internal.session.running = false;
  });
});

describe("audio work outside of an extraction", () => {
  it("lets a waiting job start as soon as the video limit rises", async () => {
    const { internal } = createManagerFixture();
    setProcessingBudget({ remux: 1 });
    const limiter = internal.deferredAudioStripLimiter;
    const releaseFirst = await limiter.acquire(1);
    let started = false;
    const second = limiter.acquire(1).then((release: () => void) => {
      started = true;
      return release;
    });
    await Promise.resolve();
    expect(started).toBe(false);

    setProcessingBudget({ remux: 2 });
    const releaseSecond = await second;
    expect(started).toBe(true);
    releaseSecond();
    releaseFirst();
  });

  it("no longer listens after the shutdown", () => {
    const { internal, manager } = createManagerFixture();
    setProcessingBudget({ remux: 1 });
    expect(internal.deferredAudioStripLimiter.snapshot().limit).toBe(1);
    manager.prepareForShutdown();
    setProcessingBudget({ remux: 3 });
    expect(internal.deferredAudioStripLimiter.snapshot().limit).toBe(1);
  });
});
