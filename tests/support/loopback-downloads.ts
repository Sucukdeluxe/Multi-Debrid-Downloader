import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { WorkerStreamOptions } from "../../src/main/download-worker-host";

export const KIB = 1024;
export const MIB = 1024 * KIB;

export class LoopbackDownloads {
  public readonly proxyTunnels: number[] = [];
  private readonly cleanups: Array<() => Promise<void>> = [];

  public async cleanup(): Promise<void> {
    while (this.cleanups.length > 0) await this.cleanups.pop()?.();
  }

  public async createDirectory(): Promise<string> {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mdd-loopback-"));
    this.cleanups.push(() => fs.promises.rm(directory, { recursive: true, force: true }));
    return directory;
  }

  public async createFileServer(content: Buffer, options: { bytesPerSecond?: number; chunkBytes?: number } = {}): Promise<string> {
    const chunkBytes = options.chunkBytes ?? 64 * KIB;
    const server = http.createServer((request, response) => {
      const match = /^bytes=(\d+)-(\d*)$/.exec(String(request.headers.range || ""));
      const start = match ? Number(match[1]) : 0;
      const end = match && match[2] ? Math.min(Number(match[2]), content.length - 1) : content.length - 1;
      response.writeHead(match ? 206 : 200, {
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        ...(match ? { "Content-Range": `bytes ${start}-${end}/${content.length}` } : {})
      });
      let position = start;
      const send = (): void => {
        while (position <= end) {
          if (response.destroyed) return;
          const next = Math.min(end + 1, position + chunkBytes);
          const accepted = response.write(content.subarray(position, next));
          position = next;
          if (options.bytesPerSecond) {
            setTimeout(send, (chunkBytes * 1_000) / options.bytesPerSecond);
            return;
          }
          if (!accepted) {
            response.once("drain", send);
            return;
          }
        }
        response.end();
      };
      send();
    });
    return `http://127.0.0.1:${await this.listen(server)}/file.bin`;
  }

  public async createRangeServer(content: Buffer, answer: (response: http.ServerResponse, body: Buffer) => boolean): Promise<string> {
    const server = http.createServer((request, response) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range || ""));
      if (!match) {
        response.writeHead(416);
        response.end();
        return;
      }
      const start = Number(match[1]);
      const body = content.subarray(start, Math.min(Number(match[2]), content.length - 1) + 1);
      response.writeHead(206, {
        "Content-Range": `bytes ${start}-${start + body.length - 1}/${content.length}`,
        "Content-Length": body.length
      });
      if (!answer(response, body)) response.end(body);
    });
    return `http://127.0.0.1:${await this.listen(server)}/file.bin`;
  }

  public async createProxyList(directory: string, count: number): Promise<string> {
    this.proxyTunnels.length = 0;
    const ports = await Promise.all(Array.from({ length: count }, (_, index) => this.createConnectProxy(index)));
    const filePath = path.join(directory, `proxies-${count}.txt`);
    await fs.promises.writeFile(filePath, ports.map((port) => `127.0.0.1:${port}`).join("\n"), "utf8");
    return filePath;
  }

  private async createConnectProxy(index: number): Promise<number> {
    const server = http.createServer();
    this.proxyTunnels[index] = 0;
    server.on("connect", (request, clientSocket, head) => {
      this.proxyTunnels[index] += 1;
      const target = new URL(`http://${request.url}`);
      const upstream = net.connect(Number(target.port), target.hostname, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      upstream.once("error", () => clientSocket.destroy());
      clientSocket.once("error", () => upstream.destroy());
      clientSocket.once("close", () => upstream.destroy());
    });
    return this.listen(server);
  }

  private async listen(server: http.Server): Promise<number> {
    const sockets = new Set<net.Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return (server.address() as net.AddressInfo).port;
  }
}

export function createContent(size: number, seed = 1): Buffer {
  const block = crypto.createHash("sha512").update(String(seed)).digest();
  const content = Buffer.allocUnsafe(size);
  for (let position = 0; position < size; position += block.length) {
    block.writeUInt32LE((position / block.length) >>> 0, 0);
    block.copy(content, position, 0, Math.min(block.length, size - position));
  }
  return content;
}

export function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  return sha256(await fs.promises.readFile(filePath));
}

export function streamOptions(targetPath: string, expectedTotal: number, patch: Partial<WorkerStreamOptions> = {}): WorkerStreamOptions {
  return {
    targetPath,
    writeMode: "w",
    preAllocateBytes: expectedTotal,
    existingBytes: 0,
    expectedTotal,
    canFinishEarly: true,
    expectsHtml: false,
    stallTimeoutMs: 10_000,
    lowThroughputTimeoutMs: 0,
    lowThroughputMinBytes: 0,
    speedLimitBps: 0,
    writeBufferSize: 512 * KIB,
    allocationUnitSize: 4096,
    writeFlushTimeoutMs: 2_000,
    streamHighWaterMark: 512 * KIB,
    diskBusyStatusThresholdMs: 300,
    progressIntervalMs: 100,
    ...patch
  };
}

export function delay(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}
