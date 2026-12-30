import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { checkRealDebridAccount } from "../src/main/account-check";
import {
  configureNetworkProxy,
  getNetworkProxyDispatcherForIndex,
  resolveRealDebridAccountProxyIndex,
  shutdownNetworkProxy
} from "../src/main/network-proxy";
import { downloadWithProxySegments } from "../src/main/proxy-segmented-download";
import { RealDebridClient } from "../src/main/realdebrid";
import { normalizeSettings } from "../src/main/storage";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";

function createTestTlsCredentials(): { key: string; cert: string } {
  const derLen = (len: number): Buffer => {
    if (len < 0x80) return Buffer.from([len]);
    const bytes: number[] = [];
    for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const wrap = (tag: number, buf: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
  const seq = (parts: Buffer[]) => wrap(0x30, Buffer.concat(parts));
  const int = (v: Buffer) => wrap(0x02, v[0] & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
  const utc = (d: Date) => {
    const p = (n: number) => String(n).padStart(2, "0");
    return wrap(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, "ascii"));
  };
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const alg = seq([wrap(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])), Buffer.from([0x05, 0x00])]);
  const cn = seq([wrap(0x31, seq([wrap(0x06, Buffer.from([0x55, 0x04, 0x03])), wrap(0x0c, Buffer.from("127.0.0.1", "utf8"))]))]);
  const tbs = seq([wrap(0xa0, int(Buffer.from([2]))), int(crypto.randomBytes(8)), alg, cn, seq([utc(new Date(Date.now() - 60_000)), utc(new Date(Date.now() + 86_400_000))]), cn, publicKey.export({ type: "spki", format: "der" }) as Buffer]);
  const certDer = seq([tbs, alg, wrap(0x03, Buffer.concat([Buffer.from([0]), crypto.sign("sha256", tbs, privateKey)]))]);
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${certDer.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await shutdownNetworkProxy();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return (server.address() as net.AddressInfo).port;
}

async function startCountingProxy(options: {
  targetPort?: number;
  refuseTls?: () => boolean;
} = {}) {
  let connectCount = 0;
  let httpCount = 0;
  const server = http.createServer((req, res) => {
    httpCount += 1;
    const targetUrl = new URL(String(req.url || "http://127.0.0.1"));
    const upstream = http.request({
      host: targetUrl.hostname,
      port: options.targetPort ?? (Number(targetUrl.port) || 80),
      method: req.method,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: req.headers
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 200, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  server.on("connect", (request, socket, head) => {
    connectCount += 1;
    if (options.refuseTls?.()) {
      socket.end("HTTP/1.1 200 Connection Established\r\n\r\n", () => setTimeout(() => socket.destroy(), 15));
      return;
    }
    const [rawHost, rawPort] = String(request.url || "").split(":");
    const port = options.targetPort ?? (Number(rawPort) || 443);
    const upstream = net.connect(port, rawHost === "api.real-debrid.com" ? "127.0.0.1" : rawHost, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
  });
  const port = await listen(server);
  return {
    port,
    getConnectCount: () => connectCount,
    getHttpCount: () => httpCount,
    getTotalCount: () => connectCount + httpCount
  };
}

describe("single-IP segment sizing for 105 MiB RAR parts", () => {
  it("splits a 105 MiB file into 4 balanced segments under singleProxy mode", async () => {
    const totalSize = 105 * 1024 * 1024;
    const ranges: Array<{ start: number; end: number }> = [];
    const fillChunk = Buffer.alloc(256 * 1024, 0x5a);
    const origin = http.createServer((req, res) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""))!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), totalSize - 1);
      const len = end - start + 1;
      if (len > 2) ranges.push({ start, end });
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Content-Length": len
      });
      let remaining = len;
      const push = (): void => {
        while (remaining > 0) {
          const slice = remaining >= fillChunk.length ? fillChunk : fillChunk.subarray(0, remaining);
          remaining -= slice.length;
          if (!res.write(slice)) {
            res.once("drain", push);
            return;
          }
        }
        res.end();
      };
      push();
    });
    const originPort = await listen(origin);
    const proxy = await startCountingProxy({ targetPort: originPort });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-seg105-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, `user:pass@127.0.0.1:${proxy.port}`);
    const targetPath = path.join(dir, "part01.rar");

    const result = await downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${originPort}/part01.rar`,
      targetPath,
      proxyListPath,
      connections: 4,
      totalConnectionLimit: 4,
      reservedProxyIndex: 1,
      singleProxy: true,
      signal: new AbortController().signal
    });

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.connections).toBe(4);
      expect(result.totalBytes).toBe(totalSize);
    }
    expect(ranges.length).toBe(4);
    const lengths = ranges.map((r) => r.end - r.start + 1);
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(4 * 1024 * 1024);
  }, 30_000);
});

describe("per-account Real-Debrid proxy resolution and settings", () => {
  it("assigns distinct /24 proxy indices per account and respects explicit pins", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-acct-proxy-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, [
      "u:p@195.63.31.10:3129",
      "u:p@195.63.31.11:3129",
      "u:p@209.50.182.10:3129",
      "u:p@209.50.183.10:3129",
      "u:p@216.26.245.10:3129",
      "u:p@104.207.57.10:3129"
    ].join("\n"));

    const accounts = [
      { id: "rda_acct1", token: "tok1" },
      { id: "rda_acct2", token: "tok2" },
      { id: "rda_acct3", token: "tok3" },
      { id: "rda_acct4", token: "tok4" },
      { id: "rda_acct5", token: "tok5" }
    ];
    const baseSettings = {
      ...defaultSettings(),
      proxyDownloadEnabled: true,
      proxySingleIp: true,
      proxyListPath,
      proxyApiProxyIndex: 1,
      realDebridApiTokens: serializeRealDebridApiAccounts(accounts)
    };

    const resolved = accounts.map((a) => resolveRealDebridAccountProxyIndex(baseSettings, a.id));
    expect(resolved[0]).toBe(1);
    expect(new Set(resolved).size).toBe(5);
    expect(resolved).toEqual([1, 3, 4, 5, 6]);

    const pinnedSettings = {
      ...baseSettings,
      realDebridAccountProxyIndices: {
        rda_acct2: 6,
        rda_acct3: 5
      }
    };
    const pinnedResolved = accounts.map((a) => resolveRealDebridAccountProxyIndex(pinnedSettings, a.id));
    expect(pinnedResolved[0]).toBe(1);
    expect(pinnedResolved[1]).toBe(6);
    expect(pinnedResolved[2]).toBe(5);
    expect(new Set(pinnedResolved).size).toBe(5);

    const multiProxySettings = { ...baseSettings, proxySingleIp: false };
    expect(resolveRealDebridAccountProxyIndex(multiProxySettings, "rda_acct2")).toBe(1);
  });

  it("normalizes realDebridAccountProxyIndices cleanly in storage", () => {
    const accounts = [
      { id: "rda_valid1", token: "t1" },
      { id: "rda_valid2", token: "t2" }
    ];
    const normalized = normalizeSettings({
      ...defaultSettings(),
      realDebridApiTokens: serializeRealDebridApiAccounts(accounts),
      realDebridAccountProxyIndices: {
        rda_valid1: 985,
        rda_valid2: 999999,
        bad_key: 10,
        rda_missing: 42
      }
    });
    expect(normalized.realDebridAccountProxyIndices).toEqual({
      rda_valid1: 985,
      rda_valid2: 100000
    });
  });
});

describe("end-to-end proxy isolation between two Real-Debrid accounts", () => {
  it("routes API, account check, and download exclusively through each account's dedicated proxy", async () => {
    const payload = crypto.randomBytes(512 * 1024);
    const origin = http.createServer((req, res) => {
      if (req.url === "/rest/1.0/unrestrict/link") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          filename: "sample.rar",
          download: `http://127.0.0.1:${originPort}/file.rar`,
          filesize: payload.length
        }));
        return;
      }
      if (req.url === "/rest/1.0/user") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ username: "tester", type: "premium", expiration: "2099-01-01T00:00:00Z" }));
        return;
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""))!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), payload.length - 1);
      const body = payload.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": body.length
      });
      res.end(body);
    });
    const originPort = await listen(origin);
    const proxyA = await startCountingProxy({ targetPort: originPort });
    const proxyB = await startCountingProxy({ targetPort: originPort });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-e2e-iso-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, [
      `u:p@127.0.0.1:${proxyA.port}`,
      `u:p@localhost:${proxyB.port}`
    ].join("\n"));

    const accounts = [
      { id: "rda_a", token: "token_a" },
      { id: "rda_b", token: "token_b" }
    ];
    const settings = {
      ...defaultSettings(),
      proxyDownloadEnabled: true,
      proxySingleIp: true,
      proxyListPath,
      proxyApiProxyIndex: 1,
      realDebridApiTokens: serializeRealDebridApiAccounts(accounts)
    };
    configureNetworkProxy(settings);

    const idxA = resolveRealDebridAccountProxyIndex(settings, "rda_a");
    const idxB = resolveRealDebridAccountProxyIndex(settings, "rda_b");
    expect(idxA).toBe(1);
    expect(idxB).toBe(2);

    const dispA = getNetworkProxyDispatcherForIndex(settings, idxA);
    const dispB = getNetworkProxyDispatcherForIndex(settings, idxB);

    const clientA = new RealDebridClient("token_a", dispA, `http://127.0.0.1:${originPort}/rest/1.0`);
    const linkA = await clientA.unrestrictLink("https://ddownload.com/aaa/a.rar");
    expect(linkA.directUrl).toContain("/file.rar");
    expect(proxyA.getTotalCount()).toBeGreaterThan(0);
    expect(proxyB.getTotalCount()).toBe(0);

    const aBeforeB = proxyA.getTotalCount();
    const clientB = new RealDebridClient("token_b", dispB, `http://127.0.0.1:${originPort}/rest/1.0`);
    const linkB = await clientB.unrestrictLink("https://ddownload.com/bbb/b.rar");
    expect(linkB.directUrl).toContain("/file.rar");
    expect(proxyA.getTotalCount()).toBe(aBeforeB);
    expect(proxyB.getTotalCount()).toBeGreaterThan(0);

    const aBeforeCheckB = proxyA.getTotalCount();
    const bBeforeCheckB = proxyB.getTotalCount();
    const statusB = await checkRealDebridAccount(
      { id: "rda_b", kind: "api", index: 1, label: "B", maskedLogin: "***", enabled: true, token: "token_b" },
      undefined,
      Date.now(),
      undefined,
      dispB,
      `http://127.0.0.1:${originPort}/rest/1.0/user`
    );
    expect(statusB.valid).toBe(true);
    expect(proxyA.getTotalCount()).toBe(aBeforeCheckB);
    expect(proxyB.getTotalCount()).toBeGreaterThan(bBeforeCheckB);

    const aBeforeDlB = proxyA.getTotalCount();
    const bBeforeDlB = proxyB.getTotalCount();
    const dlB = await downloadWithProxySegments({
      directUrl: linkB.directUrl,
      targetPath: path.join(dir, "b.rar"),
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      reservedProxyIndex: idxB,
      singleProxy: true,
      minSegmentBytes: 64 * 1024,
      signal: new AbortController().signal
    });
    expect(dlB.status).toBe("completed");
    expect(proxyA.getTotalCount()).toBe(aBeforeDlB);
    expect(proxyB.getTotalCount()).toBeGreaterThan(bBeforeDlB);
  }, 20_000);

  it("isolates single-proxy TLS connection backoff per proxy endpoint", async () => {
    const payload = crypto.randomBytes(256 * 1024);
    const origin = https.createServer(createTestTlsCredentials(), (req, res) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""))!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), payload.length - 1);
      const body = payload.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": body.length
      });
      res.end(body);
    });
    const originPort = await listen(origin);
    let refuseA = true;
    const proxyA = await startCountingProxy({ targetPort: originPort, refuseTls: () => refuseA });
    const proxyB = await startCountingProxy({ targetPort: originPort });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-backoff-iso-"));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const proxyListPath = path.join(dir, "proxies.txt");
    await fs.promises.writeFile(proxyListPath, [
      `u:p@127.0.0.1:${proxyA.port}`,
      `u:p@localhost:${proxyB.port}`
    ].join("\n"));

    const acA = new AbortController();
    const dlAPromise = downloadWithProxySegments({
      directUrl: `https://127.0.0.1:${originPort}/a.rar`,
      skipTlsVerify: true,
      targetPath: path.join(dir, "a.rar"),
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      reservedProxyIndex: 1,
      singleProxy: true,
      minSegmentBytes: 64 * 1024,
      signal: acA.signal
    });
    await new Promise((r) => setTimeout(r, 300));

    const t0 = Date.now();
    const dlB = await downloadWithProxySegments({
      directUrl: `https://127.0.0.1:${originPort}/b.rar`,
      skipTlsVerify: true,
      targetPath: path.join(dir, "b.rar"),
      proxyListPath,
      connections: 2,
      totalConnectionLimit: 4,
      reservedProxyIndex: 2,
      singleProxy: true,
      minSegmentBytes: 64 * 1024,
      signal: new AbortController().signal
    });
    const elapsedB = Date.now() - t0;
    refuseA = false;
    acA.abort();
    await dlAPromise.catch(() => {});

    expect(dlB.status).toBe("completed");
    expect(elapsedB).toBeLessThan(1_500);
  }, 20_000);
});
