import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DownloadManager } from "../src/main/download-manager";
import { resetRealDebridServerGate, takeRealDebridServerTurn } from "../src/main/realdebrid-server-gate";
import { createStoragePaths, emptySession } from "../src/main/storage";

const FIRST = "https://one.download.example.test/d/a";
const SECOND = "https://two.download.example.test/d/b";
const signal = new AbortController().signal;

describe("hold for a download server that refuses connections", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    resetRealDebridServerGate();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetRealDebridServerGate();
  });

  const refuse = async (url: string, times: number): Promise<void> => {
    for (let index = 0; index < times; index += 1) (await takeRealDebridServerTurn(url, signal))!.refused();
  };
  const watch = (url: string, maxWaitMs?: number) => {
    const state: { turn?: Awaited<ReturnType<typeof takeRealDebridServerTurn>>; waits: number[] } = { waits: [] };
    void takeRealDebridServerTurn(url, signal, (ms) => state.waits.push(ms), maxWaitMs).then((turn) => { state.turn = turn; });
    return state;
  };

  it("never delays connections while the server answers", async () => {
    for (let index = 0; index < 500; index += 1) {
      const turn = await takeRealDebridServerTurn(FIRST, signal);
      if (index % 3 === 0) turn!.refused();
      else turn!.answered();
    }
    expect(Date.now()).toBe(new Date("2026-01-01T12:00:00Z").getTime());
  });

  it("sends a single file ahead after three refusals and lets everyone follow its success", async () => {
    await refuse(FIRST, 3);
    const files = Array.from({ length: 10 }, () => watch(FIRST));
    const elsewhere = watch(SECOND);
    await vi.advanceTimersByTimeAsync(0);
    expect(elsewhere.turn).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(files.filter((file) => file.turn)).toHaveLength(0);
    expect(files[0].waits[0]).toBe(2_000);
    await vi.advanceTimersByTimeAsync(200);
    expect(files.filter((file) => file.turn)).toHaveLength(1);
    files.find((file) => file.turn)!.turn!.answered();
    await vi.advanceTimersByTimeAsync(0);
    expect(files.filter((file) => file.turn)).toHaveLength(10);
  });

  it("waits longer after each refused trial, but never more than ten seconds", async () => {
    await refuse(FIRST, 3);
    const gaps: number[] = [];
    let since = Date.now();
    for (let index = 0; index < 6; index += 1) {
      const file = watch(FIRST);
      while (!file.turn) await vi.advanceTimersByTimeAsync(100);
      gaps.push(Date.now() - since);
      since = Date.now();
      file.turn.refused();
    }
    expect(gaps).toEqual([2_000, 4_000, 8_000, 10_000, 10_000, 10_000]);
  });

  it("does not extend the hold for connections that were already on their way", async () => {
    const early = await Promise.all(Array.from({ length: 10 }, () => takeRealDebridServerTurn(FIRST, signal)));
    for (const turn of early) turn!.refused();
    const file = watch(FIRST);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(file.turn).toBeTruthy();
  });

  it("passes the trial on when the file is stopped, and gives the slot back after a while", async () => {
    await refuse(FIRST, 3);
    const [first, second] = [watch(FIRST), watch(FIRST)];
    const impatient = watch(FIRST, 1_000);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(impatient.turn).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.turn).toBeTruthy();
    expect(second.turn).toBeUndefined();
    first.turn!.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.turn).toBeTruthy();
  });

  it("ends the wait when the download is cancelled", async () => {
    await refuse(FIRST, 3);
    const controller = new AbortController();
    const waiting = takeRealDebridServerTurn(FIRST, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBeNull();
  });
});

describe("downloads from a server that limits new connections", () => {
  const roots: string[] = [];
  const managers: DownloadManager[] = [];
  const servers: http.Server[] = [];

  beforeEach(() => resetRealDebridServerGate());
  afterEach(() => {
    for (const manager of managers.splice(0)) manager.prepareForShutdown();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    resetRealDebridServerGate();
  });

  it("recovers by itself instead of keeping the server locked with new attempts", async () => {
    const WINDOW_MS = 3_000;
    const LIMIT = 14;
    const payload = Buffer.alloc(300_000, 41);
    const attempts: number[] = [];
    let refused = 0;
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "Content-Length": payload.length, "Accept-Ranges": "bytes", "Content-Type": "application/octet-stream", Connection: "close" });
      setTimeout(() => response.end(payload), 100);
    });
    server.on("connection", (socket) => {
      const now = Date.now();
      attempts.push(now);
      if (attempts.filter((at) => now - at < WINDOW_MS).length > LIMIT) {
        refused += 1;
        socket.resetAndDestroy();
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const directUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/d`;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-rd-gate-"));
    roots.push(root);
    const manager = new DownloadManager({ ...defaultSettings(), token: "test-token", outputDir: path.join(root, "downloads"), extractDir: path.join(root, "extract"), autoExtract: false, enableIntegrityCheck: false, maxParallel: 10, retryLimit: 0 }, emptySession(), createStoragePaths(path.join(root, "state")));
    managers.push(manager);
    const internal = manager as any;
    let links = 0;
    internal.debridService.unrestrictLink = async (link: string) => ({ fileName: path.basename(link), directUrl: `${directUrl}/${++links}`, fileSize: payload.length, retriesUsed: 0, provider: "realdebrid", providerLabel: "Real-Debrid" });
    manager.addPackages([{ name: "test", links: Array.from({ length: 30 }, (_, index) => `https://example.test/file-${index}.bin`) }]);
    void manager.start();
    const items = (): any[] => Object.values(internal.session.items);
    const deadline = Date.now() + 40_000;
    let shownWait = "";
    while (Date.now() < deadline && items().some((item) => item.status !== "completed")) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      shownWait ||= items().find((item) => item.statusInfo?.reason === "connection" && item.statusInfo.seconds >= 1)?.fullStatus || "";
    }
    expect(items().filter((item) => item.status === "completed")).toHaveLength(30);
    expect(refused).toBeLessThan(100);
    expect(shownWait).toMatch(/Verbindungsfehler, neuer Versuch in \d+ s/);
  }, 60_000);
});
