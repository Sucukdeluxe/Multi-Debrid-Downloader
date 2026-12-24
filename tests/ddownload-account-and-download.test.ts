import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkAllDebridAccounts, checkDdownloadAccount } from "../src/main/account-check";
import { applyAccountCommand, validateAccountCredentialCheckInput } from "../src/main/account-commands";
import { sanitizeAccountStatusText } from "../src/main/account-status-sanitizer";
import { defaultSettings } from "../src/main/constants";
import { checkDdownloadOnline, DebridService } from "../src/main/debrid";
import { DDOWNLOAD_ACCOUNT_ID, parseBareDdownloadXfssValue, parseDdownloadAccountHtml, parseDdownloadCookieInput, probeDdownloadCookieHeader, resetDdownloadSrvCacheForTests, sanitizeElectronUserAgent } from "../src/main/ddownload-web";
import { DownloadManager } from "../src/main/download-manager";
import { ExtractionStatusTracker } from "../src/main/extraction-status-tracker";
import {
  computeRarChunkBatchBudget,
  extractPackageArchives,
  groupRarEntriesIntoAtomicUnits,
  parseRarTechnicalListing,
  sortArchiveCandidatesSmallestFirst
} from "../src/main/extractor";
import { createRendererAccounts } from "../src/main/renderer-state";
import { createStoragePaths, emptySession, type StoragePaths } from "../src/main/storage";

const tempDirs: string[] = [];

function createTempStoragePaths(): StoragePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-ddownload-test-"));
  tempDirs.push(root);
  return createStoragePaths(root);
}

afterEach(() => {
  resetDdownloadSrvCacheForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("DDownload cookie parsing and account HTML parsing", () => {
  it("extracts xfss and login cookies from JSON exports and raw strings", () => {
    expect(parseDdownloadCookieInput("plainSecretPassword123")).toBe("");
    expect(parseDdownloadCookieInput("xfss=abc123def")).toBe("xfss=abc123def");
    expect(parseDdownloadCookieInput("Cookie: login=alice; xfss=tok987; lang=english")).toBe("login=alice; xfss=tok987");
    const jsonCookies = JSON.stringify([
      { domain: ".ddownload.com", name: "login", value: "alice" },
      { domain: ".ddownload.com", name: "xfss", value: "tok_json_1" },
      { domain: ".other.example", name: "xfss", value: "ignored" }
    ], null, 2);
    expect(parseDdownloadCookieInput(jsonCookies)).toBe("login=alice; xfss=tok_json_1");
    expect(sanitizeElectronUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) multi-debrid-downloader/2.0.211 Chrome/146.0.7680.12 Electron/45.0.0 Safari/537.36"
    )).toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.7680.12 Safari/537.36");
    expect(parseBareDdownloadXfssValue("a1b2c3d4e5f67890")).toBe("xfss=a1b2c3d4e5f67890");
    expect(parseBareDdownloadXfssValue("short123")).toBe("");
    expect(parseBareDdownloadXfssValue("secret-pass-with-dash")).toBe("");
  });

  it("parses active premium, free, and logged-out account pages including redirect my_account inputs", () => {
    const now = Date.parse("2026-12-23T08:00:00Z");
    const premiumHtml = `
      <html><body>
        <a href="/?op=logout">Logout</a>
        <input name="usr_login" value="alice_dd" />
        <input name="usr_email" value="alice@example.test" />
        <div>Premium account expire: 2027-01-22 12:00:00</div>
      </body></html>
    `;
    const premium = parseDdownloadAccountHtml(premiumHtml, now);
    expect(premium.valid).toBe(true);
    expect(premium.isPremium).toBe(true);
    expect(premium.username).toBe("alice_dd");
    expect(premium.email).toBe("alice@example.test");
    expect(premium.message).toMatch(/Premium noch \d+ Tage/);

    const freeHtml = `
      <html><body>
        <a href="/?op=logout">Logout</a>
        <input name="usr_login" value="free_user" />
        <div>Account type: Free</div>
      </body></html>
    `;
    const free = parseDdownloadAccountHtml(freeHtml, now);
    expect(free.valid).toBe(true);
    expect(free.isPremium).toBe(false);
    expect(free.message).toContain("Kein Premium");

    const redirectedLoginHtml = `
      <html><body>
        <form>
          <input name="op" value="login" />
          <input name="redirect" value="https://ddownload.com/?op=my_account" />
          Enter your username or email
        </form>
      </body></html>
    `;
    const loggedOut = parseDdownloadAccountHtml(redirectedLoginHtml, now);
    expect(loggedOut.valid).toBe(false);
    expect(loggedOut.message).toContain("Sitzung abgelaufen");
  });
});

describe("DDownload account check, validation, sanitizer, and renderer state", () => {
  it("reports Cloudflare Turnstile and HTTP 403 proxy block clearly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `<html><form><div class="cf-turnstile" data-sitekey="0xtest"></div></form></html>`,
      { status: 200, headers: { "content-type": "text/html" } }
    )));
    const turnstile = await checkDdownloadAccount("user@example.test", "secret-pass");
    expect(turnstile.valid).toBe(false);
    expect(turnstile.accountId).toBe(DDOWNLOAD_ACCOUNT_ID);
    expect(turnstile.message).toContain("Browser-Login erforderlich");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html><title>403 Forbidden</title></html>", { status: 403 })));
    const blocked = await checkDdownloadAccount("user@example.test", "secret-pass");
    expect(blocked.valid).toBe(false);
    expect(blocked.message).toContain("HTTP 403");
  });

  it("checks DDownload inside checkAllDebridAccounts using browser session or xfss cookie", async () => {
    const now = Date.parse("2026-12-23T08:00:00Z");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `<html><a href="/?op=logout">Logout</a><input name="usr_login" value="papa" /><input name="usr_email" value="user@example.test" /><div>Premium account expire: 2027-02-01 00:00:00</div></html>`,
      { status: 200, headers: { "content-type": "text/html" } }
    )));
    const settings = {
      ...defaultSettings(),
      ddownloadLogin: "user@example.test",
      ddownloadPassword: "xfss=valid_cookie_token"
    };
    const results = await checkAllDebridAccounts(settings, undefined, undefined, "active");
    const dd = results.find((entry) => entry.provider === "ddownload");
    expect(dd).toBeDefined();
    expect(dd?.valid).toBe(true);
    expect(dd?.isPremium).toBe(true);
    expect(dd?.accountId).toBe(DDOWNLOAD_ACCOUNT_ID);

    const probed = await checkAllDebridAccounts(
      { ...defaultSettings(), ddownloadLogin: "user@example.test", ddownloadPassword: "normal-password" },
      undefined,
      undefined,
      "all",
      async () => ({
        accountId: DDOWNLOAD_ACCOUNT_ID,
        provider: "ddownload",
        label: "DDownload",
        maskedLogin: "user@example.test",
        valid: true,
        isPremium: true,
        premiumUntilMs: now + 10 * 24 * 60 * 60 * 1000,
        message: "Premium noch 10 Tage",
        checkedAt: now
      })
    );
    expect(probed.some((entry) => entry.provider === "ddownload" && entry.valid && entry.isPremium)).toBe(true);
  });

  it("attaches sanitized status to renderer account, redacts xfss, and normalizes multi-line JSON cookie commands", () => {
    const now = Date.parse("2026-12-23T08:00:00Z");
    const jsonCookie = JSON.stringify([
      { domain: ".ddownload.com", name: "login", value: "alice" },
      { domain: ".ddownload.com", name: "xfss", value: "super_secret_xfss_999" }
    ], null, 2);
    const created = applyAccountCommand(defaultSettings(), {
      action: "create",
      kind: "ddownload-login",
      identity: "",
      secret: jsonCookie
    });
    expect(created.settings.ddownloadLogin).toBe("alice");
    expect(created.settings.ddownloadPassword).toBe("login=alice; xfss=super_secret_xfss_999");

    const withStatus = {
      ...created.settings,
      debridAccountStatuses: {
        [DDOWNLOAD_ACCOUNT_ID]: {
          accountId: DDOWNLOAD_ACCOUNT_ID,
          provider: "ddownload" as const,
          label: "DDownload",
          maskedLogin: "alice",
          valid: true,
          isPremium: true,
          premiumUntilMs: now + 20 * 24 * 60 * 60 * 1000,
          username: "alice",
          message: "Premium noch 20 Tage",
          checkedAt: now
        }
      }
    };
    const accounts = createRendererAccounts(withStatus);
    const ddAccount = accounts.find((entry) => entry.kind === "ddownload-login");
    expect(ddAccount?.status?.valid).toBe(true);
    expect(ddAccount?.status?.isPremium).toBe(true);
    expect(ddAccount?.status?.message).toBe("Premium noch 20 Tage");

    expect(sanitizeAccountStatusText("Cookie error xfss=abc123xyz987 failed", [])).toBe("Cookie error xfss=[geschützt] failed");
    expect(() => validateAccountCredentialCheckInput({ kind: "ddownload-login", accountId: "wrong-id" })).toThrow();
    expect(validateAccountCredentialCheckInput({ kind: "ddownload-login", accountId: DDOWNLOAD_ACCOUNT_ID }).accountId).toBe(DDOWNLOAD_ACCOUNT_ID);
  });
});

describe("DDownload standalone unrestrict and error preservation", () => {
  it("unrestricts DDownload links standalone with 0 active Real-Debrid accounts and providerOrder=['realdebrid']", async () => {
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get("cookie")).toContain("xfss=session_tok_1");
      if (init?.method === "POST") {
        return new Response("", {
          status: 302,
          headers: { location: "https://s99.dstorage.org/d/xyz/sample.part01.rar" }
        });
      }
      expect(url).toBe("https://ddownload.com/1qk7uhgwr057");
      return new Response(
        `<html><h2 class="dk-dl-name">sample.part01.rar</h2><span class="dk-dl-size">1.5 GB</span><input name="id" value="1qk7uhgwr057" /><input name="rand" value="r123" /></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    });
    vi.stubGlobal("fetch", fetcher);

    const service = new DebridService(
      {
        ...defaultSettings(),
        providerOrder: ["realdebrid"],
        providerPrimary: "realdebrid",
        autoProviderFallback: true,
        realDebridApiTokens: "rda_1|tok_one\nrda_2|tok_two",
        realDebridDisabledAccountIds: ["rda_1", "rda_2"],
        ddownloadLogin: "user@example.test",
        ddownloadPassword: "normal-password"
      },
      { ddownloadWebCookieProvider: async () => "login=user; xfss=session_tok_1" }
    );
    const result = await service.unrestrictLink("https://ddownload.com/1qk7uhgwr057");
    expect(result.provider).toBe("ddownload");
    expect(result.directUrl).toBe("https://s99.dstorage.org/d/xyz/sample.part01.rar");
    expect(result.fileName).toBe("sample.part01.rar");
    expect(result.bypassProxySegments).toBe(true);
    expect(result.skipTlsVerify).toBe(true);
    expect(result.fileSize).toBeGreaterThan(1_000_000_000);
  });

  it("accepts a bare 16-char alphanumeric xfss value in both checkDdownloadAccount and DdownloadClient.unrestrictLink", async () => {
    const bareToken = "a1b2c3d4e5f67890";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes("op=my_account")) {
        expect(headers.get("cookie")).toBe(`xfss=${bareToken}`);
        return new Response(
          `<html><a href="/?op=logout">Logout</a><input name="usr_login" value="papa" /><div>Premium account expire: 2027-02-01 00:00:00</div></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (init?.method === "POST") {
        expect(headers.get("cookie")).toBe(`xfss=${bareToken}`);
        return new Response("", {
          status: 302,
          headers: { location: "https://s99.dstorage.org/d/xyz/bare_cookie.part01.rar" }
        });
      }
      expect(headers.get("cookie")).toBe(`xfss=${bareToken}`);
      return new Response(
        `<html><h2 class="dk-dl-name">bare_cookie.part01.rar</h2><span class="dk-dl-size">1.00 GB</span><input name="id" value="1qk7uhgwr057" /><input name="rand" value="r999" /></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }));

    const status = await checkDdownloadAccount("user@example.test", bareToken, undefined, Date.parse("2026-12-23T08:00:00Z"));
    expect(status.valid).toBe(true);
    expect(status.isPremium).toBe(true);
    expect(status.username).toBe("papa");

    const service = new DebridService({
      ...defaultSettings(),
      providerOrder: ["realdebrid"],
      providerPrimary: "realdebrid",
      autoProviderFallback: true,
      realDebridApiTokens: "rda_1|tok_one",
      realDebridDisabledAccountIds: ["rda_1"],
      ddownloadLogin: "user@example.test",
      ddownloadPassword: bareToken
    });
    const result = await service.unrestrictLink("https://ddownload.com/1qk7uhgwr057");
    expect(result.provider).toBe("ddownload");
    expect(result.directUrl).toBe("https://s99.dstorage.org/d/xyz/bare_cookie.part01.rar");
    expect(result.fileName).toBe("bare_cookie.part01.rar");
  });

  it("surfaces real DDownload error instead of 'Kein Debrid-Provider konfiguriert' when 0 Real-Debrid accounts are active", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>403 Forbidden</html>", { status: 403 })));
    const service = new DebridService(
      {
        ...defaultSettings(),
        providerOrder: ["realdebrid"],
        providerPrimary: "realdebrid",
        autoProviderFallback: true,
        realDebridApiTokens: "rda_1|tok_one\nrda_2|tok_two",
        realDebridDisabledAccountIds: ["rda_1", "rda_2"],
        ddownloadLogin: "user@example.test",
        ddownloadPassword: "normal-password"
      }
    );
    await expect(service.unrestrictLink("https://ddownload.com/1qk7uhgwr057")).rejects.toThrow(/HTTP 403/i);
    await expect(service.unrestrictLink("https://ddownload.com/1qk7uhgwr057")).rejects.not.toThrow(/Kein Debrid-Provider konfiguriert/i);
  });
});

describe("DDownload online check 429 retry and background availability checks", () => {
  it("retries HTTP 429 in checkDdownloadOnline and resolves filename and size", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response(
        `<html><div class="dk-dl-icon" data-fn="Movie.2026.part01.rar"></div><h2 class="dk-dl-name">Movie.2026.part01.rar</h2><p class="dk-dl-size">1.00 GB</p></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }));
    const result = await checkDdownloadOnline("https://ddownload.com/1qk7uhgwr057");
    expect(calls).toBe(2);
    expect(result).not.toBeNull();
    expect(result?.online).toBe(true);
    expect(result?.fileName).toBe("Movie.2026.part01.rar");
    expect(result?.fileSizeBytes).toBeGreaterThan(900_000_000);
  });

  it("resolves unchecked DDownload items in background pass, preserves undefined on failure or shutdown, and resolves expected provider", async () => {
    const storagePaths = createTempStoragePaths();
    const settings = {
      ...defaultSettings(),
      outputDir: storagePaths.baseDir,
      providerOrder: ["realdebrid" as const],
      providerPrimary: "realdebrid" as const,
      realDebridApiTokens: "rda_1|tok_one",
      realDebridDisabledAccountIds: ["rda_1"],
      ddownloadLogin: "user@example.test",
      ddownloadPassword: "xfss=valid_cookie_token"
    };

    const failFetch = vi.fn(async () => new Response("<html>403 Forbidden</html>", { status: 403 }));
    vi.stubGlobal("fetch", failFetch);

    const manager = new DownloadManager(settings, emptySession(), storagePaths, { enableBackgroundAvailabilityChecks: false });
    try {
      manager.addPackages([{ name: "DD-Test", links: ["https://ddownload.com/1qk7uhgwr057"] }]);
      await new Promise((resolve) => setTimeout(resolve, 40));

      const sessionBefore = manager.getSession();
      const itemId = Object.keys(sessionBefore.items)[0];
      const itemBefore = sessionBefore.items[itemId];
      expect(itemBefore.onlineStatus).toBeUndefined();

      const internal = manager as unknown as {
        getExpectedProviderForItem: (item: typeof itemBefore) => string | null;
        runBackgroundAvailabilityPass: () => Promise<void>;
        stopBackgroundAvailabilityChecks: () => void;
      };
      expect(internal.getExpectedProviderForItem(itemBefore)).toBe("ddownload");

      await internal.runBackgroundAvailabilityPass();
      expect(manager.getSession().items[itemId].onlineStatus).toBeUndefined();

      manager.getSession().items[itemId].onlineCheckedAt = 0;
      vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })));
      const abortedPass = internal.runBackgroundAvailabilityPass();
      await new Promise((resolve) => setTimeout(resolve, 10));
      internal.stopBackgroundAvailabilityChecks();
      await abortedPass;
      expect(manager.getSession().items[itemId].onlineStatus).toBeUndefined();

      manager.getSession().items[itemId].onlineCheckedAt = 0;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        `<html><div class="dk-dl-icon" data-fn="Resolved.Release.part01.rar"></div><h2 class="dk-dl-name">Resolved.Release.part01.rar</h2><p class="dk-dl-size">2.50 GB</p></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )));

      await internal.runBackgroundAvailabilityPass();
      const resolved = manager.getSession().items[itemId];
      expect(resolved.onlineStatus).toBe("online");
      expect(resolved.fileName).toBe("Resolved.Release.part01.rar");
      expect(resolved.totalBytes).toBeGreaterThan(2_000_000_000);
    } finally {
      manager.prepareForShutdown();
    }
  });
});

describe("DDownload live DOM v2, srv flapping, filename preservation, HTML guard, and disk-wait", () => {
  it("parses live DDownload Einstellungen v2 EN and DE HTML without Free-trial false positives", () => {
    const now = Date.parse("2026-12-23T08:00:00Z");
    const liveEnHtml = `
      <html><head><title>My Account - DDownload</title></head><body>
        <div class="ma-dashboard st st-cl">
          <a class="st-top nosub out" href="/logout">Logout</a>
          <section id="sec-profile">
            <label>Username</label><input type="text" readonly value="papa_dd" />
            <input type="email" id="settings_usr_email" value="papa@example.test" />
          </section>
          <section id="sec-plan">
            <div class="st-row-t st-plan-now">
              <span class="ma-ultimate-pill ma-ultra-pill">Ultra</span>
              <small>Active until <b>27 December 2026</b></small>
            </div>
          </section>
          <section id="sec-subscriptions">
            <div>Free trial</div>
            <div>Next billing date: 25 December 2026</div>
          </section>
        </div>
      </body></html>
    `;
    const parsedEn = parseDdownloadAccountHtml(liveEnHtml, now);
    expect(parsedEn.valid).toBe(true);
    expect(parsedEn.isPremium).toBe(true);
    expect(parsedEn.username).toBe("papa_dd");
    expect(parsedEn.email).toBe("papa@example.test");
    expect(parsedEn.message).toBe("Premium noch 4 Tage");

    const liveDeHtml = `
      <html><head><title>Mein Konto - DDownload</title></head><body>
        <div class="ma-dashboard st st-cl">
          <a href="/logout">Abmelden</a>
          <label>Benutzername</label><input type="text" readonly value="papa_de" />
          <input id="settings_usr_email" type="email" value="de@example.test" />
          <div class="st-row-t st-plan-now">
            <span class="ma-ultimate-pill ma-ultra-pill">Ultra</span>
            <small>Aktiv bis <b>3. März 2027</b></small>
          </div>
        </div>
      </body></html>
    `;
    const parsedDe = parseDdownloadAccountHtml(liveDeHtml, now);
    expect(parsedDe.valid).toBe(true);
    expect(parsedDe.isPremium).toBe(true);
    expect(parsedDe.username).toBe("papa_de");
    expect(parsedDe.email).toBe("de@example.test");
    expect(parsedDe.message).toMatch(/Premium noch \d+ Tage/);
  });

  it("retries 302 login flaps from bad srv, pins good srv, blocks cross-host redirects, and checks bare xfss without login", async () => {
    const now = Date.parse("2026-12-23T08:00:00Z");
    let calls = 0;
    const seenCookies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => {
      calls += 1;
      const cookie = new Headers(init?.headers).get("cookie") || "";
      seenCookies.push(cookie);
      if (calls <= 2) {
        return new Response("", {
          status: 302,
          headers: { location: "https://ddownload.com/login.html", "set-cookie": "srv=bad_node; Path=/" }
        });
      }
      return new Response(
        `<html><title>My Account - DDownload</title><a href="/logout">Logout</a><div class="st-row-t st-plan-now"><span class="ma-ultra-pill">Ultra</span><small>Active until <b>27 December 2026</b></small></div></html>`,
        { status: 200, headers: { "content-type": "text/html", "set-cookie": "srv=good_node; Path=/" } }
      );
    }));

    const first = await probeDdownloadCookieHeader("xfss=tok_srv_test_1234", "", undefined, now);
    expect(first.valid).toBe(true);
    expect(first.isPremium).toBe(true);
    expect(calls).toBe(3);

    const second = await probeDdownloadCookieHeader("xfss=tok_srv_test_1234", "", undefined, now);
    expect(second.valid).toBe(true);
    expect(calls).toBe(4);
    expect(seenCookies[3]).toContain("srv=good_node");

    const allChecked = await checkAllDebridAccounts({
      ...defaultSettings(),
      ddownloadLogin: "",
      ddownloadPassword: "a1b2c3d4e5f67890"
    }, undefined, undefined, "active");
    expect(allChecked.some((entry) => entry.provider === "ddownload" && entry.valid && entry.isPremium)).toBe(true);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("", {
      status: 302,
      headers: { location: "https://evil.example/steal" }
    })));
    const crossHost = await probeDdownloadCookieHeader("xfss=tok_cross_123456", "", undefined, now);
    expect(crossHost.valid).toBe(false);
  });

  it("extracts zeuscdn.org:183 filename on 302, rejects ?op=payments redirects, and retries without losing xfss", async () => {
    let postCalls = 0;
    const seenPostCookies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const cookie = new Headers(init?.headers).get("cookie") || "";
      if (init?.method === "POST") {
        postCalls += 1;
        seenPostCookies.push(cookie);
        if (postCalls <= 2) {
          return new Response("", {
            status: 302,
            headers: { location: "https://ddownload.com/?op=payments" }
          });
        }
        return new Response("", {
          status: 302,
          headers: {
            location: "https://gnnmb-2q1md-iyzmu-1bhu0.zeuscdn.org:183/d/br6c64bxzmipacme2avw/12.12.12.S01E01.part04.rar",
            "set-cookie": "srv=good_dl; Path=/"
          }
        });
      }
      expect(url).toBe("https://ddownload.com/ewq7jjugpr17");
      return new Response(`<html><input name="id" value="ewq7jjugpr17" /><input name="rand" value="r1" /></html>`, {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    }));

    const service = new DebridService({
      ...defaultSettings(),
      providerOrder: ["realdebrid"],
      realDebridApiTokens: "rda_1|tok",
      realDebridDisabledAccountIds: ["rda_1"],
      ddownloadLogin: "user@example.test",
      ddownloadPassword: "xfss=valid_tok_payments"
    });
    const result = await service.unrestrictLink("https://ddownload.com/ewq7jjugpr17");
    expect(postCalls).toBe(3);
    expect(seenPostCookies.every((c) => c.includes("xfss=valid_tok_payments"))).toBe(true);
    expect(result.directUrl).toContain("zeuscdn.org:183");
    expect(result.fileName).toBe("12.12.12.S01E01.part04.rar");

    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(
          `<html><a class="btn-download" href="https://ddownload.com/?op=payments">Upgrade</a><a href="https://node1.zeuscdn.org:183/d/abc12345678901234567890/file.part01.rar">DL</a></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      return new Response(`<html><input name="id" value="ewq7jjugpr17" /><input name="rand" value="r2" /></html>`, {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    }));
    const htmlResolved = await service.unrestrictLink("https://ddownload.com/ewq7jjugpr17");
    expect(htmlResolved.directUrl).toBe("https://node1.zeuscdn.org:183/d/abc12345678901234567890/file.part01.rar");
    expect(htmlResolved.fileName).toBe("file.part01.rar");
  });

  it("rejects text/html responses, purges poisoned HTML partial files before Range resume, preserves .rar names, and avoids false Warte auf Festplatte", async () => {
    const storagePaths = createTempStoragePaths();
    const settings = {
      ...defaultSettings(),
      outputDir: storagePaths.baseDir,
      providerOrder: ["realdebrid" as const],
      realDebridApiTokens: "rda_1|tok_one",
      realDebridDisabledAccountIds: ["rda_1"],
      ddownloadLogin: "user@example.test",
      ddownloadPassword: "xfss=valid_tok_dl"
    };

    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 403 })));
    const manager = new DownloadManager(settings, emptySession(), storagePaths, { enableBackgroundAvailabilityChecks: false });
    try {
      manager.addPackages([{ name: "DD-File", links: ["https://ddownload.com/ewq7jjugpr17"] }]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const session = manager.getSession();
      const itemId = Object.keys(session.items)[0];
      const item = session.items[itemId];
      item.fileName = "12.12.12.S01E01.part04.rar";
      const targetPath = path.join(storagePaths.baseDir, item.fileName);
      item.targetPath = targetPath;

      const htmlPage = `<script>console.log("main = main2");</script>\n<!doctype html><html><title>Pricing - DDownload</title></html>`;
      fs.writeFileSync(targetPath, htmlPage.repeat(50));
      item.downloadedBytes = fs.statSync(targetPath).size;

      const internal = manager as unknown as {
        downloadToFile: (
          active: {
            itemId: string;
            packageId: string;
            abortController: AbortController;
            abortReason: string;
            lastProgressAt: number;
            blockedOnDiskWrite?: boolean;
            blockedOnDiskSince?: number;
          },
          directUrl: string,
          dest: string,
          knownTotal: number | null,
          skipTlsVerify?: boolean,
          pLabel?: string,
          bypassProxySegments?: boolean
        ) => Promise<{ resumable: boolean }>;
      };

      const active: {
        itemId: string;
        packageId: string;
        abortController: AbortController;
        abortReason: string;
        lastProgressAt: number;
        blockedOnDiskWrite?: boolean;
        blockedOnDiskSince?: number;
      } = {
        itemId,
        packageId: item.packageId,
        abortController: new AbortController(),
        abortReason: "",
        lastProgressAt: Date.now()
      };

      vi.stubGlobal("fetch", vi.fn(async () => new Response(htmlPage, {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" }
      })));
      await expect(internal.downloadToFile(active, "https://ddownload.com/?op=payments", targetPath, 1024, true, "DDownload", true))
        .rejects.toThrow(/direct_link_retry_exhausted:unexpected_html_response/);
      expect(fs.existsSync(targetPath)).toBe(false);

      fs.writeFileSync(targetPath, htmlPage);
      item.downloadedBytes = Buffer.byteLength(htmlPage);
      const rarBytes = Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), Buffer.alloc(64 * 1024, 0x41)]);
      let seenRange: string | null = null;
      vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => {
        seenRange = new Headers(init?.headers).get("range");
        return new Response(rarBytes, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(rarBytes.length),
            "content-disposition": `attachment; filename="ewq7jjugpr17"`,
            "accept-ranges": "bytes"
          }
        });
      }));

      await internal.downloadToFile(active, "https://node1.zeuscdn.org:183/d/tok/12.12.12.S01E01.part04.rar", targetPath, rarBytes.length, true, "DDownload", true);
      expect(seenRange).toBeNull();
      expect(item.fileName).toBe("12.12.12.S01E01.part04.rar");
      expect(item.fullStatus).not.toBe("Warte auf Festplatte");
      expect(Boolean(active.blockedOnDiskWrite)).toBe(false);
      const saved = fs.readFileSync(targetPath);
      expect(saved.subarray(0, 6).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]))).toBe(true);
      expect(saved.length).toBe(rarBytes.length);
    } finally {
      manager.prepareForShutdown();
    }
  });

  it("parses DDownload Premium-Only dpo-file-card filename and size", async () => {
    const html = `<!doctype html><html><body>
      <div class="dpo-file-card">
        <div class="dpo-file-name">108BD-CFS01.part07.rar</div>
        <div class="dpo-file-size">2.00 GB</div>
        <div class="dpo-premium-badge">Ultimate content</div>
      </div>
    </body></html>`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=UTF-8" }
    })));
    const result = await checkDdownloadOnline("https://ddownload.com/vi8eg25l7816");
    expect(result).toEqual({
      online: true,
      fileName: "108BD-CFS01.part07.rar",
      fileSizeBytes: 2 * 1024 * 1024 * 1024
    });
  });

  it("includes DDownload availability and size updates immediately in delta snapshots while downloads are running", () => {
    const storagePaths = createTempStoragePaths();
    const settings = { ...defaultSettings(), outputDir: storagePaths.baseDir };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 403 })));
    const manager = new DownloadManager(settings, emptySession(), storagePaths, { enableBackgroundAvailabilityChecks: false });
    try {
      manager.addPackages([{ name: "DeltaPkg", links: ["https://ddownload.com/vi8eg25l7816/108BD-CFS01.part07.rar"] }]);
      const full = manager.getSnapshotForEmit(true);
      expect(full.payloadKind).toBe("full");
      const itemId = Object.keys(full.session.items)[0];
      const internal = manager as unknown as {
        session: { running: boolean; items: Record<string, { id: string; packageId: string; url: string; fileName: string; totalBytes: number | null; onlineStatus?: string }> };
        applyDdownloadCheckResult: (item: unknown, result: { online: boolean; fileName: string; fileSizeBytes: number | null }) => void;
      };
      internal.session.running = true;
      internal.applyDdownloadCheckResult(internal.session.items[itemId], {
        online: true,
        fileName: "108BD-CFS01.part07.rar",
        fileSizeBytes: 2 * 1024 * 1024 * 1024
      });
      const delta = manager.getSnapshotForEmit(false);
      expect(delta.payloadKind).toBe("delta");
      expect(delta.session.items[itemId]?.onlineStatus).toBe("online");
      expect(delta.session.items[itemId]?.totalBytes).toBe(2 * 1024 * 1024 * 1024);
    } finally {
      manager.prepareForShutdown();
    }
  });

  it("switches the status from Passwort prüfen to Entpacken XX% as soon as extraction progress starts", () => {
    const tracker = new ExtractionStatusTracker(1);
    const status = (update: object) => tracker.update("108BD-CFS01.part01.rar", {
      current: 0, total: 1, percent: 0, archivePercent: 0, archiveName: "108BD-CFS01.part01.rar", phase: "extracting", ...update
    }, 1).itemStatus;

    expect(status({ activity: "password", percentKnown: false, passwordAttempt: 1, passwordTotal: 6 })).toMatchObject({ phase: "extract_password", attempt: 1, maxAttempts: 6 });
    expect(status({ activity: "extracting", percentKnown: false })).toEqual({ phase: "extracting", name: "108BD-CFS01.part01.rar", since: 1 });
    expect(status({ activity: "extracting", percentKnown: true, archivePercent: 48 })).toMatchObject({ phase: "extracting", percent: 48 });
    expect(status({ activity: "extracting", percentKnown: true, archivePercent: 99 })).toMatchObject({ phase: "extracting", percent: 99 });
  });

  it("extracts triple-nested archives depth-first right after each outer archive before the next outer archive", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-nested-hybrid-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    const leaf1 = new AdmZip();
    leaf1.addFile("Episode01.mkv", Buffer.from("MKV_DATA_EP01"));
    const mid1 = new AdmZip();
    mid1.addFile("Ep01Inner/Episode01.zip", leaf1.toBuffer());
    const outer1 = new AdmZip();
    outer1.addFile("Season01/Mid01.zip", mid1.toBuffer());
    const outer1Path = path.join(packageDir, "Season01.zip");
    outer1.writeZip(outer1Path);

    const leaf2 = new AdmZip();
    leaf2.addFile("Episode02.mkv", Buffer.from("MKV_DATA_EP02"));
    const outer2 = new AdmZip();
    outer2.addFile("Season02/Episode02.zip", leaf2.toBuffer());
    const outer2Path = path.join(packageDir, "Season02.zip");
    outer2.writeZip(outer2Path);

    const events: string[] = [];
    const keyOf = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outer1Path), keyOf(outer2Path)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 1,
      onProgress: (p) => {
        if (p.archiveDone && p.archiveSuccess && p.archiveName) {
          events.push(`outer-done:${p.archiveName}`);
        }
      },
      onNestedArchiveExtracted: async (archivePath) => {
        events.push(`leaf-done:${path.basename(archivePath)}`);
      }
    });

    expect(result.failed).toBe(0);
    expect(result.extracted).toBeGreaterThanOrEqual(5);
    expect(events).toEqual([
      "leaf-done:Episode01.zip",
      "outer-done:Season01.zip",
      "leaf-done:Episode02.zip",
      "outer-done:Season02.zip"
    ]);
    expect(fs.readFileSync(path.join(targetDir, "Season01", "Ep01Inner", "Episode01.mkv"), "utf8")).toBe("MKV_DATA_EP01");
    expect(fs.readFileSync(path.join(targetDir, "Season02", "Episode02.mkv"), "utf8")).toBe("MKV_DATA_EP02");
    expect(fs.existsSync(path.join(targetDir, "Season01", "Mid01.zip"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "Season01", "Ep01Inner", "Episode01.zip"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "Season02", "Episode02.zip"))).toBe(false);
  });

  it("drains pending nested archives before per-archive disk checks and auto-serializes under tight free space with cleanupMode=delete", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-disk-order-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(path.join(targetDir, "ExistingSeason"), { recursive: true });

    const makeIncompressible = (size: number, seed: number): Buffer => {
      const buf = Buffer.alloc(size);
      let state = seed >>> 0;
      for (let i = 0; i < size; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        buf[i] = (state >>> 24) & 0xff;
      }
      return buf;
    };

    const nestedZip = new AdmZip();
    nestedZip.addFile("PreExistingS01E01.mkv", makeIncompressible(32 * 1024, 11));
    const pendingNestedPath = path.join(targetDir, "ExistingSeason", "PreExistingS01E01.zip");
    nestedZip.writeZip(pendingNestedPath);

    const outer1 = new AdmZip();
    outer1.addFile("Season03/S03E01.mkv", makeIncompressible(200 * 1024, 22));
    const outer1Path = path.join(packageDir, "Season03.zip");
    outer1.writeZip(outer1Path);

    const outer2 = new AdmZip();
    outer2.addFile("Season04/S04E01.mkv", makeIncompressible(200 * 1024, 33));
    const outer2Path = path.join(packageDir, "Season04.zip");
    outer2.writeZip(outer2Path);

    const size1 = fs.statSync(outer1Path).size;
    const size2 = fs.statSync(outer2Path).size;
    const freeBytes = Math.ceil(Math.max(size1, size2) * 1.25);
    expect(freeBytes).toBeLessThan(Math.ceil((size1 + size2) * 1.1));

    vi.spyOn(fs.promises, "statfs").mockResolvedValue({
      type: 0,
      bsize: 1,
      blocks: freeBytes * 2,
      bfree: freeBytes,
      bavail: freeBytes,
      files: 1000,
      ffree: 1000
    });

    const events: string[] = [];
    const activeOuter = new Set<string>();
    let maxConcurrentOuter = 0;
    const keyOf = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outer1Path), keyOf(outer2Path)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 2,
      onProgress: (p) => {
        if (!p.archiveName || p.archiveName.startsWith("nested:") || p.phase !== "extracting") return;
        if (p.archiveDone) {
          activeOuter.delete(p.archiveName);
          if (p.archiveSuccess) events.push(`outer-done:${p.archiveName}`);
        } else if (!activeOuter.has(p.archiveName)) {
          activeOuter.add(p.archiveName);
          maxConcurrentOuter = Math.max(maxConcurrentOuter, activeOuter.size);
          events.push(`outer-start:${p.archiveName}`);
        }
      },
      onNestedArchiveExtracted: async (archivePath) => {
        events.push(`nested-done:${path.basename(archivePath)}`);
      },
      onOuterArchiveExtracted: async (archivePath) => {
        events.push(`outer-cleanup:${path.basename(archivePath)}`);
        fs.rmSync(archivePath, { force: true });
      }
    });

    expect(result.failed).toBe(0);
    expect(result.extracted).toBe(3);
    expect(maxConcurrentOuter).toBe(1);
    expect(events[0]).toBe("nested-done:PreExistingS01E01.zip");
    expect(events.slice(1)).toEqual([
      "outer-start:Season03.zip",
      "outer-cleanup:Season03.zip",
      "outer-done:Season03.zip",
      "outer-start:Season04.zip",
      "outer-cleanup:Season04.zip",
      "outer-done:Season04.zip"
    ]);
    expect(fs.existsSync(pendingNestedPath)).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "ExistingSeason", "PreExistingS01E01.mkv"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "Season03", "S03E01.mkv"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "Season04", "S04E01.mkv"))).toBe(true);
  });

  it("awaits onOuterArchiveExtracted before the next outer per-archive disk check and classifies insufficient space as disk_full", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-disk-callback-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    const makeIncompressible = (size: number, seed: number): Buffer => {
      const buf = Buffer.alloc(size);
      let state = seed >>> 0;
      for (let i = 0; i < size; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        buf[i] = (state >>> 24) & 0xff;
      }
      return buf;
    };

    const outer1 = new AdmZip();
    outer1.addFile("Ep1.mkv", makeIncompressible(180 * 1024, 44));
    const outer1Path = path.join(packageDir, "A_First.zip");
    outer1.writeZip(outer1Path);

    const outer2 = new AdmZip();
    outer2.addFile("Ep2.mkv", makeIncompressible(180 * 1024, 55));
    const outer2Path = path.join(packageDir, "B_Second.zip");
    outer2.writeZip(outer2Path);

    const size1 = fs.statSync(outer1Path).size;
    let simulatedFreeBytes = Math.ceil(size1 * 1.25);

    vi.spyOn(fs.promises, "statfs").mockImplementation(async () => ({
      type: 0,
      bsize: 1,
      blocks: size1 * 4,
      bfree: simulatedFreeBytes,
      bavail: simulatedFreeBytes,
      files: 1000,
      ffree: 1000
    }));

    const keyOf = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
    const cleaned: string[] = [];

    const okResult = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outer1Path), keyOf(outer2Path)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 1,
      onProgress: (p) => {
        if (p.archiveDone && p.archiveSuccess && p.archiveName === "A_First.zip") {
          simulatedFreeBytes -= size1;
        }
      },
      onOuterArchiveExtracted: async (archivePath) => {
        cleaned.push(path.basename(archivePath));
        fs.rmSync(archivePath, { force: true });
        simulatedFreeBytes += size1;
      }
    });

    expect(okResult.failed).toBe(0);
    expect(okResult.extracted).toBe(2);
    expect(cleaned).toEqual(["A_First.zip", "B_Second.zip"]);
    expect(fs.existsSync(outer1Path)).toBe(false);
    expect(fs.existsSync(outer2Path)).toBe(false);

    const outer3 = new AdmZip();
    outer3.addFile("Ep3.mkv", makeIncompressible(180 * 1024, 66));
    const outer3Path = path.join(packageDir, "C_TooBig.zip");
    outer3.writeZip(outer3Path);
    simulatedFreeBytes = Math.floor(size1 * 0.5);

    const failures: Array<{ archiveName: string; category: string; suggestRedownload: boolean; errorText: string }> = [];
    const failResult = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outer3Path)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 1,
      onArchiveFailure: (info) => {
        failures.push({
          archiveName: info.archiveName,
          category: info.category,
          suggestRedownload: info.suggestRedownload,
          errorText: info.errorText
        });
      }
    });

    expect(failResult.failed).toBe(1);
    expect(failResult.lastError).toContain("Nicht genug Speicherplatz");
    expect(failures).toHaveLength(1);
    expect(failures[0].archiveName).toBe("C_TooBig.zip");
    expect(failures[0].category).toBe("disk_full");
    expect(failures[0].suggestRedownload).toBe(false);
  });

  it("drains nested archives via drainNestedOnly and via empty outer candidates without touching outer archives", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-drain-nested-only-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(path.join(targetDir, "Season01"), { recursive: true });

    const untouchedOuter = new AdmZip();
    untouchedOuter.addFile("OuterOnly.mkv", Buffer.from("OUTER_STAY"));
    const untouchedOuterPath = path.join(packageDir, "CFS03.zip");
    untouchedOuter.writeZip(untouchedOuterPath);

    const leafA = new AdmZip();
    leafA.addFile("S01E01.mkv", Buffer.from("EP_01_DATA"));
    const midA = new AdmZip();
    midA.addFile("S01E01/S01E01.zip", leafA.toBuffer());
    const nestedAPath = path.join(targetDir, "Season01", "Wrapper01.zip");
    midA.writeZip(nestedAPath);

    const drainedA: string[] = [];
    const resDrainOnly = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      drainNestedOnly: true,
      hybridMode: true,
      onNestedArchiveExtracted: async (archivePath) => {
        drainedA.push(path.basename(archivePath));
      }
    });

    expect(resDrainOnly.failed).toBe(0);
    expect(resDrainOnly.extracted).toBe(2);
    expect(drainedA).toEqual(["S01E01.zip"]);
    expect(fs.existsSync(untouchedOuterPath)).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "OuterOnly.mkv"))).toBe(false);
    expect(fs.existsSync(nestedAPath)).toBe(false);
    expect(fs.readFileSync(path.join(targetDir, "Season01", "S01E01", "S01E01.mkv"), "utf8")).toBe("EP_01_DATA");

    const leafB = new AdmZip();
    leafB.addFile("S01E02.mkv", Buffer.from("EP_02_DATA"));
    const nestedBPath = path.join(targetDir, "Season01", "S01E02.zip");
    leafB.writeZip(nestedBPath);

    const drainedB: string[] = [];
    const resEmptyOnlyArchives = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set<string>(),
      skipPostCleanup: true,
      hybridMode: true,
      onNestedArchiveExtracted: async (archivePath) => {
        drainedB.push(path.basename(archivePath));
      }
    });

    expect(resEmptyOnlyArchives.failed).toBe(0);
    expect(resEmptyOnlyArchives.extracted).toBe(1);
    expect(drainedB).toEqual(["S01E02.zip"]);
    expect(fs.existsSync(untouchedOuterPath)).toBe(true);
    expect(fs.existsSync(nestedBPath)).toBe(false);
    expect(fs.readFileSync(path.join(targetDir, "Season01", "S01E02.mkv"), "utf8")).toBe("EP_02_DATA");
  });

  it("extracts nested multi-level episodes in parallel without colliding or skipping callbacks", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-nested-parallel-"));
    tempDirs.push(tmpRoot);
    const packageDir = path.join(tmpRoot, "dl");
    const targetDir = path.join(tmpRoot, "out");
    const seasonDir = path.join(targetDir, "Season01");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(seasonDir, { recursive: true });

    const episodes = ["S01E01", "S01E02", "S01E03", "S01E04"];
    for (const ep of episodes) {
      const inner = new AdmZip();
      inner.addFile(`${ep}.mkv`, Buffer.from(`DATA_${ep}`));
      const wrapper = new AdmZip();
      wrapper.addFile(`${ep}/${ep}.inner.zip`, inner.toBuffer());
      wrapper.writeZip(path.join(seasonDir, `${ep}.wrapper.zip`));
    }

    const drainedLeaves: string[] = [];
    const res = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      drainNestedOnly: true,
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 2,
      onNestedArchiveExtracted: async (archivePath) => {
        drainedLeaves.push(path.basename(archivePath));
      }
    });

    expect(res.failed).toBe(0);
    expect(res.extracted).toBe(8);
    expect(drainedLeaves.sort()).toEqual(episodes.map((ep) => `${ep}.inner.zip`));
    for (const ep of episodes) {
      expect(fs.existsSync(path.join(seasonDir, `${ep}.wrapper.zip`))).toBe(false);
      expect(fs.existsSync(path.join(seasonDir, ep, `${ep}.inner.zip`))).toBe(false);
      expect(fs.readFileSync(path.join(seasonDir, ep, `${ep}.mkv`), "utf8")).toBe(`DATA_${ep}`);
    }
  });
});

function findLocalRarExe(): string | null {
  const candidates = [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "WinRAR", "Rar.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "WinRAR", "Rar.exe")
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function makeTestIncompressible(size: number, seed: number): Buffer {
  const buf = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

describe("RAR chunked extraction listing parser, grouping, and smallest-first ordering", () => {
  it("parses EN and DE multi-volume RAR5 lt/vt output, deduplicates split entries, detects solid flag, and groups atomic units", () => {
    const enOutput = [
      "Archive: D:\\Downloads\\108BD-CFS04.part01.rar",
      "Details: RAR 5, volume 1",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E01-RSG.part1.rar",
      "        Type: File",
      "        Size: 1073741824",
      " Packed size: 1073741824",
      "       Ratio: 100%",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E01-RSG.part2.rar",
      "        Type: File",
      "        Size: 1073741824",
      " Packed size: 500000000",
      "       Ratio: -->",
      "",
      "Archive: D:\\Downloads\\108BD-CFS04.part02.rar",
      "Details: RAR 5, volume 2",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E01-RSG.part2.rar",
      "        Type: File",
      "        Size: 1073741824",
      " Packed size: 300000000",
      "       Ratio: <->",
      "",
      "Archive: D:\\Downloads\\108BD-CFS04.part03.rar",
      "Details: RAR 5, volume 3",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E01-RSG.part2.rar",
      "        Type: File",
      "        Size: 1073741824",
      " Packed size: 273741824",
      "       Ratio: <--",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E01-RSG.sfv",
      "        Type: File",
      "        Size: 512",
      " Packed size: 512",
      "       Ratio: 100%",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E02-RSG.part1.rar",
      "        Type: File",
      "        Size: 900000000",
      " Packed size: 900000000",
      "       Ratio: 100%",
      "",
      "        Name: 108BD-CFS04\\108BD-ChicagoFireS04E02-RSG.part2.rar",
      "        Type: File",
      "        Size: 850000000",
      " Packed size: 850000000",
      "       Ratio: 100%",
      "",
      "        Name: 108BD-CFS04\\Bonus.mkv",
      "        Type: File",
      "        Size: 50000000",
      " Packed size: 50000000",
      "       Ratio: 100%",
      "",
      "        Name: 108BD-CFS04",
      "        Type: Directory",
      "       mtime: 2026-12-23 10:00:00,000000000",
      ""
    ].join("\n");

    const parsed = parseRarTechnicalListing(enOutput);
    expect(parsed.hasArchiveDetails).toBe(true);
    expect(parsed.isSolid).toBe(false);
    expect(parsed.hasUnsafeLinkEntries).toBe(false);
    expect(parsed.entries).toHaveLength(6);
    expect(parsed.totalBytes).toBe(1073741824 * 2 + 512 + 900000000 + 850000000 + 50000000);

    const groups = groupRarEntriesIntoAtomicUnits(parsed.entries);
    expect(groups).toHaveLength(3);
    expect(groups[0].entries.map((entry) => path.basename(entry.name))).toEqual([
      "108BD-ChicagoFireS04E01-RSG.part1.rar",
      "108BD-ChicagoFireS04E01-RSG.part2.rar",
      "108BD-ChicagoFireS04E01-RSG.sfv"
    ]);
    expect(groups[0].totalBytes).toBe(1073741824 * 2 + 512);
    expect(groups[1].entries.map((entry) => path.basename(entry.name))).toEqual([
      "108BD-ChicagoFireS04E02-RSG.part1.rar",
      "108BD-ChicagoFireS04E02-RSG.part2.rar"
    ]);
    expect(groups[2].entries.map((entry) => path.basename(entry.name))).toEqual(["Bonus.mkv"]);

    const deSolidOutput = [
      "Archiv: C:\\Temp\\solid.part1.rar",
      "Details: RAR 5, solide, Volume 1",
      "",
      "        Name: 108BD-CFS04\\Ep01.mkv",
      "         Art: Datei",
      "       Größe: 40000",
      "     Gepackt: 40000",
      "        Rate: 100%",
      "",
      "        Name: 108BD-CFS04",
      "         Art: Verzeichnis",
      ""
    ].join("\n");
    const parsedDeSolid = parseRarTechnicalListing(deSolidOutput);
    expect(parsedDeSolid.hasArchiveDetails).toBe(true);
    expect(parsedDeSolid.isSolid).toBe(true);
    expect(parsedDeSolid.entries).toEqual([{ name: "108BD-CFS04\\Ep01.mkv", size: 40000 }]);

    const enSolidOutput = "Archive: x.rar\nDetails: RAR 5, solid, volume 1\n\n Name: a.mkv\n Type: File\n Size: 100\n";
    expect(parseRarTechnicalListing(enSolidOutput).isSolid).toBe(true);
    expect(parseRarTechnicalListing("unrecognized output").hasArchiveDetails).toBe(false);

    const gb = 1024 * 1024 * 1024;
    expect(computeRarChunkBatchBudget(57 * gb, 3 * gb)).toBe(12 * gb);
    expect(computeRarChunkBatchBudget(20 * gb, 3 * gb)).toBe(Math.floor(20 * gb * 0.35));
    expect(computeRarChunkBatchBudget(4 * gb, 3 * gb)).toBe(Math.ceil(3 * gb * 1.1));
  });

  it("sorts pending archive candidates smallest-first under tight disk space when cleanupMode=delete", async () => {
    const sorted = sortArchiveCandidatesSmallestFirst(
      ["CFS03.rar", "CFS04.rar", "CFS05.rar", "CFS06.rar"],
      new Map([
        ["CFS03.rar", 64],
        ["CFS04.rar", 60],
        ["CFS05.rar", 65],
        ["CFS06.rar", 90]
      ])
    );
    expect(sorted).toEqual(["CFS04.rar", "CFS03.rar", "CFS05.rar", "CFS06.rar"]);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-smallest-first-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    const bigZip = new AdmZip();
    bigZip.addFile("Big.mkv", makeTestIncompressible(260 * 1024, 101));
    const bigPath = path.join(packageDir, "A_Big.zip");
    bigZip.writeZip(bigPath);

    const smallZip = new AdmZip();
    smallZip.addFile("Small.mkv", makeTestIncompressible(80 * 1024, 102));
    const smallPath = path.join(packageDir, "B_Small.zip");
    smallZip.writeZip(smallPath);

    const mediumZip = new AdmZip();
    mediumZip.addFile("Medium.mkv", makeTestIncompressible(160 * 1024, 103));
    const mediumPath = path.join(packageDir, "C_Medium.zip");
    mediumZip.writeZip(mediumPath);

    const bigSize = fs.statSync(bigPath).size;
    let simulatedFreeBytes = Math.ceil(bigSize * 1.25);

    vi.spyOn(fs.promises, "statfs").mockImplementation(async () => ({
      type: 0,
      bsize: 1,
      blocks: bigSize * 4,
      bfree: simulatedFreeBytes,
      bavail: simulatedFreeBytes,
      files: 1000,
      ffree: 1000
    }));

    const order: string[] = [];
    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 2,
      onOuterArchiveExtracted: async (archivePath) => {
        const size = fs.statSync(archivePath).size;
        order.push(path.basename(archivePath));
        fs.rmSync(archivePath, { force: true });
        simulatedFreeBytes += size;
      }
    });

    expect(result.failed).toBe(0);
    expect(result.extracted).toBe(3);
    expect(order).toEqual(["B_Small.zip", "C_Medium.zip", "A_Big.zip"]);
  });

  const localRarExe = findLocalRarExe();

  it.skipIf(!localRarExe)("extracts non-solid multi-volume RAR5 with nested multi-part episodes in chunks, drains each batch, and deletes outer only at 100%", async () => {
    const rarExe = localRarExe as string;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-chunked-nested-rar-"));
    tempDirs.push(root);
    const buildDir = path.join(root, "build");
    const seasonSrcDir = path.join(buildDir, "108BD-CFS04");
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    const mkvDir = path.join(root, "_mkv");
    fs.mkdirSync(seasonSrcDir, { recursive: true });
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(mkvDir, { recursive: true });

    const episodes = [
      { stem: "108BD-ChicagoFireS04E01-RSG", mkv: "Chicago.Fire.S04E01.mkv", seed: 201 },
      { stem: "108BD-ChicagoFireS04E02 [Ümlaut]-RSG", mkv: "Chicago.Fire.S04E02 [Ümlaut].mkv", seed: 202 },
      { stem: "108BD-ChicagoFireS04E03-RSG", mkv: "Chicago.Fire.S04E03.mkv", seed: 203 },
      { stem: "108BD-ChicagoFireS04E04-RSG", mkv: "Chicago.Fire.S04E04.mkv", seed: 204 }
    ];

    for (const ep of episodes) {
      const epRawDir = path.join(buildDir, `raw_${ep.seed}`);
      fs.mkdirSync(epRawDir, { recursive: true });
      const mkvPath = path.join(epRawDir, ep.mkv);
      fs.writeFileSync(mkvPath, makeTestIncompressible(96 * 1024, ep.seed));
      execFileSync(rarExe, ["a", "-m0", "-v55k", "-ep1", path.join(seasonSrcDir, `${ep.stem}.rar`), mkvPath], { windowsHide: true });
    }

    const outerBase = path.join(packageDir, "108BD-CFS04.rar");
    execFileSync(rarExe, ["a", "-m0", "-v110k", "-ep1", outerBase, seasonSrcDir], { windowsHide: true });
    const outerVolumes = fs.readdirSync(packageDir).filter((name) => /\.rar$/i.test(name)).sort();
    expect(outerVolumes.length).toBeGreaterThanOrEqual(3);
    const outerPart1 = path.join(packageDir, outerVolumes[0]);
    const outerTotalBytes = outerVolumes.reduce((sum, name) => sum + fs.statSync(path.join(packageDir, name)).size, 0);

    let simulatedFreeBytes = Math.floor(outerTotalBytes * 0.85);
    expect(simulatedFreeBytes).toBeLessThan(Math.ceil(outerTotalBytes * 1.1));

    vi.spyOn(fs.promises, "statfs").mockImplementation(async () => ({
      type: 0,
      bsize: 1,
      blocks: outerTotalBytes * 4,
      bfree: simulatedFreeBytes,
      bavail: simulatedFreeBytes,
      files: 1000,
      ffree: 1000
    }));

    const events: string[] = [];
    const premature100Progress: number[] = [];
    const keyOf = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

    const result = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outerPart1)]),
      skipPostCleanup: true,
      packageId: "pkg-chunked-nested",
      hybridMode: true,
      maxParallel: 2,
      onProgress: (p) => {
        if (p.archiveName === path.basename(outerPart1) && p.phase === "extracting" && p.archiveDone !== true && (p.archivePercent ?? 0) >= 100) {
          premature100Progress.push(p.archivePercent ?? 0);
        }
      },
      onNestedArchiveExtracted: async (nestedPath) => {
        events.push(`nested:${path.basename(nestedPath)}`);
        const seasonOut = path.join(targetDir, "108BD-CFS04");
        if (fs.existsSync(seasonOut)) {
          for (const file of fs.readdirSync(seasonOut)) {
            if (/\.mkv$/i.test(file)) {
              const src = path.join(seasonOut, file);
              const dest = path.join(mkvDir, file);
              fs.renameSync(src, dest);
            }
          }
        }
      },
      onOuterArchiveExtracted: async (archivePath) => {
        events.push(`outer:${path.basename(archivePath)}`);
        for (const vol of fs.readdirSync(packageDir)) {
          if (/\.rar$/i.test(vol)) {
            fs.rmSync(path.join(packageDir, vol), { force: true });
          }
        }
        simulatedFreeBytes += outerTotalBytes;
      }
    });

    expect(result.failed).toBe(0);
    expect(premature100Progress).toEqual([]);
    const nestedEvents = events.filter((e) => e.startsWith("nested:"));
    const outerEvents = events.filter((e) => e.startsWith("outer:"));
    expect(nestedEvents).toHaveLength(4);
    expect(outerEvents).toEqual([`outer:${path.basename(outerPart1)}`]);
    expect(events[events.length - 1]).toBe(`outer:${path.basename(outerPart1)}`);

    const movedMkvs = fs.readdirSync(mkvDir).sort();
    expect(movedMkvs).toEqual(episodes.map((ep) => ep.mkv).sort());
    expect(fs.readdirSync(packageDir).filter((name) => /\.rar$/i.test(name))).toEqual([]);

    const progressFile = path.join(packageDir, ".rd_extract_progress_pkg-chunked-nested.json");
    if (fs.existsSync(progressFile)) {
      const payload = JSON.parse(fs.readFileSync(progressFile, "utf8")) as { completedArchives: string[] };
      expect(payload.completedArchives.some((entry) => entry.startsWith("chunk:"))).toBe(false);
    }
  }, 30_000);

  it.skipIf(!localRarExe)("flushes direct MKV batches via onNestedArchiveExtracted, resumes after mid-archive disk_full without re-extracting completed groups, and rejects solid or single-group RARs", async () => {
    const rarExe = localRarExe as string;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-chunked-resume-"));
    tempDirs.push(root);
    const buildDir = path.join(root, "build");
    const directSrcDir = path.join(buildDir, "DirectSeason");
    const packageDir = path.join(root, "pkg");
    const targetDir = path.join(root, "extracted");
    const mkvDir = path.join(root, "_mkv");
    fs.mkdirSync(directSrcDir, { recursive: true });
    fs.mkdirSync(packageDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(mkvDir, { recursive: true });

    const directFiles = ["S05E01.mkv", "S05E02.mkv", "S05E03.mkv", "S05E04.mkv"];
    directFiles.forEach((name, idx) => {
      fs.writeFileSync(path.join(directSrcDir, name), makeTestIncompressible(100 * 1024, 300 + idx));
    });

    execFileSync(rarExe, ["a", "-m0", "-v120k", "-ep1", path.join(packageDir, "DirectSeason.rar"), directSrcDir], { windowsHide: true });
    const outerVolumes = fs.readdirSync(packageDir).filter((name) => /^DirectSeason.*\.rar$/i.test(name)).sort();
    const outerPart1 = path.join(packageDir, outerVolumes[0]);
    const outerTotalBytes = outerVolumes.reduce((sum, name) => sum + fs.statSync(path.join(packageDir, name)).size, 0);

    let simulatedFreeBytes = 250 * 1024;
    expect(simulatedFreeBytes).toBeLessThan(Math.ceil(outerTotalBytes * 1.1));

    vi.spyOn(fs.promises, "statfs").mockImplementation(async () => ({
      type: 0,
      bsize: 1,
      blocks: outerTotalBytes * 4,
      bfree: simulatedFreeBytes,
      bavail: simulatedFreeBytes,
      files: 1000,
      ffree: 1000
    }));

    const flushedRun1: string[] = [];
    const outerCleanedRun1: string[] = [];
    const failuresRun1: string[] = [];
    const keyOf = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

    const run1 = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outerPart1)]),
      skipPostCleanup: true,
      packageId: "pkg-chunked-resume",
      hybridMode: true,
      maxParallel: 1,
      onNestedArchiveExtracted: async () => {
        const outDir = path.join(targetDir, "DirectSeason");
        if (fs.existsSync(outDir)) {
          for (const file of fs.readdirSync(outDir)) {
            if (/\.mkv$/i.test(file)) {
              fs.renameSync(path.join(outDir, file), path.join(mkvDir, file));
              flushedRun1.push(file);
            }
          }
        }
        simulatedFreeBytes = 20 * 1024;
      },
      onOuterArchiveExtracted: async (archivePath) => {
        outerCleanedRun1.push(path.basename(archivePath));
      },
      onArchiveFailure: (info) => {
        failuresRun1.push(info.category);
      }
    });

    expect(run1.failed).toBe(1);
    expect(failuresRun1).toEqual(["disk_full"]);
    expect(outerCleanedRun1).toEqual([]);
    expect(flushedRun1.length).toBeGreaterThanOrEqual(1);
    expect(flushedRun1.length).toBeLessThan(directFiles.length);
    expect(fs.existsSync(outerPart1)).toBe(true);

    const progressPath = path.join(packageDir, ".rd_extract_progress_pkg-chunked-resume.json");
    const midResume = JSON.parse(fs.readFileSync(progressPath, "utf8")) as { completedArchives: string[] };
    expect(midResume.completedArchives.filter((entry) => entry.startsWith("chunk:")).length).toBe(flushedRun1.length);

    simulatedFreeBytes = 250 * 1024;
    const flushedRun2: string[] = [];
    const outerCleanedRun2: string[] = [];

    const run2 = await extractPackageArchives({
      packageDir,
      targetDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(outerPart1)]),
      skipPostCleanup: true,
      packageId: "pkg-chunked-resume",
      hybridMode: true,
      maxParallel: 1,
      onNestedArchiveExtracted: async () => {
        const outDir = path.join(targetDir, "DirectSeason");
        if (fs.existsSync(outDir)) {
          for (const file of fs.readdirSync(outDir)) {
            if (/\.mkv$/i.test(file)) {
              fs.renameSync(path.join(outDir, file), path.join(mkvDir, file));
              flushedRun2.push(file);
            }
          }
        }
      },
      onOuterArchiveExtracted: async (archivePath) => {
        outerCleanedRun2.push(path.basename(archivePath));
        for (const vol of fs.readdirSync(packageDir)) {
          if (/^DirectSeason.*\.rar$/i.test(vol)) {
            fs.rmSync(path.join(packageDir, vol), { force: true });
          }
        }
      }
    });

    expect(run2.failed).toBe(0);
    expect(outerCleanedRun2).toEqual([path.basename(outerPart1)]);
    for (const alreadyFlushed of flushedRun1) {
      expect(flushedRun2).not.toContain(alreadyFlushed);
    }
    expect([...flushedRun1, ...flushedRun2].sort()).toEqual([...directFiles].sort());
    expect(fs.readdirSync(mkvDir).sort()).toEqual([...directFiles].sort());

    const solidPkgDir = path.join(root, "solid-pkg");
    const solidOutDir = path.join(root, "solid-out");
    fs.mkdirSync(solidPkgDir, { recursive: true });
    fs.mkdirSync(solidOutDir, { recursive: true });
    execFileSync(rarExe, ["a", "-s", "-m1", "-v120k", "-ep1", path.join(solidPkgDir, "SolidSet.rar"), directSrcDir], { windowsHide: true });
    const solidPart1 = path.join(solidPkgDir, fs.readdirSync(solidPkgDir).filter((n) => /\.rar$/i.test(n)).sort()[0]);
    const solidFailures: string[] = [];
    const solidOuterCleaned: string[] = [];
    const solidRes = await extractPackageArchives({
      packageDir: solidPkgDir,
      targetDir: solidOutDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(solidPart1)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 1,
      onOuterArchiveExtracted: async (archivePath) => {
        solidOuterCleaned.push(path.basename(archivePath));
      },
      onArchiveFailure: (info) => {
        solidFailures.push(info.category);
      }
    });
    expect(solidRes.failed).toBe(1);
    expect(solidFailures).toEqual(["disk_full"]);
    expect(solidOuterCleaned).toEqual([]);
    expect(fs.existsSync(solidPart1)).toBe(true);

    const singleSrcDir = path.join(buildDir, "SingleHuge");
    const singlePkgDir = path.join(root, "single-pkg");
    const singleOutDir = path.join(root, "single-out");
    fs.mkdirSync(singleSrcDir, { recursive: true });
    fs.mkdirSync(singlePkgDir, { recursive: true });
    fs.mkdirSync(singleOutDir, { recursive: true });
    fs.writeFileSync(path.join(singleSrcDir, "OnlyOne.mkv"), makeTestIncompressible(320 * 1024, 401));
    execFileSync(rarExe, ["a", "-m0", "-v120k", "-ep1", path.join(singlePkgDir, "SingleHuge.rar"), singleSrcDir], { windowsHide: true });
    const singlePart1 = path.join(singlePkgDir, fs.readdirSync(singlePkgDir).filter((n) => /\.rar$/i.test(n)).sort()[0]);
    const singleFailures: string[] = [];
    const singleRes = await extractPackageArchives({
      packageDir: singlePkgDir,
      targetDir: singleOutDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      onlyArchives: new Set([keyOf(singlePart1)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 1,
      onArchiveFailure: (info) => {
        singleFailures.push(info.category);
      }
    });
    expect(singleRes.failed).toBe(1);
    expect(singleFailures).toEqual(["disk_full"]);

    const encPkgDir = path.join(root, "enc-pkg");
    const encOutDir = path.join(root, "enc-out");
    fs.mkdirSync(encPkgDir, { recursive: true });
    fs.mkdirSync(encOutDir, { recursive: true });
    execFileSync(rarExe, ["a", "-m0", "-v120k", "-ep1", "-hpChunkSecret99", path.join(encPkgDir, "EncryptedSet.rar"), directSrcDir], { windowsHide: true });
    const encPart1 = path.join(encPkgDir, fs.readdirSync(encPkgDir).filter((n) => /\.rar$/i.test(n)).sort()[0]);
    const encOuterCleaned: string[] = [];
    const encRes = await extractPackageArchives({
      packageDir: encPkgDir,
      targetDir: encOutDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      passwordList: "ChunkSecret99",
      onlyArchives: new Set([keyOf(encPart1)]),
      skipPostCleanup: true,
      hybridMode: true,
      maxParallel: 1,
      onOuterArchiveExtracted: async (archivePath) => {
        encOuterCleaned.push(path.basename(archivePath));
      }
    });
    expect(encRes.failed).toBe(0);
    expect(encOuterCleaned).toEqual([path.basename(encPart1)]);
    expect(fs.readdirSync(path.join(encOutDir, "DirectSeason")).sort()).toEqual([...directFiles].sort());
  }, 30_000);
});
