import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { RealDebridDownloadBackoffError, getRealDebridDownloadRetryDelay } from "../src/main/download-server-backoff";
import { downloadWithProxySegmentsInWorker } from "../src/main/proxy-download-host";

vi.mock("../src/main/proxy-download-host", async (importActual) => {
  const actual = await importActual<typeof import("../src/main/proxy-download-host")>();
  return { ...actual, downloadWithProxySegmentsInWorker: vi.fn() };
});

const roots: string[] = [];
const managers: DownloadManager[] = [];

function fixture(retryLimit = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-rd-backoff-"));
  roots.push(root);
  const manager = new DownloadManager({ ...defaultSettings(), token: "test-token", outputDir: path.join(root, "downloads"), extractDir: path.join(root, "extract"), autoExtract: false, enableIntegrityCheck: false, autoReconnect: true, retryLimit }, emptySession(), createStoragePaths(path.join(root, "state")));
  managers.push(manager);
  manager.addPackages([{ name: "test", links: ["https://example.test/failing.bin", "https://example.test/healthy.bin"] }]);
  const internal = manager as any;
  internal.session.running = true;
  const pkg = internal.session.packages[internal.session.packageOrder[0]];
  fs.mkdirSync(pkg.outputDir, { recursive: true });
  const items = pkg.itemIds.map((id: string) => internal.session.items[id]);
  const tasks = items.map((item: any) => {
    item.provider = "realdebrid";
    item.status = "downloading";
    item.targetPath = path.join(pkg.outputDir, item.fileName);
    const task = { itemId: item.id, packageId: pkg.id, abortController: new AbortController(), abortReason: "none", resumable: true, nonResumableCounted: false, blockedOnDiskWrite: false, blockedOnDiskSince: 0 };
    internal.activeTasks.set(item.id, task);
    return task;
  });
  return { manager, internal, items, tasks };
}

afterEach(() => {
  for (const manager of managers.splice(0)) manager.prepareForShutdown();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("Real-Debrid download failure isolation", () => {
  it.each([429, 503])("keeps unrelated downloads running after HTTP %i", async status => {
    const { internal, items, tasks } = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("temporarily unavailable", { status })));
    await expect(internal.downloadToFile(tasks[0], "https://download.example.test/failing.bin", items[0].targetPath, 4096)).rejects.toThrow();
    expect(internal.session.reconnectUntil).toBe(0);
    expect(tasks[1].abortController.signal.aborted).toBe(false);
    expect(tasks[1].abortReason).toBe("none");
    expect(items[1].status).toBe("downloading");
  });

  it("parks only the failing item, reuses its cached direct link and completes with exact bytes", async () => {
    const { internal, items, tasks } = fixture();
    const payload = Buffer.alloc(65536, 37);
    let conversions = 0;
    let fetchAttempts = 0;
    internal.debridService.unrestrictLink = vi.fn(async () => ({ fileName: items[0].fileName, directUrl: `https://download.example.test/link-${++conversions}`, fileSize: payload.length, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid" }));
    const fetcher = vi.fn(async () => (++fetchAttempts === 1
      ? new Response("unavailable", { status: 503, headers: { "Retry-After": "12" } })
      : new Response(payload, { headers: { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" } })));
    vi.stubGlobal("fetch", fetcher);
    const before = Date.now();
    await internal.processItem(tasks[0]);
    expect(items[0].status).toBe("queued");
    expect(items[0].statusInfo).toEqual(expect.objectContaining({ phase: "retry", reason: "server", http: 503 }));
    expect(items[0].fullStatus).toContain("Downloadserver meldet HTTP 503");
    expect(internal.retryAfterByItem.get(items[0].id)).toBeGreaterThanOrEqual(before + 12000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(tasks[1].abortController.signal.aborted).toBe(false);
    expect(internal.session.reconnectUntil).toBe(0);
    internal.retryAfterByItem.delete(items[0].id);
    await internal.processItem(tasks[0]);
    expect(conversions).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(items[0].status).toBe("completed");
    expect(fs.readFileSync(items[0].targetPath)).toEqual(payload);
  });

  it.each(["bytes_limit_reached", "failed_generation", "unauthorized"])("asks for a new link when the server no longer serves the old one: %s", async (reason) => {
    const { internal, items, tasks } = fixture();
    const payload = Buffer.alloc(65536, 37);
    let conversions = 0;
    internal.debridService.unrestrictLink = vi.fn(async () => ({ fileName: items[0].fileName, directUrl: `https://download.example.test/link-${++conversions}`, fileSize: payload.length, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid" }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("link-1")
      ? new Response("unavailable", { status: 503, headers: { "x-error": reason } })
      : new Response(payload, { headers: { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" } })));
    await internal.processItem(tasks[0]);
    expect(items[0].statusInfo).toEqual(expect.objectContaining({ phase: "retry", reason: "server", http: 503 }));
    internal.retryAfterByItem.delete(items[0].id);
    await internal.processItem(tasks[0]);
    expect(conversions).toBe(2);
    expect(items[0].status).toBe("completed");
    expect(fs.readFileSync(items[0].targetPath)).toEqual(payload);
  });

  it("does not interrupt a healthy body stream and preserves a failing partial file", async () => {
    const { internal, items, tasks } = fixture();
    const payload = Buffer.alloc(65536, 53);
    const partial = payload.subarray(0, 4096);
    fs.writeFileSync(items[0].targetPath, partial);
    items[0].downloadedBytes = partial.length;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).includes("failing")) return new Response("busy", { status: 503 });
      const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; c.enqueue(payload.subarray(0, 32768)); } });
      init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
      ready();
      return new Response(body, { headers: { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" } });
    }));
    const healthy = internal.downloadToFile(tasks[1], "https://download.example.test/healthy", items[1].targetPath, payload.length);
    await started;
    await expect(internal.downloadToFile(tasks[0], "https://download.example.test/failing", items[0].targetPath, payload.length)).rejects.toBeInstanceOf(RealDebridDownloadBackoffError);
    expect(tasks[1].abortController.signal.aborted).toBe(false);
    controller.enqueue(payload.subarray(32768));
    controller.close();
    await healthy;
    expect(fs.readFileSync(items[1].targetPath)).toEqual(payload);
    expect(fs.readFileSync(items[0].targetPath)).toEqual(partial);
  });

  it("honors finite retry limits without starting a global reconnect", async () => {
    const { internal, items, tasks } = fixture(1);
    internal.debridService.unrestrictLink = async () => ({ fileName: items[0].fileName, directUrl: "https://download.example.test/failing", fileSize: 65536, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    await internal.processItem(tasks[0]);
    expect(items[0].status).toBe("queued");
    internal.retryAfterByItem.delete(items[0].id);
    await internal.processItem(tasks[0]);
    expect(items[0].status).toBe("failed");
    expect(tasks[1].abortController.signal.aborted).toBe(false);
    expect(internal.session.reconnectUntil).toBe(0);
  });

  it.each(["0", "-3", "invalid", null])("uses a bounded backoff for Retry-After %s", value => {
    const error = new RealDebridDownloadBackoffError(503, value);
    expect(getRealDebridDownloadRetryDelay(error, 1, 0)).toBe(5000);
    expect(getRealDebridDownloadRetryDelay(error, 99999, 0)).toBe(60000);
    const jittered = getRealDebridDownloadRetryDelay(error, 1);
    expect(jittered).toBeGreaterThanOrEqual(5000);
    expect(jittered).toBeLessThanOrEqual(6000);
  });

  it("handles HTTP dates and longer server-requested delays", () => {
    const now = Date.UTC(2026, 9, 1);
    expect(getRealDebridDownloadRetryDelay(new RealDebridDownloadBackoffError(503, new Date(now + 120000).toUTCString(), now), 1, 0)).toBe(120000);
    expect(getRealDebridDownloadRetryDelay(new RealDebridDownloadBackoffError(429, null), 1, 0)).toBe(30000);
    expect(getRealDebridDownloadRetryDelay(new RealDebridDownloadBackoffError(503, "1e99"), 1, 0)).toBe(5000);
  });

  it("isolates HTTP 503 after a rejected proxy segment attempt", async () => {
    const { internal, items, tasks } = fixture();
    internal.settings.proxyDownloadEnabled = true;
    internal.settings.proxyListPath = "test-proxies.txt";
    internal.settings.speedLimitEnabled = false;
    vi.mocked(downloadWithProxySegmentsInWorker).mockResolvedValue({ status: "fallback", reason: "origin_http_error", httpStatus: 503 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    await expect(internal.downloadToFile(tasks[0], "https://download.example.test/failing", items[0].targetPath, 65536)).rejects.toBeInstanceOf(RealDebridDownloadBackoffError);
    expect(downloadWithProxySegmentsInWorker).toHaveBeenCalledOnce();
    expect(tasks[1].abortController.signal.aborted).toBe(false);
    expect(internal.session.reconnectUntil).toBe(0);
  });

  it("keeps unlimited retries bounded in frequency and isolated after repeated errors", async () => {
    const { internal, items, tasks } = fixture(0);
    internal.debridService.unrestrictLink = async () => ({ fileName: items[0].fileName, directUrl: "https://download.example.test/failing", fileSize: 65536, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    for (let attempt = 1; attempt <= 20; attempt++) {
      const before = Date.now();
      internal.retryAfterByItem.delete(items[0].id);
      await internal.processItem(tasks[0]);
      expect(items[0].status).toBe("queued");
      const delay = internal.retryAfterByItem.get(items[0].id) - before;
      expect(delay).toBeGreaterThanOrEqual(Math.min(60000, 5000 * 2 ** Math.min(4, attempt - 1)));
      expect(tasks[1].abortController.signal.aborted).toBe(false);
      expect(internal.session.reconnectUntil).toBe(0);
    }
  });
});
