import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { DebridService, getProviderRuntimeSnapshot, resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { AppSettings } from "../src/shared/types";

vi.mock("../src/main/direct-http-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/main/direct-http-fallback")>()),
  resolveDirectHttpDownload: async () => null
}));

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetRealDebridRuntimeStateForTests();
});

const ids = ["one", "two", "three", "four"];
const settings = (): AppSettings => ({
  ...defaultSettings(),
  token: "",
  realDebridApiTokens: serializeRealDebridApiAccounts(ids.map((id) => ({ id: `rda_${id}`, token: id }))),
  providerOrder: ["realdebrid"],
  providerPrimary: "realdebrid",
  autoProviderFallback: false
});

function serve(answer: (token: string, link: string) => "ok" | "busy" | "maintenance"): string[] {
  const used: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const token = (new Headers(init?.headers).get("Authorization") || "").replace("Bearer ", "");
    const link = new URLSearchParams(String(init?.body || "")).get("link") || "";
    used.push(token);
    const kind = answer(token, link);
    const body = kind === "ok"
      ? { download: `https://42-4.download.real-debrid.com/d/X/${token}.rar`, filename: "file.rar", filesize: 1234 }
      : kind === "busy"
        ? { error: "hoster_unavailable", error_code: 19 }
        : { error: "hoster_maintenance", error_code: 17 };
    return new Response(JSON.stringify(body), { status: kind === "ok" ? 200 : 503, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return used;
}

const linkFor = (index: number) => `https://hoster.example/file-${index}.rar`;

describe("Real-Debrid hoster_unavailable per account", () => {
  it("asks the remaining accounts before giving up on a file", async () => {
    const used = serve((token) => token === "four" ? "ok" : "busy");
    const service = new DebridService(settings());
    for (let index = 0; index < 8; index += 1) {
      expect((await service.unrestrictLink(linkFor(index))).sourceAccountId).toBe("rda_four");
    }
    expect(new Set(used)).toEqual(new Set(ids));
  });

  it("keeps refusing accounts available for other files", async () => {
    serve((token, link) => link.includes("cached") || token === "four" ? "ok" : "busy");
    const service = new DebridService(settings());
    await service.unrestrictLink(linkFor(1));
    expect(getProviderRuntimeSnapshot().realDebrid.cooldownCount).toBe(0);
    const accounts = new Set<string>();
    for (let index = 0; index < 60; index += 1) {
      accounts.add((await service.unrestrictLink(`https://hoster.example/cached-${index}.rar`)).sourceAccountId || "");
    }
    expect(accounts.size).toBe(4);
  });

  it("reports the hoster error once every account refused", async () => {
    const used = serve(() => "busy");
    const service = new DebridService(settings());
    await expect(service.unrestrictLink(linkFor(1))).rejects.toThrow(/hoster_unavailable/);
    expect([...used].sort()).toEqual([...ids].sort());
  });

  it("drops to one request per file during an outage and recovers on the first success", async () => {
    let outage = true;
    const used = serve((token) => !outage && token === "three" ? "ok" : "busy");
    const service = new DebridService(settings());
    for (let index = 0; index < 3; index += 1) await expect(service.unrestrictLink(linkFor(index))).rejects.toThrow(/hoster_unavailable/);
    expect(used).toHaveLength(12);
    used.length = 0;
    for (let index = 3; index < 11; index += 1) await expect(service.unrestrictLink(linkFor(index))).rejects.toThrow(/hoster_unavailable/);
    expect(used).toHaveLength(8);
    expect(new Set(used)).toEqual(new Set(ids));
    outage = false;
    let recovered = 0;
    for (let index = 11; index < 19; index += 1) {
      await service.unrestrictLink(linkFor(index)).then(() => { recovered += 1; }, () => undefined);
    }
    expect(recovered).toBeGreaterThanOrEqual(5);
  });

  it("does not rotate for hoster maintenance", async () => {
    const used = serve(() => "maintenance");
    await expect(new DebridService(settings()).unrestrictLink(linkFor(1))).rejects.toThrow(/hoster_maintenance/);
    expect(used).toHaveLength(1);
  });
});
