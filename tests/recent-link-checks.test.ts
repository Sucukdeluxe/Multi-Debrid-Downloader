import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enrichCollectorPackages, prepareCollectorText } from "../src/main/collector-inspection";
import { defaultSettings } from "../src/main/constants";
import { DownloadManager } from "../src/main/download-manager";
import { clearRecentLinkChecks, recallOnlineLink, rememberOnlineLink } from "../src/main/recent-link-checks";
import { createStoragePaths, emptySession } from "../src/main/storage";
import type { DownloadItem } from "../src/shared/types";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];
const managers: DownloadManager[] = [];
const rapidgatorLink = (index: number): string => `https://rapidgator.net/file/${String(index).padStart(32, "0")}/show.part${index}.rar.html`;

function createManager(): DownloadManager {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-recent-checks-"));
  tempDirs.push(root);
  const manager = new DownloadManager({
    ...defaultSettings(),
    token: "rd-token",
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extract"),
    autoExtract: false
  }, emptySession(), createStoragePaths(path.join(root, "state")));
  managers.push(manager);
  return manager;
}

function itemsOf(manager: DownloadManager): DownloadItem[] {
  return Object.values(manager.getSnapshot().session.items);
}

function serveRapidgatorPages(onRequest: (url: string) => void, missing: (url: string) => boolean = () => false): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    onRequest(url);
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (missing(url)) return new Response("", { status: 404 });
    const name = url.match(/(show\.part\d+\.rar)/)?.[1] ?? "";
    const response = new Response(`<title>Download file ${name}</title>File size: <strong>500 MB</strong>`, { status: 200, headers: { "Content-Type": "text/html" } });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }) as typeof fetch;
}

beforeEach(() => clearRecentLinkChecks());

afterEach(() => {
  for (const manager of managers.splice(0)) manager.prepareForShutdown();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  clearRecentLinkChecks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("results of the link collector", () => {
  it("are used right away when the links move to the downloads", async () => {
    const requests: string[] = [];
    serveRapidgatorPages((url) => requests.push(url));
    const links = Array.from({ length: 60 }, (_, index) => rapidgatorLink(index + 1));
    const prepared = prepareCollectorText({ rawText: links.join("\n"), addedAt: 1_000 });
    await enrichCollectorPackages({ requestId: "one", packages: prepared.packages }, defaultSettings());
    expect(requests).toHaveLength(60);

    const manager = createManager();
    manager.addPackages([{ name: "show", links }]);

    const items = itemsOf(manager);
    expect(items).toHaveLength(60);
    expect(items.every((item) => item.onlineStatus === "online" && item.totalBytes === 500 * 1024 ** 2)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests).toHaveLength(60);
  });

  it("do not replace the check of a link that was offline or not checked yet", async () => {
    const requests: string[] = [];
    serveRapidgatorPages((url) => requests.push(url), (url) => url.includes("part2."));
    const links = [1, 2].map(rapidgatorLink);
    const prepared = prepareCollectorText({ rawText: links.join("\n"), addedAt: 1_000 });
    await enrichCollectorPackages({ requestId: "one", packages: prepared.packages }, defaultSettings());
    requests.length = 0;

    const manager = createManager();
    manager.addPackages([{ name: "show", links: [...links, rapidgatorLink(3)] }]);
    await vi.waitFor(() => expect(itemsOf(manager).map((item) => item.onlineStatus)).toEqual(["online", "offline", "online"]));
    expect(requests.sort()).toEqual([rapidgatorLink(2), rapidgatorLink(3)].sort());
  });

  it("expire after ten minutes", () => {
    rememberOnlineLink(rapidgatorLink(1), "show.part1.rar", 500, 1_000);
    expect(recallOnlineLink(rapidgatorLink(1), 1_000 + 599_000)).toEqual({ online: true, fileName: "show.part1.rar", fileSizeBytes: 500 });
    expect(recallOnlineLink(rapidgatorLink(1), 1_000 + 601_000)).toBeNull();
  });

  it("are not kept without a name or size", () => {
    rememberOnlineLink(rapidgatorLink(1), "", 500, 1_000);
    rememberOnlineLink(rapidgatorLink(2), "show.part2.rar", null, 1_000);
    expect(recallOnlineLink(rapidgatorLink(1), 1_000)).toBeNull();
    expect(recallOnlineLink(rapidgatorLink(2), 1_000)).toBeNull();
  });
});

describe("checks of new downloads", () => {
  it("run more than eight Rapidgator links at the same time", async () => {
    let active = 0;
    let peak = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      const response = new Response("<title>Download file a.rar</title>File size: <strong>1 MB</strong>", { status: 200, headers: { "Content-Type": "text/html" } });
      Object.defineProperty(response, "url", { value: String(input) });
      return response;
    }) as typeof fetch;
    const manager = createManager();
    manager.addPackages([{ name: "show", links: Array.from({ length: 100 }, (_, index) => rapidgatorLink(index + 1)) }]);
    await vi.waitFor(() => expect(itemsOf(manager).every((item) => item.onlineStatus === "online")).toBe(true));
    expect(peak).toBe(32);
  });

  it("keep a DDownload link marked as being checked until its own answer arrives", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async () => {
      await held;
      return new Response("<div class=\"dk-dl-name\">show.rar</div><div class=\"dk-dl-size\">500 MB</div>", { status: 200, headers: { "Content-Type": "text/html" } });
    }) as typeof fetch;
    const manager = createManager();
    manager.addPackages([{ name: "show", links: ["https://ddownload.com/abcdefghijkl/show.rar"] }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(itemsOf(manager)[0].onlineStatus).toBe("checking");
    release();
    await vi.waitFor(() => expect(itemsOf(manager)[0].onlineStatus).toBe("online"));
  });
});
