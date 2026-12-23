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
const DDOWNLOAD_PERSISTENT_PARTITION = "persist:ddownload-web";
const DDOWNLOAD_TRANSIENT_PARTITION = "ddownload-web";
const DDOWNLOAD_WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";

export function sanitizeElectronUserAgent(rawUserAgent: string): string {
  const cleaned = String(rawUserAgent || "")
    .replace(/\s+Electron\/\S+/gi, "")
    .replace(/\s+multi-debrid-downloader\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || DDOWNLOAD_WEB_UA;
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
        if (name === "xfss" || name === "login") {
          pairs.set(name, value);
        }
      }
      const xfss = pairs.get("xfss");
      if (xfss) {
        const login = pairs.get("login");
        return login ? `login=${login}; xfss=${xfss}` : `xfss=${xfss}`;
      }
    } catch {
      return "";
    }
  }
  const cleaned = trimmed.replace(/^cookie:\s*/i, "");
  const xfssMatch = cleaned.match(/(?:^|[;\s])xfss=([^;\s]+)/i);
  if (!xfssMatch?.[1]) {
    return "";
  }
  const loginMatch = cleaned.match(/(?:^|[;\s])login=([^;\s]+)/i);
  return loginMatch?.[1] ? `login=${loginMatch[1]}; xfss=${xfssMatch[1]}` : `xfss=${xfssMatch[1]}`;
}

function parseDdownloadDateMs(raw: string, now: number): number | null {
  const cleaned = String(raw || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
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
  const isoMatch = cleaned.match(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/);
  if (isoMatch) {
    const parsed = Date.parse(`${isoMatch[1]}T${isoMatch[2] || "23:59:59"}Z`);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const euMatch = cleaned.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?/);
  if (euMatch) {
    const day = euMatch[1].padStart(2, "0");
    const month = euMatch[2].padStart(2, "0");
    const parsed = Date.parse(`${euMatch[3]}-${month}-${day}T${euMatch[4] || "23:59:59"}Z`);
    if (Number.isFinite(parsed)) {
      return parsed;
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
  const looksLoggedOut = /name=["']op["'][^>]*value=["']login["']/i.test(source)
    || /Enter your username or email/i.test(source);
  const hasLoggedInMarkers = /op=logout|href=["'][^"']*\/logout\b|name=["']usr_email["']|name=["']usr_login["']|Premium\s+account\s+expire/i.test(source);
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

  const username = (
    source.match(/name=["']usr_login["'][^>]*value=["']([^"']+)["']/i)?.[1]
    || source.match(/Username\s*<\/[^>]+>\s*<[^>]+>([^<]+)</i)?.[1]
    || source.match(/Benutzername\s*<\/[^>]+>\s*<[^>]+>([^<]+)</i)?.[1]
    || ""
  ).trim() || undefined;

  const email = (
    source.match(/name=["']usr_email["'][^>]*value=["']([^"']+)["']/i)?.[1]
    || source.match(/E-?mail\s*<\/[^>]+>\s*<[^>]+>([^<\s]+@[^<\s]+)</i)?.[1]
    || ""
  ).trim() || undefined;

  const expireBlock = source.match(/(?:Premium[\s-]*(?:account\s*)?(?:expire[sd]?|valid\s*until|until|end|l[äa]uft\s*ab)|Ultimate[\s-]*(?:expire[sd]?|valid\s*until|until))[\s\S]{0,220}/i)?.[0] || "";
  const premiumUntilMs = parseDdownloadDateMs(expireBlock, now);
  const explicitFree = /(?:Account\s*type|Kontotyp)[\s\S]{0,80}\b(?:Free|Registered|Kostenlos)\b/i.test(source)
    && !/\b(?:Premium|Ultimate)\b[\s\S]{0,40}(?:expire|until|days|Tage|\d{4})/i.test(expireBlock);
  const explicitPremium = /\b(?:Premium|Ultimate)\b/i.test(expireBlock)
    || /(?:Account\s*type|Kontotyp)[\s\S]{0,80}\b(?:Premium|Ultimate)\b/i.test(source);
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
  if (!cookieHeader.trim()) {
    return { ...base, message: "Keine DDownload-Sitzung vorhanden" };
  }
  try {
    const { response, text } = await fetchAccountCheck(DDOWNLOAD_ACCOUNT_URL, {
      headers: {
        "User-Agent": userAgent?.trim() || DDOWNLOAD_WEB_UA,
        Cookie: cookieHeader,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    }, signal);
    if (response.status === 403) {
      return {
        ...base,
        checkFailure: "service",
        message: "DDownload blockiert diesen Proxy/IP (HTTP 403) - Proxy-Download deaktivieren oder kompatiblen Proxy nutzen"
      };
    }
    if (!response.ok) {
      return {
        ...base,
        checkFailure: response.status === 407 ? "transport" : "service",
        message: `DDownload-Prüfung fehlgeschlagen (HTTP ${response.status})`
      };
    }
    const parsed = parseDdownloadAccountHtml(text, now);
    return {
      ...base,
      valid: parsed.valid,
      isPremium: parsed.isPremium,
      premiumUntilMs: parsed.premiumUntilMs,
      username: parsed.username,
      email: parsed.email || (fallbackIdentity.includes("@") ? fallbackIdentity.trim() : undefined),
      message: parsed.message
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
          return login ? `login=${login}; xfss=${xfss}` : `xfss=${xfss}`;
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
      return DDOWNLOAD_WEB_UA;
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
          onAuthenticated?.(status, cookieHeader);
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
