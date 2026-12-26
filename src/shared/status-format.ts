import type {
  ItemStatusInfo,
  ItemStatusPhase,
  ItemStatusReason,
  PackageActivity,
  PackageActivityPhase,
  PackageExtractProgress
} from "./status-model";
import type { AppLanguage } from "./types";

export type StatusTone = "neutral" | "active" | "waiting" | "paused" | "success" | "error";

export interface FormattedStatus {
  label: string;
  tooltip: string;
  tone: StatusTone;
}

export interface ItemStatusSource {
  status?: string;
  fullStatus?: string;
  statusInfo?: ItemStatusInfo;
  retries?: number;
  lastError?: string;
}

export interface PackageActivitySource {
  postProcessLabel?: string;
  postProcess?: PackageActivity;
}

const SEPARATOR = " · ";
const CLOCK_MIN_SECONDS = 600;
const PARSE_CACHE_LIMIT = 4000;
const RETRYABLE_ERROR_TEXT = "Entpacken - Error (neuer Versuch möglich)";
const RETRYABLE_ERROR_PATTERN = /^(?:entpacken\s*-\s*error\b|extraction error\b|entpack-fehler \(neuer versuch möglich\))/;
const PROVEN_EXTRACTED_PATTERN = /^entpackt(?: - (?:done|fertig))?(?: \((?:<\s*1|\d+(?:[.,]\d+)?)\s*(?:s|min)\))?$/;
const EXTRACT_ERROR_PARTS = /^[^[:]*(?:\[(.+?)\](?=\s*(?::|$)))?\s*:?\s*([\s\S]*)$/;
const WAIT_LABEL_PREFIX = /^(?:Retry|HTTP \d{3}|Pause|Cooldown|Fair Use|Slots belegt|Quota voll|Hoster gestört|Konto-Wechsel)(?: \([^)]*\))? - /i;

const TONES: Record<ItemStatusPhase, StatusTone> = {
  queued: "neutral",
  resolving: "active",
  starting: "active",
  starting_proxy: "active",
  downloading: "active",
  waiting_data: "waiting",
  waiting_disk_io: "waiting",
  waiting_disk_space: "waiting",
  finishing: "active",
  verifying: "active",
  verify_retry: "waiting",
  finished: "success",
  paused: "paused",
  stopped: "paused",
  package_stopped: "paused",
  removed: "neutral",
  skipped: "neutral",
  offline: "error",
  reconnect: "waiting",
  redownload: "waiting",
  retry: "waiting",
  pause: "waiting",
  cooldown: "waiting",
  fair_use: "waiting",
  slots_full: "waiting",
  quota_full: "waiting",
  host_down: "waiting",
  start_delay: "waiting",
  account_switch: "waiting",
  error: "error",
  extract_parts: "waiting",
  extract_queued: "waiting",
  extract_preparing: "active",
  extract_password: "active",
  extract_password_ok: "active",
  extracting: "active",
  extract_switch: "active",
  extract_check: "active",
  extract_repair_wait: "waiting",
  extract_repair: "active",
  extract_retry: "active",
  extract_publish: "active",
  extract_finalize: "active",
  extract_disk: "waiting",
  extract_paused: "paused",
  extract_part_missing: "error",
  extracted: "success",
  extract_error: "error",
  extract_error_deleted: "error",
  text: "neutral"
};

const REASON_TEXT: Record<ItemStatusReason, [string, string]> = {
  connection: ["Verbindungsfehler", "Connection error"],
  range_conflict: ["Server lehnt die Fortsetzung ab (HTTP 416), Download startet neu", "Server rejects resuming (HTTP 416), download restarts"],
  server: ["Fehler des Downloadservers", "Download server error"],
  direct_link: ["Fehler am Direktlink", "Direct link error"],
  resolve_stalled: ["Link-Umwandlung hing", "Link resolving stalled"],
  resolve_failed: ["Link-Umwandlung fehlgeschlagen", "Link resolving failed"],
  low_throughput: ["Zu wenig Datenfluss", "Too little data flow"],
  no_data: ["Keine Daten empfangen", "No data received"],
  file_changed: ["Datei auf dem Downloadserver geändert, neuer Link wird geholt", "File changed on the download server, fetching a new link"],
  resume_failed: ["Fortsetzen fehlgeschlagen, kompletter Neuversuch", "Resume failed, starting over"],
  resume_link: ["Link zum Fortsetzen wird erneuert", "Renewing the resume link"],
  network: ["Netzwerkfehler", "Network error"],
  many_failures: ["Viele Fehler nacheinander", "Many failures in a row"],
  host_unavailable: ["Hoster nicht verfügbar", "Hoster unavailable"],
  slow_link: ["Link zu langsam", "Link too slow"],
  generic: ["Fehler erkannt", "Error detected"],
  crc32: ["CRC32-Prüfsumme weicht ab", "CRC32 checksum differs"],
  md5: ["MD5-Prüfsumme weicht ab", "MD5 checksum differs"],
  sha256: ["SHA256-Prüfsumme weicht ab", "SHA256 checksum differs"],
  empty_file: ["0-Byte-Datei", "Empty file"],
  partial_file: ["Unvollständige Vorab-Datei", "Incomplete preallocated file"],
  damaged_archive: ["Archiv beschädigt/unvollständig", "Archive damaged/incomplete"],
  invalid_target: ["Ungültiger Zielpfad", "Invalid target path"],
  offline_part: ["Archivteil ist offline", "Archive part is offline"],
  offline_package: ["Paket enthält Offline-Link", "Package contains an offline link"],
  offline_related: ["Zusammengehöriger Link ist offline", "A related link is offline"],
  daily_reset: ["Bis zum Tagesreset gesperrt", "Blocked until the daily reset"],
  daily_limit: ["Tageslimit erreicht", "Daily limit reached"],
  file_too_small: ["Datei zu klein", "File too small"],
  file_in_use: ["Datei wird gerade verwendet", "File is in use"],
  metadata: ["Metadaten-Datei (kein Archiv)", "Metadata file (no archive)"],
  source_missing: ["Quellordner fehlt", "Source folder missing"],
  no_archives: ["Keine Archive im Paket", "No archives in the package"],
  crc_error: ["CRC-Fehler", "CRC error"],
  wrong_password: ["Passwort falsch", "Wrong password"],
  missing_parts: ["Teil fehlt", "Part missing"],
  unsupported_format: ["Archiv ungültig", "Invalid archive"],
  timeout: ["Timeout", "Timeout"],
  no_extractor: ["Entpacker fehlt", "Extractor missing"],
  assumed: ["Bereits entpackt vorgefunden", "Found already extracted"],
  open_archive: ["Archiv wird geöffnet", "Opening the archive"],
  audio_tracks: ["Tonspuren werden geprüft", "Checking the audio tracks"],
  verify_output: ["Entpackte Datei wird geprüft", "Checking the extracted file"],
  publish_wait: ["Wartet auf andere Dateivorgänge des Pakets", "Waiting for other file operations of the package"],
  delete_sources: ["Archivdateien werden gelöscht", "Deleting the archive files"],
  scan_nested: ["Suche nach weiteren Archiven", "Looking for further archives"],
  nested_archive: ["Enthaltenes Archiv konnte nicht entpackt werden", "An archive inside could not be extracted"],
  unknown: ["", ""]
};

function pick(language: AppLanguage, german: string, english: string): string {
  return language === "en" ? english : german;
}

function reasonText(reason: ItemStatusReason | undefined, language: AppLanguage): string {
  if (!reason) return "";
  return REASON_TEXT[reason][language === "en" ? 1 : 0];
}

function whole(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function percentText(value: number | undefined): string {
  const percent = whole(value);
  return percent === undefined ? "" : `${Math.min(100, percent)}%`;
}

function fraction(current: number | undefined, total: number | undefined): string {
  const max = whole(total);
  const value = whole(current);
  if (max === undefined || value === undefined || max <= 0) return "";
  return `${Math.min(max, value)}/${max}`;
}

function parenthesized(value: string): string {
  return value ? ` (${value})` : "";
}

export function formatStatusClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatStatusBytes(bytes: number | undefined, language: AppLanguage): string {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  const text = size.toFixed(digits);
  return `${language === "en" ? text : text.replace(".", ",")} ${units[unit]}`;
}

function formatDuration(durationMs: number | undefined, language: AppLanguage, exact: boolean): string {
  const value = Number(durationMs);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1000) return "< 1 s";
  const seconds = value / 1000;
  if (seconds >= CLOCK_MIN_SECONDS) return `${Math.round(seconds / 60)} min`;
  if (exact && seconds < 100) {
    const text = seconds.toFixed(1);
    return `${language === "en" ? text : text.replace(".", ",")} s`;
  }
  return `${Math.round(seconds)} s`;
}

function waitText(info: ItemStatusInfo, language: AppLanguage): string {
  const seconds = Number(info.seconds);
  if (info.until && (!Number.isFinite(seconds) || seconds >= CLOCK_MIN_SECONDS)) {
    return `${pick(language, "bis", "until")} ${formatStatusClock(info.until)}`;
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return seconds >= CLOCK_MIN_SECONDS ? `${Math.round(seconds / 60)} min` : `${Math.ceil(seconds)} s`;
}

function attemptText(info: ItemStatusInfo): string {
  const attempt = whole(info.attempt);
  if (!attempt) return "";
  const maximum = whole(info.maxAttempts);
  return maximum ? `${attempt}/${maximum}` : String(attempt);
}

function waitSentence(info: ItemStatusInfo, language: AppLanguage): string {
  const seconds = Number(info.seconds);
  if (info.until && (!Number.isFinite(seconds) || seconds >= CLOCK_MIN_SECONDS)) {
    return pick(language, `neuer Versuch um ${formatStatusClock(info.until)}`, `next try at ${formatStatusClock(info.until)}`);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return pick(language, `neuer Versuch in ${Math.ceil(seconds)} s`, `next try in ${Math.ceil(seconds)} s`);
}

function attemptSentence(info: ItemStatusInfo, language: AppLanguage): string {
  const attempt = whole(info.attempt);
  if (!attempt) return "";
  const maximum = whole(info.maxAttempts);
  if (!maximum) return pick(language, `Versuch ${attempt}`, `attempt ${attempt}`);
  return pick(language, `Versuch ${attempt} von ${maximum}`, `attempt ${attempt} of ${maximum}`);
}

function joinSentence(...parts: string[]): string {
  return parts.filter(Boolean).join(", ");
}

function providerPrefix(info: ItemStatusInfo, text: string): string {
  const owner = [info.provider, info.host].filter(Boolean).join(" ");
  if (!owner || text.toLowerCase().startsWith(String(info.provider || info.host).toLowerCase())) return text;
  return text ? `${owner}: ${text}` : owner;
}

function skippedDetail(info: ItemStatusInfo, language: AppLanguage): string {
  return reasonText(info.reason, language);
}

function diskSpaceSentence(info: { neededBytes?: number; freeBytes?: number; detail?: string }, language: AppLanguage): string {
  const needed = info.neededBytes ? pick(language, `benötigt: ${formatStatusBytes(info.neededBytes, language)}`, `needed: ${formatStatusBytes(info.neededBytes, language)}`) : "";
  const free = info.freeBytes !== undefined ? pick(language, `frei: ${formatStatusBytes(info.freeBytes, language)}`, `free: ${formatStatusBytes(info.freeBytes, language)}`) : "";
  const numbers = [needed, free].filter(Boolean).join(", ");
  return `${pick(language, "Nicht genug freier Speicherplatz", "Not enough free disk space")}${parenthesized(numbers)}${pick(language, " - wird automatisch fortgesetzt", " - continues automatically")}`;
}

function itemLabel(info: ItemStatusInfo, language: AppLanguage): string {
  const t = (german: string, english: string): string => pick(language, german, english);
  const wait = waitText(info, language);
  switch (info.phase) {
    case "queued": return "";
    case "resolving": return t("Umwandeln", "Resolving");
    case "starting": return t("Startet", "Starting");
    case "starting_proxy": return t("Startet (Proxy)", "Starting (proxy)");
    case "downloading": return t("Download läuft", "Downloading");
    case "waiting_data": return t("Warte auf Daten", "Waiting for data");
    case "waiting_disk_io": return t("Festplatte belegt", "Disk busy");
    case "waiting_disk_space":
    case "extract_disk": return t("Warte auf Speicher", "Waiting for disk");
    case "finishing": return t("Schließt ab", "Finishing");
    case "verifying": return t("Prüft Datei", "Verifying");
    case "verify_retry": return t("Prüffehler (Retry)", "Check failed (retry)");
    case "finished": return t("Fertig", "Done");
    case "paused": return t("Pausiert", "Paused");
    case "stopped": return t("Gestoppt", "Stopped");
    case "package_stopped": return t("Paket gestoppt", "Package stopped");
    case "removed": return t("Entfernt", "Removed");
    case "skipped": return t("Übersprungen", "Skipped");
    case "offline": return "Offline";
    case "reconnect": return wait ? `Reconnect (${wait})` : t("Reconnect wartet", "Reconnect queued");
    case "redownload": return t("Neu-Download wartet", "Redownload queued");
    case "retry": {
      const http = whole(info.http);
      if (http) return `HTTP ${http}${parenthesized(wait || attemptText(info))}`;
      return `Retry${parenthesized([attemptText(info), wait].filter(Boolean).join(SEPARATOR))}`;
    }
    case "pause": return `${t("Pause", "Paused")}${parenthesized(wait)}`;
    case "cooldown": return `Cooldown${parenthesized(wait)}`;
    case "fair_use": return `${t("Fair Use", "Fair use")}${parenthesized(wait)}`;
    case "slots_full": return t("Slots belegt", "Slots full");
    case "quota_full": return t("Quota voll", "Quota full");
    case "host_down": return t("Hoster gestört", "Hoster down");
    case "start_delay": return wait ? t(`Start in ${wait}`, `Starts in ${wait}`) : t("Startet", "Starting");
    case "account_switch": return t("Konto-Wechsel", "Switching account");
    case "error": {
      const http = whole(info.http);
      if (http) return `HTTP ${http}`;
      if (info.reason === "file_too_small") return reasonText(info.reason, language);
      return t("Download-Fehler", "Download error");
    }
    case "extract_parts": return `${t("Warte auf Parts", "Waiting parts")}${parenthesized(fraction(info.current, info.total))}`;
    case "extract_queued": return t("Entpacken wartet", "Extract queued");
    case "extract_preparing": return t("Entpacken startet", "Preparing extract");
    case "extract_password": return `${t("Passwort", "Password")}${parenthesized(fraction(info.attempt, info.maxAttempts))}`;
    case "extract_password_ok": return t("Passwort OK", "Password OK");
    case "extracting": {
      const percent = percentText(info.percent);
      if (!percent) return `${t("Entpacken läuft", "Extracting")}${parenthesized(fraction(info.current, info.total))}`;
      return `${t("Entpacken", "Extracting")} - ${percent}${parenthesized(fraction(info.current, info.total))}`;
    }
    case "extract_switch": return t("Entpacker wechseln", "Switch extractor");
    case "extract_check": return t("Archiv prüfen", "Checking archive");
    case "extract_repair_wait": return t("Reparatur wartet", "Repair queued");
    case "extract_repair": return t("Archiv reparieren", "Repairing archive");
    case "extract_retry": return t("Entpacken (Retry)", "Retrying extract");
    case "extract_publish": return t("Verschieben", "Moving");
    case "extract_finalize": return t("Finalisieren", "Finalizing");
    case "extract_paused": return t("Entpacken pausiert", "Extract paused");
    case "extract_part_missing": return t("Archivteil fehlt", "Archive part missing");
    case "extracted": {
      if (info.reason === "metadata" || info.reason === "no_archives") return t("Fertig", "Done");
      if (info.reason === "source_missing") return t("Quelle fehlt", "Source missing");
      return `${t("Entpackt", "Extracted")}${parenthesized(formatDuration(info.durationMs, language, false))}`;
    }
    case "extract_error": {
      switch (info.reason) {
        case "wrong_password":
        case "crc_error":
        case "missing_parts":
        case "timeout":
        case "unsupported_format":
        case "no_extractor": return reasonText(info.reason, language);
        default: return t("Entpack-Fehler", "Extract error");
      }
    }
    case "extract_error_deleted": return t("Fehler (gelöscht)", "Error (deleted)");
    case "text": return info.detail || "";
  }
}

function itemSentence(info: ItemStatusInfo, language: AppLanguage): string {
  const t = (german: string, english: string): string => pick(language, german, english);
  const reason = reasonText(info.reason, language);
  const detail = info.detail || "";
  switch (info.phase) {
    case "queued": return "";
    case "resolving": return t("Download-Link wird beim Provider umgewandelt", "The provider is resolving the download link");
    case "starting": return t("Download wird gestartet", "Starting the download");
    case "starting_proxy": return `${t("Proxy-Download wird gestartet", "Starting the proxy download")}${info.connections ? parenthesized(t(`Gesamtlimit: ${info.connections} Verbindungen`, `total limit: ${info.connections} connections`)) : ""}`;
    case "downloading": return info.connections
      ? `${t("Proxy-Download läuft", "Proxy download running")}${parenthesized(t(`Gesamtlimit: ${info.connections} Verbindungen`, `total limit: ${info.connections} connections`))}`
      : t("Download läuft", "Downloading");
    case "waiting_data": return t("Warte auf Daten vom Downloadserver", "Waiting for data from the download server");
    case "waiting_disk_io": return reason || t("Festplatte ist ausgelastet - Daten werden geschrieben, sobald sie wieder Luft hat", "The disk is busy - data is written as soon as it catches up");
    case "waiting_disk_space":
    case "extract_disk": return diskSpaceSentence(info, language);
    case "finishing": return t("Download-Datei wird auf dem Datenträger abgeschlossen", "Finishing the downloaded file on disk");
    case "verifying": return t("Integritätsprüfung läuft", "Checking the file integrity");
    case "verify_retry": return `${reason || t("Prüfsumme weicht ab", "Checksum differs")}${t(" - automatischer Neuversuch", " - automatic retry")}`;
    case "finished": return `${t("Download abgeschlossen", "Download finished")}${parenthesized(formatStatusBytes(info.bytes, language))}`;
    case "paused": return t("Download pausiert", "Download paused");
    case "stopped": return t("Download gestoppt", "Download stopped");
    case "package_stopped": return t("Das Paket ist gestoppt", "The package is stopped");
    case "removed": return t("Aus der Liste entfernt", "Removed from the list");
    case "skipped": return `${t("Übersprungen", "Skipped")}${reason ? ` - ${skippedDetail(info, language)}` : ""}`;
    case "offline": return t("Die Datei ist beim Hoster offline", "The file is offline at the hoster");
    case "reconnect": return info.seconds
      ? t(`Wartet ${Math.ceil(info.seconds)} s auf automatische Wiederverbindung`, `Waiting ${Math.ceil(info.seconds)} s for the automatic reconnect`)
      : t("Wartet auf automatische Wiederverbindung", "Waiting for the automatic reconnect");
    case "redownload": return `${t("Automatischer Neu-Download", "Automatic redownload")}${reason ? `: ${reason}` : ""}`;
    case "retry": {
      const http = whole(info.http);
      const cause = http && (!info.reason || info.reason === "server") ? t(`Downloadserver meldet HTTP ${http}`, `Download server returned HTTP ${http}`) : detail || reason || t("Fehler erkannt", "Error detected");
      return providerPrefix(info, joinSentence(cause, attemptSentence(info, language), waitSentence(info, language)));
    }
    case "pause": return providerPrefix(info, joinSentence(detail || reason || t("Pausiert", "Paused"), waitSentence(info, language)));
    case "cooldown": return providerPrefix(info, joinSentence(detail || reason || t("Provider pausiert nach Fehlern", "Provider paused after errors"), attemptSentence(info, language), waitSentence(info, language)));
    case "fair_use": return providerPrefix(info, joinSentence(detail || t("Datei derzeit nicht freigegeben (Fair Use)", "File currently not released (fair use)"), waitSentence(info, language)));
    case "slots_full": return providerPrefix(info, joinSentence(`${t("Alle Slots belegt", "All slots in use")}${parenthesized(fraction(info.current, info.total))}`, waitSentence(info, language)));
    case "quota_full": return providerPrefix(info, joinSentence(t("Quota aufgebraucht", "Quota used up"), waitSentence(info, language)));
    case "host_down": return providerPrefix(info, joinSentence(detail || reason || t("Hoster nicht verfügbar", "Hoster unavailable"), waitSentence(info, language)));
    case "start_delay": return providerPrefix(info, t(`Start gestaffelt, beginnt in ${waitText(info, language)}`, `Staggered start, begins in ${waitText(info, language)}`));
    case "account_switch": return providerPrefix(info, t("Anderes Konto wird verwendet, Download startet neu", "Using another account, download restarts"));
    case "error": return `${t("Fehler", "Error")}: ${detail || reason || t("Download fehlgeschlagen", "Download failed")}`;
    case "extract_parts": {
      const ready = whole(info.current);
      const total = whole(info.total);
      const count = ready !== undefined && total ? t(`${ready} von ${total} geladen`, `${ready} of ${total} loaded`) : "";
      return `${t("Warte auf fehlende Archivteile", "Waiting for missing archive parts")}${parenthesized(count)}`;
    }
    case "extract_queued": return t("Download fertig - wartet auf Entpacken", "Download finished - waiting for extraction");
    case "extract_preparing": return reason || t("Archive werden geprüft und vorbereitet", "Checking and preparing the archives");
    case "extract_password": {
      const attempt = whole(info.attempt);
      const total = whole(info.maxAttempts);
      return attempt && total ? t(`Passwort prüfen (${attempt} von ${total})`, `Checking password (${attempt} of ${total})`) : t("Passwort prüfen", "Checking password");
    }
    case "extract_password_ok": return t("Passwort gefunden", "Password found");
    case "extracting": {
      const percent = percentText(info.percent);
      const base = percent ? t(`Entpacken: ${percent}`, `Extracting: ${percent}`) : t("Entpacken läuft - der Entpacker meldet keinen Fortschritt", "Extracting - the extractor reports no progress");
      const nested = fraction(info.current, info.total);
      if (!nested) return base;
      const nestedPercent = percentText(info.nestedPercent);
      return `${base}${SEPARATOR}${t("Unterarchiv", "Nested archive")} ${nested}${parenthesized(nestedPercent)}`;
    }
    case "extract_switch": return t("Alternativen Entpacker prüfen", "Trying another extractor");
    case "extract_check": return t("Archivintegrität prüfen", "Checking the archive integrity");
    case "extract_repair_wait": return t("Archiv beschädigt - wartet auf Reparatur", "Archive damaged - waiting for repair");
    case "extract_repair": return t("Archiv mit Recovery-Record reparieren", "Repairing the archive with its recovery record");
    case "extract_retry": return t("Entpackversuch wiederholen", "Retrying the extraction");
    case "extract_publish": return reason || t("Entpackte Dateien ins Zielverzeichnis verschieben", "Moving extracted files to the target folder");
    case "extract_finalize": return reason || t("Entpacken wird abgeschlossen", "Finishing the extraction");
    case "extract_paused": return t("Entpacken abgebrochen - wird beim nächsten Start fortgesetzt", "Extraction interrupted - continues at the next start");
    case "extract_part_missing": return t("Ein Teil dieses Archivs ist fehlgeschlagen oder fehlt - Entpacken nicht möglich", "A part of this archive failed or is missing - extraction not possible");
    case "extracted": {
      if (reason) return reason;
      const duration = formatDuration(info.durationMs, language, true);
      return `${t("Erfolgreich entpackt", "Extracted successfully")}${duration ? t(` in ${duration}`, ` in ${duration}`) : ""}`;
    }
    case "extract_error": return `${t("Entpack-Fehler", "Extract error")}: ${detail || reason || t("Entpacken fehlgeschlagen", "Extraction failed")}`;
    case "extract_error_deleted": return `${t("Entpack-Fehler - Archivdateien wurden automatisch gelöscht", "Extract error - the archive files were deleted automatically")}${detail ? `: ${detail}` : ""}`;
    case "text": return detail;
  }
}

function withName(text: string, name: string | undefined): string {
  return name ? `${text}${SEPARATOR}${name}` : text;
}

function unprovenExtractionText(reason: ItemStatusReason, durationMs: number | undefined): string {
  if (reason !== "assumed") return reasonText(reason, "de") || "unbekannt";
  const duration = formatDuration(durationMs, "de", false);
  return duration ? `angenommen, ${duration}` : "angenommen";
}

function buildItemStatusText(info: ItemStatusInfo): string {
  switch (info.phase) {
    case "queued": return "Wartet";
    case "resolving": return "Link wird umgewandelt";
    case "skipped": return `Übersprungen${parenthesized(reasonText(info.reason, "de"))}`;
    case "redownload": return `Neu-Download wartet${parenthesized(reasonText(info.reason, "de"))}`;
    case "finished": return `Fertig${parenthesized(formatStatusBytes(info.bytes, "de"))}`;
    case "verify_retry": return `Prüffehler, Neuversuch${parenthesized(reasonText(info.reason, "de"))}`;
    case "retry":
    case "pause":
    case "cooldown":
    case "fair_use":
    case "slots_full":
    case "quota_full":
    case "host_down":
    case "account_switch": return `${itemLabel(info, "de")} - ${itemSentence(info, "de")}`;
    case "error": return itemSentence(info, "de");
    case "extract_password": return withName(`Passwort prüfen${parenthesized(fraction(info.attempt, info.maxAttempts))}`, info.name);
    case "extract_password_ok": return withName("Passwort gefunden", info.name);
    case "extracting": {
      const percent = percentText(info.percent);
      const nested = fraction(info.current, info.total);
      return withName(`Entpacken ${percent || "läuft"}${parenthesized(nested)}`, info.name);
    }
    case "extract_switch":
    case "extract_check":
    case "extract_repair_wait":
    case "extract_repair":
    case "extract_retry":
    case "extract_publish":
    case "extract_finalize": return withName(itemLabel(info, "de"), info.name);
    case "extracted": return info.reason
      ? `Entpackt${parenthesized(unprovenExtractionText(info.reason, info.durationMs))}`
      : itemLabel(info, "de");
    case "extract_error": return `${info.retryable ? RETRYABLE_ERROR_TEXT : "Entpack-Fehler"}${info.name ? ` [${info.name}]` : ""}: ${info.detail || reasonText(info.reason, "de") || "Entpacken fehlgeschlagen"}`;
    case "extract_error_deleted": return `Entpack-Fehler - gelöscht${info.name ? ` [${info.name}]` : ""}: ${info.detail || reasonText(info.reason, "de") || "Entpacken fehlgeschlagen"}`;
    default: return itemLabel(info, "de");
  }
}

const itemTextCache = new WeakMap<ItemStatusInfo, string>();

export function itemStatusText(info: ItemStatusInfo): string {
  const cached = itemTextCache.get(info);
  if (cached !== undefined) return cached;
  const text = buildItemStatusText(info);
  itemTextCache.set(info, text);
  return text;
}

const EXTRACT_REASON_PATTERNS: Array<[RegExp, ItemStatusReason]> = [
  [/^enthaltenes archiv/i, "nested_archive"],
  [/kein (?:nativer )?entpacker|jbinding runtime nicht gefunden|no extractor/i, "no_extractor"],
  [/wrong password|falsches (?:archiv-)?passwort|passwortfehler/i, "wrong_password"],
  [/teilarchiv fehlt|teil fehlt|next volume|cannot find volume|missing_file|(?:volume|part).*missing/i, "missing_parts"],
  [/checksum|crc/i, "crc_error"],
  [/timeout/i, "timeout"],
  [/unvollst(?:ä|ae)ndig|ung(?:ü|ue)ltig|unexpected end|unsupported|not a rar/i, "unsupported_format"]
];

export function extractErrorReason(text: string): ItemStatusReason | undefined {
  for (const [pattern, reason] of EXTRACT_REASON_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return undefined;
}

export function downloadErrorStatus(detail: string): ItemStatusInfo {
  const http = detail.match(/\bHTTP[\s:]+(\d{3})\b/i);
  if (http) return { phase: "error", http: Number(http[1]), detail };
  if (/\bzu klein\b/i.test(detail)) return { phase: "error", reason: "file_too_small", detail };
  return { phase: "error", detail };
}

function numbersFrom(text: string): [number, number] | undefined {
  const match = text.match(/\((\d+)\/(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

function secondsFrom(text: string): number | undefined {
  const match = text.match(/(\d+)\s*s\b/);
  return match ? Number(match[1]) : undefined;
}

function counted(info: ItemStatusInfo, text: string): ItemStatusInfo {
  const attempt = text.match(/(?:retry|versuch|neu-download|starte neu)\s+(\d+)(?:\/(\d+)|\s+von\s+(\d+))?/i);
  const seconds = secondsFrom(text);
  if (attempt) {
    info.attempt = Number(attempt[1]);
    const maximum = Number(attempt[2] || attempt[3]);
    if (maximum) info.maxAttempts = maximum;
  }
  if (seconds !== undefined) info.seconds = seconds;
  const clock = text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (clock && seconds === undefined) {
    const until = new Date();
    until.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    if (until.getTime() < Date.now()) until.setDate(until.getDate() + 1);
    info.until = until.getTime();
  }
  return info;
}

function parseExtractStatus(head: string, name: string | undefined, raw: string): ItemStatusInfo | undefined {
  const named = (info: ItemStatusInfo): ItemStatusInfo => name ? { ...info, name } : info;
  const lower = head.toLowerCase();
  if (/^entpackt\b/.test(lower)) {
    if (/metadaten/.test(lower)) return { phase: "extracted", reason: "metadata" };
    if (/quell(?:e|ordner) fehlt/.test(lower)) return { phase: "extracted", reason: "source_missing" };
    if (/keine archive/.test(lower)) return { phase: "extracted", reason: "no_archives" };
    const assumed = /^entpackt \(angenommen\b/.test(lower);
    if (!assumed && !PROVEN_EXTRACTED_PATTERN.test(raw.toLowerCase())) return { phase: "extracted", reason: "unknown" };
    const extracted: ItemStatusInfo = assumed ? { phase: "extracted", reason: "assumed" } : { phase: "extracted" };
    const duration = lower.match(/(?:<\s*1|(\d+(?:[.,]\d+)?))\s*(s|min)\)/);
    if (!duration) return extracted;
    const amount = duration[1] ? Number(duration[1].replace(",", ".")) : 0.5;
    return { ...extracted, durationMs: Math.round(amount * (duration[2] === "min" ? 60_000 : 1000)) };
  }
  if (/^quelle fehlt\b/.test(lower)) return { phase: "extracted", reason: "source_missing" };
  if (/^(?:entpack-fehler|entpacken\s*-\s*error|extraction error)\b/.test(lower)) {
    const deleted = /^entpack-fehler - gelöscht/.test(lower);
    const match = raw.match(EXTRACT_ERROR_PARTS);
    const detail = (match?.[2] || "").trim();
    const reason = detail ? extractErrorReason(detail) : undefined;
    return {
      phase: deleted ? "extract_error_deleted" : "extract_error",
      ...(match?.[1] ? { name: match[1] } : {}),
      ...(detail ? { detail } : {}),
      ...(reason ? { reason } : {}),
      ...(RETRYABLE_ERROR_PATTERN.test(lower) ? { retryable: true } : {})
    };
  }
  if (/^fehler \(gelöscht\)/.test(lower)) return { phase: "extract_error_deleted" };
  if (/^(?:entpacken - warten auf parts|warte auf parts)/.test(lower)) {
    const counts = numbersFrom(head);
    return counts ? { phase: "extract_parts", current: counts[0], total: counts[1] } : { phase: "extract_parts" };
  }
  if (/^(?:entpacken - ausstehend|entpacken wartet|entpacken \(warteschlange\))/.test(lower)) return { phase: "extract_queued" };
  if (/^entpacken (?:abgebrochen|pausiert)/.test(lower)) return { phase: "extract_paused" };
  if (/^(?:entpacken startet|entpacken vorbereiten|archive stabilisieren)/.test(lower)) return { phase: "extract_preparing" };
  if (/^archivteil fehlt/.test(lower)) return { phase: "extract_part_missing" };
  if (/^passwort (?:gefunden|ok)/.test(lower)) return named({ phase: "extract_password_ok" });
  if (/^passwort\b/.test(lower)) {
    const counts = numbersFrom(head);
    return named(counts ? { phase: "extract_password", attempt: counts[0], maxAttempts: counts[1] } : { phase: "extract_password" });
  }
  if (/^(?:entpacken \(retry\)|entpackversuch)/.test(lower)) return named({ phase: "extract_retry" });
  if (/^entpacken\b/.test(lower)) {
    const percent = lower.match(/(\d{1,3})\s*%/);
    const counts = numbersFrom(head);
    return named({
      phase: "extracting",
      ...(percent ? { percent: Math.min(100, Number(percent[1])) } : {}),
      ...(counts ? { current: counts[0], total: counts[1] } : {})
    });
  }
  if (/^(?:alternativen entpacker|entpacker wechseln)/.test(lower)) return named({ phase: "extract_switch" });
  if (/^(?:archivintegrität|archiv prüfen)/.test(lower)) return named({ phase: "extract_check" });
  if (/^reparatur wartet/.test(lower)) return named({ phase: "extract_repair_wait" });
  if (/^archiv reparieren/.test(lower)) return named({ phase: "extract_repair" });
  if (/^(?:entpackte dateien verschieben|verschieben\b)/.test(lower)) return named({ phase: "extract_publish" });
  if (/^finalisieren\b/.test(lower)) return named({ phase: "extract_finalize" });
  return undefined;
}

function parseRetryStatus(raw: string): ItemStatusInfo | undefined {
  const http = raw.match(/\bHTTP\s+(\d{3})\b/i) || raw.match(/^Serverfehler\s+(\d{3})\b/i);
  const lower = raw.toLowerCase();
  const sentence = raw.replace(WAIT_LABEL_PREFIX, "");
  const provider = sentence.match(/^(Real-Debrid|Mega-Debrid|AllDebrid|Debrid-Link|BestDebrid|LinkSnappy)\b/i)?.[1];
  const owned = (info: ItemStatusInfo): ItemStatusInfo => provider ? { ...info, provider } : info;
  if (/^provider-cooldown/.test(lower) || /^cooldown/.test(lower)) return counted({ phase: "cooldown", park: "cooldown" }, raw);
  if (/(?:alldebrid )?start in \d+\s*s/.test(lower)) return counted(owned({ phase: "start_delay" }), raw);
  if (/slots? belegt|keine freien slots/.test(lower)) return counted(owned({ phase: "slots_full", park: "slots" }), raw);
  if (/quota (?:aufgebraucht|voll)/.test(lower)) return counted(owned({ phase: "quota_full", park: "quota" }), raw);
  if (/anderes real-debrid-konto|konto-wechsel/.test(lower)) return owned({ phase: "account_switch" });
  if (/datei derzeit nicht freigegeben/.test(lower) || (/fair use/.test(lower) && !/tageslimit/.test(lower))) {
    return counted(owned({ phase: "fair_use", park: /tagesreset um/.test(lower) ? "rd_package" : "rd_file", detail: sentence.split(", ")[0] }), raw);
  }
  if (/bis tagesreset gesperrt/.test(lower)) return counted(owned({ phase: "pause", park: "mega_reset", reason: "daily_reset" }), raw);
  if (/tageslimit|alle accounts pausiert|^real-debrid pausiert/.test(lower)) {
    const ownLimit = /tageslimit/.test(lower) && !/fair use/.test(lower);
    return counted(owned({ phase: "pause", park: "rd_pool", ...(ownLimit ? { reason: "daily_limit" as const } : {}), detail: sentence.split(", ")[0] }), raw);
  }
  if (/^viele fehler/.test(lower) || /^pause\b/.test(lower)) return counted({ phase: "pause", reason: "many_failures" }, raw.replace(/^.*?\(\d+x\)/, ""));
  if (/resume-link erneuern|direktlink erneuern|link zum fortsetzen/.test(lower)) return counted({ phase: "retry", reason: "resume_link", resumeCheck: true }, raw);
  if (/resume-fehler/.test(lower)) return counted({ phase: "retry", reason: "resume_failed" }, raw);
  if (http) return counted({ phase: "retry", http: Number(http[1]), reason: Number(http[1]) === 416 ? "range_conflict" : "server" }, raw.replace(/HTTP\s+\d{3}/gi, "").replace(/^Serverfehler\s+\d{3}/i, ""));
  if (/verbindungsfehler/.test(lower)) return counted({ phase: "retry", reason: "connection" }, raw);
  if (/netzwerkfehler/.test(lower)) return counted({ phase: "retry", reason: "network" }, raw);
  if (/link-umwandlung hing/.test(lower)) return counted({ phase: "retry", reason: "resolve_stalled" }, raw);
  if (/link-umwandlung/.test(lower)) return counted({ phase: "retry", reason: "resolve_failed" }, raw);
  if (/zu wenig datenfluss/.test(lower)) return counted({ phase: "retry", reason: "low_throughput" }, raw);
  if (/keine daten empfangen/.test(lower)) return counted({ phase: "retry", reason: "no_data" }, raw);
  if (/datei auf dem downloadserver geändert/.test(lower)) return counted({ phase: "retry", reason: "file_changed" }, raw);
  if (/hoster nicht verfügbar/.test(lower)) return counted({ phase: "retry", reason: "host_unavailable" }, raw);
  if (/link zu langsam/.test(lower)) return counted(owned({ phase: "retry", reason: "slow_link" }), raw);
  if (/cooldown/.test(lower)) return counted(owned({ phase: "cooldown", park: "cooldown" }), raw);
  if (/downloadfehler/.test(lower)) return counted({ phase: "retry", reason: "direct_link" }, raw);
  if (/neuer versuch|\bretry\b|auto-retry/.test(lower)) return counted(owned({ phase: "retry", reason: "generic", detail: sentence.split(/, | [—-] /)[0] }), raw);
  const hostState = raw.match(/^AllDebrid (\S+): (Verfügbar|Unverfügbar|Nicht getrackt|Unbekannt)$/i);
  if (hostState) return owned({ phase: "host_down", host: hostState[1], detail: hostState[2] });
  if (/^debrid-link: /.test(lower)) return downloadErrorStatus(raw);
  return undefined;
}

function parseStatusText(raw: string): ItemStatusInfo {
  if (!raw || raw === "Wartet" || raw === "Online") return { phase: "queued" };
  const separator = raw.indexOf(SEPARATOR);
  const head = separator >= 0 ? raw.slice(0, separator) : raw;
  const tail = separator >= 0 ? raw.slice(separator + SEPARATOR.length) : "";
  const name = tail ? tail.replace(/ · \d+\s*s$/, "") : undefined;
  const headWithCounter = /^[^()]*\(\d+\/\d+$/.test(head) ? `${head}${SEPARATOR}${tail.split(SEPARATOR)[0]}` : head;
  const nestedName = headWithCounter !== head ? tail.split(SEPARATOR).slice(1).join(SEPARATOR).replace(/ · \d+\s*s$|^\d+\s*s$/, "") || undefined : name;
  const lower = raw.toLowerCase();
  if (/^wartet \(auto-recovery: pre-alloc/.test(lower)) return { phase: "redownload", reason: "partial_file" };
  if (/^wartet \(auto-recovery/.test(lower)) return { phase: "redownload", reason: "damaged_archive" };
  if (/^wartet \(auto-retry: 0b/.test(lower)) return { phase: "redownload", reason: "empty_file" };
  if (/^wartet \(auto-retry: http 416/.test(lower)) return { phase: "redownload", reason: "range_conflict", http: 416 };
  if (/^wartet \(auto-retry/.test(lower)) return { phase: "redownload", reason: "generic" };
  if (/^wartet \(ung(?:ü|ue)ltiger zielpfad/.test(lower)) return { phase: "redownload", reason: "invalid_target" };
  if (/^neu-download wartet/.test(lower)) {
    const reasons: ItemStatusReason[] = ["partial_file", "damaged_archive", "empty_file", "range_conflict", "invalid_target", "generic"];
    const reason = reasons.find((entry) => raw.includes(REASON_TEXT[entry][0]));
    return reason ? { phase: "redownload", reason } : { phase: "redownload" };
  }
  if (raw === "Paket gestoppt") return { phase: "package_stopped" };
  if (raw === "Gestoppt") return { phase: "stopped" };
  if (raw === "Entfernt") return { phase: "removed" };
  if (raw === "Pausiert") return { phase: "paused" };
  if (raw === "Offline") return { phase: "offline" };
  if (/^übersprungen/.test(lower)) {
    if (/archivteil/.test(lower)) return { phase: "skipped", reason: "offline_part" };
    if (/paket enthält/.test(lower)) return { phase: "skipped", reason: "offline_package" };
    if (/zusammenhang|zusammengehörig/.test(lower)) return { phase: "skipped", reason: "offline_related" };
    return { phase: "skipped" };
  }
  if (/^(?:link wird umgewandelt|umwandeln)/.test(lower)) return { phase: "resolving" };
  if (/^(?:einzel-)?proxy-download (?:startet|wird gestartet)|^startet \(proxy\)/.test(lower)) return { phase: "starting_proxy" };
  if (/^(?:starte\.\.\.|startet$|download wird gestartet)/.test(lower)) return { phase: "starting" };
  if (/^(?:download läuft|proxy-download läuft|download running|downloading)/.test(lower)) return { phase: "downloading" };
  if (/^warte auf daten/.test(lower)) return { phase: "waiting_data" };
  if (/^(?:warte auf festplatte|festplatte belegt)/.test(lower)) return { phase: "waiting_disk_io" };
  if (/^warte auf speicher/.test(lower)) return { phase: "waiting_disk_space" };
  if (/^(?:finalisierend|schließt ab)/.test(lower)) return { phase: "finishing" };
  if (/^(?:crc-check läuft|prüft datei)/.test(lower)) return { phase: "verifying" };
  if (/mismatch, neuversuch|^prüffehler/.test(lower)) {
    const reason = lower.includes("sha256") ? "sha256" : lower.includes("md5") ? "md5" : lower.includes("crc32") ? "crc32" : undefined;
    return reason ? { phase: "verify_retry", reason } : { phase: "verify_retry" };
  }
  if (/^fertig\b/.test(lower)) return { phase: "finished" };
  if (/^(?:reconnect|wartet auf reconnect)/.test(lower)) {
    const seconds = secondsFrom(raw);
    return seconds === undefined ? { phase: "reconnect" } : { phase: "reconnect", seconds };
  }
  if (/^fehler:/.test(lower)) return downloadErrorStatus(raw.replace(/^Fehler:\s*/i, ""));
  const extract = parseExtractStatus(headWithCounter, nestedName, raw);
  if (extract) return extract;
  return parseRetryStatus(raw) || { phase: "text", detail: raw };
}

const parsedStatusCache = new Map<string, ItemStatusInfo>();

export function parseItemStatus(fullStatus: string | undefined): ItemStatusInfo {
  const raw = String(fullStatus || "").trim();
  const cached = parsedStatusCache.get(raw);
  if (cached) return cached;
  const parsed = parseStatusText(raw);
  if (parsedStatusCache.size >= PARSE_CACHE_LIMIT) parsedStatusCache.clear();
  parsedStatusCache.set(raw, parsed);
  return parsed;
}

const COMPLETED_DISK_WAIT: ItemStatusInfo = { phase: "extract_disk" };

export function resolveItemStatus(item: ItemStatusSource): ItemStatusInfo {
  const text = String(item.fullStatus || "").trim();
  if (item.statusInfo && itemStatusText(item.statusInfo) === text) return item.statusInfo;
  const parsed = parseItemStatus(text);
  if (item.status === "completed" && (parsed.phase === "waiting_disk_space" || parsed.phase === "waiting_disk_io")) return COMPLETED_DISK_WAIT;
  return parsed;
}

function elapsedLine(since: number | undefined, language: AppLanguage, now: number | undefined): string {
  if (!since || !now || now - since < 1000) return "";
  return `${pick(language, "Laufzeit", "Elapsed")}: ${formatDuration(now - since, language, false)}`;
}

function composeItemStatus(info: ItemStatusInfo, sentence: string, item: ItemStatusSource, language: AppLanguage, now?: number): FormattedStatus {
  const label = itemLabel(info, language);
  const retries = whole(item.retries);
  const suffix = retries ? ` (R${retries})` : "";
  const lines = [sentence ? `${sentence}${suffix}` : ""];
  if (info.name) lines.push(info.name);
  const elapsed = elapsedLine(info.since, language, now);
  if (elapsed) lines.push(elapsed);
  const error = String(item.lastError || "").trim();
  if (error && !lines.some((line) => line.includes(error))) lines.push(error);
  return { label, tooltip: lines.filter(Boolean).join("\n"), tone: TONES[info.phase] };
}

export function formatItemStatus(item: ItemStatusSource, language: AppLanguage, now?: number): FormattedStatus {
  const info = resolveItemStatus(item);
  return composeItemStatus(info, itemSentence(info, language) || itemLabel(info, language), item, language, now);
}

export function formatSteadyItemStatus(item: ItemStatusSource, language: AppLanguage): FormattedStatus {
  const info = resolveItemStatus(item);
  if (info.phase !== "extracting" && info.phase !== "extract_password") return formatItemStatus(item, language);
  const steady: ItemStatusInfo = info.name ? { phase: info.phase, name: info.name } : { phase: info.phase };
  const sentence = steady.phase === "extracting" ? itemLabel(steady, language) : itemSentence(steady, language);
  return composeItemStatus(steady, sentence, item, language);
}

function shortCounter(word: string, current: number | undefined, total: number | undefined): string {
  const steps = fraction(current, total);
  return steps ? `${word} ${steps}` : "";
}

function shortPercent(percent: number | undefined, counter: string, language: AppLanguage): string {
  const value = percentText(percent);
  return value ? `${value}${parenthesized(counter)}` : pick(language, "Entp. läuft", "Extracting");
}

export function shortItemStatusLabel(info: ItemStatusInfo, language: AppLanguage): string {
  const label = itemLabel(info, language);
  const t = (german: string, english: string): string => pick(language, german, english);
  switch (info.phase) {
    case "reconnect": return waitText(info, language) ? "Reconnect" : label;
    case "retry": {
      const http = whole(info.http);
      if (http) return `HTTP ${http}`;
      return attemptText(info) ? `Retry ${attemptText(info)}` : "Retry";
    }
    case "waiting_data": return t("Keine Daten", "No data");
    case "waiting_disk_io": return t("Disk belegt", label);
    case "waiting_disk_space":
    case "extract_disk": return t("Kein Speicher", "No disk space");
    case "verify_retry": return t("Prüffehler", "Check failed");
    case "package_stopped": return t(label, "Stopped");
    case "account_switch": return t(label, "New account");
    case "redownload": return t("Neu-Download", "Redownload");
    case "pause": return t("Pause", "Paused");
    case "cooldown": return "Cooldown";
    case "fair_use": return t("Fair Use", "Fair use");
    case "extract_parts": return shortCounter("Parts", info.current, info.total) || label;
    case "extract_queued": return t("Entp. wartet", label);
    case "extract_preparing": return t("Entp. startet", "Preparing");
    case "extract_switch": return t("Entp. Wechsel", "Switching");
    case "extract_check": return t(label, "Checking");
    case "extract_error_deleted": return t("Gelöscht", "Deleted");
    case "extract_repair": return t("Reparieren", "Repairing");
    case "extract_part_missing": return t("Teil fehlt", "Part missing");
    case "extract_password": return shortCounter("PW", info.attempt, info.maxAttempts) || label;
    case "extracting": return shortPercent(info.percent, fraction(info.current, info.total), language);
    case "extract_retry": return t("Entp. (Retry)", label);
    case "extract_paused": return t("Entp. pausiert", label);
    case "extracted": return info.reason ? label : t("Entpackt", "Extracted");
    default: return label;
  }
}

const PACKAGE_TONES: Record<PackageActivityPhase, StatusTone> = {
  queued: "waiting",
  preparing: "active",
  extracting: "active",
  password: "active",
  password_ok: "active",
  switch: "active",
  check: "active",
  repair_wait: "waiting",
  repair: "active",
  retry: "active",
  publish: "active",
  finalize: "active",
  nested: "active",
  disk_space: "waiting",
  cleanup: "active",
  rename: "active",
  audio_queued: "waiting",
  audio: "active",
  move: "active",
  postprocess: "active",
  text: "active"
};

function archiveCounter(activity: PackageActivity): string {
  return (whole(activity.total) || 0) > 1 ? fraction(activity.completed ?? 0, activity.total) : "";
}

function activityDetail(activity: PackageActivity, language: AppLanguage): string {
  const detail = activity.detail || "";
  return detail === "Nachbearbeitung" ? pick(language, detail, "Post-processing") : detail;
}

function packageActivityLabel(activity: PackageActivity, language: AppLanguage): string {
  const t = (german: string, english: string): string => pick(language, german, english);
  const archives = parenthesized(archiveCounter(activity));
  const steps = parenthesized(fraction(activity.current, activity.currentTotal));
  switch (activity.phase) {
    case "queued": return t("Entpacken wartet", "Extract queued");
    case "preparing": return t("Entpacken startet", "Preparing extract");
    case "extracting": {
      const percent = percentText(activity.percent);
      return percent ? `${t("Entpacken", "Extracting")} - ${percent}${archives}` : `${t("Entpacken läuft", "Extracting")}${archives}`;
    }
    case "password": return `${t("Passwort", "Password")}${steps}`;
    case "password_ok": return t("Passwort OK", "Password OK");
    case "switch": return t("Entpacker wechseln", "Switch extractor");
    case "check": return t("Archiv prüfen", "Checking archive");
    case "repair_wait": return `${t("Reparatur wartet", "Repair queued")}${archives}`;
    case "repair": return `${t("Archiv reparieren", "Repairing archive")}${archives}`;
    case "retry": return t("Entpacken (Retry)", "Retrying extract");
    case "publish": return `${t("Verschieben", "Moving")}${archives}`;
    case "finalize": return `${t("Finalisieren", "Finalizing")}${archives}`;
    case "nested": return `${t("Unterarchive entpacken", "Extracting nested")}`;
    case "disk_space": return t("Warte auf Speicher", "Waiting for disk");
    case "cleanup": return t("Aufräumen", "Cleaning up");
    case "rename": return t("Umbenennen", "Renaming");
    case "audio_queued": return t("Tonspur wartet", "Audio queued");
    case "audio": return `${t("Tonspur", "Audio")}${steps}`;
    case "move": return t("Verschieben", "Moving videos");
    case "postprocess": return t("Nachbearbeitung", "Post-processing");
    case "text": return activityDetail(activity, language);
  }
}

function packageActivitySentence(activity: PackageActivity, language: AppLanguage): string {
  const t = (german: string, english: string): string => pick(language, german, english);
  const completed = whole(activity.completed) || 0;
  const total = whole(activity.total) || 0;
  const active = whole(activity.active) || 0;
  const archives = total > 0
    ? t(`${completed} von ${total} Archiven fertig${active > 0 ? `, ${active} aktiv` : ""}`, `${completed} of ${total} archives done${active > 0 ? `, ${active} active` : ""}`)
    : "";
  const steps = fraction(activity.current, activity.currentTotal);
  switch (activity.phase) {
    case "queued": return t("Paket wartet auf einen freien Entpack-Slot", "The package waits for a free extraction slot");
    case "preparing": return t("Archive werden geprüft und vorbereitet", "Checking and preparing the archives");
    case "extracting": {
      const percent = percentText(activity.percent);
      return `${percent ? t(`Entpacken: ${percent}`, `Extracting: ${percent}`) : t("Entpacken läuft", "Extracting")}${parenthesized(archives)}`;
    }
    case "password": return `${t("Passwort prüfen", "Checking password")}${parenthesized(steps.replace("/", t(" von ", " of ")))}`;
    case "password_ok": return t("Passwort gefunden", "Password found");
    case "switch": return t("Alternativen Entpacker prüfen", "Trying another extractor");
    case "check": return t("Archivintegrität prüfen", "Checking the archive integrity");
    case "repair_wait": return `${t("Beschädigtes Archiv wartet auf die Reparatur", "Damaged archive waits for its repair")}${parenthesized(archives)}`;
    case "repair": return `${t("Archiv mit Recovery-Record reparieren", "Repairing the archive with its recovery record")}${parenthesized(archives)}`;
    case "retry": return t("Entpackversuch wiederholen", "Retrying the extraction");
    case "publish": return `${t("Entpackte Dateien ins Zielverzeichnis verschieben", "Moving extracted files to the target folder")}${parenthesized(archives)}`;
    case "finalize": return `${t("Entpacken wird abgeschlossen", "Finishing the extraction")}${parenthesized(archives)}`;
    case "nested": return `${t("Verschachtelte Archive im Zielordner werden entpackt", "Extracting nested archives in the target folder")}${parenthesized(steps)}`;
    case "disk_space": return diskSpaceSentence(activity, language);
    case "cleanup": return t("Archive und Reste werden aufgeräumt", "Cleaning up archives and leftovers");
    case "rename": return t("Dateien werden umbenannt", "Renaming files");
    case "audio_queued": return t("Tonspur-Bereinigung wartet auf einen freien Platz", "Audio cleanup waits for a free slot");
    case "audio": return steps
      ? t(`Tonspur-Bereinigung: Datei ${steps.replace("/", " von ")}`, `Audio cleanup: file ${steps.replace("/", " of ")}`)
      : t("Tonspur-Bereinigung läuft", "Audio cleanup running");
    case "move": return t("Videos werden in den Sammelordner verschoben", "Moving videos to the library folder");
    case "postprocess": return t("Entpackte Dateien werden nachbearbeitet", "Post-processing the extracted files");
    case "text": return activityDetail(activity, language);
  }
}

const activityTextCache = new WeakMap<PackageActivity, string>();

export function packageActivityText(activity: PackageActivity): string {
  const cached = activityTextCache.get(activity);
  if (cached !== undefined) return cached;
  const text = activity.phase === "move" ? "Videos verschieben" : packageActivityLabel(activity, "de");
  activityTextCache.set(activity, text);
  return text;
}

const ARCHIVE_NAME_PATTERN = /[^\\/]+\.(?:rar|zip|7z|tar|gz|bz2|xz)(?:\.\d+)?$/i;

function parseActivityText(raw: string): PackageActivity {
  const lower = raw.toLowerCase();
  if (/^tonspur(?:-bereinigung)?(?: wartet| \(warteschlange\))/.test(lower)) return { phase: "audio_queued" };
  if (/^tonspur/.test(lower)) {
    const steps = raw.match(/(\d+)\/(\d+)/);
    return steps ? { phase: "audio", current: Number(steps[1]), currentTotal: Number(steps[2]) } : { phase: "audio" };
  }
  if (/^videos verschieben/.test(lower)) return { phase: "move" };
  if (/^aufräumen/.test(lower)) return { phase: "cleanup" };
  if (/^nachbearbeitung/.test(lower)) return { phase: "postprocess" };
  if (/^(?:dateien )?umbenennen/.test(lower)) return { phase: "rename" };
  if (/^(?:verschachtelte archive|unterarchive) entpacken/.test(lower)) return { phase: "nested" };
  if (/^warte auf (?:festplatte|speicher)/.test(lower)) return { phase: "disk_space" };
  const info = parseItemStatus(raw);
  const phases: Partial<Record<ItemStatusPhase, PackageActivityPhase>> = {
    extract_queued: "queued",
    extract_preparing: "preparing",
    extract_password: "password",
    extract_password_ok: "password_ok",
    extracting: "extracting",
    extract_switch: "switch",
    extract_check: "check",
    extract_repair_wait: "repair_wait",
    extract_repair: "repair",
    extract_retry: "retry",
    extract_publish: "publish",
    extract_finalize: "finalize"
  };
  const phase = phases[info.phase];
  const archiveName = info.phase === "text" ? raw.match(ARCHIVE_NAME_PATTERN)?.[0] : undefined;
  if (archiveName) return { phase: "queued", names: [archiveName] };
  if (!phase) return { phase: "text", detail: raw };
  if (phase === "password") return { phase, current: info.attempt, currentTotal: info.maxAttempts };
  const counts = numbersFrom(raw);
  return {
    phase,
    ...(info.percent !== undefined ? { percent: info.percent } : {}),
    ...(counts ? { completed: counts[0], total: counts[1] } : {}),
    ...(info.name ? { names: [info.name] } : {})
  };
}

const parsedActivityCache = new Map<string, PackageActivity>();

export function parsePackageActivity(label: string | undefined): PackageActivity | undefined {
  const raw = String(label || "").trim();
  if (!raw) return undefined;
  const cached = parsedActivityCache.get(raw);
  if (cached) return cached;
  const parsed = parseActivityText(raw);
  if (parsedActivityCache.size >= PARSE_CACHE_LIMIT) parsedActivityCache.clear();
  parsedActivityCache.set(raw, parsed);
  return parsed;
}

export function resolvePackageActivity(pkg: PackageActivitySource): PackageActivity | undefined {
  const label = String(pkg.postProcessLabel || "").trim();
  if (!label) return undefined;
  if (pkg.postProcess && packageActivityText(pkg.postProcess) === label) return pkg.postProcess;
  return parsePackageActivity(label);
}

export function formatPackageActivity(activity: PackageActivity, language: AppLanguage): FormattedStatus {
  const lines = [packageActivitySentence(activity, language)];
  const names = activity.names?.filter(Boolean) || [];
  if (names.length > 0) lines.push(`${pick(language, "Aktiv", "Active")}: ${names.join(", ")}`);
  return { label: packageActivityLabel(activity, language), tooltip: lines.filter(Boolean).join("\n"), tone: PACKAGE_TONES[activity.phase] };
}

function withoutActivityCounters(activity: PackageActivity): PackageActivity {
  const { percent, nestedPercent, completed, active, total, current, currentTotal, ...steady } = activity;
  return steady;
}

function shortPackageActivityLabel(activity: PackageActivity, language: AppLanguage): string {
  const label = packageActivityLabel(activity, language);
  const t = (german: string, english: string): string => pick(language, german, english);
  switch (activity.phase) {
    case "queued": return t("Entp. wartet", label);
    case "preparing": return t("Entp. startet", "Preparing");
    case "switch": return t("Entp. Wechsel", label);
    case "repair": return t("Reparieren", "Repairing");
    case "extracting": return shortPercent(activity.percent, archiveCounter(activity), language);
    case "password": return shortCounter("PW", activity.current, activity.currentTotal) || label;
    case "retry": return t("Entp. (Retry)", label);
    case "publish": return t("Verschieben", "Moving");
    case "finalize": return t("Finalisieren", "Finalizing");
    case "nested": return t("Unterarchive", "Nested");
    case "audio": return shortCounter(t("Ton", "Audio"), activity.current, activity.currentTotal) || label;
    default: return label;
  }
}

export interface PackageStatusSummary {
  done: number;
  total: number;
  failed: number;
  cancelled: number;
  stopped?: number;
  offline?: number;
  downloadPercent: number;
  downloading: boolean;
  finished: boolean;
  activity?: PackageActivity;
  extractProgress?: PackageExtractProgress;
  extractFailure?: ItemStatusInfo;
  diskSpaceWait?: ItemStatusInfo;
  diskBusy?: boolean;
  waitingParts?: boolean;
  extractQueued?: boolean;
  extractPaused?: boolean;
  extracted?: boolean;
}

type PackageHeadline =
  | { kind: "activity"; activity: PackageActivity }
  | { kind: "failure"; failure: ItemStatusInfo }
  | { kind: "disk_space" | "disk_busy" | "downloading" | "extract_queued" | "extract_paused" | "waiting_parts" | "finished" | "counters" };

function isWaitingActivity(activity: PackageActivity): boolean {
  return activity.phase === "queued" || activity.phase === "disk_space";
}

function packageProblems(summary: PackageStatusSummary, language: AppLanguage): string[] {
  const t = (german: string, english: string): string => pick(language, german, english);
  return [
    summary.failed > 0 ? t(`${summary.failed} Fehler`, `${summary.failed} ${summary.failed === 1 ? "error" : "errors"}`) : "",
    summary.offline ? `${summary.offline} offline` : "",
    summary.cancelled > 0 ? t(`${summary.cancelled} abgebrochen`, `${summary.cancelled} cancelled`) : ""
  ].filter(Boolean);
}

function packageCounters(summary: PackageStatusSummary, language: AppLanguage): string {
  const stopped = summary.stopped ? pick(language, `${summary.stopped} gestoppt`, `${summary.stopped} stopped`) : "";
  return [`${summary.done}/${summary.total}`, ...packageProblems(summary, language), stopped].filter(Boolean).join(SEPARATOR);
}

function packageHeadline(summary: PackageStatusSummary): PackageHeadline {
  const { activity, extractFailure } = summary;
  if (activity && !isWaitingActivity(activity)) return { kind: "activity", activity };
  if (extractFailure) return { kind: "failure", failure: extractFailure };
  if (summary.diskSpaceWait || activity?.phase === "disk_space") return { kind: "disk_space" };
  if (summary.downloading) return { kind: summary.diskBusy ? "disk_busy" : "downloading" };
  if (summary.extractQueued || activity) return { kind: "extract_queued" };
  if (summary.extractPaused) return { kind: "extract_paused" };
  if (summary.waitingParts) return { kind: "waiting_parts" };
  const troubled = summary.failed > 0 || summary.cancelled > 0 || Boolean(summary.offline) || Boolean(summary.stopped);
  return { kind: summary.finished && !troubled ? "finished" : "counters" };
}

function headlineInfo(kind: PackageHeadline["kind"]): ItemStatusInfo | undefined {
  switch (kind) {
    case "disk_space": return { phase: "extract_disk" };
    case "disk_busy": return { phase: "waiting_disk_io" };
    case "downloading": return { phase: "downloading" };
    case "extract_queued": return { phase: "extract_queued" };
    case "extract_paused": return { phase: "extract_paused" };
    case "waiting_parts": return { phase: "extract_parts" };
    default: return undefined;
  }
}

function packageHeadlineLabel(headline: PackageHeadline, summary: PackageStatusSummary, language: AppLanguage): string {
  if (headline.kind === "activity") return packageActivityLabel(headline.activity, language);
  if (headline.kind === "failure") return itemLabel(headline.failure, language);
  if (headline.kind === "finished") return `${pick(language, "Fertig", "Done")} (${summary.done}/${summary.total})`;
  const info = headlineInfo(headline.kind);
  return info ? itemLabel(info, language) : packageCounters(summary, language);
}

function packageHeadlineTone(headline: PackageHeadline, summary: PackageStatusSummary, language: AppLanguage): StatusTone {
  if (headline.kind === "activity") return PACKAGE_TONES[headline.activity.phase];
  if (headline.kind === "failure") return "error";
  if (headline.kind === "finished") return "success";
  const info = headlineInfo(headline.kind);
  if (info) return TONES[info.phase];
  if (packageProblems(summary, language).length > 0) return "error";
  return summary.stopped ? "paused" : "neutral";
}

export function formatPackageProgress(summary: Pick<PackageStatusSummary, "downloadPercent" | "extractProgress">, language: AppLanguage): string {
  const download = `Download: ${percentText(summary.downloadPercent) || "0%"}`;
  if (!summary.extractProgress || summary.extractProgress.total <= 0) return download;
  const { percent, completed, total } = summary.extractProgress;
  const archives = pick(language, total === 1 ? "Archiv" : "Archive", total === 1 ? "archive" : "archives");
  return `${download}${SEPARATOR}${pick(language, "Entpacken", "Extracting")}: ${percentText(percent)} (${completed}/${total} ${archives})`;
}

function composePackageStatus(summary: PackageStatusSummary, activity: PackageActivity | undefined, progressLine: string, language: AppLanguage): FormattedStatus {
  const headline = packageHeadline({ ...summary, activity });
  const failure = summary.extractFailure;
  const lines = [
    `${pick(language, "Dateien", "Files")}: ${packageCounters(summary, language)}`,
    progressLine,
    activity ? formatPackageActivity(activity, language).tooltip : "",
    failure ? [itemSentence(failure, language), failure.name || ""].filter(Boolean).join(SEPARATOR) : "",
    summary.diskSpaceWait ? diskSpaceSentence(summary.diskSpaceWait, language) : ""
  ];
  return {
    label: packageHeadlineLabel(headline, summary, language),
    tooltip: lines.filter(Boolean).join("\n"),
    tone: packageHeadlineTone(headline, summary, language)
  };
}

export function formatPackageStatus(summary: PackageStatusSummary, language: AppLanguage): FormattedStatus {
  return composePackageStatus(summary, summary.activity, formatPackageProgress(summary, language), language);
}

export function formatSteadyPackageStatus(summary: PackageStatusSummary, language: AppLanguage): FormattedStatus {
  return composePackageStatus(summary, summary.activity && withoutActivityCounters(summary.activity), "", language);
}

export function shortPackageStatusLabel(summary: PackageStatusSummary, language: AppLanguage): string {
  const headline = packageHeadline(summary);
  if (headline.kind === "activity") return shortPackageActivityLabel(headline.activity, language);
  if (headline.kind === "finished") return pick(language, "Fertig", "Done");
  const info = headline.kind === "failure" ? headline.failure : headlineInfo(headline.kind);
  if (info) return shortItemStatusLabel(info, language);
  if (summary.stopped && packageProblems(summary, language).length === 0) {
    return pick(language, `${summary.stopped} gestoppt`, `${summary.stopped} stopped`);
  }
  return packageHeadlineLabel(headline, summary, language);
}
