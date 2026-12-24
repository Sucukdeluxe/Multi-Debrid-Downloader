import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryTransfers, type LibraryTransferTools } from "../src/main/library-transfer";
import { getProcessingBudget } from "../src/main/processing-budget";

let root = "";
let sourceDir = "";
let libraryDir = "";
let log: string[] = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-transfer-"));
  sourceDir = path.join(root, "extract");
  libraryDir = path.join(root, "library");
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(libraryDir);
  log = [];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function createTransfers(tools: Partial<LibraryTransferTools> = {}): LibraryTransfers {
  let chain: Promise<unknown> = Promise.resolve();
  return new LibraryTransfers({
    enqueue: (_packageId, operation) => {
      const next = chain.catch(() => undefined).then(async () => {
        log.push("begin");
        try {
          return await operation();
        } finally {
          log.push("end");
        }
      });
      chain = next;
      return next;
    },
    volumeOf: async (file) => file.includes("library") ? 2 : 1,
    copyFile: async (source, target) => {
      log.push(`copy:${path.basename(source)}`);
      await fs.promises.copyFile(source, target);
    },
    ...tools
  });
}

function mover(transfers: LibraryTransfers, name: string): () => Promise<string> {
  const sourcePath = path.join(sourceDir, name);
  const targetPath = path.join(libraryDir, name);
  return async () => {
    if (!fs.existsSync(sourcePath)) return "gone";
    const copy = await transfers.copyFor("pkg", sourcePath, targetPath);
    if (copy.state === "pending") return "pending";
    if (copy.state === "ready") {
      await fs.promises.rename(copy.path, targetPath);
      await fs.promises.rm(sourcePath);
    } else {
      await fs.promises.rename(sourcePath, targetPath);
    }
    log.push(`moved:${name}`);
    return copy.state;
  };
}

describe("moving finished videos to a library on another drive", () => {
  it("copies outside the package queue and only renames inside it", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "video a");
    const transfers = createTransfers();
    await expect(transfers.perform("pkg", mover(transfers, "a.mkv"), () => false)).resolves.toBe("ready");
    expect(log).toEqual(["begin", "end", "copy:a.mkv", "begin", "moved:a.mkv", "end"]);
    expect(fs.readdirSync(libraryDir)).toEqual(["a.mkv"]);
    expect(fs.readFileSync(path.join(libraryDir, "a.mkv"), "utf8")).toBe("video a");
    expect(fs.readdirSync(sourceDir)).toEqual([]);
  });

  it("renames at once on the same drive", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "video a");
    const transfers = createTransfers({ volumeOf: async () => 1 });
    await expect(transfers.perform("pkg", mover(transfers, "a.mkv"), () => false)).resolves.toBe("direct");
    expect(log).toEqual(["begin", "moved:a.mkv", "end"]);
  });

  it("leaves the queue free for other work while it copies and copies a file only once", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "video a");
    let finishCopy: () => void = () => {};
    const copyStarted = vi.fn();
    const transfers = createTransfers({
      copyFile: async (source, target) => {
        copyStarted();
        await new Promise<void>((resolve) => { finishCopy = resolve; });
        await fs.promises.copyFile(source, target);
      }
    });
    const first = transfers.perform("pkg", mover(transfers, "a.mkv"), () => false);
    await vi.waitFor(() => expect(copyStarted).toHaveBeenCalledTimes(1));
    expect(getProcessingBudget().downloadWrites.limit).toBeGreaterThan(0);
    await expect(transfers.perform("pkg", async () => "other work", () => false)).resolves.toBe("other work");
    const second = transfers.perform("pkg", mover(transfers, "a.mkv"), () => false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    finishCopy();
    expect((await Promise.all([first, second])).sort()).toEqual(["gone", "ready"]);
    expect(copyStarted).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(libraryDir)).toEqual(["a.mkv"]);
  });

  it("keeps the source and leaves nothing behind when the copy fails", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "video a");
    const transfers = createTransfers({
      copyFile: async (_source, target) => {
        fs.writeFileSync(target, "vid");
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
    });
    await expect(transfers.perform("pkg", mover(transfers, "a.mkv"), () => false)).rejects.toThrow("ENOSPC");
    expect(fs.readdirSync(libraryDir)).toEqual([]);
    expect(fs.readdirSync(sourceDir)).toEqual(["a.mkv"]);
  });

  it("throws the copy away when the package is removed meanwhile", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "video a");
    let aborted = false;
    const transfers = createTransfers({
      copyFile: async (source, target) => {
        await fs.promises.copyFile(source, target);
        aborted = true;
      }
    });
    await expect(transfers.perform("pkg", mover(transfers, "a.mkv"), () => aborted)).resolves.toBe("pending");
    expect(fs.readdirSync(libraryDir)).toEqual([]);
    expect(fs.readdirSync(sourceDir)).toEqual(["a.mkv"]);
  });

  it("copies again when the file changed during the copy", async () => {
    const sourcePath = path.join(sourceDir, "a.mkv");
    fs.writeFileSync(sourcePath, "old");
    let copies = 0;
    const transfers = createTransfers({
      copyFile: async (source, target) => {
        await fs.promises.copyFile(source, target);
        copies += 1;
        if (copies === 1) fs.writeFileSync(sourcePath, "newer content");
      }
    });
    await transfers.perform("pkg", mover(transfers, "a.mkv"), () => false);
    expect(copies).toBe(2);
    expect(fs.readFileSync(path.join(libraryDir, "a.mkv"), "utf8")).toBe("newer content");
    expect(fs.readdirSync(libraryDir)).toEqual(["a.mkv"]);
  });

  it("removes copies an earlier run left behind", async () => {
    fs.writeFileSync(path.join(libraryDir, "~mdd-move-0a1b2c3d-1111-2222-3333-444455556666.tmp"), "rest");
    fs.writeFileSync(path.join(libraryDir, "other.tmp"), "foreign");
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "video a");
    const transfers = createTransfers();
    await transfers.perform("pkg", mover(transfers, "a.mkv"), () => false);
    expect(fs.readdirSync(libraryDir).sort()).toEqual(["a.mkv", "other.tmp"]);
  });

  it("compares equal sized files outside the queue and remembers the result for the whole run", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "same size 1");
    fs.writeFileSync(path.join(libraryDir, "a.mkv"), "same size 2");
    const compareFiles = vi.fn(async () => {
      log.push("compare");
      return false;
    });
    const transfers = createTransfers({ compareFiles });
    const results: Array<boolean | undefined> = [];
    await transfers.perform("pkg", async () => {
      const equal = await transfers.compare("pkg", path.join(sourceDir, "a.mkv"), path.join(libraryDir, "a.mkv"));
      results.push(equal);
      if (equal === undefined) return "pending";
      const copy = await transfers.copyFor("pkg", path.join(sourceDir, "a.mkv"), path.join(libraryDir, "a (2).mkv"));
      if (copy.state === "ready") await fs.promises.rename(copy.path, path.join(libraryDir, "a (2).mkv"));
      return copy.state;
    }, () => false);
    expect(results).toEqual([undefined, false, false]);
    expect(compareFiles).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["begin", "end", "compare", "begin", "end", "copy:a.mkv", "begin", "end"]);
  });

  it("works at once when nobody can wait for a preparation", async () => {
    fs.writeFileSync(path.join(sourceDir, "a.mkv"), "same");
    fs.writeFileSync(path.join(libraryDir, "a.mkv"), "same");
    const transfers = createTransfers();
    await expect(transfers.compare("pkg", path.join(sourceDir, "a.mkv"), path.join(libraryDir, "a.mkv"))).resolves.toBe(true);
    await expect(transfers.copyFor("pkg", path.join(sourceDir, "a.mkv"), path.join(libraryDir, "a.mkv"))).resolves.toEqual({ state: "direct" });
  });
});
