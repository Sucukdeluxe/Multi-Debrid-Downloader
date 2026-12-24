import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStagedExtraction, isVerifiedExtractionOutput, moveVerifiedExtractionOutput, forgetVerifiedExtractionOutput } from "../src/main/extraction-output";

const roots: string[] = [];
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-staging-test-"));
  roots.push(root);
  const target = path.join(root, "out");
  await fs.mkdir(target);
  return { root, target };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("verified extraction output", () => {
  it("never exposes failed output to a following successful archive", async () => {
    const { root, target } = await setup();
    await expect(withStagedExtraction(target, "overwrite", async stage => {
      await fs.writeFile(path.join(stage, "bad.mkv"), "partial");
      expect(await fs.readdir(target)).toEqual([]);
      throw new Error("CRCERROR");
    })).rejects.toThrow("CRCERROR");
    await withStagedExtraction(target, "overwrite", async stage => {
      await fs.writeFile(path.join(stage, "good.mkv"), "verified");
    });
    expect((await fs.readdir(target)).filter(name => !name.startsWith(".rd_"))).toEqual(["good.mkv"]);
    expect(await isVerifiedExtractionOutput(target, path.join(target, "good.mkv"))).toBe(true);
    expect(await fs.readdir(root)).toEqual(["out"]);
  });

  it("keeps existing output unchanged after failure and abort", async () => {
    const { target } = await setup();
    const file = path.join(target, "episode.mkv");
    await fs.writeFile(file, "existing");
    const abort = new AbortController();
    await expect(withStagedExtraction(target, "overwrite", async stage => {
      await fs.writeFile(path.join(stage, "episode.mkv"), "partial");
      abort.abort();
    }, abort.signal)).rejects.toThrow("aborted:extract");
    expect(await fs.readFile(file, "utf8")).toBe("existing");
  });

  it("reports the interruption and not the temporary file that is still in use", async () => {
    const { target } = await setup();
    const abort = new AbortController();
    const busy = Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
    const remove = vi.spyOn(nodeFs.promises, "rm").mockRejectedValue(busy);
    try {
      await expect(withStagedExtraction(target, "overwrite", async stage => {
        await fs.writeFile(path.join(stage, "episode.mkv"), "partial");
        abort.abort();
        throw new Error("aborted:extract");
      }, abort.signal)).rejects.toThrow("aborted:extract");
      expect(remove).toHaveBeenCalled();
    } finally {
      remove.mockRestore();
    }
  });

  it.each(["skip", "ask", "overwrite", "rename"] as const)("preserves %s conflict semantics after validation", async mode => {
    const { target } = await setup();
    await fs.writeFile(path.join(target, "episode.mkv"), mode === "skip" || mode === "ask" ? "verified" : "existing");
    const published = await withStagedExtraction(target, mode, async stage => {
      await fs.writeFile(path.join(stage, "episode.mkv"), "verified");
      await fs.mkdir(path.join(stage, "folder"));
      await fs.writeFile(path.join(stage, "folder", "episode.nfo"), "info");
    });
    expect(published).toEqual([mode === "rename" ? "episode (1).mkv" : "episode.mkv", path.join("folder", "episode.nfo")]);
    expect(await fs.readFile(path.join(target, "episode.mkv"), "utf8")).toBe(mode === "rename" ? "existing" : "verified");
    expect(await fs.readFile(path.join(target, "folder", "episode.nfo"), "utf8")).toBe("info");
    if (mode === "rename") expect(await fs.readFile(path.join(target, "episode (1).mkv"), "utf8")).toBe("verified");
  });

  it("serializes simultaneous rename publications to avoid overwriting", async () => {
    const { target } = await setup();
    await fs.writeFile(path.join(target, "episode.mkv"), "original");
    await Promise.all(["one", "two"].map(value => withStagedExtraction(target, "rename", async stage => {
      await fs.writeFile(path.join(stage, "episode.mkv"), value);
    })));
    expect((await fs.readdir(target)).filter(name => !name.startsWith(".rd_"))).toEqual(["episode (1).mkv", "episode (2).mkv", "episode.mkv"]);
    const published = await Promise.all([1, 2].map(index => fs.readFile(path.join(target, `episode (${index}).mkv`), "utf8")));
    expect(new Set(published)).toEqual(new Set(["one", "two"]));
    expect(await fs.readFile(path.join(target, "episode.mkv"), "utf8")).toBe("original");
  });

  it("rejects empty successful extractor output", async () => {
    const { target } = await setup();
    await expect(withStagedExtraction(target, "skip", async () => {})).rejects.toThrow("Keine entpackten Dateien");
  });

  it("does not publish through a destination junction", async () => {
    const { root, target } = await setup();
    const external = path.join(root, "external");
    await fs.mkdir(external);
    await fs.symlink(external, path.join(target, "linked"), "junction");
    await expect(withStagedExtraction(target, "overwrite", async stage => {
      await fs.mkdir(path.join(stage, "linked"));
      await fs.writeFile(path.join(stage, "linked", "bad.mkv"), "bad");
    })).rejects.toThrow("Unsicherer Entpack-Zielordner");
    expect(await fs.readdir(external)).toEqual([]);
  });

  it("does not certify old unverified output just because skip kept its filename", async () => {
    const { target } = await setup();
    const file = path.join(target, "episode.mkv");
    await fs.writeFile(file, "wrong");
    await expect(withStagedExtraction(target, "skip", async stage => {
      await fs.writeFile(path.join(stage, "episode.mkv"), "valid");
    })).rejects.toThrow("Vorhandene Entpackausgabe weicht");
    expect(await isVerifiedExtractionOutput(target, file)).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe("wrong");
  });

  it("can certify a byte-identical existing output without replacing it", async () => {
    const { target } = await setup();
    const file = path.join(target, "episode.mkv");
    await fs.writeFile(file, "valid");
    await withStagedExtraction(target, "skip", async stage => {
      await fs.writeFile(path.join(stage, "episode.mkv"), "valid");
    });
    expect(await isVerifiedExtractionOutput(target, file)).toBe(true);
    const moved = path.join(target, "renamed.mkv");
    await fs.rename(file, moved);
    await moveVerifiedExtractionOutput(target, file, moved);
    expect(await isVerifiedExtractionOutput(target, moved)).toBe(true);
    expect(await isVerifiedExtractionOutput(target, file)).toBe(false);
    await fs.writeFile(moved, "changed");
    expect(await isVerifiedExtractionOutput(target, moved)).toBe(false);
    await forgetVerifiedExtractionOutput(target, moved);
    expect(await fs.readdir(target)).toEqual(["renamed.mkv"]);
  });

  it("uses the real target filesystem when the configured root is a junction", async () => {
    const { root, target } = await setup();
    const alias = path.join(root, "alias");
    await fs.symlink(target, alias, "junction");
    await withStagedExtraction(alias, "overwrite", async stage => {
      expect(path.dirname(stage)).toBe(root);
      await fs.writeFile(path.join(stage, "episode.mkv"), "valid");
    });
    expect(await isVerifiedExtractionOutput(alias, path.join(alias, "episode.mkv"))).toBe(true);
  });

  it("rejects archive-supplied provenance metadata", async () => {
    const { target } = await setup();
    await expect(withStagedExtraction(target, "overwrite", async stage => {
      await fs.writeFile(path.join(stage, ".rd_verified_extraction.json"), "{}");
      await fs.writeFile(path.join(stage, "episode.mkv"), "untrusted");
    })).rejects.toThrow("Reservierter Entpackpfad");
    expect(await fs.readdir(target)).toEqual([]);
  });
});
