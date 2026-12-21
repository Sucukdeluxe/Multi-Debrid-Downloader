import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDirectHttpDownload, shouldTryDirectHttpFallback } from "../src/main/direct-http-fallback";
import { DebridService } from "../src/main/debrid";
import { defaultSettings } from "../src/main/constants";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";

describe("direct-http-fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("erkennt Rapidgator-302-Direktdownload als Range-faehigen Binaerdownload mit bypassProxySegments", async () => {
    const sourceUrl = "https://rapidgator.net/file/c724223dab1cece2e0203cffff845cc9/american.rust.s01e09.german.dl.720p.web.h264-wvf.part4.rar.html";
    const cdnUrl = "https://s139.rapidgator.net/download/295c724d-58e1-400b-a42b-c4bd52ea680d";
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: {
          location: cdnUrl,
          "content-type": "text/html; charset=UTF-8"
        }
      }))
      .mockResolvedValueOnce(new Response(new Uint8Array([0x52]), {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="american.rust.s01e09.german.dl.720p.web.h264-wvf.part4.rar"',
          "content-range": "bytes 0-0/209715200",
          "content-length": "1"
        }
      }));

    const resolved = await resolveDirectHttpDownload(sourceUrl, undefined, fetchMock);
    expect(resolved).toEqual({
      fileName: "american.rust.s01e09.german.dl.720p.web.h264-wvf.part4.rar",
      directUrl: cdnUrl,
      fileSize: 209715200,
      retriesUsed: 0,
      bypassProxySegments: true,
      sourceLabel: "rapidgator.net"
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(sourceUrl);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(cdnUrl);
  });

  it("lehnt normale Rapidgator-HTML-Seiten und Redirects auf HTML sicher ab", async () => {
    const htmlFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("<html>Rapidgator</html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=UTF-8" }
    }));
    const res1 = await resolveDirectHttpDownload("https://rapidgator.net/file/48ea55604b79971670d9d7f7dd065264/part1.rar.html", undefined, htmlFetch);
    expect(res1).toBeNull();

    const redirectHtmlFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://rapidgator.net/login" } }))
      .mockResolvedValueOnce(new Response("<html>Login</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const res2 = await resolveDirectHttpDownload("https://rapidgator.net/file/abc/test.rar.html", undefined, redirectHtmlFetch);
    expect(res2).toBeNull();
  });

  it("akzeptiert direkte 200-Binaerantworten und schuetzt vor Redirect-Schleifen", async () => {
    const directFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "1048576"
      }
    }));
    const resolved = await resolveDirectHttpDownload("https://cdn.example.org/files/release.part1.rar", undefined, directFetch);
    expect(resolved).toMatchObject({
      fileName: "release.part1.rar",
      directUrl: "https://cdn.example.org/files/release.part1.rar",
      fileSize: 1048576,
      bypassProxySegments: true,
      sourceLabel: "cdn.example.org"
    });

    const loopFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 302,
      headers: { location: "https://cdn.example.org/loop" }
    }));
    const looped = await resolveDirectHttpDownload("https://cdn.example.org/loop", undefined, loopFetch);
    expect(looped).toBeNull();
  });

  it("filtert Fair-Use-, Quota- und 503-Fehler aus dem Direkt-Fallback heraus", () => {
    expect(shouldTryDirectHttpFallback("Real-Debrid HTTP 404: unavailable_file (24)")).toBe(true);
    expect(shouldTryDirectHttpFallback("Real-Debrid HTTP 503: hoster_unsupported")).toBe(false);
    expect(shouldTryDirectHttpFallback("Real-Debrid HTTP 440: fair_usage_limit (36)")).toBe(false);
    expect(shouldTryDirectHttpFallback("Real-Debrid Tageslimit erreicht")).toBe(false);
    expect(shouldTryDirectHttpFallback("HTTP 429: too_many_requests")).toBe(false);
    expect(shouldTryDirectHttpFallback("Real-Debrid: unsupported_hoster (16)")).toBe(true);
  });

  it("faellt in DebridService.unrestrictLink nach Real-Debrid 404 unavailable_file auf Direkt-Download zurueck, nicht aber bei Fair-Use 440", async () => {
    const sourceUrl = "https://rapidgator.net/file/c724223dab1cece2e0203cffff845cc9/american.rust.s01e09.german.dl.720p.web.h264-wvf.part4.rar.html";
    const cdnUrl = "https://s139.rapidgator.net/download/99999999-1111-2222-3333-444444444444";
    const settings = {
      ...defaultSettings(),
      token: "",
      realDebridUseWebLogin: false,
      realDebridApiTokens: serializeRealDebridApiAccounts([{ id: "rda_test", token: "test-rd-token" }]),
      providerOrder: ["realdebrid" as const],
      providerPrimary: "realdebrid" as const,
      autoProviderFallback: true
    };
    const service = new DebridService(settings);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target = String(input);
      if (target.includes("api.real-debrid.com")) {
        return new Response(JSON.stringify({ error: "unavailable_file", error_code: 24 }), {
          status: 404,
          headers: { "content-type": "application/json" }
        });
      }
      if (target === sourceUrl) {
        return new Response(null, { status: 302, headers: { location: cdnUrl } });
      }
      if (target === cdnUrl) {
        return new Response(new Uint8Array([0x52]), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="american.rust.s01e09.german.dl.720p.web.h264-wvf.part4.rar"',
            "content-range": "bytes 0-0/209715200"
          }
        });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });

    const result = await service.unrestrictLink(sourceUrl);
    expect(result.provider).toBeNull();
    expect(result.providerLabel).toBe("Direkt-Download (rapidgator.net)");
    expect(result.directUrl).toBe(cdnUrl);
    expect(result.fileSize).toBe(209715200);
    expect(result.bypassProxySegments).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    fetchSpy.mockReset();
    fetchSpy.mockImplementation(async (input) => {
      const target = String(input);
      if (target.includes("api.real-debrid.com")) {
        return new Response(JSON.stringify({ error: "fair_usage_limit", error_code: 36 }), {
          status: 440,
          headers: { "content-type": "application/json" }
        });
      }
      throw new Error(`Direkt-Probe darf bei Fair-Use nicht laufen: ${target}`);
    });

    await expect(service.unrestrictLink(sourceUrl)).rejects.toThrow(/Fair Use|real_debrid_file_cooldown/i);
  });
});
