import type { AppLanguage, AudioStripSummary, DebridProvider } from "../shared/types";
import { extractHosterFromUrl } from "../shared/hoster";
import { hosterIconSources } from "./hoster-icons";
import { withPlainDashes } from "./message-text";

export const providerLabels: Record<DebridProvider, string> = {
  realdebrid: "Real-Debrid",
  megadebrid: "Mega-Debrid",
  "megadebrid-api": "Mega-Debrid API",
  "megadebrid-web": "Mega-Debrid Web",
  bestdebrid: "BestDebrid",
  alldebrid: "AllDebrid",
  deepbrid: "Deepbrid",
  ddownload: "DDownload",
  onefichier: "1Fichier",
  debridlink: "Debrid-Link",
  linksnappy: "LinkSnappy"
};

export function compactProviderLabels(labels: string[]): string {
  const groups = new Map<string, string[]>();
  for (const label of [...new Set(labels)]) {
    const match = label.match(/^(.+?)\s*\((.+)\)$/);
    if (!match) {
      groups.set(label, []);
      continue;
    }
    const details = groups.get(match[1]) ?? [];
    details.push(match[2]);
    groups.set(match[1], details);
  }
  return [...groups].map(([base, details]) => details.length === 0 ? base : `${base} (${details.join(" + ")})`).join(", ");
}

export function normalizeDownloadServiceLabel(label: string): string {
  return [...new Set(label.split(",").map((entry) => entry.trim().replace(/^(Mega-Debrid)\s+(Web|API)(?:\s+\([^)]*\))?$/i, "$1 ($2)")).filter(Boolean))].join(", ");
}

export function compactDownloadServiceLabel(label: string): string {
  return [...new Set(normalizeDownloadServiceLabel(label).split(",").map((entry) => entry.trim().replace(/\s+(Web|API)$/i, "")).filter(Boolean))].join(", ");
}

export function formatDateTime(timestamp: number): string {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${day}.${month}.${date.getFullYear()} - ${hours}:${minutes}`;
}

const HOSTER_CACHE_LIMIT = 20_000;
const hosterByUrlCache = new Map<string, string>();

export function extractHoster(url: string): string {
  const key = String(url || "");
  if (!key) return "";
  const cached = hosterByUrlCache.get(key);
  if (cached !== undefined) return cached;
  const hoster = extractHosterFromUrl(key);
  if (hosterByUrlCache.size >= HOSTER_CACHE_LIMIT) {
    hosterByUrlCache.clear();
  }
  hosterByUrlCache.set(key, hoster);
  return hoster;
}

export interface HosterLabel {
  compact: string;
  title: string;
  iconSrc?: string;
}

const MAX_COMPLETE_HOSTER_ICONS = 3;
const MAX_ICONS_BESIDE_COUNT = 2;

export function summarizeHosterLabels(labels: readonly HosterLabel[]): { shown: HosterLabel[]; hiddenCount: number; title: string } {
  const icons = labels.filter((label) => label.iconSrc);
  const complete = labels.length <= 1 || (labels.length <= MAX_COMPLETE_HOSTER_ICONS && icons.length === labels.length);
  const shown = complete ? [...labels] : icons.length > 0 ? icons.slice(0, MAX_ICONS_BESIDE_COUNT) : labels.slice(0, 1);
  return { shown, hiddenCount: labels.length - shown.length, title: labels.map((label) => label.title).join(", ") };
}

export function sortHostersByCount(counts: ReadonlyMap<string, number>): string[] {
  return [...counts].sort((left, right) => right[1] - left[1]).map(([hoster]) => hoster);
}

export function formatHosterLabel(hoster: string): HosterLabel {
  const normalized = hoster.trim().toLowerCase();
  if (normalized === "rapidgator") return { compact: "RG", title: "RapidGator", iconSrc: hosterIconSources.rapidgator };
  if (normalized === "ddownload") return { compact: "DD", title: "DDownload", iconSrc: hosterIconSources.ddownload };
  if (normalized === "1fichier") return { compact: "1Fichier", title: "1Fichier", iconSrc: hosterIconSources.onefichier };
  return { compact: hoster, title: hoster };
}

const AUDIO_ACTION_LABELS: Record<string, [string, string]> = {
  remuxed: ["eine Tonspur behalten", "one audio track kept"],
  "kept-single": ["nur eine Tonspur vorhanden", "only one audio track"],
  "skipped-no-german": ["keine deutsche Tonspur erkannt", "no German audio track found"],
  "skipped-no-audio": ["keine Tonspur gefunden", "no audio track found"],
  "skipped-no-space": ["zu wenig freier Speicher", "not enough free disk space"],
  "skipped-no-tool": ["ffmpeg fehlt", "ffmpeg missing"],
  error: ["Fehler", "error"],
  aborted: ["abgebrochen", "cancelled"]
};

export function formatAudioStripSummary(summary: AudioStripSummary, language: AppLanguage = "de"): { text: string; tooltip: string; attention: boolean } {
  const t = (german: string, english: string): string => language === "en" ? english : german;
  const parts: string[] = [];
  const ok = summary.remuxed + summary.keptSingle;
  if (ok > 0) parts.push(`${ok} OK`);
  if (summary.skippedNoGerman > 0) parts.push(t(`${summary.skippedNoGerman} ohne DE-Tag`, `${summary.skippedNoGerman} without DE tag`));
  if (summary.skippedNoTool > 0) parts.push(t("ffmpeg fehlt", "ffmpeg missing"));
  if (summary.failed > 0) parts.push(t(`${summary.failed} Fehler`, `${summary.failed} ${summary.failed === 1 ? "error" : "errors"}`));
  const fileLine = (entry: AudioStripSummary["files"][number]): string => {
    const action = AUDIO_ACTION_LABELS[entry.action];
    const details = [withPlainDashes(entry.reason), entry.languages ? `${t("Spuren", "tracks")}: ${entry.languages}` : ""].filter(Boolean).join(", ");
    return `${entry.name}: ${action ? t(action[0], action[1]) : entry.action}${details ? ` (${details})` : ""}`;
  };
  return {
    text: `${t("Tonspur", "Audio")}: ${parts.join(" · ") || t("keine Datei bearbeitet", "no file processed")}`,
    tooltip: summary.files.map(fileLine).join("\n"),
    attention: summary.skippedNoGerman > 0 || summary.skippedNoTool > 0 || summary.failed > 0
  };
}

export function formatSpeedMbps(speedBps: number): string {
  return `${(Math.max(0, speedBps || 0) / 1_000_000).toFixed(2)} MB/s`;
}

export function humanSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(3)} TB`;
}
