import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadWithProxySegments, getProxyTransferSnapshot } from "../src/main/proxy-segmented-download";
import { getProcessingBudget } from "../src/main/processing-budget";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()?.(); });

async function fixture(connections = 4, size = 4 * 1024 * 1024 + 17) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-proxy-io-"));
  const content = Buffer.allocUnsafe(size);
  for (let i = 0; i < content.length; i++) content[i] = i % 251 + 1;
  const servers: http.Server[] = [];
  const sockets = new Set<net.Socket>();
  const probes = new Set<string>();
  const listen = async (server: http.Server) => {
    servers.push(server);
    server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as net.AddressInfo).port;
  };
  const origin = await listen(http.createServer((request, response) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range));
    if (!range) { response.writeHead(416).end(); return; }
    const start = Number(range[1]);
    const end = Math.min(content.length - 1, Number(range[2]));
    if (end === 1) probes.add(String(request.url));
    response.writeHead(206, { "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${content.length}` });
    let position = start;
    let timer: NodeJS.Timeout;
    const send = () => {
      if (response.destroyed) return;
      const next = Math.min(end + 1, position + 4096);
      const ready = response.write(content.subarray(position, next));
      position = next;
      if (position > end) { response.end(); return; }
      if (ready) timer = setTimeout(send, 1);
      else response.once("drain", () => { timer = setTimeout(send, 1); });
    };
    response.once("close", () => clearTimeout(timer));
    send();
  }));
  const ports: number[] = [];
  for (let i = 0; i < connections; i++) {
    ports.push(await listen(http.createServer().on("connect", (request, socket, head) => {
      const upstream = net.connect(origin, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.once("error", () => socket.destroy());
      socket.once("error", () => upstream.destroy());
      socket.once("close", () => upstream.destroy());
    })));
  }
  const proxyListPath = path.join(directory, "proxies.txt");
  await fs.promises.writeFile(proxyListPath, ports.map(port => `127.0.0.1:${port}`).join("\n"));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  const download = async (name: string, signal = new AbortController().signal, onTrafficBytes?: (bytes: number) => void, verifyDiskReadback = false) => {
    const targetPath = path.join(directory, name);
    const result = await downloadWithProxySegments({ directUrl: `http://127.0.0.1:${origin}/${name}`, targetPath, proxyListPath, connections, totalConnectionLimit: connections, minSegmentBytes: Math.min(512 * 1024, Math.floor(size / 2)), signal, onTrafficBytes, verifyDiskReadback });
    if (result.status === "completed") expect((await fs.promises.readFile(targetPath)).equals(content)).toBe(true);
    return result;
  };
  return { directory, probes, content, download };
}

describe("proxy disk and connection scheduling", () => {
  it("bounds simultaneous disk verification while leaving network capacity available", async () => {
    const test = await fixture(16, 8 * 1024 * 1024 + 17);
    const originalOpen = fs.promises.open.bind(fs.promises);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let activeReads = 0;
    let maxReads = 0;
    let unwrittenBytes = test.content.length;
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes(".proxy-") && args[1] === "wx+") {
        const read = handle.read.bind(handle);
        const write = handle.write.bind(handle);
        handle.write = (async (...params: any[]) => {
          const written = await (write as any)(...params);
          unwrittenBytes -= written.bytesWritten;
          return written;
        }) as typeof handle.write;
        handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
          activeReads++;
          maxReads = Math.max(maxReads, activeReads);
          try {
            if (unwrittenBytes > 0) {
              await new Promise(resolve => setTimeout(resolve, 1));
              return await read(buffer, offset, Math.min(64, length), position);
            }
            await gate;
            return await read(buffer, offset, length, position);
          }
          finally { activeReads--; }
        }) as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);
    const download = test.download("bounded.bin", new AbortController().signal, undefined, true);
    try {
      await expect.poll(() => getProcessingBudget().downloadWrites.waiting + getProxyTransferSnapshot().readback.waiting, { timeout: 10000 }).toBeGreaterThan(0);
      await expect.poll(() => maxReads, { timeout: 10000 }).toBe(3);
      await expect.poll(() => getProxyTransferSnapshot().readback.active, { timeout: 10000 }).toBe(8);
      expect(getProxyTransferSnapshot().readback).toMatchObject({ active: 8, limit: 8 });
      expect(getProcessingBudget().downloadWrites).toMatchObject({ active: 3, limit: 3 });
      expect(maxReads).toBe(3);
    } finally { release(); }
    expect((await download).status).toBe("completed");
    expect(getProxyTransferSnapshot().readback).toMatchObject({ active: 0, waiting: 0 });
  }, 60000);
  it("batches small network chunks into bounded disk writes without changing bytes", async () => {
    const test = await fixture();
    const originalOpen = fs.promises.open.bind(fs.promises);
    const sizes: number[] = [];
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes(".proxy-") && args[1] === "wx+") {
        const originalWrite = handle.write.bind(handle);
        handle.write = (async (...writeArgs: any[]) => { sizes.push(writeArgs[2]); return (originalWrite as any)(...writeArgs); }) as typeof handle.write;
      }
      return handle;
    }) as typeof fs.promises.open);
    expect((await test.download("batched.bin")).status).toBe("completed");
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(test.content.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
    expect(sizes.length).toBeLessThanOrEqual(256);
  }, 20000);

  it("releases network slots during readback but never publishes unverified data", async () => {
    const test = await fixture(2, 1024 * 1024 + 17);
    const originalOpen = fs.promises.open.bind(fs.promises);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reading = 0;
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes("first.bin.proxy-") && args[1] === "wx+") {
        const originalRead = handle.read.bind(handle);
        handle.read = (async (...readArgs: any[]) => { reading++; await gate; return (originalRead as any)(...readArgs); }) as typeof handle.read;
      }
      return handle;
    }) as typeof fs.promises.open);
    const first = test.download("first.bin", new AbortController().signal, undefined, true);
    let second: ReturnType<typeof test.download> | undefined;
    try {
      await expect.poll(() => reading, { timeout: 3000 }).toBe(2);
      second = test.download("second.bin");
      await expect.poll(() => test.probes.has("/second.bin"), { timeout: 500 }).toBe(true);
      await expect(fs.promises.stat(path.join(test.directory, "first.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release();
      await Promise.all([first, second]);
    }
  }, 20000);

  it("preserves buffered data across short writes and a non-aligned final block", async () => {
    const test = await fixture(2, 512 * 1024 + 17);
    const originalOpen = fs.promises.open.bind(fs.promises);
    let shortWrites = 0;
    vi.spyOn(fs.promises, "open").mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes(".proxy-") && args[1] === "wx+") {
        const originalWrite = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer, offset: number, length: number, position: number) => {
          if (length > 4093) shortWrites++;
          return originalWrite(buffer, offset, Math.min(length, 4093), position);
        }) as typeof handle.write;
      }
      return handle;
    }) as typeof fs.promises.open);
    expect((await test.download("partial.bin")).status).toBe("completed");
    expect(shortWrites).toBeGreaterThan(0);
  }, 20000);

  it("discards buffered bytes on cancellation and leaves subsequent downloads usable", async () => {
    const test = await fixture(2, 512 * 1024 + 17);
    const controller = new AbortController();
    let received = 0;
    await expect(test.download("aborted.bin", controller.signal, bytes => {
      received += bytes;
      if (received > 32768) controller.abort();
    })).rejects.toThrow(/aborted/);
    expect(await fs.promises.readdir(test.directory)).toEqual(["proxies.txt"]);
    expect((await test.download("next.bin")).status).toBe("completed");
  }, 20000);
});
