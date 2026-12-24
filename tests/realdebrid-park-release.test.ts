import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import { createManagerFixture, disposeFixtures, type ManagerFixture, type PackageSpec } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

const OWN_LIMIT = "Real-Debrid: Tageslimit aller Accounts ausgeschöpft, neuer Versuch um 12:30";
const FAIR_USE = "Real-Debrid: Tageslimit aller Accounts erreicht (Fair Use), neuer Versuch um 12:30";
const ACCOUNTS = serializeRealDebridApiAccounts([{ id: "rda_one", token: "token-one" }]);

function parkedFixture(texts: Record<string, string>, provider: "realdebrid" | "alldebrid" = "realdebrid"): ManagerFixture {
  const fixture = createManagerFixture({
    settings: { token: "", realDebridApiTokens: ACCOUNTS },
    packages: [{ id: "show", items: Object.keys(texts).map((id) => ({ id, provider })) }]
  });
  for (const [id, fullStatus] of Object.entries(texts)) {
    Object.assign(fixture.item(id), { fullStatus, provider });
    fixture.internal.retryAfterByItem.set(id, Date.now() + 3_600_000);
  }
  return fixture;
}

function waitingIds(fixture: ManagerFixture): string[] {
  return Object.values(fixture.session.items).filter((item) => item.fullStatus === "Wartet").map((item) => item.id);
}

describe("the Real-Debrid daily reset", () => {
  it("releases every kind of Real-Debrid wait", () => {
    const texts = {
      poolLimit: OWN_LIMIT,
      singleLimit: "Real-Debrid: Tageslimit erreicht, neuer Versuch um 12:30",
      genericLimit: "Real-Debrid Tageslimit erreicht, neuer Versuch um 12:30",
      fairUse: FAIR_USE,
      paused: "Real-Debrid: alle Accounts pausiert, neuer Versuch um 12:30",
      unnamed: "Real-Debrid pausiert, neuer Versuch um 12:30",
      file: "Real-Debrid: Datei derzeit nicht freigegeben, neuer Versuch um 12:30",
      cooldown: "Provider-Cooldown (3600s)"
    };
    const fixture = parkedFixture(texts);
    fixture.internal.lastRealDebridParisDayKey = "2000-01-01";

    fixture.internal.checkRealDebridDailyResetRollover();

    expect(waitingIds(fixture)).toEqual(Object.keys(texts));
    expect(fixture.internal.retryAfterByItem.size).toBe(0);
  });

  it("does not touch links that wait for another provider", () => {
    const fixture = parkedFixture({ cooldown: "Provider-Cooldown (3600s)" }, "alldebrid");
    fixture.internal.lastRealDebridParisDayKey = "2000-01-01";

    fixture.internal.checkRealDebridDailyResetRollover();

    expect(waitingIds(fixture)).toEqual([]);
  });
});

describe("changing the own Real-Debrid daily limit", () => {
  it("releases links parked by that limit but keeps fair-use waits", () => {
    const fixture = parkedFixture({ own: OWN_LIMIT, cooldown: "Provider-Cooldown (3600s)", fairUse: FAIR_USE });
    fixture.internal.providerFailures.set("realdebrid", { count: 0, lastFailAt: 0, cooldownUntil: Date.now() + 3_600_000 });
    const settings = fixture.internal.settings;

    fixture.manager.setSettings({ ...settings, realDebridAccountDailyLimitBytes: { rda_one: 5_000_000 } });

    expect(waitingIds(fixture)).toEqual(["own", "cooldown"]);
    expect(fixture.item("fairUse").fullStatus).toBe(FAIR_USE);
    expect(fixture.internal.providerFailures.has("realdebrid")).toBe(false);
  });
});

describe("changing the login of another provider", () => {
  it("releases its cooldown at once", () => {
    const fixture = parkedFixture({ cooldown: "Provider-Cooldown (3600s)" }, "alldebrid");

    fixture.manager.setSettings({ ...fixture.internal.settings, allDebridToken: "new-token" });

    expect(waitingIds(fixture)).toEqual(["cooldown"]);
  });
});

describe("the recovery of started packages", () => {
  it("does not spend its Real-Debrid attempts on links of another provider", () => {
    const fixture = parkedFixture({ foreign: "Provider-Cooldown (3600s)", own: FAIR_USE });
    fixture.item("foreign").provider = "alldebrid";
    fixture.session.running = true;
    Object.assign(fixture.internal, {
      hadRealDebridFairUseOrCooldown: true,
      getPackageProgressInfo: () => ({ hasProgress: true, completionRatio: 0.5 }),
      notifyScheduler: vi.fn()
    });

    expect(fixture.internal.releaseStartedPackageRealDebridParks()).toBe(1);
    expect(waitingIds(fixture)).toEqual(["own"]);
  });
});

describe("the lock of a package", () => {
  const packages: PackageSpec[] = [
    { id: "p", items: [{ id: "p1" }, { id: "p2" }] },
    { id: "q", items: [{ id: "q1" }] }
  ];
  const lock = (fixture: ManagerFixture, id: string): void => {
    fixture.internal.markRealDebridPackageLocked(id, Date.now() + 3_600_000);
  };

  it("is shown on links that wait for a retry, but not on links with their own reason", () => {
    const fixture = createManagerFixture({ packages });
    fixture.item("p1").fullStatus = "Wartet (Auto-Retry: Verbindungsfehler)";
    fixture.item("p2").fullStatus = FAIR_USE;

    lock(fixture, "p");

    expect(fixture.item("p1").statusInfo).toEqual(expect.objectContaining({ phase: "fair_use", park: "rd_package", provider: "Real-Debrid" }));
    expect(fixture.item("p2").fullStatus).toBe(FAIR_USE);
  });

  it("stays together with its text when only another package is started", async () => {
    const fixture = createManagerFixture({ packages });
    lock(fixture, "p");
    lock(fixture, "q");
    fixture.internal.ensureScheduler = vi.fn(async () => undefined);

    await fixture.manager.startPackages(["p"]);

    expect(fixture.pkg("p").realDebridLockedUntil).toBeUndefined();
    expect(fixture.item("p1").fullStatus).toBe("Wartet");
    expect(fixture.pkg("q").realDebridLockedUntil).toBeGreaterThan(Date.now());
    expect(fixture.item("q1").statusInfo).toEqual(expect.objectContaining({ phase: "fair_use", park: "rd_package" }));
    expect(fixture.internal.realDebridLockedPackages.has("q")).toBe(true);
  });

  it("takes its text along when all locks are lifted", () => {
    const fixture = createManagerFixture({ packages });
    lock(fixture, "p");

    fixture.internal.clearRealDebridPackageLocks();

    expect([fixture.item("p1").fullStatus, fixture.pkg("p").realDebridLockedUntil]).toEqual(["Wartet", undefined]);
  });
});
