import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DebridService, getAvailableRealDebridAccounts, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { compactErrorText, isProxyConnectionFailureText, setNetworkErrorContext } from "../src/main/utils";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { AppSettings } from "../src/shared/types";

vi.mock("../src/main/direct-http-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/main/direct-http-fallback")>()),
  resolveDirectHttpDownload: async () => null
}));

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.useFakeTimers();
  setNetworkErrorContext(() => "127.0.0.1:3129");
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setNetworkErrorContext(null);
  vi.useRealTimers();
  resetRealDebridRuntimeStateForTests();
});

const settings = (): AppSettings => ({
  ...defaultSettings(),
  token: "",
  realDebridApiTokens: serializeRealDebridApiAccounts(["one", "two"].map((id) => ({ id: `rda_${id}`, token: id }))),
  providerOrder: ["realdebrid"],
  providerPrimary: "realdebrid",
  autoProviderFallback: false
});

function connectionError(code: string, message: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
}

function serve(failures: Error[]): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/unrestrict/link")) return new Response("ab", { status: 206 });
    calls.push((new Headers(init?.headers).get("Authorization") || "").replace("Bearer ", ""));
    const failure = failures.shift();
    if (failure) throw failure;
    return new Response(JSON.stringify({ download: "https://42-4.download.real-debrid.com/d/X/file.rar", filename: "file.rar", filesize: 1234 }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
  return calls;
}

async function ask(current: AppSettings): Promise<string> {
  const request = new DebridService(current).unrestrictLink("https://hoster.example/file.rar")
    .then((result) => result.sourceAccountId || "", (error: Error) => `error:${error.message}`);
  await vi.advanceTimersByTimeAsync(30_000);
  return request;
}

describe("dropped connections to the fixed API proxy", () => {
  it.each([
    ["UND_ERR_SOCKET", "other side closed"],
    ["ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:3129"],
    ["EPIPE", "write EPIPE"]
  ])("repeats the request on the same Real-Debrid account after %s", async (code, message) => {
    const current = settings();
    const calls = serve([connectionError(code, message)]);
    expect(await ask(current)).toBe("rda_one");
    expect(calls).toEqual(["one", "one"]);
    expect(getAvailableRealDebridAccounts(current).map((account) => account.id)).toEqual(["rda_one", "rda_two"]);
  });

  it("pauses the account only after every repeated request failed", async () => {
    const current = settings();
    const calls = serve([1, 2, 3].map(() => connectionError("UND_ERR_SOCKET", "other side closed")));
    expect(await ask(current)).toBe("rda_two");
    expect(calls).toEqual(["one", "one", "one", "two"]);
  });

  it("does not repeat requests that the proxy rejects or that are blocked by the proxy settings", () => {
    const rejected = compactErrorText(connectionError("UND_ERR_ABORTED", "Proxy response (407) !== 200 when HTTP Tunneling"));
    const blocked = compactErrorText(new TypeError("fetch failed", { cause: new Error("proxy_only_blocked:no_valid_proxies") }));
    expect(rejected).toContain("HTTP 407");
    expect(blocked).toContain("Proxy-only blockiert");
    expect(isProxyConnectionFailureText(rejected)).toBe(false);
    expect(isProxyConnectionFailureText(blocked)).toBe(false);
    expect(isProxyConnectionFailureText(compactErrorText(connectionError("UND_ERR_SOCKET", "other side closed")))).toBe(true);
  });
});
