import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { downloadWithProxySegments } from "../src/main/proxy-segmented-download";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const listen = (server: http.Server) => new Promise<number>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
});

function originServer(content: Buffer): http.Server {
  return http.createServer((request, response) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range || ""));
    if (!match) {
      response.writeHead(416);
      response.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), content.length - 1);
    response.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${content.length}`, "Content-Length": end - start + 1 });
    response.end(content.subarray(start, end + 1));
  });
}

async function fixture(variantForProxy: Array<"placeholder" | "exact">, placeholderBytes = 96 * 1024, exactExtraBytes = 1008) {
  const placeholder = Buffer.alloc(placeholderBytes);
  for (let index = 0; index < placeholder.length; index += 1) placeholder[index] = index % 251;
  const exact = Buffer.alloc(placeholderBytes + exactExtraBytes);
  for (let index = 0; index < exact.length; index += 1) exact[index] = (index * 7) % 253;
  const servers: http.Server[] = [];
  const sockets = new Set<net.Socket>();
  const placeholderOrigin = originServer(placeholder);
  const exactOrigin = originServer(exact);
  servers.push(placeholderOrigin, exactOrigin);
  const ports = { placeholder: await listen(placeholderOrigin), exact: await listen(exactOrigin) };
  const proxyPorts: number[] = [];
  for (const variant of variantForProxy) {
    const proxy = http.createServer();
    proxy.on("connect", (_request, socket, head) => {
      const upstream = net.connect(ports[variant], "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      sockets.add(upstream);
      sockets.add(socket as net.Socket);
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    servers.push(proxy);
    proxyPorts.push(await listen(proxy));
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-representation-"));
  const proxyListPath = path.join(directory, "proxies.txt");
  await fs.writeFile(proxyListPath, proxyPorts.map((port) => `127.0.0.1:${port}`).join("\n"));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const download = async (
    name: string,
    announcedTotalBytes?: number,
    onRepresentationRetry?: (sizes?: { expectedTotal: number; receivedTotal: number }) => void
  ) => {
    const targetPath = path.join(directory, name);
    const result = await downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${ports.placeholder}/${name}`,
      targetPath,
      proxyListPath,
      connections: 6,
      totalConnectionLimit: 6,
      minSegmentBytes: 1,
      signal: new AbortController().signal,
      announcedTotalBytes,
      onRepresentationRetry
    });
    const file = result.status === "completed" ? await fs.readFile(targetPath) : null;
    const leftovers = (await fs.readdir(directory)).filter((entry) => entry.includes(".proxy-"));
    return { result, file, leftovers };
  };
  return { placeholder, exact, download };
}

describe("placeholder file sizes while Real-Debrid still fetches a file", () => {
  it("switches to the exact size when the first answers carry the rounded placeholder size", async () => {
    const test = await fixture(["placeholder", "placeholder", "exact", "placeholder", "exact", "exact", "placeholder", "exact"]);
    const { result, file, leftovers } = await test.download("placeholder-first.rar", test.placeholder.length);
    expect(result.status).toBe("completed");
    expect(file?.equals(test.exact)).toBe(true);
    expect(leftovers).toEqual([]);
  }, 30_000);

  it("keeps the exact size when some nodes still answer with the placeholder size", async () => {
    const test = await fixture(["exact", "placeholder", "exact", "placeholder", "exact", "placeholder", "exact", "placeholder"]);
    const { result, file } = await test.download("exact-first.rar", test.placeholder.length);
    expect(result.status).toBe("completed");
    expect(file?.equals(test.exact)).toBe(true);
  }, 30_000);

  it("keeps the served size when every node answers with the announced size", async () => {
    const test = await fixture(["placeholder", "placeholder", "placeholder", "placeholder", "placeholder", "placeholder"]);
    const { result, file } = await test.download("announced-only.rar", test.placeholder.length);
    expect(result.status).toBe("completed");
    expect(file?.equals(test.placeholder)).toBe(true);
  }, 30_000);

  it("switches from a whole-mebibyte announcement to the nearby exact size on the first differing answer", async () => {
    const test = await fixture(["placeholder", "exact", "exact", "exact", "exact", "exact", "exact", "exact"], 1024 * 1024);
    const seen: Array<{ expectedTotal: number; receivedTotal: number } | undefined> = [];
    const startedAt = Date.now();
    let switchedAfterMs = 0;
    const { result, file, leftovers } = await test.download("whole-mebibytes.rar", test.placeholder.length, (sizes) => {
      switchedAfterMs ||= Date.now() - startedAt;
      seen.push(sizes);
    });
    expect(result.status).toBe("completed");
    expect(file?.equals(test.exact)).toBe(true);
    expect(leftovers).toEqual([]);
    expect(seen).toEqual([{ expectedTotal: test.placeholder.length, receivedTotal: test.exact.length }]);
    expect(switchedAfterMs).toBeLessThan(1_000);
  }, 30_000);

  it("keeps a whole-mebibyte size when every node confirms it", async () => {
    const test = await fixture(["placeholder", "placeholder", "placeholder", "placeholder", "placeholder", "placeholder"], 1024 * 1024);
    let retries = 0;
    const { result, file } = await test.download("whole-real.rar", test.placeholder.length, () => { retries += 1; });
    expect(result.status).toBe("completed");
    expect(file?.equals(test.placeholder)).toBe(true);
    expect(retries).toBe(0);
  }, 30_000);

  it("does not leave a whole-mebibyte size for a total outside the rounding range", async () => {
    const test = await fixture(["placeholder", "placeholder", "placeholder", "placeholder", "placeholder", "placeholder", "placeholder", "exact"], 1024 * 1024, 64 * 1024);
    const { result, file } = await test.download("whole-foreign.rar", test.placeholder.length);
    expect(result.status).toBe("completed");
    expect(file?.equals(test.placeholder)).toBe(true);
  }, 30_000);

  it("never mixes two sizes without an announced size", async () => {
    const test = await fixture(["exact", "placeholder", "exact", "placeholder", "exact", "placeholder", "exact", "placeholder"]);
    const { result, file } = await test.download("unannounced.rar");
    expect(result.status).toBe("completed");
    expect(Boolean(file?.equals(test.exact)) || Boolean(file?.equals(test.placeholder))).toBe(true);
  }, 30_000);
});
