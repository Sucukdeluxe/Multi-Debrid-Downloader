import { BrowserWindow, session } from "electron";
import type { DebridAccountStatus } from "../shared/types";
import { applyRemoteLoginSecurity, createRemoteLoginWebPreferences, DDOWNLOAD_LOGIN_HOSTS } from "./browser-security";
import { configureElectronProxySession } from "./network-proxy";
import { fetchAccountCheck } from "./account-check-request";
import { compactErrorText } from "./utils";

export const DDOWNLOAD_ACCOUNT_ID = "svc-ddownload";
export const DDOWNLOAD_BASE_URL = "https://ddownload.com";
export const DDOWNLOAD_LOGIN_URL = `${DDOWNLOAD_BASE_URL}/login.html`;
export const DDOWNLOAD_ACCOUNT_URL = `${DDOWNLOAD_BASE_URL}/?op=my_account`;
export const DDOWNLOAD_ACCOUNT_FALLBACK_URL = `${DDOWNLOAD_BASE_URL}/account`;
const DDOWNLOAD_PERSISTENT_PARTITION = "persist:ddownload-web";
const DDOWNLOAD_TRANSIENT_PARTITION = "ddownload-web";
const DDOWNLOAD_SRV_CACHE_TTL_MS = 30 * 60 * 1000;
const DDOWNLOAD_SRV_CACHE_MAX = 32;
const DDOWNLOAD_UPSTREAM_LOGIN_RETRIES = 10;
const DDOWNLOAD_UPSTREAM_RETRY_DELAY_MS = 40;
const DDOWNLOAD_MAX_REDIRECT_HOPS = 3;

const cachedSrvByXfss = new Map<string, { srv: string; cachedAt: number }>();

const MONTH_INDEX_BY_NAME: Record<string, number> = {
  jan: 0,
  januar: 0,
  january: 0,
  feb: 1,
  februar: 1,
  february: 1,
  mar: 2,
  mär: 2,
  märz: 2,
  maerz: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  mai: 4,
  jun: 5,
  juni: 5,
  june: 5,
  jul: 6,
  juli: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  okt: 9,
  oktober: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  dez: 11,
  dezember: 11,
  december: 11
};

function getDefaultDdownloadUserAgent(): string {
  const chromeVersion = String(process.versions?.chrome || "").trim() || "146.0.0.0";
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

export function sanitizeElectronUserAgent(rawUserAgent: string): string {
  const cleaned = String(rawUserAgent || "")
    .replace(/\s+Electron\/\S+/gi, "")
    .replace(/\s+multi-debrid-downloader\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || getDefaultDdownloadUserAgent();
}

function formatDdownloadRemaining(premiumUntilMs: number | null, now: number): string {
  if (premiumUntilMs == null) {
    return "Premium aktiv";
  }
  if (premiumUntilMs <= 0) {
    return "Kein Premium (Free)";
  }
  const remainingMs = premiumUntilMs - now;
  if (remainingMs <= 0) {
    return "Premium abgelaufen";
  }
  const days = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
  if (days >= 1) {
    return `Premium noch ${days} Tag${days === 1 ? "" : "e"}`;
  }
  const hours = Math.max(1, Math.floor(remainingMs / (60 * 60 * 1000)));
  return `Premium noch ${hours} Std`;
}

function extractCookiePairValue(cookieHeader: string, cookieName: string): string {
  const re = new RegExp(`(?:^|[;\\s])${cookieName}=([^;\\s]+)`, "i");
  return String(cookieHeader || "").match(re)?.[1]?.trim() || "";
}

function extractSrvFromSetCookies(setCookies: readonly string[]): string {
  for (const entry of setCookies) {
    const match = String(entry || "").match(/^srv=([^;\s]+)/i);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return "";
}

function stripSrvCookie(cookieHeader: string): string {
  return String(cookieHeader || "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => Boolean(part) && !/^srv=/i.test(part))
    .join("; ");
}

function mergeSrvCookie(cookieHeader: string, srvValue: string): string {
  const base = stripSrvCookie(cookieHeader);
  const trimmedSrv = String(srvValue || "").trim();
  if (!trimmedSrv) {
    return base;
  }
  return base ? `${base}; srv=${trimmedSrv}` : `srv=${trimmedSrv}`;
}

export function applyDdownloadSrvCookie(cookieHeader: string, now = Date.now()): string {
  const trimmed = String(cookieHeader || "").trim();
  if (!trimmed || extractCookiePairValue(trimmed, "srv")) {
    return trimmed;
  }
  const xfss = extractCookiePairValue(trimmed, "xfss");
  if (!xfss) {
    return trimmed;
  }
  const entry = cachedSrvByXfss.get(xfss);
  if (!entry) {
    return trimmed;
  }
  if (now - entry.cachedAt > DDOWNLOAD_SRV_CACHE_TTL_MS) {
    cachedSrvByXfss.delete(xfss);
    return trimmed;
  }
  return mergeSrvCookie(trimmed, entry.srv);
}

export function rememberDdownloadSrvCookie(cookieHeader: string, setCookies: readonly string[], now = Date.now()): string {
  const trimmed = String(cookieHeader || "").trim();
  const xfss = extractCookiePairValue(trimmed, "xfss");
  const srv = extractSrvFromSetCookies(setCookies) || extractCookiePairValue(trimmed, "srv");
  if (!xfss || !srv) {
    return trimmed;
  }
  if (cachedSrvByXfss.size >= DDOWNLOAD_SRV_CACHE_MAX && !cachedSrvByXfss.has(xfss)) {
    const oldestKey = cachedSrvByXfss.keys().next().value;
    if (oldestKey) {
      cachedSrvByXfss.delete(oldestKey);
    }
  }
  cachedSrvByXfss.set(xfss, { srv, cachedAt: now });
  return mergeSrvCookie(trimmed, srv);
}

export function clearDdownloadSrvCookie(cookieHeader: string): string {
  const xfss = extractCookiePairValue(cookieHeader, "xfss");
  if (xfss) {
    cachedSrvByXfss.delete(xfss);
  }
  return stripSrvCookie(cookieHeader);
}

export function resetDdownloadSrvCacheForTests(): void {
  cachedSrvByXfss.clear();
}

export function parseBareDdownloadXfssValue(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!/^[a-z0-9]{12,32}$/i.test(trimmed)) {
    return "";
  }
  return `xfss=${trimmed}`;
}

export function parseDdownloadCookieInput(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const entries = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown[] }).cookies)
          ? (parsed as { cookies: unknown[] }).cookies
          : [];
      const pairs = new Map<string, string>();
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const name = String(record.name || "").trim();
        const value = String(record.value || "").trim();
        if (!name || !value) continue;
        const domain = String(record.domain || "").toLowerCase();
        if (domain && !domain.includes("ddownload.com") && !domain.includes("ddl.to")) continue;
        if (name === "xfss" || name === "login" || name === "srv") {
          pairs.set(name, value);
        }
      }
      const xfss = pairs.get("xfss");
      if (xfss) {
        const login = pairs.get("login");
        const srv = pairs.get("srv");
        return [
          ...(login ? [`login=${login}`] : []),
          `xfss=${xfss}`,
          ...(srv ? [`srv=${srv}`] : [])
        ].join("; ");
      }
    } catch {
      return "";
    }
  }
  const cleaned = trimmed.replace(/^cookie:\s*/i, "");
  const xfss = extractCookiePairValue(cleaned, "xfss");
  if (!xfss) {
    return "";
  }
  const login = extractCookiePairValue(cleaned, "login");
  const srv = extractCookiePairValue(cleaned, "srv");
  return [
    ...(login ? [`login=${login}`] : []),
    `xfss=${xfss}`,
    ...(srv ? [`srv=${srv}`] : [])
  ].join("; ");
}

function decodeHtmlEntities(value: string): string {
  return String(value || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&#x27;/gi, "'");
}

function extractInputValueByAttr(html: string, attrName: string, attrValue: string): string {
  const inputTags = html.match(/<input\b[^>]*>/gi) || [];
  const attrRe = new RegExp(`\\b${attrName}=["']${attrValue}["']`, "i");
  for (const tag of inputTags) {
    if (!attrRe.test(tag)) continue;
    const valueMatch = tag.match(/\bvalue=["']([^"']*)["']/i);
    if (valueMatch?.[1]?.trim()) {
      return decodeHtmlEntities(valueMatch[1]).trim();
    }
  }
  return "";
}

function buildUtcDateMs(year: number, monthIndex: number, day: number, hour = 23, minute = 59, second = 59): number | null {
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || !Number.isInteger(day)) {
    return null;
  }
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) {
    return null;
  }
  const ms = Date.UTC(year, monthIndex, day, hour, minute, second);
  return Number.isFinite(ms) ? ms : null;
}

function parseDdownloadDateMs(raw: string, now: number): number | null {
  const cleaned = decodeHtmlEntities(String(raw || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return null;
  }
  const relDaysMatch = cleaned.match(/(\d+)\s*(?:days?|Tage?n?)\b(?:[^0-9]+(\d+)\s*(?:hours?|Std|Stunden?)\b)?/i);
  if (relDaysMatch) {
    const days = Number(relDaysMatch[1] || 0);
    const hours = Number(relDaysMatch[2] || 0);
    if (Number.isFinite(days) && (days > 0 || hours > 0)) {
      return now + (days * 24 + hours) * 60 * 60 * 1000;
    }
  }
  const isoMatch = cleaned.match(/(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (isoMatch) {
    const ms = buildUtcDateMs(
      Number(isoMatch[1]),
      Number(isoMatch[2]) - 1,
      Number(isoMatch[3]),
      isoMatch[4] ? Number(isoMatch[4]) : 23,
      isoMatch[5] ? Number(isoMatch[5]) : 59,
      isoMatch[6] ? Number(isoMatch[6]) : (isoMatch[4] ? 0 : 59)
    );
    if (ms !== null) {
      return ms;
    }
  }
  const euMatch = cleaned.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (euMatch) {
    const ms = buildUtcDateMs(
      Number(euMatch[3]),
      Number(euMatch[2]) - 1,
      Number(euMatch[1]),
      euMatch[4] ? Number(euMatch[4]) : 23,
      euMatch[5] ? Number(euMatch[5]) : 59,
      euMatch[6] ? Number(euMatch[6]) : (euMatch[4] ? 0 : 59)
    );
    if (ms !== null) {
      return ms;
    }
  }
  const dayMonthYearMatch = cleaned.match(/(\d{1,2})\.?\s+([A-Za-zÄÖÜäöüß]{3,12})\.?\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (dayMonthYearMatch) {
    const monthIndex = MONTH_INDEX_BY_NAME[dayMonthYearMatch[2].toLowerCase()];
    if (monthIndex !== undefined) {
      const ms = buildUtcDateMs(
        Number(dayMonthYearMatch[3]),
        monthIndex,
        Number(dayMonthYearMatch[1]),
        dayMonthYearMatch[4] ? Number(dayMonthYearMatch[4]) : 23,
        dayMonthYearMatch[5] ? Number(dayMonthYearMatch[5]) : 59,
        dayMonthYearMatch[6] ? Number(dayMonthYearMatch[6]) : (dayMonthYearMatch[4] ? 0 : 59)
      );
      if (ms !== null) {
        return ms;
      }
    }
  }
  const monthDayYearMatch = cleaned.match(/([A-Za-zÄÖÜäöüß]{3,12})\.?\s+(\d{1,2}),?\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (monthDayYearMatch) {
    const monthIndex = MONTH_INDEX_BY_NAME[monthDayYearMatch[1].toLowerCase()];
    if (monthIndex !== undefined) {
      const ms = buildUtcDateMs(
        Number(monthDayYearMatch[3]),
        monthIndex,
        Number(monthDayYearMatch[2]),
        monthDayYearMatch[4] ? Number(monthDayYearMatch[4]) : 23,
        monthDayYearMatch[5] ? Number(monthDayYearMatch[5]) : 59,
        monthDayYearMatch[6] ? Number(monthDayYearMatch[6]) : (monthDayYearMatch[4] ? 0 : 59)
      );
      if (ms !== null) {
        return ms;
      }
    }
  }
  const namedMatch = cleaned.match(/(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/);
  if (namedMatch) {
    const parsed = Date.parse(namedMatch[1]);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

export interface DdownloadAccountHtmlParseResult {
  valid: boolean;
  isPremium: boolean;
  premiumUntilMs: number | null;
  username?: string;
  email?: string;
  message: string;
}

export function parseDdownloadAccountHtml(html: string, now = Date.now()): DdownloadAccountHtmlParseResult {
  const source = String(html || "");
  const looksLoggedOut = /<input\b[^>]*\bname=["']op["'][^>]*\bvalue=["']login["']/i.test(source)
    || /<input\b[^>]*\bvalue=["']login["'][^>]*\bname=["']op["']/i.test(source)
    || /Enter your username or email|Benutzernamen oder (?:deine )?E-?Mail|Welcome back!\s*Please login to your account/i.test(source)
    || /<title>\s*(?:Login|Anmelden|Einloggen)\s*-\s*DDownload\s*<\/title>/i.test(source);
  const hasLoggedInMarkers = /op=logout|href=["'][^"']*\/logout\b|name=["']usr_email["']|name=["']usr_login["']|id=["']settings_usr_email["']|id=["']sec-plan["']|id=["']sec-profile["']|id=["']headerLangBtnLoggedIn["']|class=["'][^"']*\b(?:ma-dashboard|st-plan-now)\b|Premium\s+account\s+expire|<title>\s*(?:My Account|Mein Konto)\s*-\s*DDownload\s*<\/title>/i.test(source);
  if (looksLoggedOut && !hasLoggedInMarkers) {
    return {
      valid: false,
      isPremium: false,
      premiumUntilMs: null,
      message: "DDownload-Sitzung abgelaufen - bitte über 'Login' neu anmelden"
    };
  }
  if (!hasLoggedInMarkers) {
    return {
      valid: false,
      isPremium: false,
      premiumUntilMs: null,
      message: "DDownload-Kontoseite nicht erkannt"
    };
  }

  const labelUsername = source.match(/<label\b[^>]*>\s*(?:Username|Benutzername)\s*<\/label>\s*<input\b[^>]*\bvalue=["']([^"']+)["']/i)?.[1] || "";
  const avatarTitle = source.match(/<button\b[^>]*\bid=["']stAvatar["'][^>]*\btitle=["']([^"']+)["']/i)?.[1]
    || source.match(/<button\b[^>]*\btitle=["']([^"']+)["'][^>]*\bid=["']stAvatar["']/i)?.[1]
    || "";
  const username = decodeHtmlEntities(
    extractInputValueByAttr(source, "name", "usr_login")
    || labelUsername
    || source.match(/Username\s*<\/[^>]+>\s*<[^>]+>([^<]+)</i)?.[1]
    || source.match(/Benutzername\s*<\/[^>]+>\s*<[^>]+>([^<]+)</i)?.[1]
    || avatarTitle
    || ""
  ).trim() || undefined;

  const email = decodeHtmlEntities(
    extractInputValueByAttr(source, "id", "settings_usr_email")
    || extractInputValueByAttr(source, "name", "usr_email")
    || source.match(/E-?mail\s*<\/[^>]+>\s*<[^>]+>([^<\s]+@[^<\s]+)</i)?.[1]
    || ""
  ).trim() || undefined;

  const planNowBlock = source.match(/<div\b[^>]*class=["'][^"']*\bst-plan-now\b[^"']*["'][^>]*>[\s\S]{0,600}<\/div>/i)?.[0] || "";
  const legacyExpireBlock = source.match(/(?:(?:Premium|Ultimate|Ultra)[\s-]*(?:account\s*)?(?:expire[sd]?|valid\s*until|active\s*until|until|end|l[äa]uft\s*ab|aktiv\s*bis|g[üu]ltig\s*bis)|(?:Active\s*until|Valid\s*until|Aktiv\s*bis|G[üu]ltig\s*bis))[\s\S]{0,220}/i)?.[0] || "";
  const premiumUntilMs = parseDdownloadDateMs(planNowBlock, now) ?? parseDdownloadDateMs(legacyExpireBlock, now);

  const planExplicitPremium = /\b(?:Ultra|Ultimate|Premium)\b|ma-(?:ultra|ultimate|premium)-pill/i.test(planNowBlock);
  const planExplicitFree = Boolean(planNowBlock)
    && !planExplicitPremium
    && /\b(?:Free|Registered|Kostenlos)\b/i.test(planNowBlock);
  const hiddenPremiumMarker = /<span\b[^>]*display\s*:\s*none[^>]*>\s*Premium\s+account\s*<\/span>/i.test(source);

  const legacyExplicitFree = !planNowBlock
    && /(?:Account\s*type|Kontotyp)[\s\S]{0,80}\b(?:Free|Registered|Kostenlos)\b/i.test(source)
    && !/\b(?:Premium|Ultimate|Ultra)\b[\s\S]{0,40}(?:expire|until|days|Tage|\d{4})/i.test(legacyExpireBlock);
  const explicitFree = planExplicitFree || legacyExplicitFree;
  const explicitPremium = planExplicitPremium
    || (!explicitFree && hiddenPremiumMarker)
    || /\b(?:Premium|Ultimate|Ultra)\b/i.test(legacyExpireBlock)
    || /(?:Account\s*type|Kontotyp)[\s\S]{0,80}\b(?:Premium|Ultimate|Ultra)\b/i.test(source);

  const isPremium = !explicitFree && ((premiumUntilMs !== null && premiumUntilMs > now) || (explicitPremium && premiumUntilMs === null));

  return {
    valid: true,
    isPremium,
    premiumUntilMs: isPremium ? premiumUntilMs : (premiumUntilMs !== null && premiumUntilMs <= now ? premiumUntilMs : 0),
    username,
    email,
    message: isPremium
      ? formatDdownloadRemaining(premiumUntilMs, now)
      : premiumUntilMs !== null && premiumUntilMs > 0 && premiumUntilMs <= now
        ? "Premium abgelaufen"
        : "Kein Premium (Free)"
  };
}

function resolveAllowedDdownloadRedirectUrl(location: string, baseUrl: string): string {
  const trimmed = String(location || "").trim();
  if (!trimmed) {
    return "";
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "https:") {
      return "";
    }
    const host = resolved.hostname.toLowerCase();
    if (host === "ddownload.com" || host.endsWith(".ddownload.com") || host === "ddl.to" || host.endsWith(".ddl.to")) {
      return resolved.toString();
    }
  } catch {
  }
  return "";
}

function isDdownloadLoginUrl(url: string): boolean {
  return /(?:\/login(?:\.html)?|[?&]op=login)(?:[?&#]|$)/i.test(url);
}

async function waitAbortable(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function probeDdownloadCookieHeader(
  cookieHeader: string,
  fallbackIdentity: string,
  signal?: AbortSignal,
  now = Date.now(),
  userAgent?: string
): Promise<DebridAccountStatus> {
  const base: DebridAccountStatus = {
    accountId: DDOWNLOAD_ACCOUNT_ID,
    provider: "ddownload",
    label: "DDownload",
    maskedLogin: fallbackIdentity.trim() || "Browser-Login",
    valid: false,
    isPremium: false,
    premiumUntilMs: null,
    message: "",
    checkedAt: now
  };
  const trimmedCookie = String(cookieHeader || "").trim();
  if (!trimmedCookie) {
    return { ...base, message: "Keine DDownload-Sitzung vorhanden" };
  }
  const resolvedUa = userAgent?.trim() || getDefaultDdownloadUserAgent();
  let activeCookie = applyDdownloadSrvCookie(trimmedCookie, now);

  try {
    let sawLoginRedirect = false;
    for (let attempt = 0; attempt < DDOWNLOAD_UPSTREAM_LOGIN_RETRIES; attempt += 1) {
      if (signal?.aborted) {
        return { ...base, checkFailure: "aborted", message: "Prüfung abgebrochen" };
      }
      if (attempt > 0) {
        await waitAbortable(DDOWNLOAD_UPSTREAM_RETRY_DELAY_MS, signal);
      }

      let currentUrl = DDOWNLOAD_ACCOUNT_URL;
      let triedFallbackUrl = false;
      let redirectToLogin = false;

      for (let hop = 0; hop <= DDOWNLOAD_MAX_REDIRECT_HOPS; hop += 1) {
        const { response, text } = await fetchAccountCheck(currentUrl, {
          headers: {
            "User-Agent": resolvedUa,
            Cookie: activeCookie,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
          },
          redirect: "manual"
        }, signal);

        if (response.status === 403) {
          return {
            ...base,
            checkFailure: "service",
            message: "DDownload blockiert diesen Proxy/IP (HTTP 403) - Proxy-Download deaktivieren oder kompatiblen Proxy nutzen"
          };
        }

        const setCookies = response.headers.getSetCookie?.() || [];

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location") || "";
          const nextUrl = resolveAllowedDdownloadRedirectUrl(location, currentUrl);
          if (!nextUrl || isDdownloadLoginUrl(nextUrl)) {
            sawLoginRedirect = true;
            redirectToLogin = true;
            activeCookie = clearDdownloadSrvCookie(activeCookie);
            break;
          }
          const hopSrv = extractSrvFromSetCookies(setCookies);
          if (hopSrv) {
            activeCookie = mergeSrvCookie(activeCookie, hopSrv);
          }
          currentUrl = nextUrl;
          continue;
        }

        if (!response.ok) {
          return {
            ...base,
            checkFailure: response.status === 407 ? "transport" : "service",
            message: `DDownload-Prüfung fehlgeschlagen (HTTP ${response.status})`
          };
        }

        const parsed = parseDdownloadAccountHtml(text, now);
        if (parsed.valid) {
          rememberDdownloadSrvCookie(activeCookie, setCookies, now);
          return {
            ...base,
            valid: true,
            isPremium: parsed.isPremium,
            premiumUntilMs: parsed.premiumUntilMs,
            username: parsed.username,
            email: parsed.email || (fallbackIdentity.includes("@") ? fallbackIdentity.trim() : undefined),
            message: parsed.message
          };
        }

        if (parsed.message === "DDownload-Kontoseite nicht erkannt" && !triedFallbackUrl && currentUrl !== DDOWNLOAD_ACCOUNT_FALLBACK_URL) {
          triedFallbackUrl = true;
          const hopSrv = extractSrvFromSetCookies(setCookies);
          if (hopSrv) {
            activeCookie = mergeSrvCookie(activeCookie, hopSrv);
          }
          currentUrl = DDOWNLOAD_ACCOUNT_FALLBACK_URL;
          continue;
        }

        return {
          ...base,
          valid: false,
          isPremium: false,
          premiumUntilMs: parsed.premiumUntilMs,
          username: parsed.username,
          email: parsed.email || (fallbackIdentity.includes("@") ? fallbackIdentity.trim() : undefined),
          message: parsed.message
        };
      }

      if (!redirectToLogin) {
        break;
      }
    }

    return {
      ...base,
      message: sawLoginRedirect
        ? "DDownload-Sitzung abgelaufen - bitte über 'Login' neu anmelden"
        : "DDownload-Kontoseite nicht erkannt"
    };
  } catch (error) {
    const errText = compactErrorText(error);
    return {
      ...base,
      checkFailure: signal?.aborted ? "aborted" : "transport",
      message: signal?.aborted ? "Prüfung abgebrochen" : `Prüfung fehlgeschlagen: ${errText}`
    };
  }
}

export interface DdownloadCookieResolution {
  cookieHeader: string;
  status: DebridAccountStatus | null;
}

export async function resolveDdownloadCookieHeader(
  rawPassword: string,
  fallbackIdentity: string,
  signal?: AbortSignal,
  now = Date.now(),
  userAgent?: string
): Promise<DdownloadCookieResolution> {
  const explicitCookie = parseDdownloadCookieInput(rawPassword);
  if (explicitCookie) {
    return {
      cookieHeader: applyDdownloadSrvCookie(explicitCookie, now),
      status: null
    };
  }
  const bareCookie = parseBareDdownloadXfssValue(rawPassword);
  if (!bareCookie) {
    return {
      cookieHeader: "",
      status: null
    };
  }
  const status = await probeDdownloadCookieHeader(bareCookie, fallbackIdentity, signal, now, userAgent);
  return {
    cookieHeader: status.valid ? applyDdownloadSrvCookie(bareCookie, now) : "",
    status
  };
}

export class DdownloadWebSession {
  private readonly getRememberCredentials: () => boolean;
  private loginWindow: BrowserWindow | null = null;

  public constructor(getRememberCredentials: () => boolean) {
    this.getRememberCredentials = getRememberCredentials;
  }

  private getPartition(): string {
    return this.getRememberCredentials() ? DDOWNLOAD_PERSISTENT_PARTITION : DDOWNLOAD_TRANSIENT_PARTITION;
  }

  public async getSessionCookieHeader(): Promise<string> {
    const partitions = Array.from(new Set([this.getPartition(), DDOWNLOAD_PERSISTENT_PARTITION, DDOWNLOAD_TRANSIENT_PARTITION]));
    for (const partition of partitions) {
      for (const domain of ["ddownload.com", "ddl.to"]) {
        try {
          const webSession = session.fromPartition(partition);
          const cookies = await webSession.cookies.get({ domain });
          const xfss = cookies.find((c) => c.name === "xfss" && c.value.trim())?.value.trim() || "";
          if (!xfss) continue;
          const login = cookies.find((c) => c.name === "login" && c.value.trim())?.value.trim() || "";
          const srv = cookies.find((c) => c.name === "srv" && c.value.trim())?.value.trim() || "";
          return [
            ...(login ? [`login=${login}`] : []),
            `xfss=${xfss}`,
            ...(srv ? [`srv=${srv}`] : [])
          ].join("; ");
        } catch {
        }
      }
    }
    return "";
  }

  public async hasSessionCookie(): Promise<boolean> {
    return Boolean(await this.getSessionCookieHeader());
  }

  private getCleanUserAgent(webSession: Electron.Session): string {
    try {
      return sanitizeElectronUserAgent(webSession.getUserAgent());
    } catch {
      return getDefaultDdownloadUserAgent();
    }
  }

  public async probeSession(fallbackIdentity = "", signal?: AbortSignal, now = Date.now()): Promise<DebridAccountStatus | null> {
    const cookieHeader = await this.getSessionCookieHeader();
    if (!cookieHeader) {
      return null;
    }
    const cleanUa = this.getCleanUserAgent(session.fromPartition(this.getPartition()));
    return probeDdownloadCookieHeader(cookieHeader, fallbackIdentity, signal, now, cleanUa);
  }

  public async clearSession(): Promise<void> {
    this.closeLoginWindow();
    for (const partition of [DDOWNLOAD_PERSISTENT_PARTITION, DDOWNLOAD_TRANSIENT_PARTITION]) {
      try {
        await session.fromPartition(partition).clearStorageData();
      } catch {
      }
    }
  }

  public closeLoginWindow(): void {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.close();
    }
    this.loginWindow = null;
  }

  public async openLoginWindow(
    fallbackIdentity = "",
    onAuthenticated?: (status: DebridAccountStatus, cookieHeader: string) => void
  ): Promise<void> {
    const partition = this.getPartition();
    const webSession = session.fromPartition(partition);
    await configureElectronProxySession(webSession);
    const cleanUserAgent = this.getCleanUserAgent(webSession);
    webSession.setUserAgent(cleanUserAgent);

    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.focus();
      return;
    }

    const win = new BrowserWindow({
      width: 980,
      height: 780,
      title: "DDownload Login",
      autoHideMenuBar: true,
      webPreferences: createRemoteLoginWebPreferences(partition)
    });
    this.loginWindow = win;
    applyRemoteLoginSecurity(win, {
      providerHosts: DDOWNLOAD_LOGIN_HOSTS,
      externalHosts: DDOWNLOAD_LOGIN_HOSTS
    });
    win.webContents.setUserAgent(cleanUserAgent);

    let checking = false;
    let settled = false;
    const checkLoggedIn = async (): Promise<void> => {
      if (checking || settled || win.isDestroyed()) return;
      checking = true;
      try {
        const cookieHeader = await this.getSessionCookieHeader();
        if (!cookieHeader) return;
        const status = await probeDdownloadCookieHeader(cookieHeader, fallbackIdentity, undefined, Date.now(), cleanUserAgent);
        if (status.valid) {
          settled = true;
          onAuthenticated?.(status, applyDdownloadSrvCookie(cookieHeader));
          if (!win.isDestroyed()) {
            win.close();
          }
        }
      } catch {
      } finally {
        checking = false;
      }
    };

    const pollTimer = setInterval(() => {
      void checkLoggedIn();
    }, 1500);
    pollTimer.unref?.();

    win.webContents.on("did-finish-load", () => {
      void checkLoggedIn();
    });
    win.on("closed", () => {
      clearInterval(pollTimer);
      if (this.loginWindow === win) {
        this.loginWindow = null;
      }
    });

    await win.loadURL(DDOWNLOAD_LOGIN_URL);
  }
}
