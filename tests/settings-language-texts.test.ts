import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { createRendererSettings } from "../src/main/renderer-state";
import { translateUiText } from "../src/renderer/i18n";
import { buildSettingsForms, type SettingsFieldViewModel, type SettingsFormGroupViewModel } from "../src/renderer/views/settings/settings-model";
import type { AppLanguage } from "../src/shared/types";

function speedAndExtract(language: AppLanguage): { group: (id: string) => SettingsFormGroupViewModel; field: (id: string) => SettingsFieldViewModel } {
  const forms = buildSettingsForms({
    settings: {
      ...createRendererSettings({
        ...defaultSettings(),
        language,
        bandwidthSchedules: [{ id: "night", startHour: 22, endHour: 6, speedLimitKbps: 5000, enabled: true }]
      }),
      archivePasswordList: "",
      notifyUrl: ""
    },
    speedLimitInput: "5",
    speedLimitStatus: "Status",
    scheduleSpeedInputs: {}
  });
  const groups = [...forms.speed.groups, ...forms.extract.groups];
  return {
    group: (id) => groups.find((entry) => entry.id === id)!,
    field: (id) => groups.flatMap((entry) => entry.fields).find((entry) => entry.id === id)!
  };
}

const optionLabels = (field: SettingsFieldViewModel): string[] => field.kind === "select" ? field.options.map((option) => option.label) : [];

describe("speed and extraction texts of the settings", () => {
  it("names every CPU priority with its share in both languages", () => {
    expect(optionLabels(speedAndExtract("de").field("extractCpuPriority"))).toEqual(["Hoch (80 % CPU)", "Mittel (50 % CPU)", "Niedrig (25 % CPU)"]);
    expect(optionLabels(speedAndExtract("en").field("extractCpuPriority"))).toEqual(["High (80% CPU)", "Medium (50% CPU)", "Low (25% CPU)"]);
  });

  it("explains 0, the maximum and the priority of time rules in both languages", () => {
    const german = speedAndExtract("de");
    const english = speedAndExtract("en");
    expect(german.field("speedLimitInput").help).toBe("0 oder ein leeres Feld bedeutet unbegrenzt. Höchstens 500 MB/s.");
    expect(english.field("speedLimitInput").help).toBe("0 or an empty field means unlimited. At most 500 MB/s.");
    expect(german.field("schedule:0:speedLimitMbps").help).toContain("kein Limit in diesem Zeitfenster");
    expect(german.group("speed-schedule-add").description).toContain("Vorrang vor der Höchstgeschwindigkeit, auch wenn die Begrenzung ausgeschaltet ist");
    expect(english.group("speed-schedule-add").description).toContain("overrides the maximum speed, even when the speed limit is switched off");
  });

  it("survives the interface translation unchanged", () => {
    for (const language of ["de", "en"] as const) {
      const { field, group } = speedAndExtract(language);
      const texts = [
        ...optionLabels(field("extractCpuPriority")),
        field("speedLimitInput").help!,
        field("schedule:0:speedLimitMbps").help!,
        group("speed-schedule-add").description!
      ];
      expect(texts.map((text) => translateUiText(text, language))).toEqual(texts);
    }
  });

  it("shows a time rule without a typed value in units of 1000 kB/s", () => {
    expect(speedAndExtract("de").field("schedule:0:speedLimitMbps")).toMatchObject({ value: "5", min: 0.1, max: 500 });
    expect(speedAndExtract("de").group("speed-limit").status).toEqual({ tone: "neutral", text: "Status" });
  });
});
