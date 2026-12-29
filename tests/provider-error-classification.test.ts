import { describe, expect, it } from "vitest";
import { classifyProviderUnrestrictBackoff, isProviderUnrestrictFailure, parseDebridLinkTerminalFailure } from "../src/main/download-manager";

describe("provider error classification", () => {
  it.each([
    "Error: Unrestrict fehlgeschlagen: Mega-Debrid nicht verfügbar (alle aktiven Accounts deaktiviert oder ausgeschöpft) | Debrid-Link nicht verfügbar (alle aktiven API-Keys deaktiviert oder ausgeschöpft) | Real-Debrid: traffic_exhausted",
    "Error: Unrestrict fehlgeschlagen: Mega-Debrid nicht verfuegbar (alle aktiven Accounts deaktiviert oder ausgeschopft) | Debrid-Link nicht verfuegbar (alle aktiven API-Keys deaktiviert oder ausgeschopft) | Real-Debrid: traffic_exhausted"
  ])("does not relabel an aggregated Real-Debrid failure as Debrid-Link", (message) => {
    expect(parseDebridLinkTerminalFailure(message)).toBeNull();
  });

  it.each([
    "Debrid-Link nicht verfügbar: kein aktiver API-Key",
    "Debrid-Link nicht verfuegbar: kein aktiver API-Key",
    "Debrid-Link: alle Keys ausgeschöpft",
    "Debrid-Link: alle Keys ausgeschoepft",
    "Debrid-Link: alle Keys ausgeschopft"
  ])("still recognizes a direct Debrid-Link terminal failure in %s", (message) => {
    expect(parseDebridLinkTerminalFailure(message)).toMatchObject({
      kind: "no_active_key"
    });
  });

  it.each([
    ["Deepbrid-Anfrage fehlgeschlagen (rate_limit, HTTP 429, Code 429)", "busy"],
    ["Deepbrid-Anfrage fehlgeschlagen (temporary, HTTP 503, Code 503)", "temporary"],
    ["Deepbrid-Anfrage fehlgeschlagen (auth, HTTP 401, Code 401)", null],
    ["Deepbrid-Anfrage fehlgeschlagen (link, HTTP 400, Code 17)", null],
    ["Deepbrid-Anfrage fehlgeschlagen (malformed, HTTP 200, Code 200)", null]
  ])("classifies Deepbrid backoff precisely for %s", (message, expected) => {
    expect(classifyProviderUnrestrictBackoff(message)).toBe(expected);
    expect(isProviderUnrestrictFailure(message)).toBe(true);
  });
});
