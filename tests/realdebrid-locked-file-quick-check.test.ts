import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DebridService, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { AppSettings } from "../src/shared/types";

vi.mock("../src/main/direct-http-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/main/direct-http-fallback")>()),
  resolveDirectHttpDownload: async () => null
}));

const originalFetch = globalThis.fetch;
const ids = ["one", "two", "three", "four", "five", "six"];
const hosterRefusers = ["one", "two", "three"];
type Answer = "ok" | "fair-use" | "no-hoster";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  resetRealDebridRuntimeStateForTests();
});

const settings = (): AppSettings => ({
  ...defaultSettings(),
  token: "",
  realDebridApiTokens: serializeRealDebridApiAccounts(ids.map((id) => ({ id: `rda_${id}`, token: id }))),
  providerOrder: ["realdebrid"],
  providerPrimary: "realdebrid",
  autoProviderFallback: false
});

const link = (name: string): string => `https://hoster.example/${name}.rar`;

function serve(answer: (token: string, link: string) => Answer) {
  const calls: Array<{ token: string; link: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/unrestrict/link")) return new Response("ab", { status: 206 });
    const token = (new Headers(init?.headers).get("Authorization") || "").replace("Bearer ", "");
    const url = new URLSearchParams(String(init?.body || "")).get("link") || "";
    calls.push({ token, link: url });
    const kind = answer(token, url);
    const [status, body] = kind === "ok"
      ? [200, { download: "https://20-4.download.real-debrid.com/d/X/file.rar", filename: "file.rar", filesize: 1234 }]
      : kind === "fair-use"
        ? [440, { error: "fair_usage_limit", error_code: 36 }]
        : [503, { error: "hoster_unavailable", error_code: 19 }];
    return new Response(JSON.stringify(body), { status: status as number, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const count = (name: string): number => calls.filter((call) => call.link === link(name)).length;
  return { calls, count };
}

async function ask(service: DebridService, name: string): Promise<{ answer: string; ms: number }> {
  const startedAt = Date.now();
  let done: { answer: string; ms: number } | null = null;
  const finish = (answer: string): void => { done = { answer, ms: Date.now() - startedAt }; };
  void service.unrestrictLink(link(name)).then((result) => finish(result.sourceAccountId || ""), (error: Error) => finish(`error:${error.message}`));
  while (!done) await vi.advanceTimersByTimeAsync(100);
  return done;
}

async function askTogether(service: DebridService, names: string[]): Promise<Array<{ answer: string; ms: number }>> {
  const startedAt = Date.now();
  const results: Array<{ answer: string; ms: number }> = [];
  names.forEach((name, index) => {
    const finish = (answer: string): void => { results[index] = { answer, ms: Date.now() - startedAt }; };
    void service.unrestrictLink(link(name)).then((result) => finish(result.sourceAccountId || ""), (error: Error) => finish(`error:${error.message}`));
  });
  while (Object.keys(results).length < names.length) await vi.advanceTimersByTimeAsync(100);
  return results;
}

const lockedAnswer = (token: string, url: string): Answer => url.includes("cached") ? "ok" : hosterRefusers.includes(token) ? "no-hoster" : "fair-use";

async function lockTwoFiles(service: DebridService): Promise<void> {
  for (const name of ["first", "second"]) expect((await ask(service, name)).answer).toContain("real_debrid_file_cooldown");
}

describe("Real-Debrid check of further files while the pool is locked", () => {
  it("needs one request per locked file and finds an available file without a long wait", async () => {
    const { count } = serve(lockedAnswer);
    const service = new DebridService(settings());
    await lockTwoFiles(service);
    expect(count("first")).toBe(9);
    const startedAt = Date.now();
    for (let index = 0; index < 10; index += 1) {
      expect((await ask(service, `locked-${index}`)).answer).toContain("real_debrid_file_cooldown");
      expect(count(`locked-${index}`)).toBe(1);
    }
    expect((await ask(service, "cached")).answer).toMatch(/^rda_(one|two|three)$/);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(20_000);
  });

  it("stays quick while files that are in stock are released in between", async () => {
    const { count } = serve(lockedAnswer);
    const service = new DebridService(settings());
    await lockTwoFiles(service);
    for (let index = 0; index < 4; index += 1) {
      expect((await ask(service, `cached-${index}`)).answer).toMatch(/^rda_/);
      expect((await ask(service, `locked-${index}`)).answer).toContain("real_debrid_file_cooldown");
      expect(count(`locked-${index}`)).toBe(1);
    }
  });

  it("asks every account again after a minute and notices the release", async () => {
    let locked = true;
    const { count } = serve((token, url) => !locked && token === "five" ? "ok" : lockedAnswer(token, url));
    const service = new DebridService(settings());
    await lockTwoFiles(service);
    expect((await ask(service, "quick")).answer).toContain("real_debrid_file_cooldown");
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await ask(service, "full")).answer).toContain("real_debrid_file_cooldown");
    expect(count("full")).toBe(9);
    expect((await ask(service, "quick-again")).answer).toContain("real_debrid_file_cooldown");
    expect(count("quick-again")).toBe(1);
    locked = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await ask(service, "released")).answer).toBe("rda_five");
    expect((await ask(service, "next")).answer).toBe("rda_five");
  });

  it("does not hold up available files behind the repeated check of all accounts", async () => {
    const { count } = serve(lockedAnswer);
    const service = new DebridService(settings());
    await lockTwoFiles(service);
    await vi.advanceTimersByTimeAsync(61_000);
    const results = await askTogether(service, ["a", "b", "c", "d", "cached"]);
    expect(results[4].answer).toMatch(/^rda_/);
    expect(results[4].ms).toBeLessThanOrEqual(5_000);
    const requests = ["a", "b", "c", "d"].map(count);
    expect(requests.filter((amount) => amount === 9)).toHaveLength(1);
    expect(requests.filter((amount) => amount <= 3)).toHaveLength(3);
  });

  it("lets waiting files go as soon as the lock is confirmed", async () => {
    serve(lockedAnswer);
    const service = new DebridService(settings());
    await ask(service, "first");
    const results = await askTogether(service, ["a", "b", "c", "d", "cached"]);
    expect(results[4].answer).toMatch(/^rda_/);
    expect(results[4].ms).toBeLessThanOrEqual(13_000);
  });

  it("still asks everyone if no account reports the hoster as unavailable", async () => {
    const { count } = serve(() => "fair-use");
    const service = new DebridService(settings());
    for (let index = 0; index < 4; index += 1) {
      expect((await ask(service, `file-${index}`)).answer).toContain("real_debrid_file_cooldown");
      expect(count(`file-${index}`)).toBe(12);
    }
  });

  it("does not skip an account that delivered since the last lock", async () => {
    const { count } = serve((token, url) => token === "four" && url.includes("rare") ? "ok" : lockedAnswer(token, url));
    const service = new DebridService(settings());
    await lockTwoFiles(service);
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await ask(service, "rare")).answer).toBe("rda_four");
    expect((await ask(service, "after")).answer).toContain("real_debrid_file_cooldown");
    expect(count("after")).toBe(9);
  });
});
