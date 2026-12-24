import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadItem } from "../src/shared/types";
import { createManagerFixture, disposeFixtures, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
});

afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  await disposeFixtures();
});

interface LinkState {
  url: string;
  fileName: string;
  targetName: string;
  status: DownloadItem["status"];
  downloadedBytes: number;
}

function linkStates(fixture: ManagerFixture, packageId: string): LinkState[] {
  return fixture.pkg(packageId).itemIds.map((id) => {
    const item = fixture.item(id);
    return {
      url: item.url,
      fileName: item.fileName,
      targetName: item.targetPath ? path.basename(item.targetPath) : "",
      status: item.status,
      downloadedBytes: item.downloadedBytes
    };
  });
}

function restart(before: ManagerFixture): ManagerFixture {
  const session = structuredClone(before.session);
  return createManagerFixture({
    root: before.root,
    packages: session.packageOrder.map((packageId) => {
      const { itemIds, ...pkg } = session.packages[packageId];
      return { ...pkg, items: itemIds.map((itemId) => session.items[itemId]) };
    })
  });
}

function importNumbered(extension: string): { fixture: ManagerFixture; packageId: string; items: DownloadItem[] } {
  const fixture = createManagerFixture();
  const links = ["one", "two", "three"].map((name) => `https://hoster.example/${name}`);
  fixture.manager.addPackages([{ name: "Movies", links, fileNames: [1, 2, 3].map((number) => `Movie (${number}).${extension}`) }]);
  const packageId = fixture.session.packageOrder[0];
  return { fixture, packageId, items: fixture.pkg(packageId).itemIds.map((id) => fixture.item(id)) };
}

function loadFile(fixture: ManagerFixture, item: DownloadItem, bytes: number, totalBytes: number): string {
  const targetPath = path.join(fixture.pkg(item.packageId).outputDir, item.fileName);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.alloc(bytes, item.fileName));
  Object.assign(item, { targetPath, downloadedBytes: bytes, totalBytes, progressPercent: Math.floor(bytes / totalBytes * 100) });
  return targetPath;
}

describe("numbered files of one import after a restart", () => {
  it("all stay in the list when the first one is finished", () => {
    const { fixture, packageId, items } = importNumbered("mkv");
    expect(items.map((item) => item.targetPath)).toEqual(["", "", ""]);
    const finished = loadFile(fixture, items[0], 20_000, 20_000);
    Object.assign(items[0], { status: "completed", fullStatus: "Fertig (19,5 KB)", statusInfo: { phase: "finished", bytes: 20_000 } });
    const before = linkStates(fixture, packageId);
    const content = fs.readFileSync(finished);

    const after = restart(fixture);

    expect(linkStates(after, packageId)).toEqual(before);
    expect(before.map((state) => state.status)).toEqual(["completed", "queued", "queued"]);
    expect(fs.readdirSync(path.dirname(finished))).toEqual(["Movie (1).mkv"]);
    expect(fs.readFileSync(finished).equals(content)).toBe(true);
  });

  it("never hand their loaded bytes to another link", () => {
    const { fixture, packageId, items } = importNumbered("rar");
    const partial = loadFile(fixture, items[0], 5_000, 20_000);
    const before = linkStates(fixture, packageId);

    const after = restart(fixture);

    expect(linkStates(after, packageId)).toEqual(before);
    expect(before.map((state) => state.downloadedBytes)).toEqual([5_000, 0, 0]);
    expect(fs.readdirSync(path.dirname(partial))).toEqual(["Movie (1).rar"]);
  });

  it("stay the same over several restarts", () => {
    const { fixture, packageId, items } = importNumbered("mkv");
    loadFile(fixture, items[1], 20_000, 20_000);
    Object.assign(items[1], { status: "completed", fullStatus: "Fertig (19,5 KB)", statusInfo: { phase: "finished", bytes: 20_000 } });
    const before = linkStates(fixture, packageId);

    expect(linkStates(restart(restart(fixture)), packageId)).toEqual(before);
  });
});

describe("links with a numbered path after a restart", () => {
  const folder = "downloads/show";

  function restored(files: Record<string, string>, items: (ItemSpec & { targetName?: string })[]): ManagerFixture {
    const base = createManagerFixture({ files: Object.fromEntries(Object.entries(files).map(([name, content]) => [`${folder}/${name}`, content])) });
    return createManagerFixture({
      root: base.root,
      packages: [{
        id: "show",
        items: items.map(({ targetName, ...item }) => ({ ...item, targetPath: targetName ? path.join(base.root, "downloads", "show", targetName) : "" }))
      }]
    });
  }

  function folderFiles(fixture: ManagerFixture): string[] {
    return fs.readdirSync(path.join(fixture.outputDir, "show")).sort();
  }

  it("keep both files when different links loaded the same name", () => {
    const fixture = restored({ "Movie.mkv": "first", "Movie (1).mkv": "second" }, [
      { id: "a", fileName: "Movie.mkv", targetName: "Movie.mkv", status: "completed", fullStatus: "Fertig (5 B)", totalBytes: 5 },
      { id: "b", fileName: "Movie.mkv", targetName: "Movie (1).mkv", status: "completed", fullStatus: "Fertig (6 B)", totalBytes: 6 }
    ]);

    expect(fixture.pkg("show").itemIds).toEqual(["a", "b"]);
    expect(folderFiles(fixture)).toEqual(["Movie (1).mkv", "Movie.mkv"]);
    expect(fs.readFileSync(fixture.item("b").targetPath, "utf8")).toBe("second");
  });

  it("do not take the place of an unloaded link with the plain name", () => {
    const fixture = restored({ "Movie (1).mkv": "numbered" }, [
      { id: "plain", fileName: "Movie.mkv" },
      { id: "numbered", fileName: "Movie (1).mkv", targetName: "Movie (1).mkv", status: "completed", fullStatus: "Fertig (8 B)", totalBytes: 8 }
    ]);

    expect(fixture.pkg("show").itemIds).toEqual(["plain", "numbered"]);
    expect(fixture.item("plain")).toEqual(expect.objectContaining({ status: "queued", fileName: "Movie.mkv", targetPath: "" }));
    expect(path.basename(fixture.item("numbered").targetPath)).toBe("Movie (1).mkv");
    expect(folderFiles(fixture)).toEqual(["Movie (1).mkv"]);
  });

  it("keep a number that belongs to the file name", () => {
    const fixture = restored({ "Movie (2020).mkv": "loaded" }, [
      { id: "a", fileName: "Movie (2020).mkv", targetName: "Movie (2020).mkv", status: "completed", fullStatus: "Fertig (6 B)", totalBytes: 6 },
      { id: "b", fileName: "Other (2021).mkv", targetName: "Other (2021).mkv" }
    ]);

    expect(fixture.item("a").fileName).toBe("Movie (2020).mkv");
    expect(path.basename(fixture.item("b").targetPath)).toBe("Other (2021).mkv");
    expect(fixture.item("b").fileName).toBe("Other (2021).mkv");
    expect(folderFiles(fixture)).toEqual(["Movie (2020).mkv"]);
  });

  it("keep a name that was resolved after the download started", () => {
    const fixture = restored({ "download (1).bin": "loaded" }, [
      { id: "a", fileName: "Show.S01E01.mkv", targetName: "download (1).bin", downloadedBytes: 6, totalBytes: 60 }
    ]);

    expect(fixture.item("a").fileName).toBe("Show.S01E01.mkv");
  });

  it("still lose a number that only the app had added", () => {
    const fixture = restored({ "Movie (1).mkv": "loaded" }, [
      { id: "a", fileName: "Movie.mkv", targetName: "Movie (1).mkv", status: "completed", fullStatus: "Fertig (6 B)", totalBytes: 6 }
    ]);

    expect(path.basename(fixture.item("a").targetPath)).toBe("Movie.mkv");
    expect(folderFiles(fixture)).toEqual(["Movie.mkv"]);
  });

  it("are still merged when the same link exists twice", () => {
    const url = "https://hoster.example/same";
    const fixture = restored({ "Movie (1).mkv": "loaded" }, [
      { id: "a", url, fileName: "Movie.mkv", totalBytes: null },
      { id: "b", url, fileName: "Movie.mkv", targetName: "Movie (1).mkv", status: "completed", fullStatus: "Fertig (6 B)", totalBytes: 6 }
    ]);

    expect(fixture.pkg("show").itemIds).toEqual(["a"]);
    expect(fixture.item("a")).toEqual(expect.objectContaining({ status: "completed", fileName: "Movie.mkv" }));
    expect(folderFiles(fixture)).toEqual(["Movie.mkv"]);
  });

  it("find their own twin even when another link has the same name", () => {
    const url = "https://hoster.example/same";
    const fixture = restored({ "Movie (1).mkv": "loaded" }, [
      { id: "foreign", fileName: "Movie.mkv" },
      { id: "twin", url, fileName: "Movie.mkv", totalBytes: null },
      { id: "loaded", url, fileName: "Movie.mkv", targetName: "Movie (1).mkv", status: "completed", fullStatus: "Fertig (6 B)", totalBytes: 6 }
    ]);

    expect(fixture.pkg("show").itemIds).toEqual(["foreign", "twin"]);
    expect(fixture.item("foreign")).toEqual(expect.objectContaining({ status: "queued", targetPath: "", downloadedBytes: 0 }));
    expect(fixture.item("twin").status).toBe("completed");
  });

  it.each([["shorter", "x"], ["longer", "a much longer file"]])("leave a %s file of another link alone when their twin has the same name", (_name, content) => {
    const url = "https://hoster.example/same";
    const fixture = restored({ "Movie.mkv": content, "Movie (1).mkv": "loaded" }, [
      { id: "foreign", fileName: "Movie.mkv", targetName: "Movie.mkv", status: "completed", fullStatus: "Fertig", totalBytes: content.length },
      { id: "twin", url, fileName: "Movie.mkv", totalBytes: null },
      { id: "loaded", url, fileName: "Movie.mkv", targetName: "Movie (1).mkv", status: "completed", fullStatus: "Fertig (6 B)", totalBytes: 6 }
    ]);

    expect(fixture.pkg("show").itemIds).toEqual(["foreign", "twin", "loaded"]);
    expect(fs.readFileSync(fixture.item("foreign").targetPath, "utf8")).toBe(content);
    expect(fs.readFileSync(fixture.item("loaded").targetPath, "utf8")).toBe("loaded");
  });
});
