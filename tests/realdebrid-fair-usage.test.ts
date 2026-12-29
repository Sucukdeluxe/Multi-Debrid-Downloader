import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import {
  DebridService,
  REAL_DEBRID_FAIR_USAGE_FILE_PARK_STEPS_MS,
  REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS,
  REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS,
  REAL_DEBRID_FAIR_USAGE_PACING_MS,
  REAL_DEBRID_FAIR_USAGE_PACING_WINDOW_MS,
  REAL_DEBRID_FAIR_USAGE_RETRY_MS,
  canonicalRealDebridLink,
  getAvailableRealDebridAccounts,
  resetRealDebridRuntimeStateForTests
} from "../src/main/debrid";
import { parseRealDebridCooldownRetry, parseRealDebridFileCooldownRetry } from "../src/main/download-manager";
import { addLogListener, removeLogListener } from "../src/main/logger";

const originalFetch = globalThis.fetch;
afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
  resetRealDebridRuntimeStateForTests();
});

const accountSettings = (accounts: Array<{ id: string; token: string }>) => ({
  ...defaultSettings(),
  token: "",
  realDebridUseWebLogin: false,
  realDebridApiTokens: serializeRealDebridApiAccounts(accounts),
  providerPrimary: "realdebrid" as const,
  providerSecondary: "none" as const,
  providerTertiary: "none" as const,
  providerOrder: ["realdebrid"] as const,
  autoProviderFallback: false
});

type FetchCall = { url: string; link: string; token: string; range: string; at: number };

const installFetch = (handler: (call: FetchCall, unrestrictIndex: number) => Response) => {
  const calls: FetchCall[] = [];
  let unrestrictIndex = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    const call = {
      url: String(input),
      link: init?.body ? new URLSearchParams(String(init.body)).get("link") || "" : "",
      token: String(headers.Authorization || "").replace("Bearer ", ""),
      range: String(headers.Range || ""),
      at: Date.now()
    };
    calls.push(call);
    const index = call.url.endsWith("/unrestrict/link") ? unrestrictIndex++ : -1;
    return handler(call, index);
  }) as typeof fetch;
  return {
    unrestricts: () => calls.filter((call) => call.url.endsWith("/unrestrict/link")),
    rangeChecks: () => calls.filter((call) => call.range)
  };
};

const fairUsage = () => new Response(JSON.stringify({ error: "fair_usage_limit", error_code: 36 }), {
  status: 440,
  headers: { "Content-Type": "application/json" }
});
const unlocked = (download: string) => new Response(JSON.stringify({ download, filename: "file.rar", filesize: 1234 }), {
  status: 200,
  headers: { "Content-Type": "application/json" }
});
const directUrl = "https://20-4.download.real-debrid.com/d/ABCDEF/file.rar";
const link = "https://hoster.example/file/abc123/file.rar";
const fileLink = (index: number) => `https://hoster.example/file/f${index}/f${index}.rar`;
const fileCooldown = { delayMs: REAL_DEBRID_FAIR_USAGE_FILE_PARK_STEPS_MS[0], detail: "Real-Debrid: Datei derzeit nicht freigegeben (Fair Use)" };

const failureOf = (promise: Promise<unknown>): Promise<Error> => promise.then(
  () => new Error("kein Fehler"),
  (caught: unknown) => caught as Error
);

const waitThroughRetries = async (rounds: number) => {
  for (let round = 0; round < rounds; round += 1) {
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_RETRY_MS);
  }
};

const settle = async <T>(promise: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS + REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS * REAL_DEBRID_FAIR_USAGE_RETRY_MS);
  return promise;
};

describe("Real-Debrid fair usage retry", () => {
  it("asks the same account again after a short pause and returns the unlocked link", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch((call, index) => {
      if (index === 0) return fairUsage();
      if (index > 0) return unlocked(directUrl);
      return new Response("ab", { status: 206 });
    });
    const settings = accountSettings([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }]);
    const service = new DebridService(settings);

    const pending = service.unrestrictLink(link);
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_RETRY_MS - 1);
    expect(fetchLog.unrestricts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.directUrl).toBe(directUrl);
    const tokens = fetchLog.unrestricts().map((call) => call.token);
    expect(tokens).toHaveLength(2);
    expect(tokens[1]).toBe(tokens[0]);
    expect(fetchLog.rangeChecks().map((call) => [call.url, call.range])).toEqual([[directUrl, "bytes=0-1"]]);
    expect(getAvailableRealDebridAccounts(settings).map((account) => account.id).sort()).toEqual(["rda_one", "rda_two"]);
  });

  it("parks only the file for ten minutes once every fair-use attempt failed", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch(() => fairUsage());
    const settings = accountSettings([{ id: "rda_one", token: "token-one" }]);
    const service = new DebridService(settings);

    const pending = failureOf(service.unrestrictLink(link));
    await waitThroughRetries(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    const error = await pending;

    expect(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS).toBe(4);
    expect(REAL_DEBRID_FAIR_USAGE_RETRY_MS).toBe(500);
    expect(fetchLog.unrestricts()).toHaveLength(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    expect(parseRealDebridCooldownRetry(String(error.message))).toBeNull();
    expect(parseRealDebridFileCooldownRetry(String(error.message))).toEqual({ ...fileCooldown, delayMs: 10 * 60 * 1000 });
    expect(getAvailableRealDebridAccounts(settings).map((account) => account.id)).toEqual(["rda_one"]);
  });

  it("keeps other files going after one file stays locked", async () => {
    vi.useFakeTimers();
    const lockedLink = "https://hoster.example/file/locked/locked.rar";
    const fetchLog = installFetch((call) => (call.link === lockedLink ? fairUsage() : unlocked(directUrl)));
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }]));

    const locked = failureOf(service.unrestrictLink(lockedLink));
    await waitThroughRetries(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    await locked;
    const result = await settle(service.unrestrictLink(link));

    const lockedCalls = fetchLog.unrestricts().filter((call) => call.link === lockedLink);
    expect(lockedCalls).toHaveLength(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    expect(new Set(lockedCalls.map((call) => call.token)).size).toBe(2);
    expect(result.directUrl).toBe(directUrl);
  });

  it("never pauses the accounts, however many different files stay locked", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch(() => fairUsage());
    const settings = accountSettings([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }]);
    const service = new DebridService(settings);
    const outcomes: Error[] = [];

    for (let index = 0; index < 20; index += 1) {
      outcomes.push(await settle(failureOf(service.unrestrictLink(fileLink(index)))));
    }

    expect(outcomes.map((error) => parseRealDebridFileCooldownRetry(error.message))).toEqual(outcomes.map(() => fileCooldown));
    expect(outcomes.every((error) => parseRealDebridCooldownRetry(error.message) === null)).toBe(true);
    expect(new Set(fetchLog.unrestricts().map((call) => call.link)).size).toBe(20);
    expect(new Set(fetchLog.unrestricts().map((call) => call.token))).toEqual(new Set(["token-one", "token-two"]));
    expect(getAvailableRealDebridAccounts(settings).map((account) => account.id).sort()).toEqual(["rda_one", "rda_two"]);
  });

  it("waits longer each time the same file is still locked and starts over once it was released", async () => {
    vi.useFakeTimers();
    let open = false;
    installFetch((call) => (call.url.endsWith("/unrestrict/link") ? (open ? unlocked(directUrl) : fairUsage()) : new Response("ab", { status: 206 })));
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    const parkOnce = async () => parseRealDebridFileCooldownRetry((await settle(failureOf(service.unrestrictLink(link)))).message)?.delayMs;

    const parks = [await parkOnce(), await parkOnce(), await parkOnce(), await parkOnce()];
    open = true;
    await settle(service.unrestrictLink(link));
    open = false;
    const afterRelease = await parkOnce();

    expect(parks).toEqual([10, 10, 20, 30].map((minutes) => minutes * 60 * 1000));
    expect(REAL_DEBRID_FAIR_USAGE_FILE_PARK_STEPS_MS.at(-1)).toBe(2 * 60 * 60 * 1000);
    expect(afterRelease).toBe(10 * 60 * 1000);
  });

  it("treats the Rapidgator link with and without .html as the same locked file", async () => {
    vi.useFakeTimers();
    installFetch(() => fairUsage());
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));

    await settle(failureOf(service.unrestrictLink("https://rapidgator.net/file/abc123/file.rar.html")));
    const second = await settle(failureOf(service.unrestrictLink("https://rapidgator.net/file/abc123/file.rar")));
    await settle(failureOf(service.unrestrictLink("https://rapidgator.net/file/abc123/file.rar?ref=x")));

    expect(parseRealDebridFileCooldownRetry(second.message)?.delayMs).toBe(REAL_DEBRID_FAIR_USAGE_FILE_PARK_STEPS_MS[1]);
  });

  it("starts the next Real-Debrid request at most every six seconds while files are locked", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch(() => fairUsage());
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }, { id: "rda_two", token: "token-two" }]));
    await settle(failureOf(service.unrestrictLink(fileLink(0))));
    const startedAt = Date.now();

    const pending = [1, 2, 3, 4].map((index) => failureOf(service.unrestrictLink(fileLink(index))));
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_PACING_MS * 4 + REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS * REAL_DEBRID_FAIR_USAGE_RETRY_MS);
    await Promise.all(pending);

    const firstCallOffsets = [1, 2, 3, 4].map((index) => fetchLog.unrestricts().find((call) => call.link === fileLink(index))!.at - startedAt);
    expect(REAL_DEBRID_FAIR_USAGE_PACING_MS).toBe(6000);
    expect(firstCallOffsets).toEqual([0, 6000, 12000, 18000]);
  });

  it("asks right away for the next file after Real-Debrid released one", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch((call) => (call.link === fileLink(1) || call.link === fileLink(2) ? unlocked(directUrl) : fairUsage()));
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    await settle(failureOf(service.unrestrictLink(fileLink(0))));
    const released = service.unrestrictLink(fileLink(1));
    await released;
    const startedAt = Date.now();

    const result = await service.unrestrictLink(fileLink(2));

    expect(result.directUrl).toBe(directUrl);
    expect(fetchLog.unrestricts().find((call) => call.link === fileLink(2))!.at).toBe(startedAt);
  });

  it("never lets a request wait longer than thirty seconds", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch(() => fairUsage());
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    await settle(failureOf(service.unrestrictLink(fileLink(0))));
    const startedAt = Date.now();

    const pending = Array.from({ length: 12 }, (_, index) => failureOf(service.unrestrictLink(fileLink(index + 1))));
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS + REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS * REAL_DEBRID_FAIR_USAGE_RETRY_MS);
    await Promise.all(pending);

    const latestFirstCall = Math.max(...Array.from({ length: 12 }, (_, index) => fetchLog.unrestricts().find((call) => call.link === fileLink(index + 1))!.at));
    expect(REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS).toBe(30_000);
    expect(latestFirstCall - startedAt).toBeLessThanOrEqual(REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS);
  });

  it("asks without waiting once no fair-use answer came for ten minutes", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch((call) => (call.link === fileLink(9) ? unlocked(directUrl) : fairUsage()));
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    await settle(failureOf(service.unrestrictLink(fileLink(0))));
    await settle(failureOf(service.unrestrictLink(fileLink(1))));
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_PACING_WINDOW_MS);
    const before = fetchLog.unrestricts().length;

    const result = await service.unrestrictLink(fileLink(9));

    expect(result.directUrl).toBe(directUrl);
    expect(fetchLog.unrestricts()).toHaveLength(before + 1);
  });

  it("does not accept an unlocked link that cannot be read", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch((call, index) => {
      if (index === 0) return fairUsage();
      if (index > 0) return unlocked(directUrl);
      return new Response("not found", { status: 404 });
    });
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));

    const pending = failureOf(service.unrestrictLink(link));
    await waitThroughRetries(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    const outcome = await pending;

    expect(parseRealDebridFileCooldownRetry(String(outcome.message))).toEqual(fileCooldown);
    expect(fetchLog.unrestricts()).toHaveLength(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    expect(fetchLog.rangeChecks()).toHaveLength(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS - 1);
  });

  it.each([503, 429])("accepts an unlocked link whose download server answers busy (%i)", async (busyStatus) => {
    vi.useFakeTimers();
    const fetchLog = installFetch((call, index) => {
      if (index === 0) return fairUsage();
      if (index > 0) return unlocked(directUrl);
      return new Response("busy", { status: busyStatus });
    });
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));

    const pending = service.unrestrictLink(link);
    await waitThroughRetries(1);
    const result = await pending;

    expect(result.directUrl).toBe(directUrl);
    expect(fetchLog.unrestricts()).toHaveLength(2);
  });

  it("asks with the Rapidgator link stripped of query, fragment and .html every time", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch((call, index) => {
      if (index === 0) return fairUsage();
      if (index > 0) return unlocked(directUrl);
      return new Response("ab", { status: 206 });
    });
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    const decorated = "https://rapidgator.net/file/abc123/file.rar.html?x=1#part";

    const pending = service.unrestrictLink(decorated);
    await waitThroughRetries(1);
    await pending;

    expect(fetchLog.unrestricts().map((call) => call.link)).toEqual(["https://rapidgator.net/file/abc123/file.rar", "https://rapidgator.net/file/abc123/file.rar"]);
    expect(canonicalRealDebridLink("https://rapidgator.net/file/abc/Show.S01E01.rar.html?ref=x#top")).toBe("https://rapidgator.net/file/abc/Show.S01E01.rar");
    expect(canonicalRealDebridLink("https://hoster.example/file/abc/file.rar.html?x=1")).toBe("https://hoster.example/file/abc/file.rar.html?x=1");
    expect(canonicalRealDebridLink("https://1fichier.com/?abc123def&af=1")).toBe("https://1fichier.com/?abc123def&af=1");
  });

  it("stops at once when the download is cancelled during the wait", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch(() => fairUsage());
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    const controller = new AbortController();

    const pending = failureOf(service.unrestrictLink(link, controller.signal));
    await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_RETRY_MS / 2);
    controller.abort();
    const error = await pending;
    await waitThroughRetries(2);

    expect(String(error.message)).toMatch(/abort/i);
    expect(fetchLog.unrestricts()).toHaveLength(1);
  });

  it("stops at once when the download is cancelled while it waits for its turn", async () => {
    vi.useFakeTimers();
    const fetchLog = installFetch(() => fairUsage());
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    await settle(failureOf(service.unrestrictLink(fileLink(0))));
    const controller = new AbortController();

    const first = failureOf(service.unrestrictLink(fileLink(1)));
    const waiting = failureOf(service.unrestrictLink(fileLink(2), controller.signal));
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    const error = await waiting;
    await settle(first);

    expect(String(error.message)).toMatch(/abort/i);
    expect(fetchLog.unrestricts().filter((call) => call.link === fileLink(1))).toHaveLength(REAL_DEBRID_FAIR_USAGE_MAX_ATTEMPTS);
    expect(fetchLog.unrestricts().filter((call) => call.link === fileLink(2))).toHaveLength(0);
  });

  it("writes one log line per locked file and one when it is released", async () => {
    vi.useFakeTimers();
    let open = false;
    installFetch((call) => (call.url.endsWith("/unrestrict/link") ? (open ? unlocked(directUrl) : fairUsage()) : new Response("ab", { status: 206 })));
    const service = new DebridService(accountSettings([{ id: "rda_one", token: "token-one" }]));
    const lines: string[] = [];
    const listener = (line: string) => { if (line.includes("Fair Use")) lines.push(line); };
    addLogListener(listener);
    try {
      await settle(failureOf(service.unrestrictLink(link)));
      open = true;
      await settle(service.unrestrictLink(link));
    } finally {
      removeLogListener(listener);
    }

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Real-Debrid API-Token 1: Fair Use, 4 Versuche ohne Freigabe, neuer Versuch in 10 min: file.rar");
    expect(lines[1]).toContain("Real-Debrid API-Token 1: Fair Use: Datei freigegeben (Versuch 1, vorher 1× pausiert): file.rar");
  });

  it("reads the wait time and the reason from the error text", () => {
    expect(parseRealDebridCooldownRetry("real_debrid_cooldown:1800000:Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use) | API-Token 1: x")).toEqual({
      delayMs: 1_800_000,
      detail: "Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use)"
    });
    expect(parseRealDebridCooldownRetry("Real-Debrid nicht verfügbar")).toBeNull();
  });
});
