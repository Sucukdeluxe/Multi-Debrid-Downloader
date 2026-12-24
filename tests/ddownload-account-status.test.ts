import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { createRendererState } from "../src/main/renderer-state";
import { overlayLiveUsageCounters } from "../src/main/settings-live-overlay";
import { normalizeSettings } from "../src/main/storage";
import { resolveAccountStatusState } from "../src/renderer/account-ui";
import type { AppSettings, DebridAccountStatus } from "../src/shared/types";

const PREMIUM: DebridAccountStatus = {
  accountId: "svc-ddownload",
  provider: "ddownload",
  label: "DDownload",
  maskedLogin: "ko***to",
  valid: true,
  isPremium: true,
  premiumUntilMs: null,
  username: "konto",
  message: "Premium aktiv",
  checkedAt: 1
};

function checkedSettings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...defaultSettings(),
    ddownloadLogin: "konto",
    ddownloadPassword: "fixture-password",
    debridAccountStatuses: { "svc-ddownload": PREMIUM },
    ...patch
  };
}

function shownState(settings: AppSettings): string {
  const account = createRendererState(settings).accounts.find((entry) => entry.accountId === "svc-ddownload");
  return resolveAccountStatusState(false, account?.status ?? undefined);
}

function saveSettings(patch: Partial<AppSettings>): AppSettings {
  const live = checkedSettings();
  const next = normalizeSettings({ ...live, ...patch });
  overlayLiveUsageCounters(next, live, 0);
  return next;
}

describe("DDownload account status", () => {
  it("stays premium when another setting is saved", () => {
    expect(shownState(checkedSettings())).toBe("premium");
    expect(shownState(saveSettings({ maxParallel: 7 }))).toBe("premium");
  });

  it("stays premium after the settings were written and loaded again", () => {
    const loaded = normalizeSettings(JSON.parse(JSON.stringify(checkedSettings())) as AppSettings);
    expect(shownState(loaded)).toBe("premium");
    expect(loaded.debridAccountStatuses["svc-ddownload"].provider).toBe("ddownload");
  });

  it.each([
    ["login", { ddownloadLogin: "anderes-konto" }],
    ["password", { ddownloadPassword: "fixture-other-password" }]
  ])("is dropped when the %s changes", (_name, patch) => {
    expect(shownState(saveSettings(patch))).toBe("unchecked");
  });

  it("is dropped when the account is removed", () => {
    const removed = saveSettings({ ddownloadLogin: "", ddownloadPassword: "" });
    expect(removed.debridAccountStatuses).toEqual({});
  });
});
