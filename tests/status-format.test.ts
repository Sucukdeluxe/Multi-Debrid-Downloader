import { describe, expect, it } from "vitest";
import {
  formatItemStatus,
  formatPackageActivity,
  formatPackageProgress,
  formatPackageStatus,
  formatSteadyItemStatus,
  formatSteadyPackageStatus,
  itemStatusText,
  packageActivityText,
  parseItemStatus,
  parsePackageActivity,
  resolveItemStatus,
  resolvePackageActivity,
  shortItemStatusLabel,
  shortPackageStatusLabel
} from "../src/shared/status-format";
import type { ItemStatusInfo, PackageActivity } from "../src/shared/status-model";

const midnight = new Date(2026, 11, 25, 0, 0, 0, 0).getTime();

const ITEM_LABELS: Array<[ItemStatusInfo, string, string]> = [
  [{ phase: "queued" }, "", ""],
  [{ phase: "resolving" }, "Umwandeln", "Resolving"],
  [{ phase: "starting" }, "Startet", "Starting"],
  [{ phase: "starting_proxy", connections: 32 }, "Startet (Proxy)", "Starting (proxy)"],
  [{ phase: "downloading", connections: 32 }, "Download läuft", "Downloading"],
  [{ phase: "waiting_data" }, "Warte auf Daten", "Waiting for data"],
  [{ phase: "waiting_disk_io" }, "Festplatte belegt", "Disk busy"],
  [{ phase: "waiting_disk_space" }, "Warte auf Speicher", "Waiting for disk"],
  [{ phase: "finishing" }, "Schließt ab", "Finishing"],
  [{ phase: "verifying" }, "Prüft Datei", "Verifying"],
  [{ phase: "verify_retry", reason: "md5" }, "Prüffehler (Retry)", "Check failed (retry)"],
  [{ phase: "finished", bytes: 1_449_551_462 }, "Fertig", "Done"],
  [{ phase: "paused" }, "Pausiert", "Paused"],
  [{ phase: "stopped" }, "Gestoppt", "Stopped"],
  [{ phase: "package_stopped" }, "Paket gestoppt", "Package stopped"],
  [{ phase: "removed" }, "Entfernt", "Removed"],
  [{ phase: "skipped", reason: "offline_part" }, "Übersprungen", "Skipped"],
  [{ phase: "offline" }, "Offline", "Offline"],
  [{ phase: "reconnect", seconds: 15 }, "Reconnect (15 s)", "Reconnect (15 s)"],
  [{ phase: "reconnect" }, "Reconnect wartet", "Reconnect queued"],
  [{ phase: "redownload", reason: "empty_file" }, "Neu-Download wartet", "Redownload queued"],
  [{ phase: "retry", http: 503, reason: "server", seconds: 15 }, "HTTP 503 (15 s)", "HTTP 503 (15 s)"],
  [{ phase: "retry", reason: "connection", attempt: 2, maxAttempts: 5, seconds: 15 }, "Retry (2/5 · 15 s)", "Retry (2/5 · 15 s)"],
  [{ phase: "pause", reason: "many_failures", seconds: 90 }, "Pause (90 s)", "Paused (90 s)"],
  [{ phase: "pause", reason: "daily_reset", until: midnight }, "Pause (bis 00:00)", "Paused (until 00:00)"],
  [{ phase: "cooldown", seconds: 45 }, "Cooldown (45 s)", "Cooldown (45 s)"],
  [{ phase: "fair_use", until: midnight }, "Fair Use (bis 00:00)", "Fair use (until 00:00)"],
  [{ phase: "slots_full", current: 5, total: 5 }, "Slots belegt", "Slots full"],
  [{ phase: "quota_full" }, "Quota voll", "Quota full"],
  [{ phase: "start_delay", seconds: 5 }, "Start in 5 s", "Starts in 5 s"],
  [{ phase: "account_switch" }, "Konto-Wechsel", "Switching account"],
  [{ phase: "error", http: 403, detail: "HTTP 403" }, "HTTP 403", "HTTP 403"],
  [{ phase: "error", reason: "file_too_small", detail: "Datei zu klein (1 KB)" }, "Datei zu klein", "File too small"],
  [{ phase: "error", detail: "irgendwas" }, "Download-Fehler", "Download error"],
  [{ phase: "extract_parts", current: 1, total: 2 }, "Warte auf Parts (1/2)", "Waiting parts (1/2)"],
  [{ phase: "extract_queued" }, "Entpacken wartet", "Extract queued"],
  [{ phase: "extract_preparing" }, "Entpacken startet", "Preparing extract"],
  [{ phase: "extract_password", attempt: 2, maxAttempts: 10 }, "Passwort (2/10)", "Password (2/10)"],
  [{ phase: "extract_password_ok" }, "Passwort OK", "Password OK"],
  [{ phase: "extracting", percent: 42 }, "Entpacken - 42%", "Extracting - 42%"],
  [{ phase: "extracting", percent: 42, current: 4, total: 10, nestedPercent: 64 }, "Entpacken - 42% (4/10)", "Extracting - 42% (4/10)"],
  [{ phase: "extracting" }, "Entpacken läuft", "Extracting"],
  [{ phase: "extract_switch" }, "Entpacker wechseln", "Switch extractor"],
  [{ phase: "extract_check" }, "Archiv prüfen", "Checking archive"],
  [{ phase: "extract_repair" }, "Archiv reparieren", "Repairing archive"],
  [{ phase: "extract_repair_wait" }, "Reparatur wartet", "Repair queued"],
  [{ phase: "extract_retry" }, "Entpacken (Retry)", "Retrying extract"],
  [{ phase: "extract_publish" }, "Verschieben", "Moving"],
  [{ phase: "extract_finalize" }, "Finalisieren", "Finalizing"],
  [{ phase: "extract_disk", neededBytes: 12 * 1024 ** 3, freeBytes: 4 * 1024 ** 3 }, "Warte auf Speicher", "Waiting for disk"],
  [{ phase: "extract_paused" }, "Entpacken pausiert", "Extract paused"],
  [{ phase: "extract_part_missing" }, "Archivteil fehlt", "Archive part missing"],
  [{ phase: "extracted", durationMs: 42_700 }, "Entpackt (43 s)", "Extracted (43 s)"],
  [{ phase: "extracted" }, "Entpackt", "Extracted"],
  [{ phase: "extracted", reason: "source_missing" }, "Quelle fehlt", "Source missing"],
  [{ phase: "extracted", reason: "no_archives" }, "Fertig", "Done"],
  [{ phase: "extract_error", reason: "wrong_password", detail: "falsches Passwort" }, "Passwort falsch", "Wrong password"],
  [{ phase: "extract_error", reason: "crc_error", detail: "Checksum" }, "CRC-Fehler", "CRC error"],
  [{ phase: "extract_error", reason: "missing_parts", detail: "Teil fehlt" }, "Teil fehlt", "Part missing"],
  [{ phase: "extract_error", reason: "timeout", detail: "Timeout" }, "Timeout", "Timeout"],
  [{ phase: "extract_error", detail: "irgendwas" }, "Entpack-Fehler", "Extract error"],
  [{ phase: "extract_error", reason: "nested_archive", name: "inner.rar" }, "Entpack-Fehler", "Extract error"],
  [{ phase: "extract_error_deleted", reason: "crc_error" }, "Fehler (gelöscht)", "Error (deleted)"]
];

function label(info: ItemStatusInfo, language: "de" | "en"): string {
  return formatItemStatus({ status: "completed", fullStatus: itemStatusText(info), statusInfo: info }, language).label;
}

describe("item status labels", () => {
  it.each(ITEM_LABELS)("formats %j short in German and English", (info, german, english) => {
    expect(label(info, "de")).toBe(german);
    expect(label(info, "en")).toBe(english);
    expect(german.length).toBeLessThanOrEqual(24);
    expect(english.length).toBeLessThanOrEqual(24);
    expect(`${german}${english}`).not.toMatch(/[—\n]|\.\.\.| - Done| - Error/);
  });

  it.each(ITEM_LABELS)("reads the stored text of %j back into the same phase", (info) => {
    const restored = parseItemStatus(itemStatusText(info));
    expect(restored.phase === "waiting_disk_space" ? "disk" : restored.phase).toBe(info.phase === "extract_disk" || info.phase === "waiting_disk_space" ? "disk" : info.phase);
    if (info.reason && !["server", "file_too_small", "daily_reset", "no_archives"].includes(info.reason)) expect(restored.reason).toBe(info.reason);
  });

  it.each(ITEM_LABELS)("keeps the stored text of %j on one line without ticking seconds", (info) => {
    const text = itemStatusText({ ...info, since: 1000 });
    expect(text).toBe(itemStatusText({ ...info, since: 90_000 }));
    expect(text).not.toContain("\n");
    expect(text.length).toBeGreaterThan(0);
  });
});

describe("legacy status texts", () => {
  const legacy: Array<[string, ItemStatusInfo["phase"], string, string]> = [
    ["Wartet", "queued", "", ""],
    ["Online", "queued", "", ""],
    ["Entpacken - Ausstehend", "extract_queued", "Entpacken wartet", "Extract queued"],
    ["Entpacken (Warteschlange)", "extract_queued", "Entpacken wartet", "Extract queued"],
    ["Entpacken - Warten auf Parts", "extract_parts", "Warte auf Parts", "Waiting parts"],
    ["Entpacken abgebrochen (wird fortgesetzt)", "extract_paused", "Entpacken pausiert", "Extract paused"],
    ["Entpacken 42% · Trial.and.Error.S01E01.part1.rar · 5s", "extracting", "Entpacken - 42%", "Extracting - 42%"],
    ["Entpacken 42% · Timeout.2024.rar · 5s", "extracting", "Entpacken - 42%", "Extracting - 42%"],
    ["Entpacken 42% (8/19 · 64%) · a.part1.rar", "extracting", "Entpacken - 42% (8/19)", "Extracting - 42% (8/19)"],
    ["Passwort prüfen (1/4) · a.rar", "extract_password", "Passwort (1/4)", "Password (1/4)"],
    ["Passwort knacken: 20% (2/10) · a.rar", "extract_password", "Passwort (2/10)", "Password (2/10)"],
    ["Passwort gefunden · a.rar", "extract_password_ok", "Passwort OK", "Password OK"],
    ["Finalisieren · a.rar · 12s", "extract_finalize", "Finalisieren", "Finalizing"],
    ["Entpackte Dateien verschieben · a.rar · 12s", "extract_publish", "Verschieben", "Moving"],
    ["Alternativen Entpacker prüfen · a.rar", "extract_switch", "Entpacker wechseln", "Switch extractor"],
    ["Archivintegrität prüfen · a.rar", "extract_check", "Archiv prüfen", "Checking archive"],
    ["Archiv reparieren · a.rar", "extract_repair", "Archiv reparieren", "Repairing archive"],
    ["Reparatur wartet · a.rar", "extract_repair_wait", "Reparatur wartet", "Repair queued"],
    ["Entpackversuch wiederholen · a.rar", "extract_retry", "Entpacken (Retry)", "Retrying extract"],
    ["Entpackt - Done (42.7s)", "extracted", "Entpackt (43 s)", "Extracted (43 s)"],
    ["Entpackt - Done (<1s)", "extracted", "Entpackt (< 1 s)", "Extracted (< 1 s)"],
    ["Entpackt - Done", "extracted", "Entpackt", "Extracted"],
    ["Entpackt (Metadaten)", "extracted", "Fertig", "Done"],
    ["Entpackt (Quelle fehlt)", "extracted", "Quelle fehlt", "Source missing"],
    ["Entpackt (keine Archive)", "extracted", "Fertig", "Done"],
    ["Entpacken - Error", "extract_error", "Entpack-Fehler", "Extract error"],
    ["Entpack-Fehler: Entpacken Timeout nach 900s", "extract_error", "Timeout", "Timeout"],
    ["Entpack-Fehler [a.rar]: Checksum/CRC-Fehler im Archiv", "extract_error", "CRC-Fehler", "CRC error"],
    ["Entpack-Fehler [a.rar]: Checksum- oder Passwortfehler im verschluesselten Archiv", "extract_error", "Passwort falsch", "Wrong password"],
    ["Entpack-Fehler: Archiv unvollständig (Teil fehlt)", "extract_error", "Teil fehlt", "Part missing"],
    ["Entpack-Fehler - gelöscht [a.rar]: Checksum/CRC-Fehler im Archiv", "extract_error_deleted", "Fehler (gelöscht)", "Error (deleted)"],
    ["Fertig (1.35 GB)", "finished", "Fertig", "Done"],
    ["Warte auf Festplatte", "waiting_disk_io", "Festplatte belegt", "Disk busy"],
    ["Warte auf Speicherplatz", "waiting_disk_space", "Warte auf Speicher", "Waiting for disk"],
    ["Link wird umgewandelt", "resolving", "Umwandeln", "Resolving"],
    ["Starte...", "starting", "Startet", "Starting"],
    ["Proxy-Download startet (Gesamtlimit 32)", "starting_proxy", "Startet (Proxy)", "Starting (proxy)"],
    ["Einzel-Proxy-Download wird gestartet", "starting_proxy", "Startet (Proxy)", "Starting (proxy)"],
    ["Proxy-Download läuft (Gesamtlimit 32)", "downloading", "Download läuft", "Downloading"],
    ["Download läuft", "downloading", "Download läuft", "Downloading"],
    ["Warte auf Daten", "waiting_data", "Warte auf Daten", "Waiting for data"],
    ["Finalisierend...", "finishing", "Schließt ab", "Finishing"],
    ["CRC-Check läuft", "verifying", "Prüft Datei", "Verifying"],
    ["CRC32 mismatch, Neuversuch", "verify_retry", "Prüffehler (Retry)", "Check failed (retry)"],
    ["Pausiert", "paused", "Pausiert", "Paused"],
    ["Gestoppt", "stopped", "Gestoppt", "Stopped"],
    ["Paket gestoppt", "package_stopped", "Paket gestoppt", "Package stopped"],
    ["Übersprungen (Paket enthält Offline-Link)", "skipped", "Übersprungen", "Skipped"],
    ["Reconnect-Wait (15s)", "reconnect", "Reconnect (15 s)", "Reconnect (15 s)"],
    ["Wartet auf Reconnect", "reconnect", "Reconnect wartet", "Reconnect queued"],
    ["Wartet (Auto-Retry: HTTP 416)", "redownload", "Neu-Download wartet", "Redownload queued"],
    ["Wartet (Auto-Recovery: Archiv beschädigt/unvollständig)", "redownload", "Neu-Download wartet", "Redownload queued"],
    ["HTTP 416 erkannt, Retry 2/5", "retry", "HTTP 416 (2/5)", "HTTP 416 (2/5)"],
    ["Serverfehler 503, retry 2/3", "retry", "HTTP 503 (2/3)", "HTTP 503 (2/3)"],
    ["Downloadserver HTTP 503, neuer Link in 15s", "retry", "HTTP 503 (15 s)", "HTTP 503 (15 s)"],
    ["Verbindungsfehler, retry 1/3", "retry", "Retry (1/3)", "Retry (1/3)"],
    ["Netzwerkfehler erkannt, Resume in 5s", "retry", "Retry (5 s)", "Retry (5 s)"],
    ["Hoster nicht verfügbar, Retry 2/8 (30s)", "retry", "Retry (2/8 · 30 s)", "Retry (2/8 · 30 s)"],
    ["Resume-Link erneuern, Retry 1/3", "retry", "Retry (1/3)", "Retry (1/3)"],
    ["Viele Fehler (12x), Pause 90s", "pause", "Pause (90 s)", "Paused (90 s)"],
    ["Provider-Cooldown (45s)", "cooldown", "Cooldown (45 s)", "Cooldown (45 s)"],
    ["Mega-Debrid Cooldown, neuer Versuch in 45s", "cooldown", "Cooldown (45 s)", "Cooldown (45 s)"],
    ["AllDebrid Start in 5s", "start_delay", "Start in 5 s", "Starts in 5 s"],
    ["AllDebrid rapidgator: Slot belegt (5/5)", "slots_full", "Slots belegt", "Slots full"],
    ["AllDebrid rapidgator: Quota aufgebraucht", "quota_full", "Quota voll", "Quota full"],
    ["AllDebrid rapidgator: Unverfügbar", "host_down", "Hoster gestört", "Hoster down"],
    ["AllDebrid rapidgator: Nicht getrackt", "host_down", "Hoster gestört", "Hoster down"],
    ["Debrid-Link: Konto gesperrt", "error", "Download-Fehler", "Download error"],
    ["Anderes Real-Debrid-Konto, Download startet neu", "account_switch", "Konto-Wechsel", "Switching account"],
    ["Offline", "offline", "Offline", "Offline"],
    ["Real-Debrid pausiert, neuer Versuch um 14:30", "pause", "Pause (bis 14:30)", "Paused (until 14:30)"],
    ["Entpack-Fehler: Kein nativer Entpacker gefunden", "extract_error", "Entpacker fehlt", "Extractor missing"],
    ["Fehler: HTTP 403", "error", "HTTP 403", "HTTP 403"],
    ["Fehler: Datei zu klein (416 KB)", "error", "Datei zu klein", "File too small"]
  ];

  it.each(legacy)("understands %s", (text, phase, german, english) => {
    const item = { status: "queued", fullStatus: text };
    expect(parseItemStatus(text).phase).toBe(phase);
    expect(formatItemStatus(item, "de").label).toBe(german);
    expect(formatItemStatus(item, "en").label).toBe(english);
  });

  it("recognizes the Real-Debrid parks by kind", () => {
    expect(parseItemStatus("Real-Debrid: Datei derzeit nicht freigegeben (Fair Use), Tagesreset um 00:00")).toMatchObject({ phase: "fair_use", park: "rd_package", provider: "Real-Debrid" });
    expect(parseItemStatus("Real-Debrid: Datei derzeit nicht freigegeben, neuer Versuch um 14:30")).toMatchObject({ phase: "fair_use", park: "rd_file" });
    expect(parseItemStatus("Real-Debrid: Tageslimit aller Accounts ausgeschöpft, neuer Versuch um 14:30")).toMatchObject({ phase: "pause", park: "rd_pool" });
    expect(parseItemStatus("Real-Debrid pausiert, neuer Versuch um 14:30")).toMatchObject({ phase: "pause", park: "rd_pool" });
    expect(parseItemStatus("Mega-Debrid bis Tagesreset gesperrt, Pause 90s")).toMatchObject({ phase: "pause", park: "mega_reset", seconds: 90 });
  });

  it("treats a disk wait of a finished download as missing space for the extraction", () => {
    expect(resolveItemStatus({ status: "completed", fullStatus: "Warte auf Festplatte" }).phase).toBe("extract_disk");
    expect(resolveItemStatus({ status: "downloading", fullStatus: "Warte auf Festplatte" }).phase).toBe("waiting_disk_io");
  });

  it("never drops an unknown text", () => {
    expect(formatItemStatus({ status: "queued", fullStatus: "Etwas ganz anderes" }, "de")).toEqual({ label: "Etwas ganz anderes", tooltip: "Etwas ganz anderes", tone: "neutral" });
  });
});

describe("status resolution", () => {
  it("remembers whether a failed extraction may still be retried", () => {
    const info: ItemStatusInfo = { phase: "extract_error", reason: "crc_error", retryable: true, name: "a.rar", detail: "Checksum/CRC-Fehler im Archiv" };
    expect(itemStatusText(info)).toBe("Entpacken - Error (neuer Versuch möglich) [a.rar]: Checksum/CRC-Fehler im Archiv");
    expect(parseItemStatus(itemStatusText(info))).toEqual(info);
    expect(parseItemStatus("Entpacken - Error")).toEqual({ phase: "extract_error", retryable: true });
    expect(parseItemStatus("Entpack-Fehler [a.rar]: Checksum/CRC-Fehler im Archiv").retryable).toBeUndefined();
  });

  it("prefers typed data and falls back to the text when both disagree", () => {
    const statusInfo: ItemStatusInfo = { phase: "extracting", percent: 42, name: "a.rar", since: 1000 };
    expect(resolveItemStatus({ status: "completed", fullStatus: itemStatusText(statusInfo), statusInfo })).toBe(statusInfo);
    expect(resolveItemStatus({ status: "queued", fullStatus: "Wartet", statusInfo }).phase).toBe("queued");
  });

  it("shows percent, name, runtime, retries and the last error in the tooltip", () => {
    const statusInfo: ItemStatusInfo = { phase: "extracting", percent: 42, current: 8, total: 19, nestedPercent: 64, name: "a.part1.rar", since: 10_000 };
    const item = { status: "completed", fullStatus: itemStatusText(statusInfo), statusInfo, retries: 2, lastError: "letzter Fehler" };
    expect(formatItemStatus(item, "de", 52_000).tooltip).toBe("Entpacken: 42% · Unterarchiv 8/19 (64%) (R2)\na.part1.rar\nLaufzeit: 42 s\nletzter Fehler");
    expect(formatItemStatus(item, "en", 52_000).tooltip).toBe("Extracting: 42% · Nested archive 8/19 (64%) (R2)\na.part1.rar\nElapsed: 42 s\nletzter Fehler");
    expect(formatItemStatus(item, "de").tooltip).not.toContain("Laufzeit");
  });

  it("explains disk space, waiting parts and server errors", () => {
    const tooltip = (info: ItemStatusInfo, language: "de" | "en"): string => formatItemStatus({ status: "completed", fullStatus: itemStatusText(info), statusInfo: info }, language).tooltip;
    expect(tooltip({ phase: "extract_disk", neededBytes: 12 * 1024 ** 3, freeBytes: 4 * 1024 ** 3 }, "de")).toBe("Nicht genug freier Speicherplatz (benötigt: 12,0 GB, frei: 4,00 GB) - wird automatisch fortgesetzt");
    expect(tooltip({ phase: "extract_parts", current: 1, total: 2 }, "de")).toBe("Warte auf fehlende Archivteile (1 von 2 geladen)");
    expect(tooltip({ phase: "retry", http: 503, reason: "server", attempt: 2, maxAttempts: 5, seconds: 15 }, "de")).toBe("Downloadserver meldet HTTP 503, Versuch 2 von 5, neuer Versuch in 15 s");
    expect(tooltip({ phase: "extracted", durationMs: 42_700 }, "de")).toBe("Erfolgreich entpackt in 42,7 s");
    expect(tooltip({ phase: "extracted", durationMs: 42_700 }, "en")).toBe("Extracted successfully in 42.7 s");
  });
});

describe("package activity", () => {
  const activities: Array<[PackageActivity, string, string]> = [
    [{ phase: "queued" }, "Entpacken wartet", "Extract queued"],
    [{ phase: "preparing" }, "Entpacken startet", "Preparing extract"],
    [{ phase: "extracting", percent: 45, completed: 4, active: 2, total: 10 }, "Entpacken - 45% (4/10)", "Extracting - 45% (4/10)"],
    [{ phase: "extracting", percent: 45, completed: 0, active: 1, total: 1 }, "Entpacken - 45%", "Extracting - 45%"],
    [{ phase: "password", current: 2, currentTotal: 10 }, "Passwort (2/10)", "Password (2/10)"],
    [{ phase: "password_ok" }, "Passwort OK", "Password OK"],
    [{ phase: "switch" }, "Entpacker wechseln", "Switch extractor"],
    [{ phase: "check" }, "Archiv prüfen", "Checking archive"],
    [{ phase: "repair" }, "Archiv reparieren", "Repairing archive"],
    [{ phase: "repair", completed: 3, active: 1, total: 6 }, "Archiv reparieren (3/6)", "Repairing archive (3/6)"],
    [{ phase: "repair_wait", completed: 3, active: 0, total: 6 }, "Reparatur wartet (3/6)", "Repair queued (3/6)"],
    [{ phase: "retry" }, "Entpacken (Retry)", "Retrying extract"],
    [{ phase: "finalize", completed: 2, total: 10 }, "Finalisieren (2/10)", "Finalizing (2/10)"],
    [{ phase: "nested" }, "Unterarchive entpacken", "Extracting nested"],
    [{ phase: "disk_space" }, "Warte auf Speicher", "Waiting for disk"],
    [{ phase: "cleanup" }, "Aufräumen", "Cleaning up"],
    [{ phase: "postprocess" }, "Nachbearbeitung", "Post-processing"],
    [{ phase: "rename" }, "Umbenennen", "Renaming"],
    [{ phase: "audio_queued" }, "Tonspur wartet", "Audio queued"],
    [{ phase: "audio", current: 2, currentTotal: 10 }, "Tonspur (2/10)", "Audio (2/10)"],
    [{ phase: "move" }, "Verschieben", "Moving videos"]
  ];

  it.each(activities)("formats and restores %j", (activity, german, english) => {
    expect(formatPackageActivity(activity, "de").label).toBe(german);
    expect(formatPackageActivity(activity, "en").label).toBe(english);
    expect(german.length).toBeLessThanOrEqual(24);
    expect(english.length).toBeLessThanOrEqual(24);
    expect(parsePackageActivity(packageActivityText(activity))?.phase).toBe(activity.phase);
  });

  it("uses typed data only while it matches the stored label", () => {
    const postProcess: PackageActivity = { phase: "extracting", percent: 45, completed: 4, active: 2, total: 10, names: ["a.rar", "b.rar"] };
    expect(resolvePackageActivity({ postProcess, postProcessLabel: packageActivityText(postProcess) })).toBe(postProcess);
    expect(resolvePackageActivity({ postProcess, postProcessLabel: "Tonspur-Bereinigung 2/10" })).toEqual({ phase: "audio", current: 2, currentTotal: 10 });
    expect(resolvePackageActivity({ postProcess })).toBeUndefined();
  });

  it("translates the general post-processing label and keeps other free texts", () => {
    const label = (text: string, language: "de" | "en"): string => formatPackageActivity(parsePackageActivity(text)!, language).label;
    expect(label("Nachbearbeitung", "de")).toBe("Nachbearbeitung");
    expect(label("Nachbearbeitung", "en")).toBe("Post-processing");
    expect(label("Etwas ganz anderes", "en")).toBe("Etwas ganz anderes");
  });
});

describe("package status", () => {
  const base = { done: 16, total: 18, failed: 0, cancelled: 0, downloadPercent: 88, downloading: false, finished: false };

  it("prefers a running activity, then errors, disk space, downloads and waits", () => {
    const activity: PackageActivity = { phase: "extracting", percent: 45, completed: 4, active: 2, total: 10 };
    const extractFailure: ItemStatusInfo = { phase: "extract_error", reason: "wrong_password", name: "a.rar", detail: "falsches Passwort" };
    expect(formatPackageStatus({ ...base, activity, extractFailure }, "de").label).toBe("Entpacken - 45% (4/10)");
    expect(formatPackageStatus({ ...base, activity, extractFailure }, "de").tooltip).toContain("falsches Passwort · a.rar");
    expect(formatPackageStatus({ ...base, extractFailure }, "de").label).toBe("Passwort falsch");
    expect(formatPackageStatus({ ...base, diskSpaceWait: { phase: "extract_disk" }, downloading: true }, "de").label).toBe("Warte auf Speicher");
    expect(formatPackageStatus({ ...base, downloading: true, waitingParts: true }, "de").label).toBe("Download läuft");
    expect(formatPackageStatus({ ...base, downloading: true, diskBusy: true }, "de").label).toBe("Festplatte belegt");
    expect(formatPackageStatus({ ...base, extractQueued: true, waitingParts: true }, "de").label).toBe("Entpacken wartet");
    expect(formatPackageStatus({ ...base, waitingParts: true }, "de").label).toBe("Warte auf Parts");
  });

  it("shows counters for finished and failed packages", () => {
    expect(formatPackageStatus({ ...base, done: 18, finished: true }, "de").label).toBe("Fertig (18/18)");
    expect(formatPackageStatus({ ...base, done: 18, finished: true }, "en").label).toBe("Done (18/18)");
    expect(formatPackageStatus({ ...base, failed: 2, finished: true }, "de").label).toBe("16/18 · 2 Fehler");
    expect(formatPackageStatus({ ...base, failed: 1, finished: true }, "en").label).toBe("16/18 · 1 error");
    expect(formatPackageStatus({ ...base, extractProgress: { percent: 59, completed: 5, active: 1, total: 10 } }, "de").tooltip).toBe("Dateien: 16/18\nDownload: 88% · Entpacken: 59% (5/10 Archive)");
  });

  it("names offline links next to the errors and never calls such a package finished", () => {
    expect(formatPackageStatus({ ...base, offline: 2, finished: true }, "de")).toMatchObject({ label: "16/18 · 2 offline", tone: "error" });
    expect(formatPackageStatus({ ...base, failed: 1, offline: 1, cancelled: 1, done: 15, finished: true }, "en").label).toBe("15/18 · 1 error · 1 offline · 1 cancelled");
    expect(formatPackageStatus({ ...base, offline: 0, done: 18, finished: true }, "de").label).toBe("Fertig (18/18)");
  });

  it("shows stopped downloads separately with paused tone instead of cancelled", () => {
    expect(formatPackageStatus({ ...base, done: 2, total: 10, stopped: 3 }, "de")).toMatchObject({ label: "2/10 · 3 gestoppt", tone: "paused" });
    expect(formatPackageStatus({ ...base, done: 2, total: 10, stopped: 3 }, "en")).toMatchObject({ label: "2/10 · 3 stopped", tone: "paused" });
    expect(formatPackageStatus({ ...base, done: 15, total: 18, failed: 1, stopped: 2 }, "de")).toMatchObject({ label: "15/18 · 1 Fehler · 2 gestoppt", tone: "error" });
    expect(formatPackageStatus({ ...base, done: 18, total: 18, stopped: 1, finished: true }, "de")).toMatchObject({ label: "18/18 · 1 gestoppt", tone: "paused" });
    expect(shortPackageStatusLabel({ ...base, done: 2, total: 10, stopped: 3 }, "de")).toBe("3 gestoppt");
    expect(shortPackageStatusLabel({ ...base, done: 2, total: 10, stopped: 3 }, "en")).toBe("3 stopped");
    expect(shortPackageStatusLabel({ ...base, done: 15, total: 18, failed: 1, stopped: 2 }, "de")).toBe("15/18 · 1 Fehler · 2 gestoppt");
  });

  it("breaks the progress down into download and extraction", () => {
    expect(formatPackageProgress({ downloadPercent: 100, extractProgress: { percent: 59, completed: 5, active: 1, total: 10 } }, "de")).toBe("Download: 100% · Entpacken: 59% (5/10 Archive)");
    expect(formatPackageProgress({ downloadPercent: 100, extractProgress: { percent: 59, completed: 0, active: 1, total: 1 } }, "de")).toBe("Download: 100% · Entpacken: 59% (0/1 Archiv)");
    expect(formatPackageProgress({ downloadPercent: 42.9, extractProgress: { percent: 0, completed: 0, active: 0, total: 10 } }, "en")).toBe("Download: 42% · Extracting: 0% (0/10 archives)");
    expect(formatPackageProgress({ downloadPercent: 12, extractProgress: { percent: 0, completed: 0, active: 0, total: 0 } }, "en")).toBe("Download: 12%");
  });
});

describe("steady texts for titles and accessible names", () => {
  const steadyItem = (info: ItemStatusInfo, language: "de" | "en" = "de", lastError = "") => (
    formatSteadyItemStatus({ status: "completed", fullStatus: itemStatusText(info), statusInfo: info, retries: 0, lastError }, language)
  );

  it("leaves out everything that ticks while an archive is extracted", () => {
    expect(steadyItem({ phase: "extracting", percent: 42, current: 8, total: 19, nestedPercent: 64, name: "a.rar", since: 5 }, "de", "alter Fehler 3/7")).toEqual({ label: "Entpacken läuft", tooltip: "Entpacken läuft\na.rar\nalter Fehler 3/7", tone: "active" });
    expect(steadyItem({ phase: "extracting", percent: 43 }, "en")).toMatchObject({ label: "Extracting", tooltip: "Extracting" });
    expect(steadyItem({ phase: "extract_password", attempt: 3, maxAttempts: 9, name: "a.rar" })).toEqual(steadyItem({ phase: "extract_password", attempt: 4, maxAttempts: 9, name: "a.rar" }));
  });

  it("equals the full text for every phase without counters", () => {
    for (const info of [{ phase: "extract_queued" }, { phase: "extract_repair", name: "a.rar" }, { phase: "extracted", durationMs: 42_700 }, { phase: "retry", http: 503, seconds: 15 }] as ItemStatusInfo[]) {
      const source = { status: "completed", fullStatus: itemStatusText(info), statusInfo: info };
      expect(formatSteadyItemStatus(source, "de")).toEqual(formatItemStatus(source, "de"));
    }
  });

  it("keeps the package title free of percentages and archive counters", () => {
    const base = { done: 16, total: 18, failed: 0, cancelled: 0, downloadPercent: 88, downloading: true, finished: false };
    const at = (percent: number, completed: number) => formatSteadyPackageStatus({
      ...base,
      activity: { phase: "extracting", percent, completed, active: 2, total: 10, names: ["a.rar", "b.rar"] },
      extractProgress: { percent, completed, active: 2, total: 10 }
    }, "de");
    expect(at(45, 4)).toEqual({ label: "Entpacken läuft", tooltip: "Dateien: 16/18\nEntpacken läuft\nAktiv: a.rar, b.rar", tone: "active" });
    expect(at(46, 5)).toEqual(at(45, 4));
    expect(formatSteadyPackageStatus(base, "en")).toEqual({ label: "Downloading", tooltip: "Files: 16/18", tone: "active" });
  });
});

describe("short labels for a narrow status column", () => {
  it.each<[ItemStatusInfo, string, string]>([
    [{ phase: "extracting", percent: 59, current: 5, total: 10 }, "59% (5/10)", "59% (5/10)"],
    [{ phase: "extracting", percent: 59 }, "59%", "59%"],
    [{ phase: "extracting" }, "Entp. läuft", "Extracting"],
    [{ phase: "extract_parts", current: 1, total: 2 }, "Parts 1/2", "Parts 1/2"],
    [{ phase: "extract_parts" }, "Warte auf Parts", "Waiting parts"],
    [{ phase: "extract_password", attempt: 2, maxAttempts: 10 }, "PW 2/10", "PW 2/10"],
    [{ phase: "extract_queued" }, "Entp. wartet", "Extract queued"],
    [{ phase: "extract_preparing" }, "Entp. startet", "Preparing"],
    [{ phase: "extract_retry" }, "Entp. (Retry)", "Retrying extract"],
    [{ phase: "extract_paused" }, "Entp. pausiert", "Extract paused"],
    [{ phase: "extracted", durationMs: 42_700 }, "Entpackt", "Extracted"],
    [{ phase: "retry", http: 503, attempt: 2, maxAttempts: 5, seconds: 15 }, "HTTP 503", "HTTP 503"],
    [{ phase: "retry", attempt: 2, maxAttempts: 5, seconds: 15 }, "Retry 2/5", "Retry 2/5"],
    [{ phase: "cooldown", seconds: 90 }, "Cooldown", "Cooldown"],
    [{ phase: "waiting_disk_space" }, "Kein Speicher", "No disk space"],
    [{ phase: "extract_disk" }, "Kein Speicher", "No disk space"],
    [{ phase: "waiting_disk_io" }, "Disk belegt", "Disk busy"],
    [{ phase: "waiting_data" }, "Keine Daten", "No data"],
    [{ phase: "verify_retry" }, "Prüffehler", "Check failed"],
    [{ phase: "package_stopped" }, "Paket gestoppt", "Stopped"],
    [{ phase: "account_switch" }, "Konto-Wechsel", "New account"],
    [{ phase: "redownload" }, "Neu-Download", "Redownload"],
    [{ phase: "extract_switch" }, "Entp. Wechsel", "Switching"],
    [{ phase: "extract_check" }, "Archiv prüfen", "Checking"],
    [{ phase: "extract_error_deleted", reason: "wrong_password" }, "Gelöscht", "Deleted"],
    [{ phase: "extract_repair" }, "Reparieren", "Repairing"],
    [{ phase: "extract_part_missing" }, "Teil fehlt", "Part missing"],
    [{ phase: "resolving" }, "Umwandeln", "Resolving"]
  ])("shortens %j", (info, german, english) => {
    expect(shortItemStatusLabel(info, "de")).toBe(german);
    expect(shortItemStatusLabel(info, "en")).toBe(english);
  });

  it("shortens the package activity, waits and the finished counter", () => {
    const base = { done: 16, total: 18, failed: 0, cancelled: 0, downloadPercent: 88, downloading: false, finished: false };
    const activity = (value: PackageActivity): string => shortPackageStatusLabel({ ...base, activity: value }, "de");
    expect(activity({ phase: "extracting", percent: 59, completed: 5, active: 1, total: 10 })).toBe("59% (5/10)");
    expect(activity({ phase: "password", current: 2, currentTotal: 10 })).toBe("PW 2/10");
    expect(activity({ phase: "queued" })).toBe("Entp. wartet");
    expect(activity({ phase: "repair" })).toBe("Reparieren");
    expect(activity({ phase: "switch" })).toBe("Entp. Wechsel");
    expect(shortPackageStatusLabel({ ...base, diskSpaceWait: { phase: "extract_disk" } }, "de")).toBe("Kein Speicher");
    expect(shortPackageStatusLabel({ ...base, waitingParts: true }, "de")).toBe("Warte auf Parts");
    expect(shortPackageStatusLabel({ ...base, extractFailure: { phase: "extract_part_missing" } }, "de")).toBe("Teil fehlt");
    expect(shortPackageStatusLabel({ ...base, extractFailure: { phase: "extract_error", reason: "wrong_password" } }, "de")).toBe(shortItemStatusLabel({ phase: "extract_error", reason: "wrong_password" }, "de"));
    expect(shortPackageStatusLabel({ ...base, done: 18, finished: true }, "de")).toBe("Fertig");
    expect(shortPackageStatusLabel({ ...base, done: 18, finished: true }, "en")).toBe("Done");
    expect(shortPackageStatusLabel({ ...base, failed: 2, finished: true }, "de")).toBe("16/18 · 2 Fehler");
  });
});

describe("package labels that only name an archive", () => {
  it("read as a queued extraction with that archive in the tooltip", () => {
    for (const label of ["release.part1.rar", "C:\\Downloads\\release.part1.rar", "archiv.7z.001"]) {
      const activity = parsePackageActivity(label)!;
      expect(activity).toMatchObject({ phase: "queued" });
      expect(formatPackageActivity(activity, "de")).toMatchObject({ label: "Entpacken wartet", tone: "waiting" });
      expect(formatPackageActivity(activity, "de").tooltip).toContain(label.split("\\").at(-1));
    }
  });
});
