import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initPackageLogs, shutdownPackageLogs } from "../src/main/package-log";
import { createManagerFixture, createTempRoot, disposeFixtures, waitUntil } from "./support/manager-fixture";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
});

afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  await disposeFixtures();
});

function recordSyncFileCalls(): string[] {
  const calls: string[] = [];
  const target = fs as unknown as Record<string, unknown>;
  for (const method of Object.keys(target).filter((name) => name.endsWith("Sync") && typeof target[name] === "function")) {
    const original = target[method] as (...args: unknown[]) => unknown;
    vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation((...args: unknown[]) => {
      calls.push(`${method}(${String(args[0] ?? "")})`);
      return Reflect.apply(original, fs, args);
    });
  }
  return calls;
}

describe("adding links", () => {
  it("adds 200 links and applies their resolved names without any synchronous file call", async () => {
    const links = Array.from({ length: 200 }, (_, index) => `https://1fichier.com/?imp${String(index).padStart(6, "0")}`);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const requested = links.filter((link) => decodeURIComponent(String(init?.body || "")).includes(link));
      return new Response(requested.map((link) => `${link};Show.${link.slice(-6)}.rar;1048576`).join("\n"), { status: 200 });
    }) as typeof fetch;
    const root = createTempRoot();
    initPackageLogs(path.join(root, "logs"));
    const fixture = createManagerFixture({ root });
    const syncCalls = recordSyncFileCalls();

    const result = fixture.manager.addPackages([{ name: "Import", links }]);
    await waitUntil(() => Object.values(fixture.session.items).every((item) => item.fileName.startsWith("Show.")), 8000);

    expect(result).toEqual({ addedPackages: 1, addedLinks: 200 });
    expect(syncCalls).toEqual([]);
    expect(Object.values(fixture.session.items).every((item) => item.targetPath === "")).toBe(true);
    vi.restoreAllMocks();
    await shutdownPackageLogs();
  }, 15_000);
});

describe("applying a resolved name", () => {
  it("drops the planned path of a link without data", () => {
    const fixture = createManagerFixture({
      packages: [{ id: "show", items: [{ id: "a", fileName: "download.bin" }] }]
    });
    const item = fixture.item("a");
    item.targetPath = path.join(fixture.outputDir, "show", "download.bin");

    fixture.internal.applyKnownFileName(item, "Show.rar");

    expect(item).toEqual(expect.objectContaining({ fileName: "Show.rar", targetPath: "" }));
  });

  it("keeps the path of a partly loaded link", () => {
    const root = createTempRoot();
    const partial = path.join(root, "downloads", "show", "partial.bin");
    const fixture = createManagerFixture({
      root,
      packages: [{ id: "show", items: [{ id: "a", fileName: "partial.bin", targetPath: partial, downloadedBytes: 4 }] }]
    });

    fixture.internal.applyKnownFileName(fixture.item("a"), "Show.rar");

    expect(fixture.item("a")).toEqual(expect.objectContaining({ fileName: "Show.rar", targetPath: partial }));
  });
});

describe("a file with the same name in the package folder", () => {
  it("is never adopted by a link that has not loaded anything", async () => {
    const fixture = createManagerFixture({
      files: { "downloads/show/Show.rar": Buffer.alloc(4096, 1) },
      packages: [{ id: "show", items: [{ id: "a", fileName: "Show.rar", totalBytes: 4096, status: "queued" }] }]
    });

    const adopted = await fixture.internal.tryFinalizeItemFromDiskAsync(fixture.pkg("show"), fixture.item("a"), "Test", "");

    expect(adopted).toBe(false);
    expect(fixture.item("a").status).toBe("queued");
  });

  it("stays untouched because the link gets a free name at its start", async () => {
    const fixture = createManagerFixture({
      files: { "downloads/show/Show.rar": "fremd" },
      packages: [{ id: "show", items: [{ id: "a", fileName: "Show.rar" }] }]
    });
    const syncCalls = recordSyncFileCalls();

    const claimed = await fixture.internal.claimTargetPathAsync("a", path.join(fixture.outputDir, "show", "Show.rar"));

    expect(path.basename(claimed)).toBe("Show (1).rar");
    expect(syncCalls).toEqual([]);
  });
});

describe("archive folders during extraction", () => {
  it("are listed once and never synchronously", async () => {
    const fixture = createManagerFixture({
      files: {
        "downloads/show/Show.E01.part1.rar": Buffer.alloc(100),
        "downloads/show/Show.E01.part2.rar": Buffer.alloc(100),
        "downloads/show/Show.E02.rar": Buffer.alloc(50)
      },
      packages: [{ id: "show", items: [{ id: "a" }] }]
    });
    const packageDir = path.join(fixture.outputDir, "show");
    const syncCalls = recordSyncFileCalls();
    const readdir = vi.spyOn(fs.promises, "readdir");

    const required = await fixture.internal.computeMinOuterArchiveRequiredBytes(new Set([
      path.join(packageDir, "Show.E01.part1.rar"),
      path.join(packageDir, "Show.E02.rar")
    ]));

    expect(required).toBeGreaterThan(0);
    expect(syncCalls).toEqual([]);
    expect(readdir.mock.calls.filter(([directory]) => String(directory) === packageDir)).toHaveLength(1);
  });

  it("lose only the volumes of the finished archive", async () => {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete" },
      files: {
        "downloads/show/Show.E01.part1.rar": "1",
        "downloads/show/Show.E01.part2.rar": "2",
        "downloads/show/Show.E02.rar": "3"
      },
      packages: [{
        id: "show",
        items: [
          { id: "p1", fileName: "Show.E01.part1.rar", status: "completed", fullStatus: "Entpacken - 100%" },
          { id: "p2", fileName: "Show.E01.part2.rar", status: "completed", fullStatus: "Entpacken - 100%" },
          { id: "e2", fileName: "Show.E02.rar", status: "completed", fullStatus: "Entpacken - Ausstehend" }
        ]
      }]
    });
    const packageDir = path.join(fixture.outputDir, "show");
    const syncCalls = recordSyncFileCalls();

    await fixture.internal.syncCleanupExtractedOuterArchive("show", fixture.pkg("show"), path.join(packageDir, "Show.E01.part1.rar"));

    expect(syncCalls).toEqual([]);
    vi.restoreAllMocks();
    expect(fs.readdirSync(packageDir)).toEqual(["Show.E02.rar"]);
  });
});

describe("links with the same placeholder name after a restart", () => {
  const packages = (secondUrl: string) => {
    const root = createTempRoot();
    const folder = path.join(root, "downloads", "show");
    return {
      root,
      packages: [{
        id: "show",
        items: [
          { id: "a", url: "https://hoster.example/one", fileName: "download.bin", targetPath: path.join(folder, "download.bin") },
          { id: "b", url: secondUrl, fileName: "download.bin", targetPath: path.join(folder, "download (1).bin") }
        ]
      }]
    };
  };

  it("stay separate when they point to different files", () => {
    const fixture = createManagerFixture(packages("https://hoster.example/two"));

    expect(fixture.pkg("show").itemIds).toEqual(["a", "b"]);
  });

  it("are merged when they are the same link", () => {
    const fixture = createManagerFixture(packages("https://hoster.example/one"));

    expect(fixture.pkg("show").itemIds).toEqual(["a"]);
  });
});
