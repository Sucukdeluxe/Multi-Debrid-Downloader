import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { createStoragePaths, emptySession } from "../src/main/storage";

const originalFetch = globalThis.fetch;
const roots: string[] = [];
const link = "https://rapidgator.net/file/0123456789abcdef0123456789abcdef/show.part08.rar.html";
const premiumPage = "https://rapidgator.net/article/premium";
const MINUTE = 60_000;

afterEach(() => {
  vi.useRealTimers();
  resetRealDebridRuntimeStateForTests();
  globalThis.fetch = originalFetch;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function html(finalUrl: string, title: string): Response {
  const response = new Response(`<html><title>${title}</title></html>`, { status: 200, headers: { "Content-Type": "text/html" } });
  Object.defineProperty(response, "url", { value: finalUrl });
  return response;
}

async function runQueue(pageExists: boolean, minutes: number) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  let unrestrictCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/unrestrict/link")) {
      unrestrictCalls += 1;
      return new Response(JSON.stringify({ error: "unavailable_file", error_code: 24 }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (url === link || url === premiumPage) {
      return pageExists ? html(link, "Download file show.part08.rar") : html(premiumPage, "Rapidgator: Buy premium account");
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-source-run-"));
  roots.push(root);
  const manager = new DownloadManager({
    ...defaultSettings(),
    token: "rd-token",
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extract"),
    autoExtract: false,
    retryLimit: 0
  }, emptySession(), createStoragePaths(path.join(root, "state")));
  manager.addPackages([{ name: "show", links: [link] }]);
  const startedAt = Date.now();
  const pump = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  let started = false;
  const starting = manager.start().then(() => { started = true; });
  while (!started) await pump(100);
  await starting;
  const current = () => Object.values(manager.getSnapshot().session.items)[0];
  let offlineAfterMinutes = 0;
  while (Date.now() - startedAt < minutes * MINUTE) {
    await pump(5_000);
    if (current().status === "failed") {
      offlineAfterMinutes = (Date.now() - startedAt) / MINUTE;
      break;
    }
  }
  const item = { ...current() };
  await pump(10_000);
  const running = manager.getSnapshot().session.running;
  manager.prepareForShutdown();
  return { item, offlineAfterMinutes, unrestrictCalls, running };
}

describe("removed Rapidgator file in a running queue", () => {
  it("stops retrying after an hour and lets the run finish", async () => {
    const result = await runQueue(false, 180);
    expect(result.item).toMatchObject({ status: "failed", onlineStatus: "offline", fullStatus: "Offline" });
    expect(result.offlineAfterMinutes).toBeGreaterThanOrEqual(60);
    expect(result.offlineAfterMinutes).toBeLessThan(75);
    expect(result.unrestrictCalls).toBeGreaterThanOrEqual(4);
    expect(result.running).toBe(false);
  }, 60_000);

  it("keeps retrying for hours while Rapidgator still shows the file", async () => {
    const result = await runQueue(true, 180);
    expect(result.item.status).not.toBe("failed");
    expect(result.item.onlineStatus).not.toBe("offline");
    expect(result.unrestrictCalls).toBeGreaterThan(20);
    expect(result.running).toBe(true);
  }, 60_000);
});
