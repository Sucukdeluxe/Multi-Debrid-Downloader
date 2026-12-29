import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as debrid from "../src/main/debrid";
import { checkRapidgatorOnline } from "../src/main/debrid";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];
const link = "https://rapidgator.net/file/0123456789abcdef0123456789abcdef/show.part08.rar.html";
const unavailable = "Unrestrict fehlgeschlagen: Real-Debrid: RealDebridApiError: Real-Debrid HTTP 404: unavailable_file (24)";
const MINUTE = 60_000;

function pageResponse(finalUrl: string, title: string): Response {
  const response = new Response(`<html><title>${title}</title></html>`, { status: 200, headers: { "Content-Type": "text/html" } });
  Object.defineProperty(response, "url", { value: finalUrl });
  return response;
}

function serveMissingPage(): void {
  globalThis.fetch = (async () => pageResponse("https://rapidgator.net/article/premium", "Rapidgator: Buy premium account")) as typeof fetch;
}

function serveFilePage(): void {
  globalThis.fetch = (async () => pageResponse(link, "Download file show.part08.rar")) as typeof fetch;
}

function createManager(): { internal: any; item: any } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-source-missing-"));
  tempDirs.push(root);
  const manager = new DownloadManager({
    ...defaultSettings(),
    token: "rd-token",
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extract"),
    autoExtract: false
  }, emptySession(), createStoragePaths(path.join(root, "state")));
  manager.addPackages([{ name: "show", links: [link] }]);
  const internal = manager as any;
  const item = Object.values(internal.session.items)[0] as any;
  item.status = "validating";
  item.onlineStatus = "online";
  return { internal, item };
}

async function failAt(internal: any, item: any, minutes: number, errorText = unavailable): Promise<string | null> {
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 22, 12, 0, 0) + minutes * MINUTE));
  return internal.confirmSourceOfflineAfterFailure(item, errorText, new AbortController().signal);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Rapidgator source page", () => {
  it("reports the premium redirect as a missing page without calling the file offline", async () => {
    serveMissingPage();
    const missing = vi.fn();
    expect(await checkRapidgatorOnline(link, undefined, missing)).toBeNull();
    expect(missing).toHaveBeenCalledTimes(1);
  });

  it("does not report a missing page for an existing file", async () => {
    serveFilePage();
    const missing = vi.fn();
    expect(await checkRapidgatorOnline(link, undefined, missing)).toMatchObject({ online: true });
    expect(missing).not.toHaveBeenCalled();
  });
});

describe("unavailable_file from Real-Debrid", () => {
  it("gives up only after repeated confirmation over at least an hour", async () => {
    serveMissingPage();
    const { internal, item } = createManager();
    expect(await failAt(internal, item, 0)).toBeNull();
    expect(await failAt(internal, item, 17)).toBeNull();
    expect(await failAt(internal, item, 47)).toBeNull();
    expect(await failAt(internal, item, 59)).toBeNull();
    expect(await failAt(internal, item, 61)).toBe("hoster");
  });

  it("needs several confirmations even after a long pause", async () => {
    serveMissingPage();
    const { internal, item } = createManager();
    expect(await failAt(internal, item, 0)).toBeNull();
    expect(await failAt(internal, item, 600)).toBeNull();
    expect(await failAt(internal, item, 602)).toBeNull();
    expect(await failAt(internal, item, 604)).toBe("hoster");
  });

  it("keeps retrying while the hoster still shows the file", async () => {
    const { internal, item } = createManager();
    serveMissingPage();
    for (const minute of [0, 20, 40]) expect(await failAt(internal, item, minute)).toBeNull();
    serveFilePage();
    expect(await failAt(internal, item, 70)).toBeNull();
    serveMissingPage();
    expect(await failAt(internal, item, 90)).toBeNull();
    expect(await failAt(internal, item, 100)).toBeNull();
  });

  it("does not count other errors as confirmation", async () => {
    serveMissingPage();
    const { internal, item } = createManager();
    for (const minute of [0, 30, 60, 90, 120]) {
      expect(await failAt(internal, item, minute, "Unrestrict fehlgeschlagen: Real-Debrid: HTTP 502")).toBeNull();
    }
  });
});

describe("cached direct link after exhausted attempts", () => {
  function cacheLink(internal: any, item: any): void {
    item.provider = "realdebrid";
    internal.cachedDirectLinkByItem.set(item.id, {
      unrestricted: { directUrl: "https://42-4.download.real-debrid.com/d/X/show.part08.rar", provider: "realdebrid" },
      cachedAt: Date.now(),
      url: item.url,
      reuseCount: 0
    });
  }

  it("requests a new link once a download node stays unreachable", () => {
    const { internal, item } = createManager();
    cacheLink(internal, item);
    internal.dropCachedDirectLinkAfterFailedAttempts(item);
    expect(internal.cachedDirectLinkByItem.has(item.id)).toBe(false);
  });

  it("keeps the link while Real-Debrid refuses new ones for fair use", () => {
    vi.spyOn(debrid, "isRealDebridSustainedFairUse").mockReturnValue(true);
    const { internal, item } = createManager();
    cacheLink(internal, item);
    internal.dropCachedDirectLinkAfterFailedAttempts(item);
    expect(internal.cachedDirectLinkByItem.has(item.id)).toBe(true);
  });
});

describe("provider circuit breaker", () => {
  it("ignores failures that concern a single missing file", () => {
    const { internal } = createManager();
    expect(internal.countsAsProviderFailure(unavailable)).toBe(false);
    expect(internal.countsAsProviderFailure("Unrestrict fehlgeschlagen: Real-Debrid: HTTP 502")).toBe(true);
  });
});
