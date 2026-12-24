import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadWithProxySegments, type ProxySegmentedDownloadOptions } from "../src/main/proxy-segmented-download";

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

interface OriginRequest {
  name: string;
  start: number;
  end: number;
  response: http.ServerResponse;
}

function trickle(response: http.ServerResponse, body: Buffer, bytesPerStep: number): void {
  let offset = 0;
  const timer = setInterval(() => {
    if (response.destroyed || offset >= body.length) {
      clearInterval(timer);
      response.end();
      return;
    }
    response.write(body.subarray(offset, offset + bytesPerStep));
    offset += bytesPerStep;
  }, 20);
}

interface OriginAnswer {
  content: Buffer;
  bytesPerStep?: number;
  delayMs?: number;
  breakAfter?: number;
  linkError?: string;
}

async function setup(answer: (request: OriginRequest) => OriginAnswer, refuse: () => boolean = () => false, refuseTls?: () => boolean) {
  const active = new Map<string, number>();
  const maxActive = new Map<string, number>();
  const handler: http.RequestListener = (request, response) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range || ""))!;
    const name = String(request.url).slice(1);
    const start = Number(match[1]);
    const { content, bytesPerStep, delayMs = 40, breakAfter, linkError } = answer({ name, start, end: Number(match[2]), response });
    if (linkError) {
      response.writeHead(503, { "x-error": linkError });
      response.end();
      return;
    }
    const end = Math.min(Number(match[2]), content.length - 1);
    active.set(name, (active.get(name) || 0) + 1);
    maxActive.set(name, Math.max(maxActive.get(name) || 0, active.get(name)!));
    response.once("close", () => active.set(name, active.get(name)! - 1));
    const body = content.subarray(start, end + 1);
    response.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${content.length}`, "Content-Length": body.length });
    if (breakAfter) response.write(body.subarray(0, breakAfter), () => setTimeout(() => response.destroy(), 300));
    else if (bytesPerStep) trickle(response, body, bytesPerStep);
    else setTimeout(() => response.end(body), delayMs);
  };
  const originPort = await listen(refuseTls ? https.createServer(createTestTlsCredentials(), handler) : http.createServer(handler));
  const proxy = http.createServer();
  proxy.on("connect", (request, socket, head) => {
    if (refuse()) {
      socket.destroy();
      return;
    }
    if (refuseTls?.()) {
      socket.end("HTTP/1.1 200 Connection Established\r\n\r\n", () => setTimeout(() => socket.destroy(), 20));
      return;
    }
    const upstream = net.connect(originPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-single-address-"));
  cleanups.push(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const proxyListPath = path.join(directory, "list.txt");
  await fs.promises.writeFile(proxyListPath, `user:secret@127.0.0.1:${proxyPort}`);
  const download = async (name: string, options: Partial<ProxySegmentedDownloadOptions> = {}) => {
    const targetPath = path.join(directory, name);
    const result = await downloadWithProxySegments({
      directUrl: `${refuseTls ? "https" : "http"}://127.0.0.1:${originPort}/${name}`,
      skipTlsVerify: Boolean(refuseTls),
      targetPath,
      proxyListPath,
      connections: 6,
      totalConnectionLimit: 6,
      reservedProxyIndex: 1,
      singleProxy: true,
      minSegmentBytes: 1,
      signal: new AbortController().signal,
      ...options
    });
    return { result, file: result.status === "completed" ? await fs.promises.readFile(targetPath) : null };
  };
  return { download, maxActive };
}

const bytes = (length: number, factor = 1): Buffer => Buffer.from(Array.from({ length }, (_, index) => (index * factor) % 251));
const strictSlowGuard = { slowSegmentGraceMs: 150, slowSegmentMinBps: 1024 * 1024, slowSegmentMinRemainingBytes: 1 };

describe("proxy downloads through one address", () => {
  it("leaves the connections of an evenly slow file alone and keeps all connections for the next file", async () => {
    const content = bytes(60 * 1024);
    const { download, maxActive } = await setup(({ name }) => name === "slow.bin" ? { content, bytesPerStep: 64 } : { content });

    const slow = await download("slow.bin", strictSlowGuard);
    const next = await download("next.bin", strictSlowGuard);

    expect(slow.file).toEqual(content);
    expect(slow.result).toEqual(expect.objectContaining({ stats: expect.not.objectContaining({ slowSegmentAborts: expect.any(Number) }) }));
    expect(next.file).toEqual(content);
    expect(maxActive.get("next.bin")).toBeGreaterThanOrEqual(5);
  }, 20_000);

  it("replaces a single stuck connection and keeps its slot usable", async () => {
    const content = bytes(600 * 1024);
    let stuck = 0;
    const { download, maxActive } = await setup(({ name, start }) => name === "one-stuck.bin" && start > 300 * 1024 && stuck++ === 0
      ? { content, bytesPerStep: 8 }
      : { content });

    const first = await download("one-stuck.bin", strictSlowGuard);
    const next = await download("next.bin", strictSlowGuard);

    expect(first.file).toEqual(content);
    expect(first.result).toEqual(expect.objectContaining({ stats: expect.objectContaining({ slowSegmentAborts: 1 }) }));
    expect(next.file).toEqual(content);
    expect(maxActive.get("next.bin")).toBeGreaterThanOrEqual(5);
  }, 20_000);

  it("uses all connections again shortly after the proxy refused some", async () => {
    const content = bytes(300 * 1024);
    let refusals = 0;
    const { download, maxActive } = await setup(() => ({ content }), () => refusals++ < 10);

    expect((await download("first.bin")).file).toEqual(content);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect((await download("next.bin")).file).toEqual(content);

    expect(refusals).toBeGreaterThan(10);
    expect(maxActive.get("next.bin")).toBeGreaterThanOrEqual(5);
  }, 20_000);
});

describe("links the download server no longer serves", () => {
  it.each(["bytes_limit_reached", "failed_generation", "unauthorized"])("asks once and keeps all connections for other files: %s", async (linkError) => {
    const content = bytes(300 * 1024);
    let asked = 0;
    const { download, maxActive } = await setup(({ name }) => {
      if (name === "used-up.bin") asked += 1;
      return name === "used-up.bin" ? { content, linkError } : { content };
    });

    const usedUp = await download("used-up.bin");
    const next = await download("next.bin");

    expect(usedUp.result).toEqual({ status: "fallback", reason: "origin_http_error", httpStatus: 503, linkError });
    expect(asked).toBe(1);
    expect(next.file).toEqual(content);
    expect(maxActive.get("next.bin")).toBeGreaterThanOrEqual(5);
  }, 20_000);
});

describe("download servers that limit new connections", () => {
  it("waits with single attempts until the server accepts connections again", async () => {
    const content = bytes(300 * 1024);
    let refusedUntil = 0;
    let refused = 0;
    const { download } = await setup(() => ({ content }), undefined, () => {
      if (Date.now() >= refusedUntil) return false;
      refused += 1;
      return true;
    });
    expect((await download("first.bin")).file).toEqual(content);

    refusedUntil = Date.now() + 5_000;
    const waiting: boolean[] = [];
    const results = await Promise.all(["a.bin", "b.bin", "c.bin"].map((name) => download(name, { onWaitingOnOriginBackoff: (state) => waiting.push(state) })));

    for (const { file } of results) expect(file).toEqual(content);
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(12);
    expect(waiting).toContain(true);
    expect(waiting.filter(Boolean)).toHaveLength(waiting.length / 2);
  }, 30_000);

  it("continues a broken transfer where it stopped", async () => {
    const content = crypto.randomBytes(24 * 1024 * 1024);
    const starts: number[] = [];
    let broken = 0;
    const { download } = await setup(({ start, end }) => {
      if (end - start > 1) starts.push(start);
      return { content, breakAfter: end - start > 1 && start === 0 && broken++ === 0 ? 11 * 1024 * 1024 : undefined };
    });

    const { file } = await download("broken.bin", { connections: 2, totalConnectionLimit: 2, minSegmentBytes: 1024 * 1024 });

    expect(file?.equals(content)).toBe(true);
    expect(starts.map((start) => start / (1024 * 1024)).sort((left, right) => left - right)).toEqual([0, 8, 12]);
  }, 30_000);
});

describe("download servers that announce a rounded size first", () => {
  const rounded = 1.5 * 1024 * 1024;
  const versions = (exactLength: number) => {
    const exact = crypto.randomBytes(exactLength);
    return { exact, early: Buffer.concat([exact, Buffer.alloc(rounded)]).subarray(0, rounded) };
  };

  it.each([rounded + 1_008, rounded - 1_500])("keeps the loaded data when the size turns out to be %i bytes", async (exactLength) => {
    const { exact, early } = versions(exactLength);
    let served = 0;
    let restarts = 0;
    const { download } = await setup(({ start, end }) => {
      const content = start === 0 ? early : exact;
      served += Math.min(end, content.length - 1) - start + 1;
      return { content };
    });

    const { file, result } = await download("file.bin", { announcedTotalBytes: rounded, onRepresentationRetry: () => { restarts += 1; }, minSegmentBytes: 256 * 1024 });

    expect(file?.equals(exact)).toBe(true);
    expect(result).toEqual(expect.objectContaining({ totalBytes: exactLength }));
    expect(restarts).toBe(0);
    expect(served).toBeLessThan(exactLength + 1_024);
  }, 20_000);

  it.each([1, 6])("finishes without waiting when the exact size only looks rounded (%i connections)", async (connections) => {
    const content = crypto.randomBytes(rounded + 1);
    let probes = 0;
    const { download } = await setup(({ start, end }) => {
      if (start === 0 && end === 1) probes += 1;
      return { content };
    });

    const startedAt = Date.now();
    const { file } = await download("exact.bin", { announcedTotalBytes: rounded + 1, connections, totalConnectionLimit: connections });

    expect(file?.equals(content)).toBe(true);
    expect(probes).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  }, 20_000);
});

describe("zero ranges inside a file", () => {
  it("re-checks neighbouring ranges with one request and still finds a wrong one", async () => {
    const content = crypto.randomBytes(256 * 1024);
    for (const start of [10_000, 12_048, 14_096]) content.fill(0, start, start + 1_024);
    const checks: number[] = [];
    const { download } = await setup(({ start, end }) => {
      if (end - start > 1 && end - start < 10_000) checks.push(start);
      return { content };
    });

    const { file, result } = await download("zeros.bin", { connections: 1, totalConnectionLimit: 1 });

    expect(file?.equals(content)).toBe(true);
    expect(checks).toEqual([10_000]);
    expect(result).toEqual(expect.objectContaining({ stats: expect.objectContaining({ zeroRunChecks: 3, zeroRunsConfirmed: 3 }) }));

    let damaged = 0;
    const second = await setup(({ start, end }) => {
      if (start > 0 || end < 100 * 1024 || damaged++ > 0) return { content };
      const broken = Buffer.from(content);
      broken.fill(0, 16_384, 17_408);
      return { content: broken };
    });
    expect((await second.download("damaged.bin", { connections: 1, totalConnectionLimit: 1 })).file?.equals(content)).toBe(true);
    expect(damaged).toBeGreaterThan(1);
  }, 20_000);
});
