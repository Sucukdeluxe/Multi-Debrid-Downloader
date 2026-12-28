import crypto from "node:crypto";
import { expect, it } from "vitest";
import { spawnHostedPipeline, type HostedChildProcess } from "../src/main/process-host";

const node = process.execPath;
const script = (code: string) => ({ command: node, args: ["-e", code] });
const writeBytes = (count: number, exitCode = 0) => script(`
  const total = ${count}; let sent = 0;
  const next = () => {
    if (sent >= total) { process.stderr.write("quelle fertig"); process.exitCode = ${exitCode}; return; }
    const size = Math.min(65536, total - sent);
    const block = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) block[i] = (sent + i) % 251;
    sent += size;
    process.stdout.write(block, next);
  };
  next();
`);

function watch(child: HostedChildProcess) {
  const seen = { stdout: "", stderr: "", errors: [] as string[] };
  child.stdout.on("data", chunk => { seen.stdout += String(chunk); });
  child.stderr.on("data", chunk => { seen.stderr += String(chunk); });
  child.on("error", error => seen.errors.push(String(error)));
  const closed = new Promise<number | null>(resolve => child.once("close", code => resolve(code)));
  return { seen, closed };
}

const pattern = (from: number, count: number) => Buffer.from(Array.from({ length: count }, (_, index) => (from + index) % 251));

it("passes every byte to a slower target and keeps the beginning and the end", async () => {
  const total = 5_000_003;
  const pipeline = spawnHostedPipeline(writeBytes(total, 3), script(`
    let count = 0, sum = 0;
    process.stdin.on("data", block => { count += block.length; for (const byte of block) sum += byte; process.stdin.pause(); setTimeout(() => process.stdin.resume(), 2); });
    process.stdin.on("end", () => process.stdout.write(count + ":" + sum));
  `), { headBytes: 100_000, tailBytes: 70_000 });
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await source.closed).toBe(3);
  expect(await target.closed).toBe(0);
  const transfer = await pipeline.transfer;
  let sum = 0;
  for (let index = 0; index < total; index += 1) sum += index % 251;
  expect(target.seen.stdout).toBe(`${total}:${sum}`);
  expect(source.seen).toEqual({ stdout: "", stderr: "quelle fertig", errors: [] });
  expect(transfer).toMatchObject({ bytes: total, delivered: total });
  expect(transfer.head.equals(pattern(0, 100_000))).toBe(true);
  expect(transfer.tail.equals(pattern(total - 70_000, 70_000))).toBe(true);
}, 30_000);

it("lets the source finish when the target stops early", async () => {
  const pipeline = spawnHostedPipeline(writeBytes(3_000_000), script("process.stdin.once('data', () => process.exit(7))"));
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await target.closed).toBe(7);
  expect(await source.closed).toBe(0);
  const transfer = await pipeline.transfer;
  expect(transfer.bytes).toBe(3_000_000);
  expect(transfer.delivered).toBeLessThan(3_000_000);
}, 30_000);

it("stops the source together with the target when requested", async () => {
  const pipeline = spawnHostedPipeline(
    script("setInterval(() => process.stdout.write(Buffer.alloc(65536)), 1)"),
    script("process.stdin.once('data', () => process.exit(0))"),
    { headBytes: 1000, stopSourceWithTarget: true }
  );
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await target.closed).toBe(0);
  expect(await source.closed).not.toBe(0);
  expect((await pipeline.transfer).head).toHaveLength(1000);
}, 30_000);

it.each(["source", "target"] as const)("reports a missing %s command and ends both sides", async (missing) => {
  const absent = { command: "mdd-missing-command-7f3c", args: [] };
  const pipeline = spawnHostedPipeline(
    missing === "source" ? absent : writeBytes(500_000),
    missing === "target" ? absent : script("process.stdin.resume()")
  );
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  await Promise.all([source.closed, target.closed, pipeline.transfer]);
  expect((missing === "source" ? source : target).seen.errors.join(" ").toLowerCase()).toContain("enoent");
}, 30_000);

it("streams >= 16 MB with 100% SHA-256 integrity under backpressure using high-water-mark pipe buffering", async () => {
  const total = 20 * 1024 * 1024 + 137;
  const headBytes = 256 * 1024;
  const tailBytes = 128 * 1024;
  const expectedHash = crypto.createHash("sha256");
  const expectedHead = Buffer.allocUnsafe(headBytes);
  const expectedTail = Buffer.allocUnsafe(tailBytes);
  const chunkBuf = Buffer.allocUnsafe(65536);
  for (let offset = 0; offset < total; offset += chunkBuf.length) {
    const size = Math.min(chunkBuf.length, total - offset);
    for (let i = 0; i < size; i += 1) {
      chunkBuf[i] = (offset + i) % 251;
    }
    const slice = chunkBuf.subarray(0, size);
    expectedHash.update(slice);
    if (offset < headBytes) {
      const take = Math.min(size, headBytes - offset);
      slice.copy(expectedHead, offset, 0, take);
    }
    const tailStart = total - tailBytes;
    if (offset + size > tailStart) {
      const srcStart = Math.max(0, tailStart - offset);
      const dstStart = Math.max(0, offset - tailStart);
      slice.copy(expectedTail, dstStart, srcStart, size);
    }
  }
  const digest = expectedHash.digest("hex");

  const pipeline = spawnHostedPipeline(
    writeBytes(total, 0),
    script(`
      const crypto = require("node:crypto");
      const hash = crypto.createHash("sha256");
      let count = 0;
      let sincePause = 0;
      process.stdin.on("data", block => {
        count += block.length;
        sincePause += block.length;
        hash.update(block);
        if (sincePause >= 1024 * 1024) {
          sincePause = 0;
          process.stdin.pause();
          setTimeout(() => process.stdin.resume(), 4);
        }
      });
      process.stdin.on("end", () => process.stdout.write(count + ":" + hash.digest("hex")));
    `),
    { headBytes, tailBytes, highWaterMark: 1024 * 1024 }
  );

  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await source.closed).toBe(0);
  expect(await target.closed).toBe(0);
  const transfer = await pipeline.transfer;
  expect(target.seen.stdout).toBe(`${total}:${digest}`);
  expect(transfer.bytes).toBe(total);
  expect(transfer.delivered).toBe(total);
  expect(transfer.head.equals(expectedHead)).toBe(true);
  expect(transfer.tail.equals(expectedTail)).toBe(true);
}, 30_000);

it("aborts a large backpressured pipeline cleanly without deadlock", async () => {
  const total = 32 * 1024 * 1024;
  let targetReady!: () => void;
  const started = new Promise<void>((resolve) => { targetReady = resolve; });

  const pipeline = spawnHostedPipeline(
    writeBytes(total, 0),
    script(`
      let count = 0;
      let announced = false;
      process.stdin.on("data", block => {
        count += block.length;
        if (!announced && count >= 256 * 1024) {
          announced = true;
          process.stdout.write("READY\\n");
        }
        process.stdin.pause();
        setTimeout(() => process.stdin.resume(), 25);
      });
    `),
    { stopSourceWithTarget: true, highWaterMark: 1024 * 1024 }
  );

  pipeline.target.stdout.on("data", chunk => {
    if (String(chunk).includes("READY")) targetReady();
  });
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);

  await started;
  const abortedAt = Date.now();
  pipeline.target.kill();
  const [sourceCode, targetCode, transfer] = await Promise.all([source.closed, target.closed, pipeline.transfer]);
  expect(Date.now() - abortedAt).toBeLessThan(5000);
  expect(sourceCode !== 0 || targetCode !== 0).toBe(true);
  expect(transfer.delivered).toBeLessThan(total);
}, 30_000);

it("coalesces many 16 KB source chunks into larger pipe writes while keeping byte integrity", async () => {
  const chunkCount = 128;
  const chunkSize = 16 * 1024;
  const total = chunkCount * chunkSize;
  const pipeline = spawnHostedPipeline(
    script(`
      let sent = 0;
      const chunk = Buffer.alloc(${chunkSize}, 0x5a);
      const next = () => {
        if (sent >= ${chunkCount}) return;
        sent += 1;
        process.stdout.write(chunk, () => setImmediate(next));
      };
      next();
    `),
    script(`
      let reads = 0;
      let bytes = 0;
      let maxChunk = 0;
      process.stdin.on("data", block => {
        reads += 1;
        bytes += block.length;
        if (block.length > maxChunk) maxChunk = block.length;
      });
      process.stdin.on("end", () => process.stdout.write(JSON.stringify({ reads, bytes, maxChunk })));
    `),
    { highWaterMark: 1024 * 1024 }
  );
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await source.closed).toBe(0);
  expect(await target.closed).toBe(0);
  const transfer = await pipeline.transfer;
  const stats = JSON.parse(target.seen.stdout) as { reads: number; bytes: number; maxChunk: number };
  expect(transfer).toMatchObject({ bytes: total, delivered: total });
  expect(stats.bytes).toBe(total);
  expect(stats.reads).toBeLessThan(chunkCount / 2);
  expect(stats.maxChunk).toBeGreaterThanOrEqual(65536);
}, 30_000);

it("transfers 16 MB with 100% SHA-256 integrity over a direct OS pipe when enabled with no head/tail tap", async () => {
  const total = 16 * 1024 * 1024 + 137;
  const expectedHash = crypto.createHash("sha256");
  const chunkBuf = Buffer.allocUnsafe(65536);
  for (let offset = 0; offset < total; offset += chunkBuf.length) {
    const size = Math.min(chunkBuf.length, total - offset);
    for (let i = 0; i < size; i += 1) chunkBuf[i] = (offset + i) % 251;
    expectedHash.update(chunkBuf.subarray(0, size));
  }
  const digest = expectedHash.digest("hex");

  const pipeline = spawnHostedPipeline(
    writeBytes(total, 0),
    script(`
      const crypto = require("node:crypto");
      const hash = crypto.createHash("sha256");
      let count = 0;
      process.stdin.on("data", block => { count += block.length; hash.update(block); });
      process.stdin.on("end", () => process.stdout.write(count + ":" + hash.digest("hex")));
    `),
    { directPipe: true }
  );
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await source.closed).toBe(0);
  expect(await target.closed).toBe(0);
  const transfer = await pipeline.transfer;
  expect(transfer.directPipe).toBe(true);
  expect(target.seen.stdout).toBe(`${total}:${digest}`);
}, 30_000);

it("propagates broken pipe to producer when direct-pipe consumer exits 0 early", async () => {
  const pipeline = spawnHostedPipeline(
    script(`
      const total = ${16 * 1024 * 1024}; let sent = 0;
      process.stdout.on("error", err => { process.stderr.write(String(err.code || "ERR")); process.exit(9); });
      const chunk = Buffer.alloc(16384, 0x42);
      const next = () => {
        if (sent >= total) return;
        sent += chunk.length;
        process.stdout.write(chunk, next);
      };
      next();
    `),
    script("process.stdin.once('data', () => process.exit(0))"),
    { directPipe: true }
  );
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  expect(await target.closed).toBe(0);
  expect(await source.closed).not.toBe(0);
  const transfer = await pipeline.transfer;
  expect(transfer.directPipe).toBe(true);
}, 30_000);

it("aborts a direct OS pipe cleanly without deadlock", async () => {
  const pipeline = spawnHostedPipeline(
    script("setInterval(() => process.stdout.write(Buffer.alloc(32768)), 5)"),
    script(`
      let announced = false;
      process.stdin.on("data", () => {
        if (!announced) { announced = true; process.stdout.write("READY\\n"); }
      });
    `),
    { directPipe: true }
  );
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  pipeline.target.stdout.on("data", chunk => { if (String(chunk).includes("READY")) ready(); });
  const source = watch(pipeline.source);
  const target = watch(pipeline.target);
  await started;
  const abortedAt = Date.now();
  pipeline.source.kill();
  pipeline.target.kill();
  const [sourceCode, targetCode, transfer] = await Promise.all([source.closed, target.closed, pipeline.transfer]);
  expect(Date.now() - abortedAt).toBeLessThan(5000);
  expect(sourceCode !== 0 || targetCode !== 0).toBe(true);
  expect(transfer.directPipe).toBe(true);
}, 30_000);

it("falls back to the Node coalescing pipe when tailBytes > 0 or MDD_DISABLE_DIRECT_PIPE=1", async () => {
  const total = 256 * 1024;
  const withTail = spawnHostedPipeline(
    writeBytes(total, 0),
    script("let n = 0; process.stdin.on('data', b => { n += b.length; }); process.stdin.on('end', () => process.stdout.write(String(n)));"),
    { directPipe: true, tailBytes: 4096 }
  );
  const s1 = watch(withTail.source);
  const t1 = watch(withTail.target);
  expect(await s1.closed).toBe(0);
  expect(await t1.closed).toBe(0);
  const tr1 = await withTail.transfer;
  expect(tr1.directPipe).toBe(false);
  expect(tr1.bytes).toBe(total);
  expect(tr1.delivered).toBe(total);
  expect(tr1.tail.equals(pattern(total - 4096, 4096))).toBe(true);
  expect(t1.seen.stdout).toBe(String(total));

  const previous = process.env.MDD_DISABLE_DIRECT_PIPE;
  process.env.MDD_DISABLE_DIRECT_PIPE = "1";
  try {
    const disabled = spawnHostedPipeline(
      writeBytes(total, 0),
      script("let n = 0; process.stdin.on('data', b => { n += b.length; }); process.stdin.on('end', () => process.stdout.write(String(n)));"),
      { directPipe: true }
    );
    const s2 = watch(disabled.source);
    const t2 = watch(disabled.target);
    expect(await s2.closed).toBe(0);
    expect(await t2.closed).toBe(0);
    const tr2 = await disabled.transfer;
    expect(tr2.directPipe).toBe(false);
    expect(tr2.bytes).toBe(total);
    expect(tr2.delivered).toBe(total);
    expect(t2.seen.stdout).toBe(String(total));
  } finally {
    if (previous === undefined) delete process.env.MDD_DISABLE_DIRECT_PIPE;
    else process.env.MDD_DISABLE_DIRECT_PIPE = previous;
  }
}, 30_000);
