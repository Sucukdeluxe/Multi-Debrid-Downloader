import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileHosted, processHostEnabled, spawnHosted, type HostedChildProcess } from "../src/main/process-host";

const node = process.execPath;
let previous: string | undefined;
beforeAll(() => { previous = process.env.MDD_PROCESS_HOST; process.env.MDD_PROCESS_HOST = "worker"; });
afterAll(() => { if (previous === undefined) delete process.env.MDD_PROCESS_HOST; else process.env.MDD_PROCESS_HOST = previous; });

function collect(child: HostedChildProcess) {
  const seen = { stdout: "", stderr: "", spawnPid: 0, errors: [] as string[] };
  child.stdout.on("data", chunk => { seen.stdout += String(chunk); });
  child.stderr.on("data", chunk => { seen.stderr += String(chunk); });
  child.once("spawn", () => { seen.spawnPid = Number(child.pid); });
  child.on("error", error => seen.errors.push(String(error)));
  const closed = new Promise<{ code: number | null; signal: string | null }>(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  return { seen, closed };
}

it("starts processes in the worker and returns before the process exists", async () => {
  expect(processHostEnabled()).toBe(true);
  const child = spawnHosted(node, ["-e", "process.stdin.on('data', d => process.stdout.write('echo:' + d)); process.stdin.on('end', () => { process.stderr.write('done'); process.exit(3); });"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  expect(child.pid).toBeUndefined();
  const { seen, closed } = collect(child);
  child.stdin.write("äbc\n");
  child.stdin.end();
  expect(await closed).toEqual({ code: 3, signal: null });
  expect(seen.spawnPid).toBeGreaterThan(0);
  expect(seen.stdout).toBe("echo:äbc\n");
  expect(seen.stderr).toBe("done");
  expect(seen.errors).toEqual([]);
});

it("reports a missing command like child_process with ENOENT", async () => {
  const child = spawnHosted("mdd-missing-command-7f3c", [], { windowsHide: true });
  const { seen, closed } = collect(child);
  await closed;
  expect(seen.errors.join(" ").toLowerCase()).toContain("enoent");
  expect(seen.spawnPid).toBe(0);
});

it("kills a process even when kill is requested before the spawn confirmation", async () => {
  const child = spawnHosted(node, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true });
  const { closed } = collect(child);
  child.kill();
  const result = await closed;
  expect(result.code === null ? result.signal : result.code).not.toBe(0);
});

it("runs execFile in the worker with output, exit errors and timeouts", async () => {
  const run = (args: string[], timeout?: number) => new Promise<{ error: any; stdout: string; stderr: string }>(resolve => execFileHosted(node, args, { windowsHide: true, timeout }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
  const ok = await run(["-e", "process.stdout.write('ok'); process.stderr.write('warn')"]);
  expect(ok).toEqual({ error: null, stdout: "ok", stderr: "warn" });
  const failed = await run(["-e", "process.exit(4)"]);
  expect(failed.error.code).toBe(4);
  const timed = await run(["-e", "setTimeout(() => {}, 20000)"], 300);
  expect(timed.error.killed).toBe(true);
});

it("handles many concurrent processes without crossing their output", async () => {
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => {
    const child = spawnHosted(node, ["-e", `process.stdout.write('id-${index}')`], { windowsHide: true });
    const { seen, closed } = collect(child);
    return closed.then(() => seen.stdout);
  }));
  expect(results).toEqual(Array.from({ length: 12 }, (_, index) => `id-${index}`));
});

it("resolves the real ffmpeg tooling through the worker when it is installed", async () => {
  const { resolveVideoTooling, resetVideoToolingCache, runVideoProcess } = await import("../src/main/video-processor");
  resetVideoToolingCache();
  const tooling = await resolveVideoTooling();
  if (!tooling) return;
  console.log("ffmpeg-resolved", tooling.ffmpeg);
  const version = await runVideoProcess(tooling.ffmpeg, ["-hide_banner", "-version"], { timeoutMs: 20000 });
  expect(version.ok).toBe(true);
  expect(version.stdout).toMatch(/ffmpeg version/);
  const missing = await runVideoProcess("mdd-missing-ffmpeg-7f3c", ["-version"], { timeoutMs: 5000 });
  expect(missing.missing).toBe(true);
}, 30000);
