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
