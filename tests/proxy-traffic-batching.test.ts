import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadWithProxySegments } from "../src/main/proxy-segmented-download";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as net.AddressInfo).port;
}

async function createConnectProxy(): Promise<number> {
  const server = http.createServer();
  server.on("connect", (request, clientSocket, head) => {
    const target = new URL(`http://${request.url}`);
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.once("error", () => clientSocket.destroy());
    clientSocket.once("error", () => upstream.destroy());
  });
  return listen(server);
}

describe("proxy traffic callbacks", () => {
  it("reports received bytes in batches instead of once per network chunk", async () => {
    const content = Buffer.allocUnsafe(8 * 1024 * 1024);
    for (let index = 0; index < content.length; index += 1) content[index] = (index * 31) % 251;
    const server = http.createServer((request, response) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range || ""));
      if (!match) {
        response.writeHead(416);
        response.end();
        return;
      }
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), content.length - 1);
      response.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${content.length}`, "Content-Length": end - start + 1 });
      let position = start;
      const pump = (): void => {
        while (position <= end) {
          const next = Math.min(end + 1, position + 16 * 1024);
          const more = response.write(content.subarray(position, next));
          position = next;
          if (!more) {
            response.once("drain", pump);
            return;
          }
        }
        response.end();
      };
      pump();
    });
    const targetPort = await listen(server);
    const proxyPorts = await Promise.all([createConnectProxy(), createConnectProxy(), createConnectProxy()]);
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-traffic-batch-"));
    cleanups.push(() => fs.promises.rm(directory, { recursive: true, force: true }));
    const proxyFile = path.join(directory, "proxies.txt");
    await fs.promises.writeFile(proxyFile, proxyPorts.map((port) => `127.0.0.1:${port}`).join("\n"));
    const targetPath = path.join(directory, "file.bin");
    let trafficCalls = 0;
    let trafficBytes = 0;
    let throttleCalls = 0;
    let throttledBytes = 0;
    let pauseChecks = 0;

    const result = await downloadWithProxySegments({
      directUrl: `http://127.0.0.1:${targetPort}/file.bin`,
      targetPath,
      proxyListPath: proxyFile,
      connections: 2,
      minSegmentBytes: 4 * 1024 * 1024,
      signal: new AbortController().signal,
      onTrafficBytes: (bytes) => { trafficCalls += 1; trafficBytes += bytes; },
      throttle: async (bytes) => { throttleCalls += 1; throttledBytes += bytes; },
      waitWhilePaused: async () => { pauseChecks += 1; }
    });

    expect(result.status).toBe("completed");
    expect((await fs.promises.readFile(targetPath)).equals(content)).toBe(true);
    expect(trafficBytes).toBe(content.length + 2);
    expect(throttledBytes).toBe(content.length);
    expect(trafficCalls).toBeLessThanOrEqual(48);
    expect(throttleCalls).toBeLessThanOrEqual(48);
    expect(pauseChecks).toBeLessThanOrEqual(48);
  }, 30_000);
});
