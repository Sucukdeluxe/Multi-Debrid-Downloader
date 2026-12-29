import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerFixture, disposeFixtures, type ManagerFixture } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

function createFixture(finishDuringRound: boolean, extracted: number): ManagerFixture {
  const fixture = createManagerFixture({
    files: { "downloads/show/a.rar": "1", "downloads/show/b.rar": "2" },
    packages: [{ id: "show", items: [{ id: "a", status: "completed", fullStatus: "Fertig (1 B)" }, { id: "b", totalBytes: 1 }] }]
  });
  Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true });
  fixture.internal.runHybridExtraction = vi.fn(async () => {
    fixture.item("a").fullStatus = "Entpackt - Done (1.0s)";
    if (finishDuringRound) Object.assign(fixture.item("b"), { status: "completed", fullStatus: "Entpackt - Done (1.0s)" });
    return extracted;
  });
  return fixture;
}

describe("the end of an extraction round while downloads were running", () => {
  it("keeps a label when the last file finished meanwhile and a final round follows", async () => {
    const fixture = createFixture(true, 1);

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.internal.hybridExtractRequeue.has("show")).toBe(true);
    expect(fixture.pkg("show").postProcessLabel).toBe("Nachbearbeitung");
  });

  it.each([["files are still missing", false, 1], ["no further round follows", true, 0]])("clears the label when %s", async (_name, finished, extracted) => {
    const fixture = createFixture(finished, extracted);

    await fixture.internal.handlePackagePostProcessing("show");

    expect(fixture.pkg("show").postProcessLabel).toBeUndefined();
  });
});

describe("a link that was interrupted while its download link was renewed", () => {
  it.each([
    ["Resume-Link erneuern, Retry 1/3", "", true],
    ["Wartet", "direct_link_retry_exhausted:HTTP 416", true],
    ["Wartet", "", false]
  ])("with '%s' and error '%s' checks the file on disk first: %s", (fullStatus, lastError, expected) => {
    const fixture = createManagerFixture({ packages: [{ id: "show", items: [{ id: "a" }] }] });
    Object.assign(fixture.item("a"), { fullStatus, lastError });
    fixture.internal.processItem = vi.fn(async () => undefined);

    fixture.internal.startItem("show", "a");

    expect(fixture.internal.activeTasks.get("a").resumeCheck).toBe(expected);
  });
});

describe("the end-of-file answer of a server", () => {
  it("is recognised by its status code and not by other numbers in the text", () => {
    const fixture = createManagerFixture({ packages: [{ id: "show", items: [{ id: "a", fileName: "Show.416.rar" }] }] });
    const isEndOfFile = (lastError: string): boolean => {
      Object.assign(fixture.item("a"), { status: "failed", fullStatus: "Fehler", lastError });
      return fixture.internal.isHttp416Failure(fixture.item("a"));
    };

    expect([isEndOfFile("HTTP 416"), isEndOfFile("direct_link_retry_exhausted:HTTP 416")]).toEqual([true, true]);
    expect([isEndOfFile("Show.416.rar nicht gefunden"), isEndOfFile("Noch 1416 Bytes"), isEndOfFile("")]).toEqual([false, false, false]);
  });
});
