import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  downloadWithProxySegments,
  SharedProxyCoordinator,
  type ProxyEndpoint
} from "../src/main/proxy-segmented-download";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function createConnectProxy(username: string, delayChunkMs = 0, chunkLimitBytes = 65536): Promise<{ port: number; line: string }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on("connect", (req, clientSocket, head) => {
    const [host, rawPort] = String(req.url || "").split(":");
    const upstream = net.connect(Number(rawPort || 80), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      if (delayChunkMs <= 0) {
        upstream.pipe(clientSocket);
      } else {
        let queue = Buffer.alloc(0);
        let ended = false;
        let timer: ReturnType<typeof setInterval> | null = null;
        const stop = () => {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
        };
        const pump = () => {
          if (clientSocket.destroyed) {
            stop();
            upstream.destroy();
            return;
          }
          if (queue.length > 0) {
            const slice = queue.subarray(0, Math.min(chunkLimitBytes, queue.length));
            queue = queue.subarray(slice.length);
            clientSocket.write(slice);
            if (queue.length < chunkLimitBytes * 2) upstream.resume();
          } else if (ended) {
            stop();
            clientSocket.end();
          }
        };
        timer = setInterval(pump, delayChunkMs);
        upstream.on("data", (buf: Buffer) => {
          queue = Buffer.concat([queue, buf]);
          if (queue.length >= chunkLimitBytes * 4) upstream.pause();
        });
        upstream.on("end", () => { ended = true; });
        upstream.on("close", () => { ended = true; });
        clientSocket.on("close", () => { stop(); upstream.destroy(); });
        clientSocket.on("error", () => { stop(); upstream.destroy(); });
      }
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  const port = await listenServer(server);
  cleanups.push(() => closeServer(server));
  return { port, line: `http://${username}:pw@127.0.0.1:${port}` };
}

async function createRangeOrigin(payload: Buffer): Promise<{ url: string }> {
  const server = http.createServer((req, res) => {
    const rangeHeader = String(req.headers.range || "");
    const match = /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader);
    if (!match) {
      res.writeHead(200, { "Content-Length": payload.length, "Accept-Ranges": "bytes" });
      res.end(payload);
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(payload.length - 1, Number(match[2]));
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${payload.length}`,
      "Content-Length": slice.length,
      "Accept-Ranges": "bytes"
    });
    res.end(slice);
  });
  const port = await listenServer(server);
  cleanups.push(() => closeServer(server));
  return { url: `http://127.0.0.1:${port}/file.bin` };
}

describe("proxy slow-segment stall guard, non-overlapping tail split, and proxy scoring", () => {
  it("aborts a trickling proxy segment and retries on a fast proxy with byte-exact SHA-256 and readback", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-slow-guard-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const payload = crypto.randomBytes(512 * 1024);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");
    const origin = await createRangeOrigin(payload);

    const trickle1 = await createConnectProxy("trickle1", 80, 1024);
    const trickle2 = await createConnectProxy("trickle2", 80, 1024);
    const fast1 = await createConnectProxy("fast1", 0);
    const fast2 = await createConnectProxy("fast2", 0);
    const fast3 = await createConnectProxy("fast3", 0);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, [fast1.line, trickle1.line, trickle2.line, fast2.line, fast3.line].join("\n"), "utf8");

    const targetPath = path.join(root, "out.bin");
    const controller = new AbortController();
    const result = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath,
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 128 * 1024,
      signal: controller.signal,
      verifyDiskReadback: true,
      slowSegmentGraceMs: 220,
      slowSegmentMinBps: 128 * 1024,
      slowSegmentMinRemainingBytes: 16 * 1024
    });

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.totalBytes).toBe(payload.length);
      expect((result.stats?.slowSegmentAborts || 0)).toBeGreaterThanOrEqual(1);
    }
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
    expect(actualHash).toBe(expectedHash);
  }, 15_000);

  it("steals the upper half of a lagging tail segment via standby worker without overlapping writes or progress drift", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-tail-split-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const payload = crypto.randomBytes(1024 * 1024);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");
    const origin = await createRangeOrigin(payload);

    const fast0 = await createConnectProxy("fast0", 0);
    const slowMid = await createConnectProxy("mid1", 25, 8 * 1024);
    const fast1 = await createConnectProxy("fastA", 0);
    const fast2 = await createConnectProxy("fastB", 0);
    const fast3 = await createConnectProxy("fastC", 0);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, [fast0.line, slowMid.line, fast1.line, fast2.line, fast3.line].join("\n"), "utf8");

    const targetPath = path.join(root, "split.bin");
    let reportedBytes = 0;
    const result = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath,
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 512 * 1024,
      signal: new AbortController().signal,
      verifyDiskReadback: true,
      slowSegmentGraceMs: 60_000,
      tailSplitAfterMs: 120,
      tailSplitMinRemainingBytes: 128 * 1024,
      tailSplitMinSliceBytes: 64 * 1024,
      tailSplitHeadroomBytes: 32 * 1024,
      tailSplitAlignBytes: 16 * 1024,
      tailSplitMinEtaMs: 200,
      onProgress: (delta) => {
        reportedBytes += delta;
      }
    });

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.totalBytes).toBe(payload.length);
      expect((result.stats?.tailSplits || 0)).toBeGreaterThanOrEqual(1);
    }
    expect(reportedBytes).toBe(payload.length);
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
    expect(actualHash).toBe(expectedHash);
  }, 15_000);

  it("stops aborting after max slow-segment aborts so a genuinely slow origin still finishes cleanly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-slow-origin-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const payload = crypto.randomBytes(128 * 1024);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");
    const origin = await createRangeOrigin(payload);

    const p1 = await createConnectProxy("slowA", 15, 8 * 1024);
    const p2 = await createConnectProxy("slowB", 15, 8 * 1024);
    const p3 = await createConnectProxy("slowC", 15, 8 * 1024);
    const p4 = await createConnectProxy("slowD", 15, 8 * 1024);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, [p1.line, p2.line, p3.line, p4.line].join("\n"), "utf8");

    const targetPath = path.join(root, "slow-ok.bin");
    const result = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath,
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 64 * 1024,
      signal: new AbortController().signal,
      slowSegmentGraceMs: 100,
      slowSegmentMinBps: 50 * 1024 * 1024,
      slowSegmentMinRemainingBytes: 4 * 1024
    });

    expect(result.status).toBe("completed");
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
    expect(actualHash).toBe(expectedHash);
  }, 15_000);

  it("prefers measured fast proxies on tail segments and cools down proven slow turtles", async () => {
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(8);
    const signal = new AbortController().signal;
    const proxies: ProxyEndpoint[] = Array.from({ length: 8 }, (_, id) => ({
      id,
      url: `http://127.0.0.1:${30000 + id}`,
      authorization: "",
      username: "",
      password: "",
      hostname: "127.0.0.1",
      port: 30000 + id
    }));
    coordinator.registerGroup("g1", "https://cdn.example.test");

    const measuredFast: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const lease = await coordinator.acquire("pool", "g1", proxies, new Set(measuredFast.map((id) => `${proxies[id].url}\0`)), signal);
      measuredFast.push(lease!.proxy.id);
      lease!.release({
        succeeded: true,
        transferredBytes: 8 * 1024 * 1024,
        durationMs: 400
      });
    }
    const slowLease = await coordinator.acquire("pool", "g1", proxies, new Set(measuredFast.map((id) => `${proxies[id].url}\0`)), signal);
    const slowId = slowLease!.proxy.id;
    slowLease!.release({
      succeeded: true,
      transferredBytes: 8 * 1024 * 1024,
      durationMs: 16_000
    });

    expect(coordinator.snapshot().coolingProxies).toBeGreaterThanOrEqual(1);

    const chosenForTail: number[] = [];
    for (let step = 0; step < 10; step += 1) {
      const lease = await coordinator.acquire("pool", "g1", proxies, new Set(), signal, true);
      chosenForTail.push(lease!.proxy.id);
      lease!.release({ succeeded: true, transferredBytes: 8 * 1024 * 1024, durationMs: 400 });
    }
    expect(chosenForTail.includes(slowId)).toBe(false);
    expect(chosenForTail.every((id) => measuredFast.includes(id))).toBe(true);
  });

  it("keeps byte-exact SHA-256 and exact progress when a split segment fails mid-stream and retries only its shrunk range", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-split-retry-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const payload = crypto.randomBytes(1024 * 1024);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");
    const origin = await createRangeOrigin(payload);

    const dropAfterSlow = await createConnectProxy("slowdrop", 30, 8 * 1024);
    const fast0 = await createConnectProxy("f0", 0);
    const fast1 = await createConnectProxy("f1", 0);
    const fast2 = await createConnectProxy("f2", 0);
    const fast3 = await createConnectProxy("f3", 0);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, [fast0.line, dropAfterSlow.line, fast1.line, fast2.line, fast3.line].join("\n"), "utf8");

    const targetPath = path.join(root, "split-retry.bin");
    let reportedBytes = 0;
    const result = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath,
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 512 * 1024,
      signal: new AbortController().signal,
      verifyDiskReadback: true,
      slowSegmentGraceMs: 220,
      slowSegmentMinBps: 512 * 1024,
      slowSegmentMinRemainingBytes: 16 * 1024,
      tailSplitAfterMs: 100,
      tailSplitMinRemainingBytes: 256 * 1024,
      tailSplitMinSliceBytes: 64 * 1024,
      tailSplitHeadroomBytes: 128 * 1024,
      tailSplitAlignBytes: 16 * 1024,
      tailSplitMinEtaMs: 150,
      onProgress: (delta) => {
        reportedBytes += delta;
      }
    });

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.totalBytes).toBe(payload.length);
      expect((result.stats?.tailSplits || 0)).toBeGreaterThanOrEqual(1);
      expect((result.stats?.slowSegmentAborts || 0)).toBeGreaterThanOrEqual(1);
    }
    expect(reportedBytes).toBe(payload.length);
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
    expect(actualHash).toBe(expectedHash);
  }, 15_000);

  it("keeps slow guard and tail split active when throttle callback is always wired but isSpeedLimited returns false, and suppresses both when true", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-speed-limit-cb-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const payload = crypto.randomBytes(512 * 1024);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");
    const origin = await createRangeOrigin(payload);

    const trickle = await createConnectProxy("trickleCb", 60, 1024);
    const fast1 = await createConnectProxy("fastCb1", 0);
    const fast2 = await createConnectProxy("fastCb2", 0);
    const fast3 = await createConnectProxy("fastCb3", 0);
    const fast4 = await createConnectProxy("fastCb4", 0);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, [fast1.line, trickle.line, fast2.line, fast3.line, fast4.line].join("\n"), "utf8");

    const unlimitedTarget = path.join(root, "unlimited.bin");
    const unlimitedRes = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath: unlimitedTarget,
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 128 * 1024,
      signal: new AbortController().signal,
      throttle: async () => {},
      isSpeedLimited: () => false,
      slowSegmentGraceMs: 180,
      slowSegmentMinBps: 128 * 1024,
      slowSegmentMinRemainingBytes: 16 * 1024
    });
    expect(unlimitedRes.status).toBe("completed");
    if (unlimitedRes.status === "completed") {
      expect((unlimitedRes.stats?.slowSegmentAborts || 0)).toBeGreaterThanOrEqual(1);
    }
    expect(crypto.createHash("sha256").update(fs.readFileSync(unlimitedTarget)).digest("hex")).toBe(expectedHash);

    const limitedProxyList = path.join(root, "proxies-limited.txt");
    const slowA = await createConnectProxy("limSlowA", 20, 4 * 1024);
    const slowB = await createConnectProxy("limSlowB", 20, 4 * 1024);
    const slowC = await createConnectProxy("limSlowC", 20, 4 * 1024);
    const slowD = await createConnectProxy("limSlowD", 20, 4 * 1024);
    fs.writeFileSync(limitedProxyList, [slowA.line, slowB.line, slowC.line, slowD.line].join("\n"), "utf8");

    const limitedTarget = path.join(root, "limited.bin");
    const limitedRes = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath: limitedTarget,
      proxyListPath: limitedProxyList,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 256 * 1024,
      signal: new AbortController().signal,
      throttle: async () => {},
      isSpeedLimited: () => true,
      slowSegmentGraceMs: 120,
      slowSegmentMinBps: 50 * 1024 * 1024,
      slowSegmentMinRemainingBytes: 4 * 1024,
      tailSplitAfterMs: 60,
      tailSplitMinRemainingBytes: 32 * 1024,
      tailSplitMinSliceBytes: 16 * 1024,
      tailSplitHeadroomBytes: 8 * 1024,
      tailSplitAlignBytes: 4 * 1024,
      tailSplitMinEtaMs: 50
    });
    expect(limitedRes.status).toBe("completed");
    if (limitedRes.status === "completed") {
      expect(limitedRes.stats?.slowSegmentAborts).toBeUndefined();
      expect(limitedRes.stats?.tailSplits).toBeUndefined();
    }
    expect(crypto.createHash("sha256").update(fs.readFileSync(limitedTarget)).digest("hex")).toBe(expectedHash);
  }, 15_000);

  it("aborts a proxy that starts fast and then collapses to a mid-segment trickle via sliding-window speed check", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-fast-then-stall-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const payload = crypto.randomBytes(512 * 1024);
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");
    const origin = await createRangeOrigin(payload);

    const burstThenStallServer = http.createServer((_req, res) => { res.writeHead(405).end(); });
    burstThenStallServer.on("connect", (req, clientSocket, head) => {
      const [host, rawPort] = String(req.url || "").split(":");
      const upstream = net.connect(Number(rawPort || 80), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        clientSocket.pipe(upstream);
        let sentFast = 0;
        let queue = Buffer.alloc(0);
        let ended = false;
        let timer: ReturnType<typeof setInterval> | null = null;
        const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
        const flushTrickle = () => {
          if (clientSocket.destroyed) { stop(); upstream.destroy(); return; }
          if (queue.length > 0) {
            const chunk = queue.subarray(0, Math.min(512, queue.length));
            queue = queue.subarray(chunk.length);
            clientSocket.write(chunk);
          } else if (ended) {
            stop();
            clientSocket.end();
          }
        };
        upstream.on("data", (buf: Buffer) => {
          if (sentFast < 180 * 1024) {
            const allow = Math.min(buf.length, 180 * 1024 - sentFast);
            sentFast += allow;
            clientSocket.write(buf.subarray(0, allow));
            if (allow < buf.length) {
              queue = Buffer.concat([queue, buf.subarray(allow)]);
              if (!timer) timer = setInterval(flushTrickle, 80);
            }
          } else {
            queue = Buffer.concat([queue, buf]);
            if (!timer) timer = setInterval(flushTrickle, 80);
          }
        });
        upstream.on("end", () => { ended = true; if (!timer && queue.length === 0) clientSocket.end(); });
        clientSocket.on("close", () => { stop(); upstream.destroy(); });
        clientSocket.on("error", () => { stop(); upstream.destroy(); });
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    const stallPort = await listenServer(burstThenStallServer);
    cleanups.push(() => closeServer(burstThenStallServer));

    const fast1 = await createConnectProxy("fBurst1", 0);
    const fast2 = await createConnectProxy("fBurst2", 0);
    const fast3 = await createConnectProxy("fBurst3", 0);
    const fast4 = await createConnectProxy("fBurst4", 0);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(
      proxyListPath,
      [fast1.line, `http://burststall:pw@127.0.0.1:${stallPort}`, fast2.line, fast3.line, fast4.line].join("\n"),
      "utf8"
    );

    const targetPath = path.join(root, "burst-stall.bin");
    const startedAt = Date.now();
    const result = await downloadWithProxySegments({
      directUrl: origin.url,
      targetPath,
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 256 * 1024,
      signal: new AbortController().signal,
      verifyDiskReadback: true,
      slowSegmentGraceMs: 240,
      slowSegmentMinBps: 128 * 1024,
      slowSegmentMinRemainingBytes: 16 * 1024,
      tailSplitAfterMs: 60_000
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect((result.stats?.slowSegmentAborts || 0)).toBeGreaterThanOrEqual(1);
    }
    expect(elapsedMs).toBeLessThan(3_000);
    expect(crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex")).toBe(expectedHash);
  }, 15_000);

  it("fast-fails a persistently 503 origin when no segment makes progress within originNoProgressBudgetMs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-503-fastfail-"));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));

    const totalSize = 512 * 1024;
    const server = http.createServer((req, res) => {
      const rangeHeader = String(req.headers.range || "");
      if (rangeHeader === "bytes=0-1") {
        res.writeHead(206, { "Content-Range": `bytes 0-1/${totalSize}`, "Content-Length": 2 });
        res.end(Buffer.from([1, 2]));
        return;
      }
      res.writeHead(503, { "Content-Length": 11 });
      res.end("Unavailable");
    });
    const port = await listenServer(server);
    cleanups.push(() => closeServer(server));

    const p1 = await createConnectProxy("p503a", 0);
    const p2 = await createConnectProxy("p503b", 0);
    const p3 = await createConnectProxy("p503c", 0);
    const p4 = await createConnectProxy("p503d", 0);
    const proxyListPath = path.join(root, "proxies.txt");
    fs.writeFileSync(proxyListPath, [p1.line, p2.line, p3.line, p4.line].join("\n"), "utf8");

    const startedAt = Date.now();
    const result = await downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${port}/dead-503.bin`,
      targetPath: path.join(root, "dead-503.bin"),
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      minSegmentBytes: 128 * 1024,
      originRetryBaseMs: 30,
      originRetryBudgetMs: 60_000,
      originNoProgressBudgetMs: 250,
      signal: new AbortController().signal
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result).toEqual({ status: "fallback", reason: "origin_http_error", httpStatus: 503 });
    expect(elapsedMs).toBeLessThan(3_000);
  }, 15_000);

  it("reduces unknown-proxy exploration from 1/8 to 1/32 once fast healthy pool exceeds 1.5x connection limit", async () => {
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(4);
    const signal = new AbortController().signal;
    const proxies: ProxyEndpoint[] = Array.from({ length: 30 }, (_, id) => ({
      id,
      url: `http://127.0.0.1:${31000 + id}`,
      authorization: "",
      username: "",
      password: "",
      hostname: "127.0.0.1",
      port: 31000 + id
    }));
    coordinator.registerGroup("gWarm", "https://cdn-warm.example.test");

    const warmIds = new Set<number>();
    for (let i = 0; i < 10; i += 1) {
      const lease = await coordinator.acquire("warmPool", "gWarm", proxies, new Set([...warmIds].map((id) => `${proxies[id].url}\0`)), signal);
      warmIds.add(lease!.proxy.id);
      lease!.release({ succeeded: true, transferredBytes: 16 * 1024 * 1024, durationMs: 500 });
    }

    let unknownPicks = 0;
    for (let step = 0; step < 32; step += 1) {
      const lease = await coordinator.acquire("warmPool", "gWarm", proxies, new Set(), signal, false);
      if (!warmIds.has(lease!.proxy.id)) {
        unknownPicks += 1;
        warmIds.add(lease!.proxy.id);
      }
      lease!.release({ succeeded: true, transferredBytes: 16 * 1024 * 1024, durationMs: 500 });
    }
    expect(unknownPicks).toBeLessThanOrEqual(2);
  });

  it("reports origin throttle state accurately via isOriginThrottled", () => {
    const coordinator = new SharedProxyCoordinator();
    coordinator.setConnectionLimit(8);
    coordinator.registerGroup("g503", "https://node-42.example.test");
    expect(coordinator.isOriginThrottled("https://node-42.example.test")).toBe(false);
    coordinator.reportOriginStatus(503, "https://node-42.example.test");
    expect(coordinator.isOriginThrottled("https://node-42.example.test")).toBe(true);
    expect(coordinator.isOriginThrottled("https://other-node.example.test")).toBe(false);
  });
});
