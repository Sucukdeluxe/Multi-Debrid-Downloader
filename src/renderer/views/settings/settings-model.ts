import type { NetworkProxyProbe, RendererSettings } from "../../../shared/types";
import type { AccountService } from "../../account-edit";
import { ACCOUNT_SERVICE_ICONS } from "../../account-service-icons";
import { EMPTY_VALUE } from "../../empty-value";
import { withPlainDashes } from "../../message-text";
import { SPEED_LIMIT_MAX_KBPS, formatSpeedLimitInput } from "../../speed-limit";

export type SettingsSection = "allgemein" | "accounts" | "downloads" | "speed" | "extract" | "videos" | "notifications" | "system";
export type SettingsSaveState = "clean" | "dirty" | "saving" | "saved" | "error";
export type SettingsThemeChoice = RendererSettings["themePreference"];

export const SETTINGS_SECTIONS: readonly { id: SettingsSection; label: string; hint: string }[] = [
  { id: "allgemein", label: "Allgemein", hint: "Sprache, Darstellung, Verlauf" },
  { id: "accounts", label: "Accounts", hint: "Zugänge und Verwendungsregeln" },
  { id: "downloads", label: "Downloads", hint: "Ordner, Ablauf, Download-Liste" },
  { id: "speed", label: "Geschwindigkeit & Proxy", hint: "Parallele Downloads, Tempolimit, Proxy" },
  { id: "extract", label: "Entpacken", hint: "Ablauf, Ziel, Passwörter, Aufräumen" },
  { id: "videos", label: "Videos", hint: "Umbenennen, Tonspur, Sammelordner" },
  { id: "notifications", label: "Benachrichtigungen", hint: "Discord-Meldungen" },
  { id: "system", label: "System", hint: "Updates, Sicherung, Logs" }
];

export const ACCOUNT_COLUMNS = [
  "Hoster",
  "Status",
  "Benutzername",
  "E-Mail",
  "Verfallsdatum",
  "Download-Traffic übrig",
  "Download-Traffic (letzte 24 Stunden)",
  "Passwort/Zugang"
] as const;

export const ACCOUNT_TABLE_COLUMN_IDS = [
  "hoster",
  "status",
  "username",
  "email",
  "expires",
  "traffic",
  "traffic24h",
  "credential"
] as const;

export type AccountTableColumnId = typeof ACCOUNT_TABLE_COLUMN_IDS[number];
export type AccountTableColumnWidths = Record<AccountTableColumnId, number>;

const ACCOUNT_TABLE_COLUMN_LIMITS: Record<AccountTableColumnId, { initial: number; min: number; max: number }> = {
  hoster: { initial: 210, min: 140, max: 520 },
  status: { initial: 250, min: 120, max: 520 },
  traffic: { initial: 210, min: 150, max: 420 },
  traffic24h: { initial: 280, min: 150, max: 420 },
  username: { initial: 170, min: 120, max: 420 },
  email: { initial: 200, min: 140, max: 480 },
  expires: { initial: 150, min: 120, max: 280 },
  credential: { initial: 170, min: 130, max: 320 }
};

export function createAccountTableColumnWidths(value?: unknown): AccountTableColumnWidths {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return Object.fromEntries(ACCOUNT_TABLE_COLUMN_IDS.map((id) => {
    const limits = ACCOUNT_TABLE_COLUMN_LIMITS[id];
    const candidate = typeof raw[id] === "number" && Number.isFinite(raw[id]) ? Math.round(raw[id]) : limits.initial;
    return [id, Math.max(limits.min, Math.min(limits.max, candidate))];
  })) as AccountTableColumnWidths;
}

export function resizeAccountTableColumn(
  widths: AccountTableColumnWidths,
  column: AccountTableColumnId,
  delta: number
): AccountTableColumnWidths {
  return createAccountTableColumnWidths({ ...widths, [column]: widths[column] + delta });
}

export function getAccountTableGridTemplate(widths: AccountTableColumnWidths): string {
  return `42px ${ACCOUNT_TABLE_COLUMN_IDS.map((id) => `${widths[id]}px`).join(" ")} minmax(64px, 1fr)`;
}

export function getAccountTableMinWidth(widths: AccountTableColumnWidths): number {
  return 42 + 64 + ACCOUNT_TABLE_COLUMN_IDS.reduce((sum, id) => sum + widths[id], 0);
}

export function formatAccountContextHeading(hoster: string, mode: string): string {
  return `${hoster} | ${mode}`;
}

export function getSettingsSaveLabel(state: SettingsSaveState): string {
  switch (state) {
    case "dirty":
      return "Ungespeicherte Änderungen";
    case "saving":
      return "Wird gespeichert…";
    case "error":
      return "Speichern fehlgeschlagen";
    case "clean":
    case "saved":
      return "Gespeichert";
  }
}

export function getSettingsSelectNavigationIndex(currentIndex: number, optionCount: number, key: string): number {
  if (optionCount <= 0) return -1;
  const current = Math.max(0, Math.min(optionCount - 1, currentIndex));
  if (key === "Home") return 0;
  if (key === "End") return optionCount - 1;
  if (key === "ArrowDown") return (current + 1) % optionCount;
  if (key === "ArrowUp") return (current - 1 + optionCount) % optionCount;
  return current;
}

export function resolveHistoryRetentionSelection(
  currentMode: RendererSettings["historyRetentionMode"],
  currentMaxEntries: number,
  value: string
): Pick<RendererSettings, "historyRetentionMode" | "historyMaxEntries"> {
  const preset = /^permanent-(100|250)$/.exec(value);
  if (preset) {
    return {
      historyRetentionMode: "permanent",
      historyMaxEntries: Number(preset[1])
    };
  }
  if (value === "permanent") {
    return {
      historyRetentionMode: "permanent",
      historyMaxEntries: currentMode === "permanent" && (currentMaxEntries === 100 || currentMaxEntries === 250)
        ? 500
        : currentMaxEntries
    };
  }
  return {
    historyRetentionMode: value as RendererSettings["historyRetentionMode"],
    historyMaxEntries: currentMaxEntries
  };
}

export type AccountStatusSourceState = "premium" | "free" | "invalid" | "checking" | "unchecked" | "disabled";
export type AccountStatusTone = "ok" | "free" | "invalid" | "unknown" | "disabled";

export interface AccountRowSource {
  identityId: string;
  service: AccountService;
  hoster: string;
  mode: string;
  icon?: string;
  enabled: boolean;
  status: {
    state: AccountStatusSourceState;
    message: string;
    premiumUntilMs: number | null;
    checkedAt?: number;
    username?: string;
    email?: string;
  };
  dailyLimitBytes?: number;
  dailyUsageBytes?: number;
  totalUsageBytes?: number;
  last24HoursBytes?: number;
  username: string;
  credentialKind: "password" | "api-key" | "protected";
  canCheck: boolean;
}

export interface AccountRowViewModel {
  id: string;
  service: AccountService;
  hoster: string;
  mode: string;
  icon: string;
  enabled: boolean;
  selected: boolean;
  status: {
    tone: AccountStatusTone;
    text: string;
    checkedAgo: string;
  };
  traffic: string;
  traffic24h: string;
  username: string;
  email: string;
  expires: string;
  credential: string;
  canCheck: boolean;
  problem: boolean;
  premiumUntilMs: number | null;
}

export type AccountAddFilter = "all" | "api" | "web";

export interface AccountAddOption {
  id: string;
  service: AccountService;
  title: string;
  mode: string;
  description: string;
  functionLabel: string;
  filter: Exclude<AccountAddFilter, "all">;
  multi: boolean;
  icon?: string;
}

export interface AccountAddDraft {
  selectedId: string | null;
  login: string;
  password: string;
  token: string;
  dailyLimitGb: string;
}

export interface TargetedAccountCheck {
  service: "megadebrid-api" | "debridlink";
  expectedStatusId: string;
}

export interface SettingsFieldBase {
  id: string;
  label: string;
  help?: string;
  disabled?: boolean;
  dependsOn?: string;
  keywords?: string;
}

export interface SettingsTextFieldViewModel extends SettingsFieldBase {
  kind: "text" | "path" | "number" | "textarea";
  value: string;
  placeholder?: string;
  inputMode?: "decimal" | "numeric" | "text" | "url";
  min?: number;
  max?: number;
  step?: number;
  actionLabel?: string;
  commitOnBlur?: boolean;
}

export interface SettingsSelectFieldViewModel extends SettingsFieldBase {
  kind: "select";
  value: string;
  options: readonly { value: string; label: string }[];
}

export interface SettingsSwitchFieldViewModel extends SettingsFieldBase {
  kind: "switch";
  value: boolean;
}

export interface SettingsThemeFieldViewModel extends SettingsFieldBase {
  kind: "theme";
  value: SettingsThemeChoice;
  options: readonly { value: SettingsThemeChoice; label: string }[];
}

export interface SettingsActionFieldViewModel extends SettingsFieldBase {
  kind: "action";
  actionLabel: string;
}

export type SettingsFieldViewModel =
  | SettingsTextFieldViewModel
  | SettingsSelectFieldViewModel
  | SettingsSwitchFieldViewModel
  | SettingsThemeFieldViewModel
  | SettingsActionFieldViewModel;

export interface SettingsGroupStatusViewModel {
  tone: "neutral" | "ok" | "error";
  text: string;
}

export interface SettingsFormGroupViewModel {
  id: string;
  title: string;
  description?: string;
  status?: SettingsGroupStatusViewModel;
  fields: readonly SettingsFieldViewModel[];
}

export interface SettingsFormViewModel {
  title: string;
  description: string;
  groups: readonly SettingsFormGroupViewModel[];
}

export interface SettingsFormProjectionInput {
  settings: RendererSettings & { archivePasswordList: string; notifyUrl: string };
  section: SettingsSection;
  speedLimitInput: string;
  speedLimitStatus?: string;
  scheduleSpeedInputs: Readonly<Record<string, string>>;
  themeChoice?: SettingsThemeChoice;
  proxyProbe?: NetworkProxyProbe | null;
}

export function describeProxyProbe(probe: NetworkProxyProbe | null | undefined, enabled: boolean): SettingsGroupStatusViewModel | undefined {
  if (!enabled || !probe) return undefined;
  const proxy = `Fester API-Proxy ${probe.proxy}`;
  if (probe.status === "checking") return { tone: "neutral", text: `${proxy} wird geprüft …` };
  if (probe.status === "reachable") return { tone: "ok", text: `${proxy} ist erreichbar.` };
  if (probe.status === "auth_required") return { tone: "error", text: `${proxy} verlangt eine Anmeldung (HTTP 407). Zugangsdaten in der Liste oder die IP-Freigabe beim Proxy-Anbieter prüfen.` };
  if (probe.status === "rejected") return { tone: "error", text: `${proxy} lehnt die Verbindung ab (HTTP ${probe.httpStatus ?? "?"}).` };
  return { tone: "error", text: `${proxy} ist nicht erreichbar (${probe.code || "keine Antwort"}). Proxy offline, Port gesperrt oder Adresse falsch.` };
}

const NOTIFICATION_NUMBER_LIMITS = {
  notifyRemainingThresholdGb: { min: 1, max: 100000, fallback: 50 },
  notifyStallAfterSeconds: { min: 60, max: 3600, fallback: 90 },
  notifyStallCooldownMinutes: { min: 5, max: 1440, fallback: 10 }
} as const;

export function normalizeNotificationNumberField(fieldId: string, value: unknown): number | undefined {
  const limits = NOTIFICATION_NUMBER_LIMITS[fieldId as keyof typeof NOTIFICATION_NUMBER_LIMITS];
  if (!limits) {
    return undefined;
  }
  const parsed = Number(value);
  const normalized = Number.isFinite(parsed) ? Math.floor(parsed) : limits.fallback;
  return Math.max(limits.min, Math.min(limits.max, normalized));
}

export function buildSettingsForms({
  settings,
  speedLimitInput,
  speedLimitStatus,
  scheduleSpeedInputs,
  themeChoice = settings.themePreference,
  proxyProbe
}: Omit<SettingsFormProjectionInput, "section">): Record<SettingsSection, SettingsFormViewModel> {
  const pick = (german: string, english: string): string => settings.language === "en" ? english : german;
  const maxMbps = SPEED_LIMIT_MAX_KBPS / 1000;
  const scheduleGroups: SettingsFormGroupViewModel[] = (settings.bandwidthSchedules || []).map((schedule, index) => {
    const scheduleKey = schedule.id || `schedule-${index}`;
    return {
      id: `schedule:${index}`,
      title: `Zeitregel ${index + 1}`,
      fields: [
        { id: `schedule:${index}:startHour`, kind: "number", label: "Von (Stunde)", value: String(schedule.startHour), min: 0, max: 23 },
        { id: `schedule:${index}:endHour`, kind: "number", label: "Bis (Stunde)", value: String(schedule.endHour), min: 0, max: 23 },
        {
          id: `schedule:${index}:speedLimitMbps`,
          kind: "number",
          label: "Limit (MB/s)",
          value: scheduleSpeedInputs[scheduleKey] ?? formatSpeedLimitInput(schedule.speedLimitKbps),
          min: 0.1,
          max: maxMbps,
          step: 0.1,
          commitOnBlur: true,
          help: pick("0 oder ein leeres Feld bedeutet kein Limit in diesem Zeitfenster.", "0 or an empty field means no limit in this time window.")
        },
        { id: `schedule:${index}:enabled`, kind: "switch", label: "Zeitregel aktiviert", value: schedule.enabled },
        { id: `schedule:${index}:remove`, kind: "action", label: "Zeitregel entfernen", actionLabel: "Entfernen" }
      ]
    };
  });
  return {
    allgemein: {
      title: "Allgemein",
      description: "Sprache, Darstellung, Zwischenablage und Verlauf.",
      groups: [
        {
          id: "general-appearance",
          title: "Sprache und Darstellung",
          fields: [
            {
              id: "language",
              kind: "select",
              label: "Sprache",
              value: settings.language,
              keywords: "language deutsch englisch english",
              options: [
                { value: "en", label: "English" },
                { value: "de", label: "Deutsch" }
              ]
            },
            {
              id: "theme",
              kind: "theme",
              label: "Theme",
              value: themeChoice,
              keywords: "dunkel hell dark light farbe design aussehen",
              options: [
                { value: "light", label: "Hell" },
                { value: "dark", label: "Dunkel" },
                { value: "system", label: "System" }
              ]
            },
            { id: "animatePackageDisclosure", kind: "switch", label: "Animationen", value: settings.animatePackageDisclosure, keywords: "bewegung aufklappen" },
            { id: "minimizeToTray", kind: "switch", label: "In den Infobereich minimieren", value: settings.minimizeToTray, keywords: "tray taskleiste hintergrund" },
            { id: "confirmDeleteSelection", kind: "switch", label: "Vor dem Löschen nachfragen", value: settings.confirmDeleteSelection, keywords: "bestätigung entfernen" }
          ]
        },
        {
          id: "general-clipboard",
          title: "Zwischenablage",
          fields: [
            { id: "clipboardWatch", kind: "switch", label: "Zwischenablage überwachen", value: settings.clipboardWatch, keywords: "kopieren links erkennen clipboard" },
            {
              id: "switchToCollectorOnClipboard", kind: "switch", label: "Bei erkannten Zwischenablage-Links zum Linksammler wechseln",
              value: settings.switchToCollectorOnClipboard,
              dependsOn: "clipboardWatch",
              disabled: !settings.clipboardWatch,
              help: "Standardmäßig aus: Links werden im Hintergrund gesammelt, ohne den aktuellen Tab zu wechseln. Gilt nur bei aktivierter Zwischenablage-Überwachung."
            }
          ]
        },
        {
          id: "general-history",
          title: "Verlauf",
          fields: [
            {
              id: "historyRetentionMode",
              kind: "select",
              label: "Verlauf speichern",
              value: settings.historyRetentionMode === "permanent" && (settings.historyMaxEntries === 100 || settings.historyMaxEntries === 250)
                ? `permanent-${settings.historyMaxEntries}`
                : settings.historyRetentionMode,
              keywords: "historie history",
              options: [
                { value: "never", label: "Nie" },
                { value: "session", label: "Nur aktuelle Session" },
                { value: "permanent-100", label: "Nur letzte 100 Einträge" },
                { value: "permanent-250", label: "Nur letzte 250 Einträge" },
                { value: "permanent", label: "Dauerhaft" }
              ]
            },
            { id: "historyMaxEntries", kind: "number", label: "Maximale Verlauf-Einträge", value: String(settings.historyMaxEntries), min: 50, max: 100000, dependsOn: "historyRetentionMode", disabled: settings.historyRetentionMode !== "permanent" },
            { id: "historyMaxAgeDays", kind: "number", label: "Einträge löschen älter als (Tage)", value: String(settings.historyMaxAgeDays), min: 0, max: 3650, dependsOn: "historyRetentionMode", disabled: settings.historyRetentionMode !== "permanent" }
          ]
        }
      ]
    },
    accounts: { title: "Accounts", description: "Accounts und Verwendungsregeln.", groups: [] },
    downloads: {
      title: "Downloads",
      description: "Ordner, Ablauf und Download-Liste.",
      groups: [
        {
          id: "downloads-folders",
          title: "Ordner",
          fields: [
            { id: "outputDir", kind: "path", label: "Download-Ordner", value: settings.outputDir, actionLabel: "Wählen", help: "Zielordner für heruntergeladene Dateien.", keywords: "speicherort pfad ziel" },
            {
              id: "createWorkDirectoriesOnStartup",
              kind: "switch",
              label: "Fehlende Arbeitsordner beim Start anlegen",
              value: settings.createWorkDirectoriesOnStartup,
              help: "Erstellt fehlende Download-, Entpack- und Videosammelordner sofort beim Speichern sowie bei jedem Programmstart. Optionale Ordner werden nur bei aktiver Funktion angelegt; vorhandene Inhalte bleiben unverändert."
            },
            { id: "packageName", kind: "text", label: "Paketname (optional)", value: settings.packageName }
          ]
        },
        {
          id: "downloads-flow",
          title: "Ablauf",
          fields: [
            { id: "autoResumeOnStart", kind: "switch", label: "Beim Start automatisch fortsetzen", value: settings.autoResumeOnStart, keywords: "autostart weiterladen" },
            { id: "retryLimit", kind: "number", label: "Automatische Wiederholungen", value: String(settings.retryLimit), min: 0, max: 99, keywords: "versuche retry fehler" },
            {
              id: "offlineSkipScope",
              kind: "select",
              label: "Wenn ein Quelllink offline geht",
              value: settings.offlineSkipScope,
              options: [
                { value: "archive", label: "Betroffenen Archivsatz überspringen" },
                { value: "package", label: "Gesamtes Paket überspringen" }
              ],
              help: "Beim Archivsatz werden alle noch offenen Teile desselben Mehrteil-Archivs übersprungen. Bereits abgeschlossene Downloads bleiben erhalten."
            },
            { id: "enableIntegrityCheck", kind: "switch", label: "Dateien auf Fehler prüfen", value: settings.enableIntegrityCheck, keywords: "integrität prüfsumme crc beschädigt" },
            {
              id: "downloadDiskReserveGb", kind: "number", label: "Speicherpuffer für Entpacken (GB)", value: String(settings.downloadDiskReserveGb), min: 0, max: 2000,
              keywords: "festplatte speicherplatz frei voll reserve",
              help: "Neue Downloads starten erst, wenn neben der Dateigröße noch so viel Platz frei bleibt. Entpacken und Tonspur-Bearbeitung dürfen diesen Puffer nutzen, damit fertige Pakete auch bei fast voller Platte weiterverarbeitet werden. 0 schaltet den Puffer ab."
            }
          ]
        },
        {
          id: "downloads-list",
          title: "Download-Liste",
          fields: [
            { id: "collapseNewPackages", kind: "switch", label: "Neue Pakete eingeklappt zeigen", value: settings.collapseNewPackages },
            { id: "hideExtractedItems", kind: "switch", label: "Entpackte Einträge ausblenden", value: settings.hideExtractedItems, keywords: "verstecken fertig liste" },
            {
              id: "completedCleanupPolicy",
              kind: "select",
              label: "Fertige Downloads aus der Liste",
              value: settings.completedCleanupPolicy,
              keywords: "entfernen bereinigen aufräumen",
              options: [
                { value: "never", label: "Nie" },
                { value: "immediate", label: "Sofort" },
                { value: "on_start", label: "Beim App-Start" },
                { value: "package_done", label: "Sobald Paket fertig ist" }
              ]
            }
          ]
        }
      ]
    },
    speed: {
      title: "Geschwindigkeit & Proxy",
      description: "Gleichzeitige Downloads, Tempolimit, Proxy und Wiederverbindung.",
      groups: [
        {
          id: "speed-parallel",
          title: "Gleichzeitige Downloads",
          fields: [
            { id: "maxParallel", kind: "number", label: "Max. gleichzeitige Downloads", value: String(settings.maxParallel), min: 1, max: 50, keywords: "parallel anzahl schneller" },
            {
              id: "spreadDownloadsAcrossPackages", kind: "switch", label: "Downloads auf mehrere Pakete verteilen", value: settings.spreadDownloadsAcrossPackages,
              keywords: "mischen parallel",
              help: "Gleichzeitige Downloads werden auf verschiedene Pakete in Queue-Reihenfolge verteilt. Real-Debrid liefert ein Paket meist von einem einzigen Server; verteilt kommen die Daten von mehreren Servern, und die Drosselung eines Servers bremst nur einen Teil. Einzelne Pakete werden dadurch später vollständig."
            }
          ]
        },
        {
          id: "speed-limit",
          title: "Tempo-Begrenzung",
          status: speedLimitStatus ? { tone: "neutral", text: speedLimitStatus } : undefined,
          fields: [
            { id: "speedLimitEnabled", kind: "switch", label: "Geschwindigkeit begrenzen", value: settings.speedLimitEnabled, keywords: "limit drosseln tempolimit bandbreite" },
            {
              id: "speedLimitInput",
              kind: "number",
              label: "Höchstgeschwindigkeit (MB/s)",
              value: speedLimitInput,
              min: 0.1,
              max: maxMbps,
              step: 0.1,
              dependsOn: "speedLimitEnabled",
              disabled: !settings.speedLimitEnabled,
              commitOnBlur: true,
              help: pick(`0 oder ein leeres Feld bedeutet unbegrenzt. Höchstens ${maxMbps} MB/s.`, `0 or an empty field means unlimited. At most ${maxMbps} MB/s.`)
            },
            {
              id: "speedLimitMode",
              kind: "select",
              label: "Limit gilt für",
              value: settings.speedLimitMode,
              dependsOn: "speedLimitEnabled",
              disabled: !settings.speedLimitEnabled,
              options: [
                { value: "global", label: "Global" },
                { value: "per_download", label: "Pro Download" }
              ]
            }
          ]
        },
        ...scheduleGroups,
        {
          id: "speed-schedule-add",
          title: "Bandbreitenplanung",
          description: pick(
            "Jede Regel legt für ein Zeitfenster ein eigenes Limit fest. Eine aktive Regel hat Vorrang vor der Höchstgeschwindigkeit, auch wenn die Begrenzung ausgeschaltet ist. Neue Regeln starten ausgeschaltet mit der aktuellen Höchstgeschwindigkeit.",
            "Each rule sets a separate limit for a time window. An active rule overrides the maximum speed, even when the speed limit is switched off. New rules start switched off with the current maximum speed."
          ),
          fields: [{ id: "schedule:add", kind: "action", label: "Weitere Zeitregel", actionLabel: "Zeitregel hinzufügen", keywords: "zeitplan uhrzeit nachts limit" }]
        },
        {
          id: "speed-proxy",
          title: "Proxy-only",
          description: "Leitet API-, Login- und Link-Anfragen über einen festen HTTP-Proxy. Downloads laufen über denselben Proxy oder verteilt über die ganze Liste. Bei aktivem Modus gibt es keinen direkten Rückfall über deine echte Verbindung.",
          status: describeProxyProbe(proxyProbe, settings.proxyDownloadEnabled),
          fields: [
            {
              id: "proxyDownloadEnabled",
              kind: "switch",
              label: "Proxy-only aktivieren",
              value: settings.proxyDownloadEnabled,
              help: "Ist der feste API-Proxy nicht erreichbar oder ungültig, schlagen Netzwerkanfragen geschlossen fehl. Es wird nie ungefragt direkt verbunden."
            },
            {
              id: "proxyListPath",
              kind: "path",
              label: "Proxy-Liste",
              value: settings.proxyListPath,
              placeholder: "Textdatei mit einem Proxy pro Zeile",
              actionLabel: "Datei wählen",
              dependsOn: "proxyDownloadEnabled",
              disabled: !settings.proxyDownloadEnabled,
              help: "Unterstützt unter anderem Benutzer:Passwort@Host:Port. Zugangsdaten werden nicht protokolliert."
            },
            {
              id: "proxyApiProxyIndex",
              kind: "number",
              label: "Fester API-Proxy (gültiger Listeneintrag)",
              value: String(settings.proxyApiProxyIndex),
              min: 1,
              max: 100000,
              dependsOn: "proxyDownloadEnabled",
              disabled: !settings.proxyDownloadEnabled,
              help: "Dieser 1-basierte Eintrag bleibt für API, Login und Link-Auflösung fest. Ist er offline, wird nicht automatisch ein anderer Proxy oder die direkte Verbindung verwendet."
            },
            {
              id: "proxySingleIp",
              kind: "switch",
              label: "Nur eine IP verwenden",
              value: settings.proxySingleIp,
              dependsOn: "proxyDownloadEnabled",
              disabled: !settings.proxyDownloadEnabled,
              keywords: "konto sperre warnung teilen mehrere ips",
              help: "Alle Downloads laufen mit mehreren Verbindungen über den festen API-Proxy, der Dienst sieht also nur eine IP. Ausgeschaltet verteilen sie sich auf alle Proxys der Liste. Das kann bei Debrid-Diensten wie ein geteiltes Konto aussehen und zur Sperre führen."
            },
            {
              id: "proxyConnectionsPerDownload",
              kind: "number",
              label: "Proxy-Verbindungen insgesamt",
              value: String(settings.proxyConnectionsPerDownload),
              min: 2,
              max: 200,
              dependsOn: "proxyDownloadEnabled",
              disabled: !settings.proxyDownloadEnabled,
              keywords: "segmente threads parallel schneller",
              help: `Dieses Gesamtlimit wird fair zwischen allen gleichzeitigen Segmentdownloads geteilt. Bei ${settings.maxParallel} aktiven Downloads laufen zusammen höchstens ${settings.proxyConnectionsPerDownload} Segmentverbindungen; 32 ist der Standardwert, 200 das Maximum. Mit nur einer IP sind 24 bis 32 am schnellsten, mehr bremst eher. Langsame und ausgefallene Proxys werden automatisch zurückgestuft. Kleine Dateien und Teil-Downloads laufen über den festen API-Proxy.`
            }
          ]
        },
        {
          id: "speed-connection",
          title: "Wiederverbindung",
          fields: [
            { id: "autoReconnect", kind: "switch", label: "Automatisch neu verbinden", value: settings.autoReconnect, keywords: "reconnect verbindung abbruch" },
            { id: "reconnectWaitSeconds", kind: "number", label: "Wartezeit vor neuem Versuch (Sek.)", value: String(settings.reconnectWaitSeconds), min: 10, max: 600, dependsOn: "autoReconnect", disabled: !settings.autoReconnect }
          ]
        }
      ]
    },
    extract: {
      title: "Entpacken",
      description: "Ablauf, Ziel, Passwörter, Leistung und Aufräumen.",
      groups: [
        {
          id: "extract-flow",
          title: "Ablauf",
          fields: [
            { id: "autoExtract", kind: "switch", label: "Automatisch entpacken", value: settings.autoExtract, keywords: "rar zip archiv" },
            { id: "autoExtractWhenStopped", kind: "switch", label: "Entpacken auch ohne laufende Sitzung", value: settings.autoExtractWhenStopped },
            { id: "hybridExtract", kind: "switch", label: "Hybrid-Entpacken", value: settings.hybridExtract, help: "Entpackt fertige Archive schon, während der Rest des Pakets noch lädt." },
            { id: "autoSkipExtracted", kind: "switch", label: "Bereits Entpacktes überspringen", value: settings.autoSkipExtracted }
          ]
        },
        {
          id: "extract-target",
          title: "Ziel",
          fields: [
            { id: "extractDir", kind: "path", label: "Entpacken nach", value: settings.extractDir, actionLabel: "Wählen", help: "Zielordner für entpackte Dateien.", keywords: "ordner pfad speicherort" },
            { id: "createExtractSubfolder", kind: "switch", label: "In Paket-Unterordner ablegen", value: settings.createExtractSubfolder },
            {
              id: "extractConflictMode",
              kind: "select",
              label: "Bei gleichnamigen Dateien",
              value: settings.extractConflictMode,
              keywords: "konflikt überschreiben vorhanden doppelt",
              options: [
                { value: "overwrite", label: "Überschreiben" },
                { value: "skip", label: "Überspringen" },
                { value: "rename", label: "Umbenennen" },
                { value: "ask", label: "Nachfragen" }
              ]
            }
          ]
        },
        {
          id: "extract-passwords",
          title: "Passwörter",
          fields: [
            { id: "archivePasswordList", kind: "textarea", label: "Passwortliste für Archive", value: settings.archivePasswordList, placeholder: settings.archivePasswordListConfigured ? "Gespeichert; leer lassen zum Beibehalten" : "Ein Passwort pro Zeile", keywords: "kennwort password" }
          ]
        },
        {
          id: "extract-performance",
          title: "Leistung",
          fields: [
            { id: "maxParallelExtract", kind: "number", label: "Gleichzeitige Entpackungen", value: String(settings.maxParallelExtract), min: 1, max: 8, keywords: "parallel anzahl" },
            {
              id: "extractCpuPriority",
              kind: "select",
              label: "CPU-Priorität beim Entpacken",
              value: settings.extractCpuPriority,
              keywords: "prozessor last",
              options: [
                { value: "high", label: pick("Hoch (80 % CPU)", "High (80% CPU)") },
                { value: "middle", label: pick("Mittel (50 % CPU)", "Medium (50% CPU)") },
                { value: "low", label: pick("Niedrig (25 % CPU)", "Low (25% CPU)") }
              ]
            }
          ]
        },
        {
          id: "extract-cleanup",
          title: "Aufräumen nach dem Entpacken",
          fields: [
            {
              id: "cleanupMode",
              kind: "select",
              label: "Archive nach dem Entpacken",
              value: settings.cleanupMode,
              keywords: "rar löschen papierkorb bereinigen",
              options: [
                { value: "none", label: "Keine Archive löschen" },
                { value: "trash", label: "Archive in Papierkorb" },
                { value: "delete", label: "Archive löschen" }
              ]
            },
            { id: "removeLinkFilesAfterExtract", kind: "switch", label: "Link-Dateien danach entfernen", value: settings.removeLinkFilesAfterExtract, keywords: "url löschen bereinigen" },
            { id: "removeSamplesAfterExtract", kind: "switch", label: "Vorschau-Dateien danach entfernen", value: settings.removeSamplesAfterExtract, keywords: "sample löschen bereinigen" },
            {
              id: "failedExtractionCleanupMinutes", kind: "number", label: "Archiv nach Entpack-Fehler löschen nach (Minuten)", value: String(settings.failedExtractionCleanupMinutes), min: 0, max: 1440,
              keywords: "fehlgeschlagen crc bereinigen",
              help: "Löscht die Archivteile eines fehlgeschlagenen Entpackvorgangs nach dieser Wartezeit vom Datenträger, sobald kein Teil desselben Archivs mehr lädt oder entpackt wird. Der Eintrag steht danach als „Entpack-Fehler - gelöscht“ in der Liste und verschwindet nach der Einstellung „Fertige Downloads aus der Liste“; erneutes Entpacken ist danach nicht mehr möglich. 0 schaltet das Löschen ab."
            }
          ]
        }
      ]
    },
    videos: {
      title: "Videos",
      description: "Umbenennen, deutsche Tonspur und Sammelordner nach dem Entpacken.",
      groups: [
        {
          id: "videos-names",
          title: "Dateinamen",
          fields: [
            { id: "autoRename4sf4sj", kind: "switch", label: "Automatisch umbenennen", value: settings.autoRename4sf4sj, keywords: "rename folgen staffel" }
          ]
        },
        {
          id: "videos-audio",
          title: "Deutsche Tonspur",
          fields: [
            { id: "keepGermanAudioOnly", kind: "switch", label: "Nur deutsche Tonspur behalten", value: settings.keepGermanAudioOnly, help: "Benötigt ffmpeg.", keywords: "audio sprache englisch entfernen dl dual" },
            {
              id: "germanAudioMode",
              kind: "select",
              label: "Welche Tonspur behalten",
              value: settings.germanAudioMode,
              dependsOn: "keepGermanAudioOnly",
              disabled: !settings.keepGermanAudioOnly,
              options: [
                { value: "tag", label: "Deutsche Spur per Sprach-Tag" },
                { value: "first", label: "Immer erste Tonspur" }
              ]
            }
          ]
        },
        {
          id: "videos-library",
          title: "Sammelordner",
          fields: [
            { id: "collectMkvToLibrary", kind: "switch", label: "Videos in Sammelordner verschieben", value: settings.collectMkvToLibrary, keywords: "mkv bibliothek zusammenführen" },
            { id: "mkvLibraryDir", kind: "path", label: "Video-Sammelordner", value: settings.mkvLibraryDir, dependsOn: "collectMkvToLibrary", disabled: !settings.collectMkvToLibrary, actionLabel: "Wählen", keywords: "mkv ordner pfad" }
          ]
        }
      ]
    },
    notifications: {
      title: "Benachrichtigungen",
      description: "Discord-Meldungen zu Paketen, Restmenge und Stillstand.",
      groups: [
        {
          id: "notifications-discord",
          title: "Discord",
          fields: [
            { id: "notifyUrl", kind: "text", label: "Webhook-Adresse", value: settings.notifyUrl, placeholder: settings.notifyUrlConfigured ? "Gespeichert; leer lassen zum Beibehalten" : "https://discord.com/api/webhooks/…", actionLabel: "Testen", keywords: "meldung nachricht" },
            { id: "notifyMention", kind: "text", label: "Discord-Erwähnung (optional)", value: settings.notifyMention, keywords: "ping everyone" }
          ]
        },
        {
          id: "notifications-packages",
          title: "Pakete und Lauf",
          fields: [
            { id: "notifyOnPackageCompleted", kind: "switch", label: "Melden, wenn ein Paket fertig ist", value: settings.notifyOnPackageCompleted },
            {
              id: "notifyPackageSuccessMode",
              kind: "select",
              label: "Erfolgsmeldungen senden",
              value: settings.notifyPackageSuccessMode,
              dependsOn: "notifyOnPackageCompleted",
              disabled: !settings.notifyOnPackageCompleted,
              options: [
                { value: "digest", label: "Gesammelt (alle 2 Minuten)" },
                { value: "individual", label: "Jedes Paket einzeln" }
              ]
            },
            { id: "notifyOnPackageFailed", kind: "switch", label: "Melden, wenn ein Paket fehlschlägt", value: settings.notifyOnPackageFailed },
            { id: "notifyOnRunFinished", kind: "switch", label: "Melden, wenn der gesamte Lauf fertig ist", value: settings.notifyOnRunFinished }
          ]
        },
        {
          id: "notifications-remaining",
          title: "Restmenge",
          fields: [
            { id: "notifyOnRemainingBelow", kind: "switch", label: "Melden, wenn die Restmenge unterschritten wird", value: settings.notifyOnRemainingBelow },
            { id: "notifyRemainingThresholdGb", kind: "number", label: "Restmengenschwelle (GB)", value: String(settings.notifyRemainingThresholdGb), min: 1, max: 100000, dependsOn: "notifyOnRemainingBelow", disabled: !settings.notifyOnRemainingBelow }
          ]
        },
        {
          id: "notifications-stall",
          title: "Stillstand",
          fields: [
            { id: "notifyOnDownloadStall", kind: "switch", label: "Melden, wenn Downloads stillstehen", value: settings.notifyOnDownloadStall, keywords: "hänger stuck" },
            { id: "notifyStallAfterSeconds", kind: "number", label: "Stillstand bestätigen nach (Sek.)", value: String(settings.notifyStallAfterSeconds), min: 60, max: 3600, dependsOn: "notifyOnDownloadStall", disabled: !settings.notifyOnDownloadStall },
            { id: "notifyStallCooldownMinutes", kind: "number", label: "Frühestens erneut melden nach (Min.)", value: String(settings.notifyStallCooldownMinutes), min: 5, max: 1440, dependsOn: "notifyOnDownloadStall", disabled: !settings.notifyOnDownloadStall },
            { id: "notifyOnDownloadRecovery", kind: "switch", label: "Melden, wenn Downloads wieder laufen", value: settings.notifyOnDownloadRecovery, dependsOn: "notifyOnDownloadStall", disabled: !settings.notifyOnDownloadStall }
          ]
        }
      ]
    },
    system: {
      title: "System",
      description: "Updates, Sicherung und Logs.",
      groups: [
        {
          id: "updates-main",
          title: "Updates",
          fields: [
            { id: "autoUpdateCheck", kind: "switch", label: "Beim Start nach Updates suchen", value: settings.autoUpdateCheck, keywords: "aktualisierung version" },
            { id: "updateRepo", kind: "text", label: "Update-Quelle", value: settings.updateRepo, help: "Quelle im Format Benutzer/Repository." },
            { id: "update:check", kind: "action", label: "Jetzt nach einer neuen Version suchen", actionLabel: "Nach Updates suchen", keywords: "aktualisierung" }
          ]
        },
        {
          id: "system-backup",
          title: "Sicherung",
          fields: [
            { id: "backupIncludeDownloads", kind: "switch", label: "Download-Liste mitsichern", value: settings.backupIncludeDownloads, help: "Gilt für „Exportieren“ unter Datei › Sicherung. Online-Schlüssel sichern nur Einstellungen.", keywords: "backup export warteschlange" }
          ]
        },
        {
          id: "system-logs",
          title: "Logs",
          fields: [
            {
              id: "logStorageLocation",
              kind: "select",
              label: "Log-Speicherort",
              value: settings.logStorageLocation,
              keywords: "protokoll",
              options: [
                { value: "appdata", label: "AppData (empfohlen)" },
                { value: "desktop", label: "Desktop / Downloader Log" }
              ],
              help: "Beim Wechsel werden vorhandene Log-Dateien übernommen. Zugangsdaten und App-Konfiguration bleiben in AppData."
            },
            { id: "logStorageDirectory", kind: "action", label: "Log-Ordner", actionLabel: "Ordner öffnen", keywords: "protokoll" }
          ]
        }
      ]
    }
  };
}

export function buildSettingsFormViewModel(input: SettingsFormProjectionInput): SettingsFormViewModel {
  return buildSettingsForms(input)[input.section];
}

export interface SettingsSearchResult {
  section: SettingsSection;
  sectionLabel: string;
  groupTitle: string;
  fieldId: string;
  label: string;
}

function normalizeSearchText(value: string): string {
  return value.toLocaleLowerCase("de-DE").replace(/ß/g, "ss").normalize("NFD").replace(/[̀-ͯ]/g, "");
}

interface NormalizedSettingsSearchEntry {
  section: SettingsSection;
  sectionLabel: string;
  groupTitle: string;
  fieldId: string;
  label: string;
  rank0Text?: string;
  rank1Text?: string;
  rank2Text: string;
  rank3Text?: string;
}

const settingsSearchIndexCache = new WeakMap<Record<SettingsSection, SettingsFormViewModel>, {
  plain?: NormalizedSettingsSearchEntry[];
  translated?: NormalizedSettingsSearchEntry[];
}>();

function buildNormalizedSearchIndex(
  forms: Record<SettingsSection, SettingsFormViewModel>,
  translate?: (text: string) => string
): NormalizedSettingsSearchEntry[] {
  const norm = (parts: Array<string | undefined>): string => {
    const collected: string[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) continue;
      collected.push(part);
      if (translate) collected.push(translate(part));
    }
    return normalizeSearchText(collected.join(" "));
  };
  const entries: NormalizedSettingsSearchEntry[] = [];
  for (let s = 0; s < SETTINGS_SECTIONS.length; s += 1) {
    const section = SETTINGS_SECTIONS[s];
    const form = forms[section.id];
    entries.push({
      section: section.id,
      sectionLabel: section.label,
      groupTitle: "",
      fieldId: "",
      label: section.label,
      rank0Text: norm([section.label]),
      rank2Text: norm([section.label, section.hint])
    });
    for (let g = 0; g < form.groups.length; g += 1) {
      const group = form.groups[g];
      for (let f = 0; f < group.fields.length; f += 1) {
        const field = group.fields[f];
        entries.push({
          section: section.id,
          sectionLabel: section.label,
          groupTitle: group.title,
          fieldId: field.id,
          label: field.label,
          rank1Text: norm([field.label]),
          rank2Text: norm([field.label, field.keywords, group.title]),
          rank3Text: norm([field.label, field.keywords, group.title, field.help])
        });
      }
    }
  }
  return entries;
}

export function searchSettings(
  forms: Record<SettingsSection, SettingsFormViewModel>,
  query: string,
  translate?: (text: string) => string
): SettingsSearchResult[] {
  const tokens = normalizeSearchText(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  let cacheBucket = settingsSearchIndexCache.get(forms);
  if (!cacheBucket) {
    cacheBucket = {};
    settingsSearchIndexCache.set(forms, cacheBucket);
  }
  const index = translate
    ? (cacheBucket.translated ??= buildNormalizedSearchIndex(forms, translate))
    : (cacheBucket.plain ??= buildNormalizedSearchIndex(forms));
  const hasAll = (haystack: string): boolean => {
    for (let i = 0; i < tokens.length; i += 1) {
      if (!haystack.includes(tokens[i])) return false;
    }
    return true;
  };
  const ranked: Array<{ rank: number; result: SettingsSearchResult }> = [];
  for (let i = 0; i < index.length; i += 1) {
    const entry = index[i];
    let rank = -1;
    if (entry.fieldId === "") {
      if (entry.rank0Text && hasAll(entry.rank0Text)) rank = 0;
      else if (hasAll(entry.rank2Text)) rank = 2;
    } else if (entry.rank1Text && hasAll(entry.rank1Text)) {
      rank = 1;
    } else if (hasAll(entry.rank2Text)) {
      rank = 2;
    } else if (entry.rank3Text && hasAll(entry.rank3Text)) {
      rank = 3;
    }
    if (rank < 0) continue;
    ranked.push({
      rank,
      result: {
        section: entry.section,
        sectionLabel: entry.sectionLabel,
        groupTitle: entry.groupTitle,
        fieldId: entry.fieldId,
        label: entry.label
      }
    });
  }
  return ranked.sort((a, b) => a.rank - b.rank).slice(0, 40).map((entry) => entry.result);
}

export function buildAccountRowId(service: AccountService, mode: string, identityId: string): string {
  return [service, mode, identityId].map((part) => encodeURIComponent(part)).join("::");
}

const byteFormatter0 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 });
const byteFormatter1 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const byteFormatter2 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });
const expiryDateFormatter = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** unitIndex);
  const formatter = value >= 100 ? byteFormatter0 : value >= 10 ? byteFormatter1 : byteFormatter2;
  return `${formatter.format(value)} ${units[unitIndex]}`;
}

function formatTraffic(limitBytes?: number, usageBytes?: number): string {
  if (!Number.isFinite(limitBytes) || !limitBytes || limitBytes <= 0) {
    return "Unbeschränkt";
  }
  const safeUsage = Number.isFinite(usageBytes) && usageBytes && usageBytes > 0 ? usageBytes : 0;
  return `${formatBytes(Math.max(0, limitBytes - safeUsage))} von ${formatBytes(limitBytes)} übrig`;
}

function formatExpiry(premiumUntilMs: number | null): string {
  if (!premiumUntilMs || !Number.isFinite(premiumUntilMs) || premiumUntilMs <= 0) {
    return EMPTY_VALUE;
  }
  return expiryDateFormatter.format(new Date(premiumUntilMs));
}

function formatCheckedAgo(checkedAt: number | undefined, nowMs: number): string {
  if (!checkedAt || !Number.isFinite(checkedAt) || checkedAt <= 0) {
    return "";
  }
  const deltaMs = Math.max(0, nowMs - checkedAt);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) {
    return "gerade eben";
  }
  if (minutes < 60) {
    return `vor ${minutes} Min`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `vor ${hours} Std`;
  }
  const days = Math.floor(hours / 24);
  return `vor ${days} Tag${days === 1 ? "" : "en"}`;
}

function projectStatus(source: AccountRowSource): { tone: AccountStatusTone; text: string } {
  if (!source.enabled || source.status.state === "disabled") {
    return { tone: "disabled", text: "Deaktiviert" };
  }
  switch (source.status.state) {
    case "premium":
      return { tone: "ok", text: withPlainDashes(source.status.message.trim()) || "Premium Account" };
    case "free":
      return { tone: "free", text: "Free Account" };
    case "invalid":
      return { tone: "invalid", text: withPlainDashes(source.status.message.trim()) || "Zugang ungültig" };
    case "checking":
      return { tone: "unknown", text: "Prüft…" };
    case "unchecked":
      return { tone: "unknown", text: "Noch nicht geprüft" };
  }
}

function projectCredential(kind: AccountRowSource["credentialKind"]): string {
  if (kind === "api-key") {
    return "API-Key";
  }
  return kind === "password" ? "••••••" : "Geschützter Zugang";
}

function projectAccountIdentity(username: string, checkedUsername?: string, checkedEmail?: string): { username: string; email: string } {
  const verifiedUsername = checkedUsername?.trim() || "";
  const stored = verifiedUsername || username.trim();
  const verifiedEmail = checkedEmail?.trim() || "";
  const storedIsEmail = stored.includes("@");
  return {
    username: stored && !storedIsEmail ? stored : EMPTY_VALUE,
    email: verifiedEmail || (storedIsEmail ? stored : EMPTY_VALUE)
  };
}

export function projectAccountRows(
  sources: readonly AccountRowSource[],
  selectedIds: readonly string[],
  nowMs: number = Date.now()
): AccountRowViewModel[] {
  const selected = selectedIds.length > 0 ? new Set(selectedIds) : null;
  return sources.map((source) => {
    const id = buildAccountRowId(source.service, source.mode, source.identityId);
    const status = projectStatus(source);
    const premiumUntilMs = source.status.premiumUntilMs && source.status.premiumUntilMs > nowMs
      ? source.status.premiumUntilMs
      : null;
    const identity = projectAccountIdentity(source.username, source.status.username, source.status.email);
    return {
      id,
      service: source.service,
      hoster: source.hoster,
      mode: source.mode,
      icon: ACCOUNT_SERVICE_ICONS[source.service],
      enabled: source.enabled,
      selected: selected !== null && selected.has(id),
      status: { ...status, checkedAgo: formatCheckedAgo(source.status.checkedAt, nowMs) },
      traffic: formatTraffic(source.dailyLimitBytes, source.dailyUsageBytes),
      traffic24h: formatBytes(source.last24HoursBytes ?? 0),
      username: identity.username,
      email: identity.email,
      expires: formatExpiry(source.status.premiumUntilMs),
      credential: projectCredential(source.credentialKind),
      canCheck: source.canCheck,
      problem: status.tone === "invalid",
      premiumUntilMs
    };
  });
}

export function sortAccountRows(
  rows: readonly AccountRowViewModel[],
  direction: "desc" | "asc" = "desc"
): AccountRowViewModel[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const leftUntil = left.row.premiumUntilMs ?? -1;
      const rightUntil = right.row.premiumUntilMs ?? -1;
      if (leftUntil > 0 && rightUntil > 0) {
        return (direction === "desc" ? rightUntil - leftUntil : leftUntil - rightUntil) || left.index - right.index;
      }
      if (leftUntil > 0) {
        return -1;
      }
      if (rightUntil > 0) {
        return 1;
      }
      return left.index - right.index;
    })
    .map(({ row }) => row);
}

export function pruneAccountSelection(
  selectedIds: readonly string[],
  rows: readonly Pick<AccountRowViewModel, "id">[]
): string[] {
  const existing = new Set(rows.map((row) => row.id));
  return [...new Set(selectedIds)].filter((id) => existing.has(id));
}

export function filterAccountAddOptions(
  options: readonly AccountAddOption[],
  query: string,
  filter: AccountAddFilter,
  configuredServices: readonly string[]
): AccountAddOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase("de-DE");
  const configured = new Set(configuredServices);
  return options.filter((option) => {
    if (!option.multi && configured.has(option.service)) {
      return false;
    }
    if (filter !== "all" && option.filter !== filter) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    return [option.title, option.service, option.mode, option.description, option.functionLabel]
      .join(" ")
      .toLocaleLowerCase("de-DE")
      .includes(normalizedQuery);
  });
}

export function reconcileAccountAddDraft(
  draft: AccountAddDraft,
  visibleOptions: readonly Pick<AccountAddOption, "id">[]
): AccountAddDraft {
  if (draft.selectedId && visibleOptions.some((option) => option.id === draft.selectedId)) {
    return draft;
  }
  return {
    selectedId: null,
    login: "",
    password: "",
    token: "",
    dailyLimitGb: ""
  };
}

export function buildTargetedAccountCheck(
  option: Pick<AccountAddOption, "service">,
  identityId: string
): TargetedAccountCheck | null {
  if (option.service !== "megadebrid-api" && option.service !== "debridlink") {
    return null;
  }
  return { service: option.service, expectedStatusId: identityId };
}
