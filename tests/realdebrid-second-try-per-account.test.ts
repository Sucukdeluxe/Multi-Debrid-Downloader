import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DebridService, isRealDebridSustainedFairUse, REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { AppSettings } from "../src/shared/types";

vi.mock("../src/main/direct-http-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/main/direct-http-fallback")>()),
  resolveDirectHttpDownload: async () => null
}));

const originalFetch = globalThis.fetch;
const ids = ["one", "two", "three", "four", "five", "six"];
type Answer = "ok" | "fair-use" | "no-hoster";

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  resetRealDebridRuntimeStateForTests();
});

const settings = (accounts = ids): AppSettings => ({
  ...defaultSettings(),
  token: "",
  realDebridApiTokens: serializeRealDebridApiAccounts(accounts.map((id) => ({ id: `rda_${id}`, token: id }))),
  providerOrder: ["realdebrid"],
  providerPrimary: "realdebrid",
  autoProviderFallback: false
});

function serve(answer: (token: string, askedBefore: number, link: string) => Answer): Array<{ token: string; link: string }> {
  const calls: Array<{ token: string; link: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/unrestrict/link")) return new Response("ab", { status: 206 });
    const token = (new Headers(init?.headers).get("Authorization") || "").replace("Bearer ", "");
    const link = new URLSearchParams(String(init?.body || "")).get("link") || "";
    const kind = answer(token, calls.filter((call) => call.token === token && call.link === link).length, link);
    calls.push({ token, link });
    const [status, body] = kind === "ok"
      ? [200, { download: "https://42-4.download.real-debrid.com/d/X/file.rar", filename: "file.rar", filesize: 1234 }]
      : kind === "fair-use"
        ? [440, { error: "fair_usage_limit", error_code: 36 }]
        : [503, { error: "hoster_unavailable", error_code: 19 }];
    return new Response(JSON.stringify(body), { status: status as number, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const link = (index: number | string): string => `https://hoster.example/file-${index}.rar`;

async function ask(service: DebridService, url: string): Promise<string> {
  const request = service.unrestrictLink(url).then((result) => result.sourceAccountId || "", (error: Error) => `error:${error.message}`);
  await vi.advanceTimersByTimeAsync(REAL_DEBRID_FAIR_USAGE_PACING_MAX_WAIT_MS + 15_000);
  return request;
}

describe("Real-Debrid accounts that release a file on the second request", () => {
  it("asks every account twice, even if another one refused the hoster before", async () => {
    vi.useFakeTimers();
    const calls = serve((token, askedBefore) => ["five", "six"].includes(token) ? (askedBefore > 0 ? "ok" : "fair-use") : "no-hoster");
    const service = new DebridService(settings());
    for (let index = 0; index < 8; index += 1) {
      expect(await ask(service, link(index))).toMatch(/^rda_(five|six)$/);
    }
    expect(calls[0].token).toBe("one");
  });

  it("still releases files after many files stayed locked in a row", async () => {
    vi.useFakeTimers();
    let locked = true;
    const calls = serve((token, askedBefore) => ["one", "two", "three"].includes(token) ? "no-hoster" : !locked && askedBefore > 0 ? "ok" : "fair-use");
    const service = new DebridService(settings());
    for (let index = 0; index < 6; index += 1) expect(await ask(service, link(`locked-${index}`))).toContain("real_debrid_file_cooldown");
    expect(isRealDebridSustainedFairUse()).toBe(true);
    locked = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await ask(service, link("released"))).toMatch(/^rda_(four|five|six)$/);
    expect(calls.filter((call) => call.link === link("released")).length).toBeLessThanOrEqual(5);
    expect(isRealDebridSustainedFairUse()).toBe(false);
  });

  it("asks no account more than twice per file while everything is locked", async () => {
    vi.useFakeTimers();
    const calls = serve(() => "fair-use");
    const service = new DebridService(settings());
    for (let index = 0; index < 7; index += 1) expect(await ask(service, link(index))).toContain("real_debrid_file_cooldown");
    for (let index = 0; index < 7; index += 1) {
      const perAccount = ids.map((id) => calls.filter((call) => call.link === link(index) && call.token === id).length);
      expect(perAccount).toEqual([2, 2, 2, 2, 2, 2]);
    }
  });
});
