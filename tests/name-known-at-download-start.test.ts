import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { archiveNames, createArchivePackage, extractEverythingExcept, OPAQUE, type ArchivePackage } from "./support/archive-package";
import { disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

const servers: http.Server[] = [];

beforeEach(() => {
  extractorMock.mockReset().mockImplementation(extractEverythingExcept());
});

afterEach(async () => {
  await disposeFixtures();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function createEndlessDownload(headerFileName: string): Promise<string> {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {
      "Accept-Ranges": "bytes",
      "Content-Length": 1_048_576,
      ...(headerFileName ? { "Content-Disposition": `attachment; filename="${headerFileName}"` } : {})
    });
    response.write(Buffer.alloc(1_024, 1));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${OPAQUE}`;
}

async function createWaitingArchive(names: { unrestricted: string; header: string }): Promise<ArchivePackage> {
  const fixture = createArchivePackage([["Show.S01E01.part1.rar"], ["Show.S01E01.part2.rar"], [OPAQUE, "queued"]]);
  const directUrl = await createEndlessDownload(names.header);
  fixture.internal.debridService.unrestrictLink = async () => ({
    fileName: names.unrestricted, directUrl, fileSize: 1_048_576, retriesUsed: 0, provider: "alldebrid", providerLabel: "AllDebrid"
  });
  fixture.internal.notePackageReadinessChanged("show");
  return fixture;
}

const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));

describe("a link whose name becomes known when its download starts", () => {
  it.each([
    ["the answer of the debrid service", { unrestricted: "Show.S01E02.part1.rar", header: "" }],
    ["the header of the download", { unrestricted: OPAQUE, header: "Show.S01E02.part1.rar" }]
  ])("lets the complete archive start: %s", async (_source, names) => {
    const fixture = await createWaitingArchive(names);
    expect(fixture.item("Show.S01E01.part1.rar").fullStatus).toBe("Warte auf Parts");

    fixture.internal.startItem("show", OPAQUE);

    await waitUntil(() => fixture.item(OPAQUE).fileName === "Show.S01E02.part1.rar");
    await waitUntil(() => fixture.phases()["Show.S01E01.part1.rar"] === "extracted");
    expect(extractedArchives()).toEqual(["show.s01e01.part1.rar"]);
    expect(fixture.item(OPAQUE).status).not.toBe("completed");
  });

  it("does not wake the package when the name stays the same", async () => {
    const fixture = await createWaitingArchive({ unrestricted: "Show.S01E02.part1.rar", header: "Show.S01E02.part1.rar" });
    fixture.item(OPAQUE).fileName = "Show.S01E02.part1.rar";
    const wakeups = vi.spyOn(fixture.internal, "notePackageReadinessChanged");

    fixture.internal.startItem("show", OPAQUE);

    await waitUntil(() => fixture.item(OPAQUE).downloadedBytes > 0);
    expect(wakeups).not.toHaveBeenCalled();
  });
});
