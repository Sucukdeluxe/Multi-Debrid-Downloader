import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { crc32 } from "node:zlib";

export interface FakeArchive {
  files?: Record<string, Buffer | string>;
  gate?: Promise<unknown>;
  output?: string;
  exitCode?: number;
  password?: string;
  pathError?: "long" | "always";
  repair?: FakeRepair;
}

export interface FakeRepair {
  gate?: Promise<unknown>;
  end?: Promise<unknown>;
  exitCode?: number;
  result?: "repaired" | "still-damaged" | "nothing";
}

const INTACT_CONTENT = "original";
const DAMAGED_CONTENT = "DAMAGED!";

export const fakeRar = {
  archives: new Map<string, FakeArchive>(),
  running: new Set<string>(),
  mostAtOnce: 0,
  started: [] as string[],
  finished: [] as string[],
  calls: [] as Array<{ archive: string; command: string; args: string[] }>,
  onStart: undefined as ((archive: string) => void) | undefined,
  repairs: [] as string[],
  repairing: new Set<string>(),
  mostRepairsAtOnce: 0,
  onRepairStart: undefined as ((archive: string) => void) | undefined,
  subst: undefined as ((args: string[]) => string | Error) | undefined,
  drives: new Map<string, string>()
};

export function resetFakeRar(): void {
  fakeRar.archives.clear();
  fakeRar.running.clear();
  fakeRar.mostAtOnce = 0;
  fakeRar.started = [];
  fakeRar.finished = [];
  fakeRar.calls = [];
  fakeRar.onStart = undefined;
  fakeRar.repairs = [];
  fakeRar.repairing.clear();
  fakeRar.mostRepairsAtOnce = 0;
  fakeRar.onRepairStart = undefined;
  fakeRar.subst = undefined;
  fakeRar.drives.clear();
}

export function rarBytes(options: { encrypted?: boolean; content?: string; recoveryRecord?: boolean } = {}): Buffer {
  const block = (type: number, flags: number, size: number): Buffer => {
    const bytes = Buffer.alloc(size);
    bytes[2] = type;
    bytes.writeUInt16LE(flags, 3);
    bytes.writeUInt16LE(size, 5);
    return bytes;
  };
  const sign = (bytes: Buffer): Buffer => {
    bytes.writeUInt16LE(crc32(bytes.subarray(2)) & 0xffff, 0);
    return bytes;
  };
  const payload = Buffer.from(options.content ?? "original");
  const file = block(0x74, 0x8000 | (options.encrypted ? 0x04 : 0), 32);
  file.writeUInt32LE(payload.length, 7);
  const body = Buffer.concat([Buffer.from("526172211a0700", "hex"), sign(block(0x73, options.recoveryRecord ? 0x41 : 1, 13)), sign(file), payload]);
  const end = block(0x7b, 2, 11);
  end.writeUInt32LE(crc32(body) >>> 0, 7);
  return Buffer.concat([body, sign(end)]);
}

function replaceContent(bytes: Buffer, from: string, to: string): Buffer {
  const position = bytes.indexOf(from);
  if (position < 0) return Buffer.from(bytes);
  const changed = Buffer.from(bytes);
  changed.write(to, position, "latin1");
  return changed;
}

export function damagedRarBytes(options: { content?: string; recoveryRecord?: boolean } = {}): Buffer {
  const intact = rarBytes({ content: `${options.content ?? ""}${INTACT_CONTENT}`, recoveryRecord: options.recoveryRecord ?? true });
  return replaceContent(intact, INTACT_CONTENT, DAMAGED_CONTENT);
}

function isDamaged(archivePath: string): boolean {
  try {
    return fs.readFileSync(archivePath).includes(DAMAGED_CONTENT);
  } catch {
    return false;
  }
}

function targetDirectory(args: string[]): string {
  const raw = args.find(arg => /^-o.{3,}/.test(arg))?.slice(2) || args[args.length - 1];
  const drive = raw.match(/^([A-Z]):\\*$/i)?.[1]?.toUpperCase();
  return (drive && fakeRar.drives.get(drive)) || raw;
}

function runFakeTool(command: string, args: string[]) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    kill: (): boolean => {
      void endRepair().then(() => close(null));
      return true;
    }
  });
  const archive = args.map(arg => path.basename(arg)).find(name => fakeRar.archives.has(name));
  let closed = false;
  const endRepair = async (): Promise<unknown> => archive && fakeRar.repairing.has(archive) ? fakeRar.archives.get(archive)?.repair?.end : undefined;
  const close = (code: number | null): void => {
    if (closed) return;
    closed = true;
    if (archive) fakeRar.repairing.delete(archive);
    if (archive && fakeRar.running.delete(archive)) fakeRar.finished.push(archive);
    child.emit("close", code);
  };
  const unpacking = args[0] === "x" || args[0] === "e";
  const archivePath = args.find(arg => path.basename(arg) === archive) || "";
  const repair = async (name: string): Promise<void> => {
    const plan: FakeRepair = fakeRar.archives.get(name)?.repair ?? {};
    fakeRar.repairs.push(name);
    fakeRar.repairing.add(name);
    fakeRar.mostRepairsAtOnce = Math.max(fakeRar.mostRepairsAtOnce, fakeRar.repairing.size);
    fakeRar.onRepairStart?.(name);
    await new Promise(resolve => setTimeout(resolve, 5));
    await plan.gate;
    if (closed) return;
    const result = plan.result ?? "repaired";
    if (result !== "nothing") {
      const source = fs.readFileSync(archivePath);
      const fixed = result === "repaired" ? replaceContent(source, DAMAGED_CONTENT, INTACT_CONTENT) : source;
      fs.writeFileSync(path.join(args[args.length - 1], `fixed.${name}`), fixed);
    }
    close(plan.exitCode ?? (result === "nothing" ? 3 : 0));
  };
  queueMicrotask(async () => {
    if (archive && args[0] === "r") {
      await repair(archive);
      return;
    }
    if (!archive || !unpacking) {
      close(0);
      return;
    }
    const plan = fakeRar.archives.get(archive)!;
    fakeRar.calls.push({ archive, command, args });
    fakeRar.running.add(archive);
    fakeRar.started.push(archive);
    fakeRar.mostAtOnce = Math.max(fakeRar.mostAtOnce, fakeRar.running.size);
    fakeRar.onStart?.(archive);
    await new Promise(resolve => setTimeout(resolve, 5));
    await plan.gate;
    if (closed) return;
    if (plan.password && !args.includes(`-p${plan.password}`)) {
      child.stderr.emit("data", "Incorrect password for film.mkv");
      close(11);
      return;
    }
    const usesShortDrive = /^[A-Z]:\\+$/i.test(args[args.length - 1]);
    if (args[0] === "x" && (plan.pathError === "always" || (plan.pathError === "long" && !usesShortDrive))) {
      child.stderr.emit("data", "Cannot create film.mkv");
      close(9);
      return;
    }
    if (isDamaged(archivePath)) {
      child.stderr.emit("data", `${archive}: checksum error in film.mkv\nTotal errors: 1`);
      close(3);
      return;
    }
    if (plan.output) child.stderr.emit("data", plan.output);
    if (!plan.exitCode) {
      const target = targetDirectory(args);
      fs.mkdirSync(target, { recursive: true });
      for (const [name, content] of Object.entries(plan.files ?? { [`${path.parse(archive).name}.mkv`]: "film" })) {
        fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
        fs.writeFileSync(path.join(target, name), content);
      }
    }
    close(plan.exitCode ?? 0);
  });
  return child;
}

export function withFakeRar<T extends typeof import("node:child_process")>(actual: T): T {
  return {
    ...actual,
    execFile: (...args: any[]) => {
      const answer = /subst/i.test(String(args[0])) ? fakeRar.subst?.(args[1]) : undefined;
      const failure = answer === undefined ? new Error("test subprocess unavailable") : answer instanceof Error ? answer : null;
      args.at(-1)(failure, failure ? "" : answer, "");
    },
    spawnSync: () => ({ status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    spawn: (command: string, args: string[]) => runFakeTool(command, args)
  } as unknown as T;
}
