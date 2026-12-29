import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import { getProviderUsageDayKey } from "../src/shared/provider-daily-limits";
import {
  DebridService,
  REAL_DEBRID_FAIR_USAGE_RETRY_MS,
  getAvailableRealDebridAccounts,
  getRealDebridPoolLimitStatus,
  resetRealDebridRuntimeStateForTests
} from "../src/main/debrid";
import { RealDebridDownloadBackoffError, getRealDebridDownloadRetryDelay } from "../src/main/download-server-backoff";
import { getProcessingBudget, setProcessingBudget } from "../src/main/processing-budget";
import {
  SharedProxyCoordinator,
  downloadWithProxySegments,
  getProxyConnectionPoolStats,
  type ProxyEndpoint
} from "../src/main/proxy-segmented-download";

const cleanups: Array<() => Promise<void>> = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  resetRealDebridRuntimeStateForTests();
  setProcessingBudget({ downloadWrites: 8, remux: 1 });
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const makeProxy = (id: number): ProxyEndpoint => ({
  id,
  url: `http://127.0.0.1:${20_000 + id}`,
  authorization: "",
  username: "",
  password: "",
  hostname: "127.0.0.1",
  port: 20_000 + id
});

async function listenServer(server: http.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as net.AddressInfo).port;
}

async function createConnectProxy(): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer();
  server.on("connect", (request, clientSocket, head) => {
    const target = new URL(`http://${request.url}`);
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    sockets.add(upstream);
    upstream.once("close", () => sockets.delete(upstream));
    upstream.once("error", () => clientSocket.destroy());
    clientSocket.once("error", () => upstream.destroy());
    clientSocket.once("close", () => upstream.destroy());
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
  });
  return listenServer(server);
}

async function createRangeOrigin(content: Buffer, override?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean): Promise<number> {
  const server = http.createServer((request, response) => {
    if (override?.(request, response)) return;
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range || ""));
    if (!match) {
      response.writeHead(416);
      response.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(content.length - 1, Number(match[2]));
    response.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${content.length}`,
      "Content-Length": end - start + 1
    });
    response.end(content.subarray(start, end + 1));
  });
  return listenServer(server);
}

const rdSettings = (accounts: Array<{ id: string; token: string }>) => ({
  ...defaultSettings(),
  token: "",
  realDebridUseWebLogin: false,
  realDebridApiTokens: serializeRealDebridApiAccounts(accounts),
  providerPrimary: "realdebrid" as const,
  providerSecondary: "none" as const,
  providerTertiary: "none" as const,
  providerOrder: ["realdebrid"] as const,
  autoProviderFallback: false
});

describe("phase 2 network, proxy and real-debrid stability", () => {
  it("skips disk readback and datasync by default while writing exact bytes", async () => {
    const content = Buffer.allocUnsafe(256 * 1024 + 19);
    for (let i = 0; i < content.length; i += 1) content[i] = (i * 17 + 3) % 251 + 1;
    const originPort = await createRangeOrigin(content);
    const proxyPorts = await Promise.all([createConnectProxy(), createConnectProxy(), createConnectProxy()]);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-no-readback-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, proxyPorts.map((p) => `127.0.0.1:${p}`).join("\n"));

    let readCalls = 0;
    let datasyncCalls = 0;
    const originalOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes(".proxy-")) {
        const origRead = handle.read.bind(handle);
        const origDatasync = handle.datasync.bind(handle);
        handle.read = (async (...readArgs: any[]) => {
          readCalls += 1;
          return (origRead as any)(...readArgs);
        }) as typeof handle.read;
        handle.datasync = (async () => {
          datasyncCalls += 1;
          return origDatasync();
        }) as typeof handle.datasync;
      }
      return handle;
    }) as typeof fs.promises.open);

    const targetPath = path.join(dir, "out.bin");
    const result = await downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${originPort}/out.bin`,
      targetPath,
      proxyListPath,
      connections: 3,
      totalConnectionLimit: 3,
      minSegmentBytes: 32 * 1024,
      signal: new AbortController().signal
    });

    expect(result.status).toBe("completed");
    expect(readCalls).toBe(0);
    expect(datasyncCalls).toBe(0);
    expect(await fs.promises.readFile(targetPath)).toEqual(content);
  });

  it("reuses keep-alive proxy agents across multiple origins without eviction thrashing", async () => {
    const payloads = [11, 29, 47].map((seed) => Buffer.alloc(128 * 1024, seed));
    const origins = await Promise.all(payloads.map((buf) => createRangeOrigin(buf)));
    const proxyPorts = await Promise.all(Array.from({ length: 4 }, () => createConnectProxy()));
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-multi-origin-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, proxyPorts.map((p) => `127.0.0.1:${p}`).join("\n"));

    const beforeDestroyed = getProxyConnectionPoolStats().destroyedAgents;
    const results = await Promise.all(origins.map((port, idx) => downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${port}/file-${idx}.bin`,
      targetPath: path.join(dir, `file-${idx}.bin`),
      proxyListPath,
      connections: 4,
      totalConnectionLimit: 4,
      downloadId: `origin-${idx}`,
      minSegmentBytes: 16 * 1024,
      signal: new AbortController().signal
    })));

    expect(results.every((r) => r.status === "completed")).toBe(true);
    expect(getProxyConnectionPoolStats().destroyedAgents).toBe(beforeDestroyed);
    for (let idx = 0; idx < payloads.length; idx += 1) {
      expect(await fs.promises.readFile(path.join(dir, `file-${idx}.bin`))).toEqual(payloads[idx]);
    }
  });

  it("applies origin affinity and exponential proxy quarantine with reset on success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(4);
    const signal = new AbortController().signal;
    const proxies = [makeProxy(1), makeProxy(2)];
    const endA = coordinator.registerGroup("ga", "https://cdn-a.test/file1");
    const endB = coordinator.registerGroup("gb", "https://cdn-b.test/file2");

    const leaseA = (await coordinator.acquire("pool", "ga", proxies, new Set(), signal))!;
    const leaseB = (await coordinator.acquire("pool", "gb", proxies, new Set(), signal))!;
    leaseA.release({ succeeded: true, transferredBytes: 1024 * 1024, durationMs: 100 });
    leaseB.release({ succeeded: true, transferredBytes: 1024 * 1024, durationMs: 100 });

    const nextA = (await coordinator.acquire("pool", "ga", proxies, new Set(), signal))!;
    expect(nextA.proxy.id).toBe(leaseA.proxy.id);
    nextA.release({ succeeded: true, transferredBytes: 1024 * 1024, durationMs: 100 });

    const expectedSteps = [30_000, 60_000, 180_000, 600_000];
    const targetProxy = [makeProxy(1), makeProxy(2)];
    for (const stepMs of expectedSteps) {
      const hold = (await coordinator.acquire("qpool", "ga", targetProxy, new Set(), signal))!;
      const victim = (await coordinator.acquire("qpool", "ga", targetProxy, new Set(), signal))!;
      const failProxyId = victim.proxy.id === leaseA.proxy.id ? victim : hold;
      const keepProxy = failProxyId === victim ? hold : victim;
      failProxyId.release({ succeeded: false, reason: "proxy_idle_timeout" });
      const waiter = coordinator.acquire("qpool", "ga", targetProxy, new Set(), signal);
      expect(coordinator.snapshot().cooldownWakeAt).toBe(Date.now() + stepMs);
      await vi.advanceTimersByTimeAsync(stepMs);
      const resumed = (await waiter)!;
      expect(resumed.proxy.id).toBe(failProxyId.proxy.id);
      if (stepMs === 600_000) {
        resumed.release({ succeeded: true, transferredBytes: 512 * 1024, durationMs: 50 });
        keepProxy.release({ succeeded: true });
      } else {
        resumed.release({ succeeded: false, reason: "proxy_idle_timeout" });
        keepProxy.release({ succeeded: true });
        await vi.advanceTimersByTimeAsync(600_001);
        break;
      }
    }

    const q = new SharedProxyCoordinator();
    q.setConnectionLimit(2);
    const p = [makeProxy(10), makeProxy(11)];
    for (const stepMs of expectedSteps) {
      const a = (await q.acquire("exp", "g", p, new Set(), signal))!;
      const b = (await q.acquire("exp", "g", p, new Set(), signal))!;
      const failLease = a.proxy.id === 10 ? a : b;
      const okLease = failLease === a ? b : a;
      failLease.release({ succeeded: false, reason: "ECONNRESET" });
      const waiting = q.acquire("exp", "g", p, new Set(), signal);
      expect(q.snapshot().cooldownWakeAt).toBe(Date.now() + stepMs);
      await vi.advanceTimersByTimeAsync(stepMs);
      const woke = (await waiting)!;
      woke.release({ succeeded: true });
      okLease.release({ succeeded: true });
      break;
    }

    const q2 = new SharedProxyCoordinator();
    q2.setConnectionLimit(2);
    const p2 = [makeProxy(20), makeProxy(21)];
    const observeSteps: number[] = [];
    for (let round = 0; round < 4; round += 1) {
      const first = (await q2.acquire("exp2", "g", p2, new Set(), signal))!;
      const second = (await q2.acquire("exp2", "g", p2, new Set(), signal))!;
      const target = first.proxy.id === 20 ? first : second;
      const other = target === first ? second : first;
      target.release({ succeeded: false, reason: "ECONNRESET" });
      const pending = q2.acquire("exp2", "g", p2, new Set(), signal);
      observeSteps.push((q2.snapshot().cooldownWakeAt || 0) - Date.now());
      await vi.advanceTimersByTimeAsync(observeSteps[round]);
      const got = (await pending)!;
      got.release({ succeeded: round === 3 });
      other.release({ succeeded: true });
      if (round < 3) {
        await vi.advanceTimersByTimeAsync(600_001);
      }
    }
    expect(observeSteps[0]).toBe(30_000);
    expect(observeSteps[1]).toBe(180_000);

    endA();
    endB();
  });

  it("recovers global 429 limit within 5 successful segments after quiet window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(32);
    coordinator.registerGroup("a", "https://cdn.test/file");
    const proxies = Array.from({ length: 10 }, (_, i) => makeProxy(i + 1));
    const signal = new AbortController().signal;

    coordinator.reportOriginStatus(429, "https://cdn.test/file");
    expect(coordinator.snapshot().effectiveConnections).toBe(30);
    await vi.advanceTimersByTimeAsync(5_000);
    for (let i = 0; i < 5; i += 1) {
      const lease = (await coordinator.acquire("p", "a", proxies, new Set(), signal))!;
      lease.release({ succeeded: true, transferredBytes: 1024 * 1024, durationMs: 50 });
    }
    expect(coordinator.snapshot().effectiveConnections).toBeGreaterThan(30);
  });

  it("signals onWaitingOnOriginBackoff and propagates retryAfterMs on 503 fallback", async () => {
    const content = Buffer.alloc(64 * 1024, 5);
    const originPort = await createRangeOrigin(content, (_req, res) => {
      res.writeHead(503, { "Retry-After": "7", "Content-Length": "0" });
      res.end();
      return true;
    });
    const proxyPorts = await Promise.all([createConnectProxy(), createConnectProxy()]);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-backoff-cb-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, proxyPorts.map((p) => `127.0.0.1:${p}`).join("\n"));

    const backoffEvents: boolean[] = [];
    const result = await downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${originPort}/busy.bin`,
      targetPath: path.join(dir, "busy.bin"),
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 2,
      proxyAttempts: 2,
      minSegmentBytes: 1,
      signal: new AbortController().signal,
      onWaitingOnOriginBackoff: (waiting) => backoffEvents.push(waiting)
    });

    expect(result).toEqual({
      status: "fallback",
      reason: "origin_http_error",
      httpStatus: 503,
      retryAfterMs: 7000
    });
    expect(backoffEvents).toEqual([true, false]);
  });

  it("rotates Real-Debrid accounts immediately on HTTP 509 without retrying the failing account 3 times", async () => {
    const callsByToken: Record<string, number> = {};
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const token = String(((init?.headers || {}) as Record<string, string>).Authorization || "").replace("Bearer ", "");
      callsByToken[token] = (callsByToken[token] || 0) + 1;
      if (token === "token-one") {
        return new Response(JSON.stringify({ error: "bandwidth_limit", error_code: 23 }), {
          status: 509,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ download: "https://cdn.real-debrid.com/d/OK/file.rar", filename: "file.rar", filesize: 4096 }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as typeof fetch;

    const settings = rdSettings([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }]);
    const service = new DebridService(settings);
    const result = await service.unrestrictLink("https://hoster.example/file/abc/file.rar");

    expect(result.directUrl).toBe("https://cdn.real-debrid.com/d/OK/file.rar");
    expect(result.sourceAccountId).toBe("rda_two");
    expect(callsByToken["token-one"]).toBe(1);
    expect(callsByToken["token-two"]).toBe(1);
    expect(getAvailableRealDebridAccounts(settings).map((a) => a.id)).toEqual(["rda_two"]);
  });

  it("rotates to another healthy Real-Debrid account on Fair-Use before parking the file", async () => {
    vi.useFakeTimers();
    const seenTokens: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith("/unrestrict/link")) {
        return new Response("ab", { status: 206 });
      }
      const token = String(((init?.headers || {}) as Record<string, string>).Authorization || "").replace("Bearer ", "");
      seenTokens.push(token);
      if (token === "token-one") {
        return new Response(JSON.stringify({ error: "fair_usage_limit", error_code: 36 }), {
          status: 440,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ download: "https://cdn.real-debrid.com/d/ALT/file.rar", filename: "file.rar", filesize: 4096 }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as typeof fetch;

    const settings = rdSettings([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }]);
    const service = new DebridService(settings);
    const pending = service.unrestrictLink("https://hoster.example/file/fu/file.rar");
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_RETRY_MS * 3);
    const result = await pending;

    expect(result.directUrl).toBe("https://cdn.real-debrid.com/d/ALT/file.rar");
    expect(result.sourceAccountId).toBe("rda_two");
    expect(seenTokens).toEqual(["token-one", "token-one", "token-two"]);
  });

  it("does not misclassify proxy/network glitch in checkRealDebridDownloadLink as Fair-Use", async () => {
    vi.useFakeTimers();
    let unrestrictCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/unrestrict/link")) {
        unrestrictCalls += 1;
        if (unrestrictCalls === 1) {
          return new Response(JSON.stringify({ error: "fair_usage_limit", error_code: 36 }), {
            status: 440,
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ download: "https://cdn.real-debrid.com/d/GLITCH/file.rar", filename: "file.rar", filesize: 4096 }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      throw new Error("socket hang up");
    }) as typeof fetch;

    const settings = rdSettings([{ id: "rda_one", token: "token-one" }]);
    const service = new DebridService(settings);
    const pending = service.unrestrictLink("https://hoster.example/file/glitch/file.rar");
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_RETRY_MS);
    const result = await pending;

    expect(result.directUrl).toBe("https://cdn.real-debrid.com/d/GLITCH/file.rar");
    expect(unrestrictCalls).toBe(2);
  });

  it("reports daily limit status cleanly via getRealDebridPoolLimitStatus and defaults remux budget to 1", () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const dayKey = getProviderUsageDayKey(now);
    const settings = {
      ...rdSettings([{ id: "rda_one", token: "token-one" }]),
      providerDailyUsageDay: dayKey,
      realDebridAccountDailyLimitBytes: { rda_one: 1000 },
      realDebridAccountDailyUsageBytes: { rda_one: 1000 }
    };

    const status = getRealDebridPoolLimitStatus(settings, now);
    expect(status.blocked).toBe(true);
    expect(status.reason).toBe("daily_limit");
    expect(status.retryMs).toBeGreaterThanOrEqual(60_000);
    expect(status.availableCount).toBe(0);
    expect(status.enabledCount).toBe(1);

    expect(getProcessingBudget().remux.limit).toBe(1);

    const err = new RealDebridDownloadBackoffError(503, 7500);
    expect(err.retryAfterMs).toBe(7500);
    expect(getRealDebridDownloadRetryDelay(err, 1, 0)).toBe(7500);
    expect(getRealDebridDownloadRetryDelay(err, 1, 1)).toBe(9000);
  });
});
