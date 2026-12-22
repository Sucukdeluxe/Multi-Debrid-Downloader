import fs from "node:fs";
import os from "node:os";

const WARMUP_MIN_BYTES = 64 * 1024 * 1024;
const WARMUP_MAX_BYTES = 6 * 1024 * 1024 * 1024;
const WARMUP_CHUNK_BYTES = 4 * 1024 * 1024;

export async function warmFilePageCache(
  filePath: string,
  fileBytes: number,
  opts: { signal?: AbortSignal; minBytes?: number; maxBytes?: number; chunkBytes?: number } = {}
): Promise<boolean> {
  const minBytes = opts.minBytes ?? WARMUP_MIN_BYTES;
  const maxBytes = opts.maxBytes ?? WARMUP_MAX_BYTES;
  const chunkBytes = opts.chunkBytes ?? WARMUP_CHUNK_BYTES;
  if (opts.signal?.aborted) return false;
  if (!Number.isFinite(fileBytes) || fileBytes < minBytes || fileBytes > maxBytes) return false;
  if (os.freemem() <= fileBytes * 1.5) return false;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, "r");
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(65536, fileBytes)));
    let position = 0;
    while (position < fileBytes) {
      if (opts.signal?.aborted) return false;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
    }
    return !opts.signal?.aborted;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const KEEP_WARM_INTERVAL_MS = 2_000;

export function keepFilePageCacheWarm(
  filePath: string,
  opts: { signal?: AbortSignal; intervalMs?: number; warm?: (filePath: string, signal: AbortSignal) => Promise<unknown> } = {}
): { stop: () => Promise<void> } {
  const stopController = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stopController.signal]) : stopController.signal;
  const intervalMs = opts.intervalMs ?? KEEP_WARM_INTERVAL_MS;
  const warm = opts.warm ?? (async (file: string, warmSignal: AbortSignal) => {
    const size = (await fs.promises.stat(file)).size;
    await warmFilePageCache(file, size, { signal: warmSignal });
  });
  const running = (async () => {
    while (!signal.aborted) {
      await warm(filePath, signal).catch(() => undefined);
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, intervalMs);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
  })();
  return {
    stop: async () => {
      stopController.abort();
      await running;
    }
  };
}
