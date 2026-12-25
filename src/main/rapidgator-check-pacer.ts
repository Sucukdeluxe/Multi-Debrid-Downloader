import dns from "node:dns";
import type { Dispatcher } from "undici";
import { createAddressDispatcher, getNetworkRouteKey } from "./network-proxy";

const RAPIDGATOR_HOST = "rapidgator.net";
const RAPIDGATOR_HOST_RE = /(?:^|\.)(?:rapidgator\.(?:net|asia)|rg\.to)$/i;
const MAX_ADDRESSES = 2;
const REQUEST_INTERVAL_MS = 1000 / 28;
const BURST_ALLOWANCE_MS = REQUEST_INTERVAL_MS * 7;
const THROTTLE_PAUSE_MS = 1000;
const FAILURE_PAUSE_MS = 5000;
const MAX_FAILURE_PAUSE_MS = 60_000;
const ADDRESS_MAX_AGE_MS = 10 * 60_000;
const ADDRESS_RETRY_MS = 30_000;

export type RapidgatorCheckOutcome = "ok" | "throttled" | "failed";

export interface RapidgatorCheckLane {
  dispatcher?: Dispatcher;
  report: (outcome: RapidgatorCheckOutcome) => void;
}

export interface RapidgatorCheckPacerOptions {
  resolveAddresses: () => Promise<string[]>;
  createDispatcher: (address: string) => Dispatcher | null;
  routeKey: () => string;
  now: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface AddressLane {
  address: string;
  dispatcher?: Dispatcher;
  bookedUntil: number;
  avoidUntil: number;
  failures: number;
}

function waitForSlot(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted:debrid"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted:debrid"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function resolveRapidgatorAddresses(): Promise<string[]> {
  const entries = await dns.promises.lookup(RAPIDGATOR_HOST, { all: true, family: 4 });
  return entries.map((entry) => entry.address);
}

export class RapidgatorCheckPacer {
  private readonly options: RapidgatorCheckPacerOptions;

  private lanes: AddressLane[] = [];

  private lanesRouteKey: string | null = null;

  private refreshAt = 0;

  private refreshing: Promise<void> | null = null;

  public constructor(options: Partial<RapidgatorCheckPacerOptions> = {}) {
    this.options = {
      resolveAddresses: resolveRapidgatorAddresses,
      createDispatcher: (address) => createAddressDispatcher(address, (host) => RAPIDGATOR_HOST_RE.test(host)),
      routeKey: getNetworkRouteKey,
      now: Date.now,
      ...options
    };
  }

  public async acquire(signal?: AbortSignal): Promise<RapidgatorCheckLane> {
    while (this.needsRefresh()) {
      this.refreshing ??= this.refreshLanes().finally(() => { this.refreshing = null; });
      await this.refreshing;
    }
    if (signal?.aborted) throw new Error("aborted:debrid");

    const now = this.options.now();
    const reachable = this.lanes.filter((lane) => lane.avoidUntil <= now);
    const lane = (reachable.length > 0 ? reachable : this.lanes)
      .reduce((best, candidate) => candidate.bookedUntil < best.bookedUntil ? candidate : best);
    const slotAt = Math.max(lane.bookedUntil, now);
    lane.bookedUntil = slotAt + REQUEST_INTERVAL_MS;
    const waitMs = Math.ceil(slotAt - BURST_ALLOWANCE_MS - now);
    if (waitMs > 0) await (this.options.wait ?? waitForSlot)(waitMs, signal);

    return {
      ...(reachable.length > 0 && lane.dispatcher ? { dispatcher: lane.dispatcher } : {}),
      report: (outcome) => this.report(lane, outcome)
    };
  }

  private report(lane: AddressLane, outcome: RapidgatorCheckOutcome): void {
    const now = this.options.now();
    if (outcome === "failed") {
      lane.avoidUntil = now + Math.min(MAX_FAILURE_PAUSE_MS, FAILURE_PAUSE_MS * 2 ** lane.failures);
      lane.failures += 1;
      return;
    }
    lane.failures = 0;
    if (outcome === "throttled") {
      lane.bookedUntil = Math.max(lane.bookedUntil, now + BURST_ALLOWANCE_MS + THROTTLE_PAUSE_MS);
    }
  }

  private needsRefresh(): boolean {
    return this.lanesRouteKey !== this.options.routeKey()
      || this.options.now() >= this.refreshAt;
  }

  private async refreshLanes(): Promise<void> {
    const routeKey = this.options.routeKey();
    const known = this.lanesRouteKey === routeKey ? this.lanes : [];
    const resolved = await this.options.resolveAddresses().catch(() => []);
    const addresses = resolved.length > 0
      ? [...new Set(resolved)].sort().slice(0, MAX_ADDRESSES)
      : known.map((lane) => lane.address).filter(Boolean);
    if (this.options.routeKey() !== routeKey) return;

    const next = (addresses.length > 1 ? addresses : [""]).map((address) => {
      const existing = known.find((lane) => lane.address === address);
      if (existing) return existing;
      const dispatcher = address ? this.options.createDispatcher(address) : null;
      return { address, ...(dispatcher ? { dispatcher } : {}), bookedUntil: 0, avoidUntil: 0, failures: 0 };
    });
    for (const lane of this.lanes) {
      if (!next.includes(lane)) void lane.dispatcher?.close().catch(() => {});
    }
    this.lanes = next;
    this.lanesRouteKey = routeKey;
    this.refreshAt = this.options.now() + (resolved.length > 0 ? ADDRESS_MAX_AGE_MS : ADDRESS_RETRY_MS);
  }
}
