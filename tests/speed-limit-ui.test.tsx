import { afterEach, describe, expect, it, vi } from "vitest";
import type { RendererSettings, RendererSettingsUpdate } from "../src/shared/types";
import { mountApp, mountedAppAvailable, wait, waitUntil, type MountedApp } from "./support/mounted-app";

let app: MountedApp | null = null;
let saved: RendererSettingsUpdate[] = [];
let failSaves = false;

async function openApp(change: Partial<RendererSettings>): Promise<MountedApp> {
  saved = [];
  failSaves = false;
  app = await mountApp(({ snapshot }) => {
    Object.assign(snapshot.settings, { bandwidthSchedules: [], ...change });
  }, {
    prepareApi: (api) => {
      const updateSettings = api.updateSettings;
      api.updateSettings = async (patch) => {
        saved.push(patch);
        if (failSaves) throw new Error("Datenträger voll");
        return updateSettings(patch);
      };
    }
  });
  return app;
}

function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
  input.dispatchEvent(new (window as any).Event("input", { bubbles: true }));
}

function press(input: HTMLInputElement, key: string): void {
  input.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key, bubbles: true }));
}

const menu = (view: MountedApp) => {
  const grid = view.host.querySelector<HTMLElement>(".menu-settings-grid")!;
  return {
    toggle: grid.querySelector<HTMLInputElement>('input[type="checkbox"]')!,
    input: grid.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!,
    status: () => grid.querySelector(".menu-speed-status")?.textContent,
    button: (label: string) => grid.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  };
};

async function openSpeedSettings(view: MountedApp) {
  view.openView("Einstellungen");
  await waitUntil(() => view.host.querySelector(".settings-sidebar-item") !== null, "the settings view");
  [...view.host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item")].find((entry) => entry.textContent?.startsWith("Geschwindigkeit & Proxy"))!.click();
  await waitUntil(() => view.host.querySelector('[data-settings-field="speedLimitInput"]') !== null, "the speed settings");
  const field = (id: string): HTMLElement => view.host.querySelector<HTMLElement>(`[data-settings-field="${id}"]`)!;
  return {
    field,
    input: (id: string) => field(id).querySelector<HTMLInputElement>("input")!,
    toggle: (id: string) => field(id).querySelector<HTMLButtonElement>('[role="switch"]')!,
    save: () => view.button("Einstellungen speichern")
  };
}

afterEach(() => {
  app?.dispose();
  app = null;
});

describe.skipIf(!mountedAppAvailable)("speed limit in the menu", () => {
  it("steps by exactly 1 MB/s and stops above unlimited", async () => {
    const speed = menu(await openApp({ speedLimitEnabled: true, speedLimitKbps: 2000 }));
    speed.button("Limit erhöhen").click();
    await waitUntil(() => speed.input.value === "3", "the higher limit");
    for (let step = 0; step < 14; step += 1) {
      speed.button("Limit senken").click();
      await wait(2);
    }
    expect(speed.input.value).toBe("0.1");
    expect(saved[0]).toEqual({ speedLimitKbps: 3000 });
    expect(saved.at(-1)).toEqual({ speedLimitKbps: 100 });
  });

  it("limits right away when it is switched on for the first time", async () => {
    const speed = menu(await openApp({ speedLimitEnabled: false, speedLimitKbps: 0 }));
    expect(speed.status()).toBe("Aktuell kein Limit.");
    speed.toggle.click();
    await waitUntil(() => speed.status() === "Aktuell höchstens 10 MB/s.", "the active limit");
    expect(speed.input.value).toBe("10");
    expect(saved).toEqual([{ speedLimitEnabled: true, speedLimitKbps: 10_000 }]);
  });

  it("saves the typed value with Enter and not a second time when the field loses focus", async () => {
    const speed = menu(await openApp({ speedLimitEnabled: true, speedLimitKbps: 2000 }));
    speed.input.focus();
    type(speed.input, "7,5");
    press(speed.input, "Enter");
    await waitUntil(() => speed.status() === "Aktuell höchstens 7,5 MB/s.", "the typed limit");
    speed.input.blur();
    await wait(10);
    expect(saved).toEqual([{ speedLimitKbps: 7500 }]);
    type(speed.input, "");
    press(speed.input, "Enter");
    await waitUntil(() => speed.status() === "Aktuell kein Limit: 0 oder ein leeres Feld bedeutet unbegrenzt.", "the unlimited hint");
  });

  it("shows a failed save and returns to the stored values", async () => {
    const view = await openApp({ speedLimitEnabled: false, speedLimitKbps: 0 });
    const speed = menu(view);
    failSaves = true;
    speed.toggle.click();
    await waitUntil(() => Boolean(view.host.textContent?.includes("Einstellungen konnten nicht gespeichert werden: Error: Datenträger voll")), "the error message");
    await waitUntil(() => !speed.toggle.checked, "the stored switch state");
    expect(speed.input.value).toBe("0");
    expect(speed.status()).toBe("Aktuell kein Limit.");
  });

  it("returns every value to the stored one when several quick saves fail", async () => {
    const view = await openApp({ speedLimitEnabled: false, speedLimitKbps: 0, maxParallel: 4 });
    const speed = menu(view);
    const parallel = view.host.querySelector<HTMLInputElement>('.menu-settings-grid input[inputmode="numeric"]')!;
    failSaves = true;
    speed.button("Mehr gleichzeitige Downloads").click();
    speed.toggle.click();
    expect([parallel.value, speed.toggle.checked]).toEqual(["5", true]);
    await waitUntil(() => !speed.toggle.checked, "the stored switch state");
    expect([parallel.value, speed.input.value]).toEqual(["4", "0"]);
  });

  it("applies the shown limit when it differs from the stored one", async () => {
    const view = await openApp({ speedLimitEnabled: false, speedLimitKbps: 0 });
    const speed = menu(view);
    const form = await openSpeedSettings(view);
    form.toggle("speedLimitEnabled").click();
    await waitUntil(() => speed.input.value === "10", "the unsaved limit");
    speed.toggle.click();
    speed.toggle.click();
    await waitUntil(() => speed.status() === "Aktuell höchstens 10 MB/s.", "the active limit");
    expect(saved.at(-1)).toEqual({ speedLimitEnabled: true, speedLimitKbps: 10_000 });
  });

  it("saves nothing when the field only loses focus next to other unsaved settings", async () => {
    const view = await openApp({ speedLimitEnabled: true, speedLimitKbps: 2000 });
    const speed = menu(view);
    const form = await openSpeedSettings(view);
    form.toggle("proxyDownloadEnabled").click();
    await waitUntil(() => !form.save().disabled, "the unsaved change");
    speed.input.focus();
    speed.input.blur();
    await wait(10);
    expect(saved).toEqual([]);
  });

  it("labels the limit in English", async () => {
    const view = await openApp({ language: "en" });
    const labels = [...view.host.querySelectorAll(".menu-settings-grid > span")].map((entry) => entry.textContent);
    expect(labels).toContain("Speed limit");
    expect(labels).not.toContain("Geschwindigkeitslimit");
  });

  it("names the time rule that overrides the limit", async () => {
    const speed = menu(await openApp({
      speedLimitEnabled: true,
      speedLimitKbps: 5000,
      bandwidthSchedules: [{ id: "always", startHour: 3, endHour: 3, speedLimitKbps: 2000, enabled: true }]
    }));
    expect(speed.status()).toBe("Zeitregel 1 (ganztägig) gilt gerade: höchstens 2 MB/s. Sie hat Vorrang vor dem Limit hier.");
  });

  it("switches to the next rule when the hour changes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date(2026, 0, 1, 7, 59, 50) });
    try {
      const speed = menu(await openApp({
        speedLimitEnabled: true,
        speedLimitKbps: 5000,
        bandwidthSchedules: [{ id: "morning", startHour: 8, endHour: 9, speedLimitKbps: 2000, enabled: true }]
      }));
      expect(speed.status()).toBe("Aktuell höchstens 5 MB/s.");
      vi.advanceTimersByTime(60_000);
      await wait(20);
      expect(speed.status()).toContain("Zeitregel 1 (8 bis 9 Uhr) gilt gerade: höchstens 2 MB/s.");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(!mountedAppAvailable)("speed limit in the settings", () => {
  it("offers saving while the limit is being typed and saves exactly that value", async () => {
    const form = await openSpeedSettings(await openApp({ speedLimitEnabled: true, speedLimitKbps: 2000 }));
    expect(form.save().disabled).toBe(true);
    type(form.input("speedLimitInput"), "4.50");
    await waitUntil(() => !form.save().disabled, "the save button");
    expect(form.input("speedLimitInput").value).toBe("4.50");
    form.save().click();
    await waitUntil(() => saved.length > 0, "the save");
    expect(saved[0]).toMatchObject({ speedLimitEnabled: true, speedLimitKbps: 4500 });
  });

  it("does not ask for saving when a field only loses focus", async () => {
    const form = await openSpeedSettings(await openApp({
      speedLimitEnabled: true,
      speedLimitKbps: 2000,
      bandwidthSchedules: [{ id: "night", startHour: 22, endHour: 6, speedLimitKbps: 12_290, enabled: false }]
    }));
    expect(form.input("schedule:0:speedLimitMbps").value).toBe("12.29");
    for (const id of ["speedLimitInput", "schedule:0:speedLimitMbps"]) {
      form.input(id).focus();
      form.input(id).blur();
    }
    await wait(20);
    expect(form.save().disabled).toBe(true);
  });

  it("offers saving while the limit of a time rule is being typed", async () => {
    const form = await openSpeedSettings(await openApp({ bandwidthSchedules: [{ id: "night", startHour: 22, endHour: 6, speedLimitKbps: 8000, enabled: false }] }));
    type(form.input("schedule:0:speedLimitMbps"), "3");
    await waitUntil(() => !form.save().disabled, "the save button");
    form.save().click();
    await waitUntil(() => saved.length > 0, "the save");
    expect(saved[0].bandwidthSchedules).toEqual([{ id: "night", startHour: 22, endHour: 6, speedLimitKbps: 3000, enabled: false }]);
  });

  it("starts a new time rule switched off with the current limit", async () => {
    const view = await openApp({ speedLimitEnabled: true, speedLimitKbps: 6000 });
    const form = await openSpeedSettings(view);
    view.button("Zeitregel hinzufügen").click();
    await waitUntil(() => form.field("schedule:0:enabled") !== null, "the new rule");
    expect(form.input("schedule:0:speedLimitMbps").value).toBe("6");
    expect(form.toggle("schedule:0:enabled").getAttribute("aria-checked")).toBe("false");
  });

  it("fills in a usable limit when it is switched on without a value", async () => {
    const form = await openSpeedSettings(await openApp({ speedLimitEnabled: false, speedLimitKbps: 0 }));
    form.toggle("speedLimitEnabled").click();
    await waitUntil(() => form.input("speedLimitInput").value === "10", "the default limit");
  });

  it("commits a typed limit with Enter", async () => {
    const form = await openSpeedSettings(await openApp({ speedLimitEnabled: true, speedLimitKbps: 2000 }));
    type(form.input("speedLimitInput"), "3.0");
    press(form.input("speedLimitInput"), "Enter");
    await waitUntil(() => form.input("speedLimitInput").value === "3", "the committed value");
  });

  it.each(["speedLimitInput", "schedule:0:speedLimitMbps"])("keeps the last valid value while %s holds an unfinished number", async (id) => {
    const form = await openSpeedSettings(await openApp({
      speedLimitEnabled: true,
      speedLimitKbps: 5000,
      bandwidthSchedules: [{ id: "night", startHour: 22, endHour: 6, speedLimitKbps: 5000, enabled: false }]
    }));
    const input = form.input(id);
    let unfinished = false;
    Object.defineProperty(input, "validity", { configurable: true, get: () => ({ badInput: unfinished }) });
    type(input, "7");
    unfinished = true;
    type(input, "");
    expect(input.value).toBe("");
    unfinished = false;
    input.focus();
    input.blur();
    await waitUntil(() => input.value === "7", "the last valid value");
    form.save().click();
    await waitUntil(() => saved.length > 0, "the save");
    expect(id === "speedLimitInput" ? saved[0].speedLimitKbps : saved[0].bandwidthSchedules?.[0].speedLimitKbps).toBe(7000);
  });

  it("shows the limit in force next to the field", async () => {
    const view = await openApp({
      speedLimitEnabled: false,
      bandwidthSchedules: [{ id: "always", startHour: 0, endHour: 0, speedLimitKbps: 0, enabled: true }]
    });
    await openSpeedSettings(view);
    expect(view.host.querySelector(".settings-group-status")?.textContent).toBe("Zeitregel 1 (ganztägig) gilt gerade: kein Limit. Sie hat Vorrang vor dem Limit hier.");
  });
});
