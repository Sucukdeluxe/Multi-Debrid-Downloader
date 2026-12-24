import type { AppLanguage, BandwidthScheduleEntry, EffectiveSpeedLimit, RendererSettings } from "../shared/types";

export const SPEED_LIMIT_DEFAULT_KBPS = 10_000;
export const SPEED_LIMIT_MAX_KBPS = 500_000;
const SMALLEST_LIMIT_KBPS = 10;
const SMALL_STEP_KBPS = 100;
const LARGE_STEP_KBPS = 1_000;

export type SpeedLimitSettings = Pick<RendererSettings, "bandwidthSchedules" | "speedLimitEnabled" | "speedLimitKbps" | "speedLimitMode">;

export interface ActiveSpeedRule {
  index: number;
  rule: BandwidthScheduleEntry;
}

interface CurrentSpeedLimit {
  kbps: number;
  active: ActiveSpeedRule | null;
  scheduled: boolean;
}

export function formatSpeedLimitInput(kbps: number): string {
  return String(Number((Math.max(0, Number(kbps) || 0) / 1000).toFixed(2)));
}

export function parseSpeedLimitInput(value: string): number | null {
  const normalized = String(value || "").trim().replace(/,/g, ".");
  if (!normalized) return 0;
  const mbps = Number(normalized);
  if (!Number.isFinite(mbps) || mbps < 0) return null;
  if (mbps === 0) return 0;
  return Math.max(SMALLEST_LIMIT_KBPS, Math.min(SPEED_LIMIT_MAX_KBPS, Math.round(mbps * 1000)));
}

export function stepSpeedLimitKbps(kbps: number, direction: number): number {
  const current = Math.max(0, Number(kbps) || 0);
  if (direction > 0) {
    if (current === 0) return LARGE_STEP_KBPS;
    return current < LARGE_STEP_KBPS
      ? Math.min(LARGE_STEP_KBPS, current + SMALL_STEP_KBPS)
      : Math.min(SPEED_LIMIT_MAX_KBPS, current + LARGE_STEP_KBPS);
  }
  if (current > LARGE_STEP_KBPS) return Math.max(LARGE_STEP_KBPS, current - LARGE_STEP_KBPS);
  return current > SMALL_STEP_KBPS ? Math.max(SMALL_STEP_KBPS, current - SMALL_STEP_KBPS) : current;
}

export function speedLimitTogglePatch(enabled: boolean, shownKbps: number, storedKbps = shownKbps): { speedLimitEnabled: boolean; speedLimitKbps?: number } {
  const kbps = shownKbps > 0 ? shownKbps : SPEED_LIMIT_DEFAULT_KBPS;
  return enabled && kbps !== storedKbps
    ? { speedLimitEnabled: true, speedLimitKbps: kbps }
    : { speedLimitEnabled: enabled };
}

export function findActiveSpeedRule(rules: readonly BandwidthScheduleEntry[], hour: number): ActiveSpeedRule | null {
  let allDay: ActiveSpeedRule | null = null;
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!rule.enabled) continue;
    if (rule.startHour === rule.endHour) {
      allDay ??= { index, rule };
      continue;
    }
    const inRange = rule.startHour > rule.endHour
      ? hour >= rule.startHour || hour < rule.endHour
      : hour >= rule.startHour && hour < rule.endHour;
    if (inRange) return { index, rule };
  }
  return allDay;
}

function describeRuleTime(rule: BandwidthScheduleEntry, english: boolean): string {
  if (rule.startHour === rule.endHour) return english ? "all day" : "ganztägig";
  return english ? `${rule.startHour}:00 to ${rule.endHour}:00` : `${rule.startHour} bis ${rule.endHour} Uhr`;
}

function formatLimit(kbps: number, english: boolean): string {
  const text = formatSpeedLimitInput(kbps);
  return `${english ? text : text.replace(".", ",")} MB/s`;
}

function resolveCurrentLimit(settings: SpeedLimitSettings, hour: number, effective: EffectiveSpeedLimit | undefined): CurrentSpeedLimit {
  const rules = settings.bandwidthSchedules ?? [];
  if (effective) {
    const scheduled = effective.source === "schedule";
    const index = scheduled && effective.ruleId ? rules.findIndex((rule) => rule.id === effective.ruleId) : -1;
    return { kbps: effective.source === "off" ? 0 : effective.kbps, active: index < 0 ? null : { index, rule: rules[index] }, scheduled };
  }
  const active = findActiveSpeedRule(rules, hour);
  if (active) return { kbps: active.rule.speedLimitKbps, active, scheduled: true };
  return { kbps: settings.speedLimitEnabled ? settings.speedLimitKbps : 0, active: null, scheduled: false };
}

export function describeSpeedLimit(settings: SpeedLimitSettings, hour: number, language: AppLanguage, effective?: EffectiveSpeedLimit): string {
  const english = language === "en";
  const perDownload = settings.speedLimitMode === "per_download" ? (english ? " per download" : " pro Download") : "";
  const atMost = (kbps: number): string => `${english ? "at most" : "höchstens"} ${formatLimit(kbps, english)}${perDownload}`;
  const { kbps, active, scheduled } = resolveCurrentLimit(settings, hour, effective);
  if (scheduled) {
    const name = active
      ? `${english ? "Schedule rule" : "Zeitregel"} ${active.index + 1} (${describeRuleTime(active.rule, english)})`
      : (english ? "A schedule rule" : "Eine Zeitregel");
    const limit = kbps > 0 ? atMost(kbps) : (english ? "no limit" : "kein Limit");
    return english
      ? `${name} applies now: ${limit}. It overrides the limit set here.`
      : `${name} gilt gerade: ${limit}. Sie hat Vorrang vor dem Limit hier.`;
  }
  if (kbps > 0) return `${english ? "Currently" : "Aktuell"} ${atMost(kbps)}.`;
  if (settings.speedLimitEnabled && !(settings.speedLimitKbps > 0)) {
    return english
      ? "Currently no limit: 0 or an empty field means unlimited."
      : "Aktuell kein Limit: 0 oder ein leeres Feld bedeutet unbegrenzt.";
  }
  return english ? "Currently no limit." : "Aktuell kein Limit.";
}
