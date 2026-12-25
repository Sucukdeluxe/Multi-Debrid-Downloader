import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRapidgatorOnline, setRapidgatorCheckPacer } from "../src/main/debrid";
import { configureNetworkProxy, createAddressDispatcher, shutdownNetworkProxy } from "../src/main/network-proxy";
import { RapidgatorCheckPacer, type RapidgatorCheckPacerOptions } from "../src/main/rapidgator-check-pacer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const originalFetch = globalThis.fetch;
const cleanups: Array<() => Promise<void> | void> = [];
const link = "https://rapidgator.net/file/0123456789abcdef0123456789abcdef/show.part01.rar.html";

afterEach(async () => {
  setRapidgatorCheckPacer(null);
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface FakeRoute { address: string; closed: boolean }

function createPacer(options: Partial<RapidgatorCheckPacerOptions> = {}): { pacer: RapidgatorCheckPacer; clock: { now: number }; routes: FakeRoute[]; state: { routeKey: string } } {
  const clock = { now: 1_000_000 };
  const routes: FakeRoute[] = [];
  const state = { routeKey: "direct" };
  const pacer = new RapidgatorCheckPacer({
    resolveAddresses: async () => ["10.0.0.1", "10.0.0.2"],
    createDispatcher: (address) => {
      const route = { address, closed: false, close: async () => { route.closed = true; } };
      routes.push(route);
      return route as never;
    },
    routeKey: () => state.routeKey,
    now: () => clock.now,
    wait: async (ms) => { clock.now += ms; },
    ...options
  });
  return { pacer, clock, routes, state };
}

async function acquireMany(pacer: RapidgatorCheckPacer, clock: { now: number }, count: number): Promise<Array<{ at: number; address: string }>> {
  const taken: Array<{ at: number; address: string }> = [];
  for (let index = 0; index < count; index += 1) {
    const lane = await pacer.acquire();
    taken.push({ at: clock.now, address: (lane.dispatcher as unknown as FakeRoute | undefined)?.address ?? "" });
    lane.report("ok");
  }
  return taken;
}

function mostWithinOneSecond(times: number[]): number {
  return Math.max(...times.map((start) => times.filter((time) => time >= start && time < start + 1_000).length));
}

describe("Rapidgator check pacing", () => {
  it("shares 400 checks evenly between both addresses and finishes in about eight seconds", async () => {
    const { pacer, clock } = createPacer();
    const startedAt = clock.now;
    const taken = await acquireMany(pacer, clock, 400);

    expect(clock.now - startedAt).toBeLessThan(8_000);
    for (const address of ["10.0.0.1", "10.0.0.2"]) {
      const times = taken.filter((entry) => entry.address === address).map((entry) => entry.at);
      expect(times).toHaveLength(200);
      expect(mostWithinOneSecond(times.filter((time) => time > startedAt + 1_000))).toBeLessThanOrEqual(30);
    }
  });

  it("keeps one address below the limit when only one is known", async () => {
    const { pacer, clock } = createPacer({ resolveAddresses: async () => ["10.0.0.1"] });
    const startedAt = clock.now;
    const taken = await acquireMany(pacer, clock, 120);

    expect(mostWithinOneSecond(taken.map((entry) => entry.at).filter((time) => time > startedAt + 1_000))).toBeLessThanOrEqual(30);
    expect(clock.now - startedAt).toBeGreaterThan(3_500);
  });

  it("uses the normal route when the addresses cannot be resolved", async () => {
    const { pacer, clock, routes } = createPacer({ resolveAddresses: async () => { throw new Error("ENOTFOUND"); } });
    const taken = await acquireMany(pacer, clock, 3);

    expect(taken.map((entry) => entry.address)).toEqual(["", "", ""]);
    expect(routes).toHaveLength(0);
  });

  it("pauses an address that asks for a break and keeps using the other one", async () => {
    const { pacer, clock } = createPacer();
    const first = await pacer.acquire();
    const paused = (first.dispatcher as unknown as FakeRoute).address;
    const startedAt = clock.now;
    first.report("throttled");

    const taken = await acquireMany(pacer, clock, 20);
    const early = taken.filter((entry) => entry.at < startedAt + 900);
    expect(early.length).toBeGreaterThan(0);
    expect(early.every((entry) => entry.address !== paused)).toBe(true);
  });

  it("avoids an address that does not answer and returns to it later", async () => {
    const { pacer, clock } = createPacer();
    const first = await pacer.acquire();
    const broken = (first.dispatcher as unknown as FakeRoute).address;
    first.report("failed");

    expect((await acquireMany(pacer, clock, 10)).every((entry) => entry.address !== broken)).toBe(true);
    clock.now += 120_000;
    expect((await acquireMany(pacer, clock, 4)).some((entry) => entry.address === broken)).toBe(true);
  });

  it("falls back to the normal route while no address answers", async () => {
    const { pacer } = createPacer();
    const first = await pacer.acquire();
    const second = await pacer.acquire();
    first.report("failed");
    second.report("failed");

    expect((await pacer.acquire()).dispatcher).toBeUndefined();
  });

  it("replaces its connections when the proxy settings change", async () => {
    const { pacer, routes, state } = createPacer();
    await pacer.acquire();
    state.routeKey = "proxy";
    await pacer.acquire();

    expect(routes).toHaveLength(4);
    expect(routes.slice(0, 2).every((route) => route.closed)).toBe(true);
    expect(routes.slice(2).some((route) => route.closed)).toBe(false);
  });

  it("stops waiting when the check is cancelled", async () => {
    const controller = new AbortController();
    const { pacer } = createPacer({ now: () => 5_000, wait: undefined });
    for (let index = 0; index < 16; index += 1) await pacer.acquire();
    const waiting = pacer.acquire(controller.signal);
    controller.abort("shutdown");
    await expect(waiting).rejects.toThrow(/aborted/);
  });
});

describe("Rapidgator check requests", () => {
  it("sends the check through the assigned address and reports a rejection back", async () => {
    vi.useFakeTimers();
    try {
      const reports: string[] = [];
      const dispatchers = ["first", "second"];
      const seen: unknown[] = [];
      setRapidgatorCheckPacer({
        acquire: async () => ({ dispatcher: dispatchers[seen.length] as never, report: (outcome: string) => reports.push(outcome) })
      } as never);
      globalThis.fetch = (async (_url: unknown, init: { dispatcher?: unknown }) => {
        seen.push(init.dispatcher);
        if (seen.length === 1) return new Response("", { status: 429 });
        const response = new Response("<title>Download file show.part01.rar</title>File size: <strong>1 GB</strong>", { status: 200, headers: { "Content-Type": "text/html" } });
        Object.defineProperty(response, "url", { value: link });
        return response;
      }) as typeof fetch;

      const pending = checkRapidgatorOnline(link);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await pending).toEqual({ online: true, fileName: "show.part01.rar", fileSizeBytes: 1024 ** 3 });
      expect(seen).toEqual(["first", "second"]);
      expect(reports).toEqual(["throttled", "ok"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function listen(server: http.Server, host: string): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return (server.address() as AddressInfo).port;
}

describe("connections to a fixed address", () => {
  it("connects to the given address and keeps the host name", async () => {
    const hosts: string[] = [];
    const port = await listen(http.createServer((request, response) => {
      hosts.push(String(request.headers.host));
      response.end("direct");
    }), "127.0.0.1");
    const dispatcher = createAddressDispatcher("127.0.0.1", (host) => host === "files.invalid");
    cleanups.push(() => dispatcher!.close());

    const response = await fetch(`http://files.invalid:${port}/a`, { dispatcher } as RequestInit);
    expect(await response.text()).toBe("direct");
    expect(hosts).toEqual([`files.invalid:${port}`]);
  });

  it("stays behind the configured proxy", async () => {
    const targetPort = await listen(http.createServer((_request, response) => { response.end("through proxy"); }), "127.0.0.1");
    const tunnels: string[] = [];
    const proxy = http.createServer((_request, response) => { response.statusCode = 405; response.end(); });
    proxy.on("connect", (request, socket) => {
      tunnels.push(String(request.url));
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    const proxyPort = await listen(proxy, "127.0.0.1");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rg-pacer-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, `127.0.0.1:${proxyPort}\n`);
    cleanups.push(() => shutdownNetworkProxy());
    expect(configureNetworkProxy({ proxyDownloadEnabled: true, proxyListPath, proxyApiProxyIndex: 1 }).status).toBe("active");
    const dispatcher = createAddressDispatcher("192.0.2.7", (host) => host === "files.invalid");
    cleanups.push(() => dispatcher!.destroy());

    const response = await fetch(`http://files.invalid:${targetPort}/a`, { dispatcher } as RequestInit);
    expect(await response.text()).toBe("through proxy");
    expect(tunnels).toContain(`192.0.2.7:${targetPort}`);
  });

  it("offers no connection of its own while the proxy is unavailable", async () => {
    cleanups.push(() => shutdownNetworkProxy());
    expect(configureNetworkProxy({ proxyDownloadEnabled: true, proxyListPath: path.join(os.tmpdir(), "missing-proxies-rg.txt"), proxyApiProxyIndex: 1 }).status).toBe("blocked");
    expect(createAddressDispatcher("192.0.2.7", () => true)).toBeNull();
  });
});
