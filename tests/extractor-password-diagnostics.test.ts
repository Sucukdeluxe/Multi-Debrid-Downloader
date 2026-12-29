import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  spawn: undefined as ((command: string, args: string[]) => unknown) | undefined,
  record: vi.fn(),
  logs: [] as string[]
}));

vi.mock("../src/main/archive-password-diagnostics", () => ({ recordArchivePasswordAttempt: fixture.record }));
vi.mock("../src/main/logger", () => ({
  logger: Object.fromEntries(["info", "warn", "error", "debug"].map(level => [level, (text: string) => fixture.logs.push(text)]))
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[]) => fixture.spawn!(command, args),
    spawnSync: () => ({ status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
  };
});

const roots: string[] = [];
let extractor: typeof import("../src/main/extractor") | undefined;

afterEach(async () => {
  extractor?.shutdownDaemon();
  await new Promise(resolve => setImmediate(resolve));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  fixture.record.mockClear();
  fixture.logs.length = 0;
  vi.unstubAllEnvs();
});

function childProcess() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
  });
}

async function setup(backend = "legacy", names = ["episode.rar"]) {
  vi.resetModules();
  vi.stubEnv("RD_EXTRACT_BACKEND", backend);
  extractor = await import("../src/main/extractor");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-password-attempts-"));
  roots.push(root);
  const packageDir = path.join(root, "source");
  const targetDir = path.join(root, "target");
  fs.mkdirSync(packageDir);
  for (const name of names) fs.writeFileSync(path.join(packageDir, name), Buffer.from("526172211a070100", "hex"));
  return {
    packageDir, targetDir,
    run: (extra: Partial<import("../src/main/extractor").ExtractOptions> = {}) => extractor!.extractPackageArchives({
      packageDir, targetDir, packageId: "diagnostic-package", cleanupMode: "none", conflictMode: "overwrite",
      removeLinks: false, removeSamples: false, maxParallel: 1, ...extra
    })
  };
}

function nativeOutput(args: string[]) {
  return args.find(arg => arg.startsWith("-o") && arg.length > 4)?.slice(2) || args[args.length - 1];
}

function writeOutput(target: string, archive: string) {
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, `${path.basename(archive)}.txt`), "verified");
}

function events() {
  return fixture.record.mock.calls.map(call => call[0]);
}

function assertPairs(expected: number) {
  const all = events();
  expect(all.filter(event => event.phase === "started")).toHaveLength(expected);
  expect(all.filter(event => event.phase === "finished")).toHaveLength(expected);
  for (const start of all.filter(event => event.phase === "started")) {
    const finish = all.filter(event => event.phase === "finished" && event.attemptId === start.attemptId);
    expect(finish).toHaveLength(1);
    expect(finish[0]).toMatchObject({ archivePath: start.archivePath, password: start.password, backend: start.backend });
    expect(finish[0].durationMs).toBeGreaterThanOrEqual(0);
  }
}

describe("archive password attempt instrumentation", () => {
  it("records only native attempts that ran and keeps raw passwords out of logs", async () => {
    const test = await setup();
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      queueMicrotask(() => {
        if (args.includes("x")) {
          const password = args.find(arg => arg.startsWith("-p"));
          if (password === "-pcorrect-fixture-password") {
            writeOutput(nativeOutput(args), "episode.rar");
            child.emit("close", 0);
          } else {
            child.stdout.emit("data", "Wrong password");
            child.emit("close", 2);
          }
        } else child.emit("close", 0);
      });
      return child;
    };
    expect(await test.run({ passwordList: "correct-fixture-password\nnever-tried-fixture-password" })).toMatchObject({ extracted: 1, failed: 0 });
    assertPairs(3);
    expect(events().filter(event => event.phase === "finished").map(event => [event.password, event.outcome])).toEqual([
      ["", "wrong_password"], ["episode", "wrong_password"], ["correct-fixture-password", "success"]
    ]);
    expect(events().every(event => event.packageId === "diagnostic-package")).toBe(true);
    expect(fixture.logs.join("\n")).not.toContain("correct-fixture-password");
    expect(fixture.logs.join("\n")).not.toContain("never-tried-fixture-password");
  });

  it("records the compatibility and flat invocations separately", async () => {
    const test = await setup();
    let nativeCalls = 0;
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      queueMicrotask(() => {
        if (args.includes("x") || args.includes("e")) {
          nativeCalls += 1;
          if (args.includes("e")) {
            writeOutput(nativeOutput(args), "episode.rar");
            child.emit("close", 0);
          } else {
            child.stdout.emit("data", nativeCalls === 1 ? "Unknown option -idc" : "Cannot create nested/file.txt");
            child.emit("close", 2);
          }
        } else child.emit("close", 0);
      });
      return child;
    };
    expect(await test.run()).toMatchObject({ extracted: 1, failed: 0 });
    const starts = events().filter(event => event.phase === "started");
    const attemptsWithShortenedTarget = process.platform === "win32" ? 1 : 0;
    assertPairs(3 + attemptsWithShortenedTarget);
    expect(starts[0].backend).toMatch(/^legacy\//);
    expect(starts[1]).toMatchObject({ backend: `${starts[0].backend}/compat`, attempt: 1, password: starts[0].password });
    expect(starts.slice(2, -1).every(event => event.backend === starts[0].backend)).toBe(true);
    expect(starts.at(-1).backend).toBe(`${starts[0].backend}/flat`);
  });

  it("finishes a running native attempt on abort without inventing later candidates", async () => {
    const test = await setup();
    const controller = new AbortController();
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      queueMicrotask(() => {
        if (args.includes("x")) controller.abort("test");
        else child.emit("close", 0);
      });
      return child;
    };
    await expect(test.run({ signal: controller.signal, passwordList: "untried" })).rejects.toThrow("aborted:extract");
    assertPairs(1);
    expect(events().find(event => event.phase === "finished")).toMatchObject({ password: "", outcome: "aborted" });
  });

  it.each(["daemon", "spawn"])("maps JVM %s attempts after empty-first reordering and cache promotion", async (transport) => {
    const test = await setup("jvm", ["a.7z", "b.7z"]);
    const submitted: string[][] = [];
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      const execute = (request: { archive: string; target: string; passwords: string[] }) => {
        submitted.push(request.passwords);
        const passwords = Array.from(new Set(["", ...request.passwords]));
        const total = passwords.length;
        writeOutput(request.target, request.archive);
        child.stdout.emit("data", `RD_BACKEND 7zjbinding\nRD_ATTEMPT_STA`);
        child.stdout.emit("data", `RT 1 ${total}\nRD_ATTEMPT_END 1 wrong_password 3\n`);
        for (let i = 1; i <= passwords.indexOf("secret-fixture"); i += 1) {
          const outcome = passwords[i] === "secret-fixture" ? "success" : "wrong_password";
          child.stdout.emit("data", `RD_ATTEMPT_START ${i + 1} ${total}\nRD_ATTEMPT_END ${i + 1} ${outcome} 4\n`);
        }
        child.stdout.emit("data", `RD_PASSWORD ${Buffer.from("secret-fixture").toString("base64")}\n`);
        if (transport === "daemon") child.stdout.emit("data", "RD_REQUEST_DONE 0\n");
        else child.emit("close", 0);
      };
      if (args.includes("--daemon")) {
        if (transport === "daemon") {
          child.stdin.on("data", data => execute(JSON.parse(String(data))));
          queueMicrotask(() => child.stdout.emit("data", "RD_DAEMON_READY\n"));
        } else queueMicrotask(() => child.emit("error", new Error("fixture daemon unavailable")));
      } else if (args.includes("--archive")) {
        queueMicrotask(() => execute({
          archive: args[args.indexOf("--archive") + 1], target: args[args.indexOf("--target") + 1],
          passwords: args.flatMap((arg, i) => arg === "--password" ? [args[i + 1]] : [])
        }));
      } else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    expect(await test.run({ passwordList: "secret-fixture\nuntried-fixture" })).toMatchObject({ extracted: 2, failed: 0 });
    expect(submitted[0][0]).toBe("");
    expect(submitted[1][0]).toBe("secret-fixture");
    assertPairs(5);
    expect(events().filter(event => event.phase === "started").map(event => event.password)).toEqual(["", "a", "secret-fixture", "", "secret-fixture"]);
    expect(events().every(event => event.backend === "jvm/7zjbinding")).toBe(true);
    expect(fixture.logs.join("\n")).not.toContain("secret-fixture");
  });

  it("records only a JVM attempt actually started before a non-password early failure", async () => {
    const test = await setup("jvm", ["episode.7z"]);
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      if (args.includes("--daemon")) {
        child.stdin.on("data", data => {
          const request = JSON.parse(String(data));
          const total = new Set(["", ...request.passwords]).size;
          child.stdout.emit("data", `RD_BACKEND 7zjbinding\nRD_ATTEMPT_START 1 ${total}\nRD_ATTEMPT_END 1 error 1\nRD_ERROR fixture failure\nRD_REQUEST_DONE 2\n`);
        });
        queueMicrotask(() => child.stdout.emit("data", "RD_DAEMON_READY\n"));
      } else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    expect(await test.run({ passwordList: "untried-a\nuntried-b" })).toMatchObject({ extracted: 0, failed: 1 });
    assertPairs(1);
    expect(events().find(event => event.phase === "finished")).toMatchObject({ password: "", outcome: "error" });
  });

  it.each(["daemon-exit", "daemon-close", "spawn-exit", "daemon-abort", "spawn-abort"])("keeps private JVM protocol out of logs and errors for %s", async (mode) => {
    const test = await setup("jvm", ["episode.7z"]);
    const controller = new AbortController();
    const password = "synthetic-private-archive-password";
    const encoded = Buffer.from(password).toString("base64");
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      const execute = (passwords: string[]) => {
        const total = new Set(["", ...passwords]).size;
        child.stdout.emit("data", `RD_BACKEND 7zjbinding\nRD_ATTEMPT_START 1 ${total}\nRD_ATTEMPT_START 1 ${total}\nRD_PASS`);
        child.stdout.emit("data", `WORD ${encoded}\nRD_ATTEMPT_START 1 ${total}\n`);
        if (mode.endsWith("abort")) controller.abort("fixture");
        else {
          child.stderr.emit("data", "fixture CRCERROR\n");
          if (mode === "daemon-exit") child.stdout.emit("data", "RD_REQUEST_DONE 2\n");
          else child.emit("close", 2);
        }
      };
      if (args.includes("--daemon")) {
        if (mode.startsWith("daemon")) {
          child.stdin.on("data", data => execute(JSON.parse(String(data)).passwords));
          queueMicrotask(() => child.stdout.emit("data", "RD_DAEMON_READY\n"));
        } else queueMicrotask(() => child.emit("error", new Error("fixture unavailable")));
      } else if (args.includes("--archive")) queueMicrotask(() => execute(args.flatMap((arg, i) => arg === "--password" ? [args[i + 1]] : [])));
      else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    let result: unknown;
    try { result = await test.run({ signal: controller.signal, passwordList: password, onLog: (_level, message) => fixture.logs.push(message) }); }
    catch (error) { result = String(error); }
    assertPairs(1);
    expect(events().find(event => event.phase === "finished").outcome).toBe(mode.endsWith("abort") ? "aborted" : "crc_error");
    const normalOutput = `${fixture.logs.join("\n")}\n${JSON.stringify(result)}`;
    for (const privateValue of [password, encoded, "RD_PASSWORD", "RD_ATTEMPT_START", "RD_ATTEMPT_END"]) expect(normalOutput).not.toContain(privateValue);
  });

  it.each(["stdout", "stderr", "error", "close"])("ignores late %s from an aborted daemon after its replacement started", async (lateEvent) => {
    const test = await setup("jvm", ["episode.7z"]);
    const controller = new AbortController();
    let previousChild: ReturnType<typeof childProcess> | undefined;
    let requestCount = 0;
    fixture.spawn = (_command, args) => {
      const child = childProcess();
      if (args.includes("--daemon")) {
        child.stdin.on("data", data => {
          const request = JSON.parse(String(data));
          const total = new Set(["", ...request.passwords]).size;
          requestCount += 1;
          child.stdout.emit("data", `RD_BACKEND 7zjbinding\nRD_ATTEMPT_START 1 ${total}\n`);
          if (requestCount === 1) {
            previousChild = child;
            controller.abort("first request fixture");
            return;
          }
          if (lateEvent === "stdout" || lateEvent === "stderr") {
            previousChild![lateEvent].emit("data", `RD_BACKEND stale-backend\nRD_ATTEMPT_START 3 ${total}\nRD_ATTEMPT_END 3 wrong_password 1\nRD_ERROR stale daemon error\n`);
          } else if (lateEvent === "error") previousChild!.emit("error", new Error("stale daemon error"));
          else previousChild!.emit("close", 2);
          writeOutput(request.target, request.archive);
          child.stdout.emit("data", "RD_ATTEMPT_END 1 success 3\nRD_PASSWORD \nRD_REQUEST_DONE 0\n");
        });
        queueMicrotask(() => child.stdout.emit("data", "RD_DAEMON_READY\n"));
      } else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    await expect(test.run({ signal: controller.signal, passwordList: "old-password-fixture" })).rejects.toThrow("aborted:extract");
    fixture.record.mockClear();
    const result = await test.run({ passwordList: "new-password-fixture" });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(requestCount).toBe(2);
    assertPairs(1);
    expect(events().find(event => event.phase === "finished")).toMatchObject({ backend: "jvm/7zjbinding", password: "", outcome: "success" });
    expect(events().some(event => event.backend.includes("stale") || event.password === "new-password-fixture")).toBe(false);
  });
});
