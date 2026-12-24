import { afterEach, describe, expect, it, vi } from "vitest";
import { describeExtractionRefusal, requestExtraction } from "../src/renderer/extraction-request";
import { translateUiText } from "../src/renderer/i18n";
import type { AppLanguage, ExtractionRequestResult } from "../src/shared/types";
import { addPackage, clearQueue, mountApp, mountedAppAvailable, waitUntil, type MountedApp } from "./support/mounted-app";

let app: MountedApp | null = null;

afterEach(() => {
  app?.dispose();
  app = null;
});

describe("extraction request", () => {
  it("stays quiet when the extraction was started", async () => {
    expect(describeExtractionRefusal({ started: true })).toBeNull();
    expect(await requestExtraction("one", async () => ({ started: true }))).toBeNull();
  });

  it("explains in both languages why nothing was started", async () => {
    const message = await requestExtraction("one", async () => ({ started: false, reason: "Es fehlt mindestens ein Archivteil" }));
    expect(message).toBe("Entpacken nicht gestartet: Es fehlt mindestens ein Archivteil");
    expect(translateUiText(message!, "en")).toBe("Extraction not started: At least one archive part is missing");
    expect(describeExtractionRefusal({ started: false })).toBe("Entpacken nicht gestartet");
  });

  it("reports a failed request instead of dropping it", async () => {
    const message = await requestExtraction("one", async () => { throw new Error("Verbindung getrennt"); });
    expect(message).toBe("Entpacken konnte nicht gestartet werden: Error: Verbindung getrennt");
    expect(translateUiText(message!, "en")).toContain("Extraction could not be started: ");
  });
});

describe.skipIf(!mountedAppAvailable)("Jetzt entpacken in the download menu", () => {
  async function extractFromMenu(language: AppLanguage, result: ExtractionRequestResult) {
    const extractNow = vi.fn(async () => result);
    const view = app = await mountApp(({ snapshot }) => {
      snapshot.settings.language = language;
      clearQueue(snapshot);
      addPackage(snapshot, "show", 2, { status: "completed", downloadedBytes: 1000, progressPercent: 100, fullStatus: "Fertig (1000 B)" });
    }, { collapsedPackages: { show: true }, prepareApi: (api) => { api.extractNow = extractNow; } });
    const row = view.host.querySelector<HTMLElement>(".downloads-package-row")!;
    row.dispatchEvent(new (window as any).MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const label = language === "en" ? "Extract now" : "Jetzt entpacken";
    const entry = (): HTMLButtonElement | undefined => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label);
    await waitUntil(() => entry() !== undefined, "the menu entry");
    entry()!.click();
    await waitUntil(() => extractNow.mock.calls.length === 1, "the request");
    expect(extractNow).toHaveBeenCalledWith("show");
    return () => document.querySelector(".toast")?.textContent ?? "";
  }

  it.each<[AppLanguage, string]>([
    ["de", "Entpacken nicht gestartet: Das Paket wird bereits verarbeitet"],
    ["en", "Extraction not started: The package is already being processed"]
  ])("shows the refusal as a notice in %s", async (language, text) => {
    const toast = await extractFromMenu(language, { started: false, reason: "Das Paket wird bereits verarbeitet" });
    await waitUntil(() => toast() === text, "the notice");
  });

  it("shows no notice when the extraction starts", async () => {
    const toast = await extractFromMenu("de", { started: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(toast()).toBe("");
  });
});
