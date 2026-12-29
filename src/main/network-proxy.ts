import http from "node:http";
import https from "node:https";
import type { Session } from "electron";
import { Agent, buildConnector, fetch as undiciFetch, getGlobalDispatcher, Pool, ProxyAgent, setGlobalDispatcher, type Dispatcher, type RequestInit as UndiciRequestInit } from "undici";
import { getRealDebridAccounts, isRealDebridApiAccountId, type RealDebridAccountSettings } from "../shared/real-debrid-accounts";
import type { AppSettings, NetworkProxyProbe } from "../shared/types";
import { listFixedProxies, selectFixedProxy, type ProxyEndpoint } from "./proxy-segmented-download";
import { setNetworkErrorContext } from "./utils";
import { logger } from "./logger";

export type NetworkProxyState =
  | { status: "disabled" }
  | { status: "active"; selectedIndex: number; proxyCount: number }
  | { status: "blocked"; reason: "proxy_file_unavailable" | "no_valid_proxies" | "proxy_index_unavailable" };

interface ActiveProxyConfiguration {
  status: "active";
  proxy: ProxyEndpoint;
  selectedIndex: number;
  proxyCount: number;
  fingerprint: string;
}

interface BlockedProxyConfiguration {
  status: "blocked";
  reason: "proxy_file_unavailable" | "no_valid_proxies" | "proxy_index_unavailable";
  fingerprint: string;
}

type ProxyConfiguration = { status: "disabled"; fingerprint: "disabled" } | ActiveProxyConfiguration | BlockedProxyConfiguration;

const originalDispatcher = getGlobalDispatcher();
const configuredSessions = new WeakMap<object, string>();
const knownSessions = new Set<Session>();
let currentConfiguration: ProxyConfiguration = { status: "disabled", fingerprint: "disabled" };
let installedDispatcher: Dispatcher | null = null;
const accountProxyDispatchers = new Map<string, ProxyAgent>();
let currentProbe: NetworkProxyProbe | null = null;
let probeGeneration = 0;
const probeListeners = new Set<(probe: NetworkProxyProbe | null) => void>();
const PROBE_TARGET = "api.real-debrid.com:443";
const ADDRESS_CONNECT_TIMEOUT_MS = 8000;
const ADDRESS_MAX_CONNECTIONS = 16;

export function proxyEndpointLabel(proxy: Pick<ProxyEndpoint, "hostname" | "port">): string {
  return `${proxy.hostname}:${proxy.port}`;
}

setNetworkErrorContext(() => currentConfiguration.status === "active" ? proxyEndpointLabel(currentConfiguration.proxy) : null);

export function probeProxyEndpoint(proxy: ProxyEndpoint, options: { target?: string; timeoutMs?: number } = {}): Promise<NetworkProxyProbe> {
  const target = options.target ?? PROBE_TARGET;
  const label = proxyEndpointLabel(proxy);
  const timeoutMs = options.timeoutMs ?? 8000;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (probe: Omit<NetworkProxyProbe, "proxy" | "checkedAt">): void => {
      if (settled) return;
      settled = true;
      resolve({ ...probe, proxy: label, checkedAt: Date.now() });
    };
    const client = proxy.url.startsWith("https:") ? https : http;
    const request = client.request({
      host: proxy.hostname,
      port: proxy.port,
      method: "CONNECT",
      path: target,
      headers: { Host: target, ...(proxy.authorization ? { "Proxy-Authorization": proxy.authorization } : {}) },
      timeout: timeoutMs
    });
    request.once("connect", (response, socket) => {
      socket.destroy();
      const status = response.statusCode || 0;
      if (status === 200) finish({ status: "reachable", httpStatus: status });
      else if (status === 407) finish({ status: "auth_required", httpStatus: status });
      else finish({ status: "rejected", httpStatus: status });
    });
    request.once("response", (response) => {
      response.resume();
      const status = response.statusCode || 0;
      finish(status === 407 ? { status: "auth_required", httpStatus: status } : { status: "rejected", httpStatus: status });
    });
    request.once("timeout", () => request.destroy(Object.assign(new Error("proxy_probe_timeout"), { code: "ETIMEDOUT" })));
    request.once("error", (error: NodeJS.ErrnoException) => finish({ status: "unreachable", code: String(error.code || "ERROR") }));
    request.end();
  });
}

function publishProbe(probe: NetworkProxyProbe | null): void {
  currentProbe = probe;
  for (const listener of probeListeners) {
    try { listener(probe); } catch {}
  }
}

function startProbe(proxy: ProxyEndpoint): void {
  const generation = ++probeGeneration;
  const label = proxyEndpointLabel(proxy);
  publishProbe({ status: "checking", proxy: label, checkedAt: Date.now() });
  void probeProxyEndpoint(proxy).then((probe) => {
    if (generation !== probeGeneration) return;
    if (probe.status === "reachable") logger.info(`Proxy-only: fester API-Proxy ${label} erreichbar`);
    else logger.warn(`Proxy-only: fester API-Proxy ${label} ${probe.status === "auth_required" ? "verlangt Anmeldung (HTTP 407)" : probe.httpStatus ? `lehnt Tunnel ab (HTTP ${probe.httpStatus})` : `nicht erreichbar (${probe.code})`}`);
    publishProbe(probe);
  });
}

export function getNetworkProxyProbe(): NetworkProxyProbe | null {
  return currentProbe ? { ...currentProbe } : null;
}

export function onNetworkProxyProbe(listener: (probe: NetworkProxyProbe | null) => void): () => void {
  probeListeners.add(listener);
  return () => probeListeners.delete(listener);
}

function blockedDispatcher(reason: string): Dispatcher {
  return {
    dispatch: (_options, handler) => {
      queueMicrotask(() => handler.onError?.(new Error(`proxy_only_blocked:${reason}`)));
      return true;
    },
    close: async () => {},
    destroy: async () => {}
  } as Dispatcher;
}

function closeInstalledDispatcher(dispatcher: Dispatcher | null): void {
  if (!dispatcher || dispatcher === originalDispatcher) return;
  void dispatcher.close().catch(() => {});
}

function installDispatcher(dispatcher: Dispatcher | null): void {
  const previous = installedDispatcher;
  installedDispatcher = dispatcher;
  setGlobalDispatcher(dispatcher || originalDispatcher);
  if (previous && previous !== dispatcher) closeInstalledDispatcher(previous);
}

function refreshKnownElectronSessions(): void {
  for (const currentSession of knownSessions) {
    void configureElectronProxySession(currentSession).catch(() => {});
  }
}

function proxyAgentOptions(proxy: ProxyEndpoint): ProxyAgent.Options {
  return {
    uri: proxy.url,
    ...(proxy.authorization ? { token: proxy.authorization } : {})
  };
}

export function getNetworkRouteKey(): string {
  return currentConfiguration.fingerprint;
}

export function createAddressDispatcher(address: string, matchesHost: (hostname: string) => boolean): Dispatcher | null {
  if (currentConfiguration.status === "blocked") return null;
  const factory = (origin: string | URL, options: object): Dispatcher => {
    const routeConnect = (options as Pool.Options).connect;
    const connect = typeof routeConnect === "function" ? routeConnect : buildConnector({ timeout: ADDRESS_CONNECT_TIMEOUT_MS });
    return new Pool(origin, {
      ...options,
      connections: ADDRESS_MAX_CONNECTIONS,
      connect: (target, callback) => connect(matchesHost(target.hostname)
        ? {
          ...target,
          hostname: address,
          host: target.port ? `${address}:${target.port}` : address,
          servername: target.servername || target.hostname
        }
        : target, callback)
    });
  };
  return currentConfiguration.status === "active"
    ? new ProxyAgent({ ...proxyAgentOptions(currentConfiguration.proxy), factory })
    : new Agent({ factory });
}

function closeAccountProxyDispatchers(): void {
  for (const dispatcher of accountProxyDispatchers.values()) {
    void dispatcher.close().catch(() => {});
  }
  accountProxyDispatchers.clear();
}

function subnetPrefix(hostname: string): string {
  const parts = hostname.trim().toLowerCase().split(".");
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}` : hostname.trim().toLowerCase();
}

export type RealDebridProxyRoutingSettings = Pick<
  AppSettings,
  "proxyDownloadEnabled" | "proxyListPath" | "proxyApiProxyIndex" | "proxySingleIp" | "realDebridAccountProxyIndices"
> & RealDebridAccountSettings;

export function resolveRealDebridAccountProxyIndex(
  settings: RealDebridProxyRoutingSettings,
  accountId?: string | null
): number {
  const baseIndex = Math.max(1, Math.min(100000, Math.floor(Number(settings.proxyApiProxyIndex) || 1)));
  const normalizedId = String(accountId || "").trim();
  if (!settings.proxyDownloadEnabled || !settings.proxySingleIp || !normalizedId || !isRealDebridApiAccountId(normalizedId)) {
    return baseIndex;
  }
  const proxies = listFixedProxies(settings.proxyListPath);
  if (proxies.length <= 1) {
    return baseIndex;
  }
  const safeBase = baseIndex <= proxies.length ? baseIndex : 1;
  const apiAccounts = getRealDebridAccounts(settings).filter((account) => account.kind === "api");
  const pinnedMap = settings.realDebridAccountProxyIndices || {};
  const assigned = new Map<string, number>();
  const usedIndices = new Set<number>();
  const usedHosts = new Set<string>();
  const usedSubnets = new Set<string>();
  const claim = (id: string, index: number): void => {
    assigned.set(id, index);
    usedIndices.add(index);
    const proxy = proxies[index - 1];
    if (proxy) {
      usedHosts.add(proxy.hostname.toLowerCase());
      usedSubnets.add(subnetPrefix(proxy.hostname));
    }
  };

  for (const account of apiAccounts) {
    const rawPinned = Math.floor(Number(pinnedMap[account.id]) || 0);
    if (rawPinned >= 1 && rawPinned <= proxies.length) {
      claim(account.id, rawPinned);
    }
  }
  if (!assigned.has(normalizedId)) {
    const rawPinned = Math.floor(Number(pinnedMap[normalizedId]) || 0);
    if (rawPinned >= 1 && rawPinned <= proxies.length) {
      return rawPinned;
    }
  }

  const pickDistinct = (preferSubnet: boolean): number | null => {
    for (let offset = 1; offset < proxies.length; offset += 1) {
      const candidateIndex = ((safeBase - 1 + offset) % proxies.length) + 1;
      if (usedIndices.has(candidateIndex)) continue;
      const proxy = proxies[candidateIndex - 1];
      if (!proxy) continue;
      const host = proxy.hostname.toLowerCase();
      if (usedHosts.has(host)) continue;
      if (preferSubnet && usedSubnets.has(subnetPrefix(host))) continue;
      return candidateIndex;
    }
    return null;
  };

  for (let i = 0; i < apiAccounts.length; i += 1) {
    const account = apiAccounts[i];
    if (assigned.has(account.id)) continue;
    if (i === 0 && !usedIndices.has(safeBase)) {
      claim(account.id, safeBase);
      continue;
    }
    const chosen = pickDistinct(true) ?? pickDistinct(false) ?? safeBase;
    claim(account.id, chosen);
  }

  return assigned.get(normalizedId) ?? safeBase;
}

export function getNetworkProxyDispatcherForIndex(
  settings: Pick<AppSettings, "proxyDownloadEnabled" | "proxyListPath" | "proxyApiProxyIndex">,
  requestedIndex: number
): Dispatcher | null {
  if (!settings.proxyDownloadEnabled) return null;
  const selected = selectFixedProxy(settings.proxyListPath, requestedIndex);
  if (selected.status !== "ok") {
    return blockedDispatcher(selected.status);
  }
  if (
    currentConfiguration.status === "active"
    && selected.proxy.url === currentConfiguration.proxy.url
    && selected.proxy.authorization === currentConfiguration.proxy.authorization
  ) {
    return null;
  }
  const key = `${selected.proxy.url}\0${selected.proxy.authorization}`;
  let dispatcher = accountProxyDispatchers.get(key);
  if (!dispatcher) {
    dispatcher = new ProxyAgent(proxyAgentOptions(selected.proxy));
    accountProxyDispatchers.set(key, dispatcher);
  }
  return dispatcher;
}

export async function fetchWithOptionalDispatcher(
  url: string,
  init: RequestInit,
  dispatcher?: Dispatcher | null
): Promise<Response> {
  if (!dispatcher) {
    return fetch(url, init);
  }
  return (await undiciFetch(url, { ...(init as unknown as UndiciRequestInit), dispatcher })) as unknown as Response;
}

export function configureNetworkProxy(settings: Pick<AppSettings, "proxyDownloadEnabled" | "proxyListPath" | "proxyApiProxyIndex">): NetworkProxyState {
  if (!settings.proxyDownloadEnabled) {
    if (currentConfiguration.status !== "disabled") {
      currentConfiguration = { status: "disabled", fingerprint: "disabled" };
      installDispatcher(null);
      closeAccountProxyDispatchers();
      refreshKnownElectronSessions();
      probeGeneration += 1;
      publishProbe(null);
    }
    return { status: "disabled" };
  }

  const selected = selectFixedProxy(settings.proxyListPath, settings.proxyApiProxyIndex);
  if (selected.status !== "ok") {
    const fingerprint = `blocked:${selected.status}`;
    if (currentConfiguration.fingerprint !== fingerprint) {
      currentConfiguration = { status: "blocked", reason: selected.status, fingerprint };
      installDispatcher(blockedDispatcher(selected.status));
      closeAccountProxyDispatchers();
      refreshKnownElectronSessions();
      probeGeneration += 1;
      publishProbe(null);
    }
    return { status: "blocked", reason: selected.status };
  }

  const fingerprint = `${selected.proxy.url}\0${selected.proxy.authorization}\0${selected.selectedIndex}`;
  if (currentConfiguration.fingerprint !== fingerprint) {
    const dispatcher = new ProxyAgent(proxyAgentOptions(selected.proxy));
    currentConfiguration = {
      status: "active",
      proxy: selected.proxy,
      selectedIndex: selected.selectedIndex,
      proxyCount: selected.proxyCount,
      fingerprint
    };
    installDispatcher(dispatcher);
    refreshKnownElectronSessions();
    startProbe(selected.proxy);
  }
  return { status: "active", selectedIndex: selected.selectedIndex, proxyCount: selected.proxyCount };
}

export function getNetworkProxyState(): NetworkProxyState {
  if (currentConfiguration.status === "disabled") return { status: "disabled" };
  if (currentConfiguration.status === "blocked") {
    return { status: "blocked", reason: currentConfiguration.reason };
  }
  return {
    status: "active",
    selectedIndex: currentConfiguration.selectedIndex,
    proxyCount: currentConfiguration.proxyCount
  };
}

export function getProxyAuthentication(authInfo: { isProxy: boolean; host: string; port: number }): { username: string; password: string } | null {
  if (!authInfo.isProxy || currentConfiguration.status !== "active") return null;
  const proxy = currentConfiguration.proxy;
  if (authInfo.host.toLowerCase() !== proxy.hostname.toLowerCase() || authInfo.port !== proxy.port) return null;
  if (!proxy.username && !proxy.password) return null;
  return { username: proxy.username, password: proxy.password };
}

export async function configureElectronProxySession(currentSession: Session): Promise<void> {
  knownSessions.add(currentSession);
  const previousFingerprint = configuredSessions.get(currentSession);
  if (previousFingerprint === currentConfiguration.fingerprint) return;

  try {
    if (currentConfiguration.status === "disabled") {
      if (previousFingerprint !== undefined) {
        await currentSession.setProxy({ mode: "direct" });
        await currentSession.closeAllConnections();
      }
    } else if (currentConfiguration.status === "active") {
      await currentSession.setProxy({
        mode: "fixed_servers",
        proxyRules: currentConfiguration.proxy.url.replace(/\/$/, "")
      });
      await currentSession.closeAllConnections();
    } else {
      await currentSession.setProxy({
        mode: "fixed_servers",
        proxyRules: "http://127.0.0.1:1"
      });
      await currentSession.closeAllConnections();
    }
    configuredSessions.set(currentSession, currentConfiguration.fingerprint);
  } catch {
    if (currentConfiguration.status !== "disabled") {
      await currentSession.setProxy({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:1" }).catch(() => {});
      await currentSession.closeAllConnections().catch(() => {});
    }
    throw new Error("proxy_only_session_configuration_failed");
  }
}

export async function shutdownNetworkProxy(): Promise<void> {
  const active = installedDispatcher;
  installedDispatcher = null;
  currentConfiguration = { status: "disabled", fingerprint: "disabled" };
  setGlobalDispatcher(originalDispatcher);
  const perAccount = Array.from(accountProxyDispatchers.values());
  accountProxyDispatchers.clear();
  knownSessions.clear();
  probeGeneration += 1;
  currentProbe = null;
  await Promise.all([
    ...(active && active !== originalDispatcher ? [active.close().catch(() => {})] : []),
    ...perAccount.map((dispatcher) => dispatcher.close().catch(() => {}))
  ]);
}
