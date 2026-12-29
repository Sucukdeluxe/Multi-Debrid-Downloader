import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DebridService, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { DownloadManager } from "../src/main/download-manager";
import {
  isRealDebridDownloadAccountPaused,
  refusesRealDebridDownload,
  noteRealDebridDownloadRejection,
  noteRealDebridDownloadSuccess,
  noteRealDebridDownloadWithoutData
} from "../src/main/realdebrid-download-rejections";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { AppSettings } from "../src/shared/types";

vi.mock("../src/main/direct-http-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/main/direct-http-fallback")>()),
  resolveDirectHttpDownload: async () => null
}));

const originalFetch = globalThis.fetch;
const roots: string[] = [];
const managers: DownloadManager[] = [];
const ids = ["one", "two", "three"];
const minute = 60_000;

const settings = (): AppSettings => ({
  ...defaultSettings(),
  token: "",
  realDebridApiTokens: serializeRealDebridApiAccounts(ids.map((id) => ({ id: `rda_${id}`, token: id }))),
  providerOrder: ["realdebrid"],
  providerPrimary: "realdebrid",
  autoProviderFallback: false
});

const link = (index: number | string): string => `https://hoster.example/file-${index}.rar`;

afterEach(() => {
  for (const manager of managers.splice(0)) manager.prepareForShutdown();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetRealDebridRuntimeStateForTests();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function serveLinks(refuse: (token: string) => boolean = () => false): string[] {
  const used: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const token = (new Headers(init?.headers).get("Authorization") || "").replace("Bearer ", "");
    used.push(token);
    return refuse(token)
      ? new Response(JSON.stringify({ error: "hoster_unavailable", error_code: 19 }), { status: 503, headers: { "Content-Type": "application/json" } })
      : new Response(JSON.stringify({ download: `https://42-4.download.real-debrid.com/d/X/${token}.rar`, filename: "file.rar", filesize: 1234 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return used;
}

function blockAccount(id: string, now = Date.now()): void {
  for (let index = 0; index < 3; index += 1) noteRealDebridDownloadRejection(id, link(`blocked-${index}`), now, now);
}

describe("Real-Debrid account whose downloads are rejected", () => {
  it("pauses only after repeated rejections of different files", () => {
    const now = 1_000_000_000;
    noteRealDebridDownloadRejection("a", link(1), now, now);
    noteRealDebridDownloadRejection("a", link(1), now, now + 1000);
    noteRealDebridDownloadRejection("a", link(1), now, now + 2000);
    expect(isRealDebridDownloadAccountPaused("a", now + 2000)).toBe(false);
    noteRealDebridDownloadRejection("a", link(2), now, now + 3000);
    expect(isRealDebridDownloadAccountPaused("a", now + 3000)).toBe(true);
    expect(isRealDebridDownloadAccountPaused("b", now + 3000)).toBe(false);
  });

  it("does not add up rejections that are far apart", () => {
    const now = 1_000_000_000;
    for (let index = 0; index < 6; index += 1) noteRealDebridDownloadRejection("a", link(index), now + index * minute, now + index * minute);
    expect(isRealDebridDownloadAccountPaused("a", now + 5 * minute)).toBe(false);
  });

  it("extends the pause only when a download started after it is rejected again", () => {
    const now = 1_000_000_000;
    blockAccount("a", now);
    for (let index = 0; index < 20; index += 1) noteRealDebridDownloadRejection("a", link(`late-${index}`), now - 1000, now + 5000);
    expect(isRealDebridDownloadAccountPaused("a", now + 2 * minute - 1)).toBe(true);
    expect(isRealDebridDownloadAccountPaused("a", now + 2 * minute)).toBe(false);
    noteRealDebridDownloadRejection("a", link("probe"), now + 2 * minute, now + 2 * minute + 1000);
    expect(isRealDebridDownloadAccountPaused("a", now + 6 * minute)).toBe(true);
    expect(isRealDebridDownloadAccountPaused("a", now + 6 * minute + 1000)).toBe(false);
  });

  it("ends the pause as soon as a later download succeeds, but not for one that was already running", () => {
    const now = 1_000_000_000;
    blockAccount("a", now);
    noteRealDebridDownloadSuccess("a", link(1), now - 5000);
    expect(isRealDebridDownloadAccountPaused("a", now + 1000)).toBe(true);
    noteRealDebridDownloadSuccess("a", link(1), now + 1000);
    expect(isRealDebridDownloadAccountPaused("a", now + 1000)).toBe(false);
  });

  it("hands new files to the other accounts and falls back to the paused one only if they refuse", async () => {
    let refusing = false;
    const used = serveLinks((token) => refusing && token !== "one");
    const service = new DebridService(settings());
    blockAccount("rda_one");
    const accounts = new Set<string>();
    for (let index = 0; index < 12; index += 1) accounts.add((await service.unrestrictLink(link(index))).sourceAccountId || "");
    expect([...accounts].sort()).toEqual(["rda_three", "rda_two"]);
    expect(used).not.toContain("one");
    refusing = true;
    expect((await service.unrestrictLink(link("rare"))).sourceAccountId).toBe("rda_one");
  });

  it("moves a single file to another account after two rejections in a row", async () => {
    serveLinks();
    const service = new DebridService(settings());
    const now = Date.now();
    noteRealDebridDownloadRejection("rda_one", link(1), now, now);
    expect(refusesRealDebridDownload("rda_one", link(1), now)).toBe(false);
    noteRealDebridDownloadRejection("rda_one", link(1), now, now);
    expect(refusesRealDebridDownload("rda_one", link(1), now)).toBe(true);
    expect(refusesRealDebridDownload("rda_one", link(2), now)).toBe(false);
    expect((await service.unrestrictLink(link(1))).sourceAccountId).not.toBe("rda_one");
    expect((await service.unrestrictLink(link(1))).sourceAccountId).not.toBe("rda_one");
    expect(refusesRealDebridDownload("rda_one", link(1), now + 5 * minute)).toBe(false);
  });

  it("remembers every account that already failed for a file", async () => {
    serveLinks();
    const service = new DebridService(settings());
    const now = Date.now();
    noteRealDebridDownloadWithoutData("rda_one", link(1), now);
    noteRealDebridDownloadWithoutData("rda_two", link(1), now);
    expect(refusesRealDebridDownload("rda_one", link(1), now)).toBe(true);
    expect(refusesRealDebridDownload("rda_two", link(1), now)).toBe(true);
    expect(refusesRealDebridDownload("rda_one", link(1), now + 15 * minute)).toBe(true);
    expect(refusesRealDebridDownload("rda_one", link(1), now + 20 * minute)).toBe(false);
    expect(isRealDebridDownloadAccountPaused("rda_one", now)).toBe(false);
    expect((await service.unrestrictLink(link(1))).sourceAccountId).toBe("rda_three");
    noteRealDebridDownloadSuccess("rda_three", link(1), now);
    expect(refusesRealDebridDownload("rda_one", link(1), now)).toBe(false);
  });

  it("skips the paused account in priority order as well", async () => {
    serveLinks();
    const service = new DebridService({ ...settings(), accountUsageRules: { realdebrid: { mode: "priority", accountIds: ["rda_one", "rda_two", "rda_three"] } } } as AppSettings);
    expect((await service.unrestrictLink(link(1))).sourceAccountId).toBe("rda_one");
    blockAccount("rda_one");
    expect((await service.unrestrictLink(link(2))).sourceAccountId).toBe("rda_two");
  });

  it("spreads files by the downloads that are already running per account", async () => {
    serveLinks();
    const running = new Map<string, number>();
    const service = new DebridService(settings(), { realDebridActiveDownloads: (accountId) => running.get(accountId) || 0 });
    for (let index = 0; index < 6; index += 1) {
      const accountId = (await service.unrestrictLink(link(index))).sourceAccountId || "";
      running.set(accountId, (running.get(accountId) || 0) + 1);
    }
    expect([...running.values()]).toEqual([2, 2, 2]);
  });

  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-rd-account-block-"));
    roots.push(root);
    const manager = new DownloadManager({ ...settings(), outputDir: path.join(root, "downloads"), extractDir: path.join(root, "extract"), autoExtract: false, enableIntegrityCheck: false, retryLimit: 0 }, emptySession(), createStoragePaths(path.join(root, "state")));
    managers.push(manager);
    manager.addPackages([{ name: "test", links: [0, 1, 2, 3].map((index) => `https://example.test/file-${index}.bin`) }]);
    const internal = manager as any;
    internal.session.running = true;
    const pkg = internal.session.packages[internal.session.packageOrder[0]];
    fs.mkdirSync(pkg.outputDir, { recursive: true });
    const items = pkg.itemIds.map((id: string) => internal.session.items[id]);
    const start = (item: any) => {
      const task = { itemId: item.id, packageId: pkg.id, abortController: new AbortController(), abortReason: "none", resumable: true, nonResumableCounted: false, blockedOnDiskWrite: false, blockedOnDiskSince: 0 };
      internal.activeTasks.set(item.id, task);
      internal.retryAfterByItem.delete(item.id);
      return internal.processItem(task).finally(() => internal.activeTasks.delete(item.id));
    };
    return { internal, items, start };
  }

  it("fetches a new link from another account instead of repeating the rejected one", async () => {
    const { internal, items, start } = fixture();
    const payload = Buffer.alloc(65536, 41);
    const accounts: string[] = [];
    internal.debridService.unrestrictLink = vi.fn(async (url: string) => {
      const accountId = isRealDebridDownloadAccountPaused("rda_one") ? "rda_two" : "rda_one";
      accounts.push(accountId);
      return { fileName: path.basename(url), directUrl: `https://download.example.test/${accountId}/${path.basename(url)}`, fileSize: payload.length, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid", sourceAccountId: accountId, sourceAccountLabel: accountId };
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("rda_one")
      ? new Response("busy", { status: 503 })
      : new Response(payload, { headers: { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" } })));
    for (const item of items.slice(0, 3)) await start(item);
    expect(items.slice(0, 3).map((item: any) => item.status)).toEqual(["queued", "queued", "queued"]);
    expect(items[2].statusInfo).toEqual(expect.objectContaining({ phase: "retry", reason: "server", http: 503 }));
    expect(internal.cachedDirectLinkByItem.has(items[2].id)).toBe(false);
    for (const item of items) await start(item);
    expect(items.map((item: any) => item.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(accounts).toEqual(["rda_one", "rda_one", "rda_one", "rda_two", "rda_two", "rda_two", "rda_two"]);
  });

  it.each([["unauthorized", true], ["bytes_limit_reached", false]])("holds a rejection against the account only when it is not about the link: %s", async (reason, paused) => {
    const { internal, items, start } = fixture();
    internal.debridService.unrestrictLink = vi.fn(async (url: string) => ({ fileName: path.basename(url), directUrl: `https://download.example.test/${path.basename(url)}`, fileSize: 65536, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid", sourceAccountId: "rda_one", sourceAccountLabel: "rda_one" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503, headers: { "x-error": reason } })));
    for (const item of items.slice(0, 3)) await start(item);
    expect(isRealDebridDownloadAccountPaused("rda_one")).toBe(paused);
  });

  async function startHangingDownload(replacementAccount: string) {
    const { internal, items, start } = fixture();
    const payload = Buffer.alloc(65536, 43);
    const item = items[0];
    let current = "rda_one";
    internal.debridService.unrestrictLink = vi.fn(async (url: string) => ({ fileName: path.basename(url), directUrl: `https://download.example.test/${current}/${path.basename(url)}`, fileSize: payload.length, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid", sourceAccountId: current, sourceAccountLabel: current }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const headers = { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" };
      if (!String(url).includes("rda_one")) return new Response(payload, { headers });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 4096));
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
        }
      }), { headers });
    }));
    const running = start(item);
    await vi.waitFor(() => expect(item.status).toBe("downloading"));
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    current = replacementAccount;
    return { internal, item, payload, running, start };
  }

  it("moves a crawling download from the paused account to another one and finishes it there", async () => {
    const { internal, item, payload, running, start } = await startHangingDownload("rda_two");
    const now = Date.now();
    internal.switchSlowDownloadsFromPausedAccounts(now);
    internal.switchSlowDownloadsFromPausedAccounts(now + 25_000);
    expect(internal.debridService.unrestrictLink).toHaveBeenCalledTimes(1);
    blockAccount("rda_one");
    internal.switchSlowDownloadsFromPausedAccounts(now + 30_000);
    internal.switchSlowDownloadsFromPausedAccounts(now + 55_000);
    await running;
    expect(item.status).toBe("queued");
    expect(item.downloadedBytes).toBe(0);
    await start(item);
    expect(item.status).toBe("completed");
    expect(item.providerAccountId).toBe("rda_two");
    expect(fs.readFileSync(item.targetPath)).toEqual(payload);
    expect(internal.debridService.unrestrictLink).toHaveBeenCalledTimes(2);
  });

  it("leaves the crawling download alone if only the paused account delivers the file", async () => {
    const { internal, item, running } = await startHangingDownload("rda_one");
    const now = Date.now();
    blockAccount("rda_one");
    for (let second = 0; second <= 100; second += 5) {
      internal.switchSlowDownloadsFromPausedAccounts(now + second * 1000);
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(item.status).toBe("downloading");
    expect(internal.debridService.unrestrictLink).toHaveBeenCalledTimes(2);
    const active = internal.activeTasks.get(item.id);
    active.abortReason = "stop";
    active.abortController.abort("stop");
    await running;
  });

  it("does not touch a paused account's download that still runs fast", async () => {
    const { internal, item, running } = await startHangingDownload("rda_two");
    const now = Date.now();
    blockAccount("rda_one");
    item.totalBytes = 2_000_000_000;
    for (let step = 0; step < 5; step += 1) {
      item.downloadedBytes = step * 250_000_000;
      internal.switchSlowDownloadsFromPausedAccounts(now + step * 25_000);
    }
    expect(internal.debridService.unrestrictLink).toHaveBeenCalledTimes(1);
    const active = internal.activeTasks.get(item.id);
    active.abortReason = "stop";
    active.abortController.abort("stop");
    await running;
  });

  it("fetches the link from another account when the download server never sends any data", async () => {
    const { internal, items, start } = fixture();
    const payload = Buffer.alloc(65536, 47);
    const accounts: string[] = [];
    internal.debridService.unrestrictLink = vi.fn(async (url: string) => {
      const accountId = ids.map((id) => `rda_${id}`).find((id) => !refusesRealDebridDownload(id, url)) || "rda_one";
      accounts.push(accountId);
      return { fileName: path.basename(url), directUrl: `https://download.example.test/${accountId}/${path.basename(url)}`, fileSize: payload.length, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid", sourceAccountId: accountId, sourceAccountLabel: accountId };
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => String(url).includes("rda_three")
      ? new Response(payload, { headers: { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" } })
      : new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted:stall")), { once: true }))));
    const item = items[0];
    for (let round = 0; round < 2; round += 1) {
      const calls = vi.mocked(globalThis.fetch).mock.calls.length;
      const running = start(item);
      await vi.waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.length).toBeGreaterThan(calls));
      const active = internal.activeTasks.get(item.id);
      active.abortReason = "stall";
      active.abortController.abort("stall");
      await running;
      expect(item.status).toBe("queued");
    }
    await start(item);
    expect(item.status).toBe("completed");
    expect(accounts).toEqual(["rda_one", "rda_two", "rda_three"]);
  });

  it("keeps the link while no other account can take over", async () => {
    const { internal, items, start } = fixture();
    internal.settings.realDebridDisabledAccountIds = ["rda_two", "rda_three"];
    internal.debridService.unrestrictLink = vi.fn(async (url: string) => ({ fileName: path.basename(url), directUrl: `https://download.example.test/${path.basename(url)}`, fileSize: 65536, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid", sourceAccountId: "rda_one", sourceAccountLabel: "rda_one" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    for (let round = 0; round < 3; round += 1) for (const item of items) await start(item);
    expect(internal.debridService.unrestrictLink).toHaveBeenCalledTimes(items.length);
    expect(items[0].statusInfo).toEqual(expect.objectContaining({ phase: "retry", reason: "server", http: 503 }));
    expect(internal.cachedDirectLinkByItem.has(items[0].id)).toBe(true);
  });
});
