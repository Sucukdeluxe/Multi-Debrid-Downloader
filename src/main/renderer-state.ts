import { parseDebridLinkApiKeys } from "../shared/debrid-link-keys";
import { getMegaDebridAccountsForMode, getMegaDebridDisabledAccountIdsForMode } from "../shared/mega-debrid-accounts";
import { getRealDebridAccounts } from "../shared/real-debrid-accounts";
import type { AppSettings, DebridAccountStatus, DebridProvider, RendererAccount, RendererAccountKind, RendererSettings } from "../shared/types";
import { collectAccountStatusRedactionValues, sanitizeDebridAccountStatus } from "./account-status-sanitizer";
import { nextDailyStartEpochMs } from "./daily-start-scheduler";

function maskValue(value: string, keepStart = 3, keepEnd = 3): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= keepStart + keepEnd) {
    return "*".repeat(trimmed.length);
  }
  return `${trimmed.slice(0, keepStart)}${"*".repeat(Math.max(4, trimmed.length - keepStart - keepEnd))}${trimmed.slice(-keepEnd)}`;
}

function safeStatus(status: DebridAccountStatus | undefined, redactions: readonly string[]): DebridAccountStatus | null {
  if (!status) {
    return null;
  }
  return sanitizeDebridAccountStatus(status, redactions);
}

function providerEnabled(settings: AppSettings, provider: DebridProvider): boolean {
  return !settings.disabledProviders.includes(provider);
}

function singleAccount(
  settings: AppSettings,
  kind: RendererAccountKind,
  provider: DebridProvider,
  identity: string,
  maskedIdentity: string,
  hasSecret: boolean
): RendererAccount {
  return {
    accountId: `svc-${provider}`,
    kind,
    provider,
    identity,
    maskedIdentity,
    hasSecret,
    enabled: providerEnabled(settings, provider),
    dailyLimitBytes: settings.providerDailyLimitBytes[provider] || 0,
    dailyUsageBytes: settings.providerDailyUsageBytes[provider] || 0,
    totalUsageBytes: settings.providerTotalUsageBytes[provider] || 0,
    status: null
  };
}

export function createRendererAccounts(settings: AppSettings, precomputedRedactions?: readonly string[]): RendererAccount[] {
  const accounts: RendererAccount[] = [];
  const redactions = precomputedRedactions ?? collectAccountStatusRedactionValues(settings);
  const realDebridAccounts = getRealDebridAccounts(settings);
  for (const account of realDebridAccounts) {
    const status = safeStatus(settings.debridAccountStatuses[account.id], redactions);
    accounts.push({
      accountId: account.id,
      kind: account.kind === "web" ? "realdebrid-web" : "realdebrid-api",
      provider: "realdebrid",
      identity: status?.username || "",
      maskedIdentity: account.maskedLogin,
      hasSecret: true,
      enabled: providerEnabled(settings, "realdebrid") && account.enabled,
      dailyLimitBytes: settings.realDebridAccountDailyLimitBytes[account.id] || 0,
      dailyUsageBytes: settings.realDebridAccountDailyUsageBytes[account.id] || 0,
      totalUsageBytes: settings.realDebridAccountTotalUsageBytes[account.id] || 0,
      status
    });
  }
  if (realDebridAccounts.length === 0 && (settings.realDebridUseWebLogin || settings.token.trim())) {
    accounts.push(singleAccount(
      settings,
      settings.realDebridUseWebLogin ? "realdebrid-web" : "realdebrid-api",
      "realdebrid",
      "",
      settings.realDebridUseWebLogin ? "Browser-Login" : maskValue(settings.token),
      true
    ));
  }
  for (const mode of ["api", "web"] as const) {
    const kind: RendererAccountKind = mode === "api" ? "megadebrid-api" : "megadebrid-web";
    const provider: DebridProvider = kind;
    const modeEnabled = mode === "api" ? settings.megaDebridApiEnabled : settings.megaDebridWebEnabled;
    const disabledIds = new Set(getMegaDebridDisabledAccountIdsForMode(settings, mode));
    for (const account of getMegaDebridAccountsForMode(settings, mode)) {
      accounts.push({
        accountId: account.id,
        kind,
        provider,
        identity: account.login,
        maskedIdentity: account.maskedLogin,
        hasSecret: Boolean(account.password),
        enabled: modeEnabled && providerEnabled(settings, provider) && !disabledIds.has(account.id),
        dailyLimitBytes: settings.megaDebridAccountDailyLimitBytes[account.id] || 0,
        dailyUsageBytes: settings.megaDebridAccountDailyUsageBytes[account.id] || 0,
        totalUsageBytes: settings.megaDebridAccountTotalUsageBytes[account.id] || 0,
        status: safeStatus(settings.debridAccountStatuses[account.id], redactions)
      });
    }
  }
  if (settings.bestDebridUseWebLogin || settings.bestToken.trim()) {
    accounts.push(singleAccount(
      settings,
      settings.bestDebridUseWebLogin ? "bestdebrid-web" : "bestdebrid-api",
      "bestdebrid",
      "",
      settings.bestDebridUseWebLogin ? "Cookie-Import" : maskValue(settings.bestToken),
      true
    ));
  }
  if (settings.allDebridUseWebLogin || settings.allDebridToken.trim()) {
    accounts.push(singleAccount(
      settings,
      settings.allDebridUseWebLogin ? "alldebrid-web" : "alldebrid-api",
      "alldebrid",
      "",
      settings.allDebridUseWebLogin ? "Browser-Login" : maskValue(settings.allDebridToken),
      true
    ));
  }
  if (settings.deepbridApiKey.trim()) {
    const status = safeStatus(settings.debridAccountStatuses["svc-deepbrid"], redactions);
    accounts.push({
      ...singleAccount(settings, "deepbrid-api", "deepbrid", status?.username || "", maskValue(settings.deepbridApiKey), true),
      status
    });
  }
  if (settings.ddownloadLogin.trim() && settings.ddownloadPassword) {
    const status = safeStatus(settings.debridAccountStatuses["svc-ddownload"], redactions);
    accounts.push({
      ...singleAccount(settings, "ddownload-login", "ddownload", settings.ddownloadLogin.trim(), maskValue(settings.ddownloadLogin, 2, 4), true),
      status
    });
  }
  if (settings.oneFichierApiKey.trim()) {
    accounts.push(singleAccount(settings, "onefichier-api", "onefichier", "", maskValue(settings.oneFichierApiKey), true));
  }
  for (const key of parseDebridLinkApiKeys(settings.debridLinkApiKeys)) {
    accounts.push({
      accountId: key.id,
      kind: "debridlink-api",
      provider: "debridlink",
      identity: "",
      maskedIdentity: key.masked,
      hasSecret: true,
      enabled: providerEnabled(settings, "debridlink") && !settings.debridLinkDisabledKeyIds.includes(key.id),
      dailyLimitBytes: settings.debridLinkApiKeyDailyLimitBytes[key.id] || 0,
      dailyUsageBytes: settings.debridLinkApiKeyDailyUsageBytes[key.id] || 0,
      totalUsageBytes: settings.debridLinkApiKeyTotalUsageBytes[key.id] || 0,
      status: safeStatus(settings.debridAccountStatuses[key.id], redactions)
    });
  }
  if (settings.linkSnappyLogin.trim() && settings.linkSnappyPassword) {
    accounts.push(singleAccount(settings, "linksnappy-login", "linksnappy", settings.linkSnappyLogin.trim(), maskValue(settings.linkSnappyLogin, 2, 4), true));
  }
  return accounts;
}

export function createRendererSettings(
  settings: AppSettings,
  precomputedAccounts?: readonly RendererAccount[],
  precomputedRedactions?: readonly string[]
): RendererSettings {
  const redactions = precomputedRedactions ?? collectAccountStatusRedactionValues(settings);
  const resolvedAccounts = precomputedAccounts ?? createRendererAccounts(settings, redactions);
  const configuredProviders = [...new Set(resolvedAccounts.map((account) => account.provider))];
  const rawUsageRules = settings.accountUsageRules;
  const clonedUsageRules = rawUsageRules && Object.keys(rawUsageRules).length > 0
    ? structuredClone(rawUsageRules)
    : {};
  return {
    language: settings.language,
    realDebridUseWebLogin: settings.realDebridUseWebLogin,
    realDebridDisabledAccountIds: [...settings.realDebridDisabledAccountIds],
    realDebridAccountDailyLimitBytes: { ...settings.realDebridAccountDailyLimitBytes },
    realDebridAccountDailyUsageBytes: { ...settings.realDebridAccountDailyUsageBytes },
    realDebridAccountTotalUsageBytes: { ...settings.realDebridAccountTotalUsageBytes },
    realDebridAccountProxyIndices: { ...settings.realDebridAccountProxyIndices },
    megaDebridApiEnabled: settings.megaDebridApiEnabled,
    megaDebridWebEnabled: settings.megaDebridWebEnabled,
    megaDebridPreferApi: settings.megaDebridPreferApi,
    bestDebridUseWebLogin: settings.bestDebridUseWebLogin,
    allDebridUseWebLogin: settings.allDebridUseWebLogin,
    debridLinkDisabledKeyIds: [...settings.debridLinkDisabledKeyIds],
    rememberToken: settings.rememberToken,
    configuredProviders,
    providerOrder: [...settings.providerOrder],
    accountUsageRules: clonedUsageRules,
    providerPrimary: settings.providerPrimary,
    providerSecondary: settings.providerSecondary,
    providerTertiary: settings.providerTertiary,
    autoProviderFallback: settings.autoProviderFallback,
    outputDir: settings.outputDir,
    createWorkDirectoriesOnStartup: settings.createWorkDirectoriesOnStartup,
    packageName: settings.packageName,
    autoExtract: settings.autoExtract,
    autoRename4sf4sj: settings.autoRename4sf4sj,
    keepGermanAudioOnly: settings.keepGermanAudioOnly,
    germanAudioMode: settings.germanAudioMode,
    extractDir: settings.extractDir,
    collectMkvToLibrary: settings.collectMkvToLibrary,
    mkvLibraryDir: settings.mkvLibraryDir,
    createExtractSubfolder: settings.createExtractSubfolder,
    hybridExtract: settings.hybridExtract,
    cleanupMode: settings.cleanupMode,
    extractConflictMode: settings.extractConflictMode,
    removeLinkFilesAfterExtract: settings.removeLinkFilesAfterExtract,
    removeSamplesAfterExtract: settings.removeSamplesAfterExtract,
    enableIntegrityCheck: settings.enableIntegrityCheck,
    autoResumeOnStart: settings.autoResumeOnStart,
    autoReconnect: settings.autoReconnect,
    reconnectWaitSeconds: settings.reconnectWaitSeconds,
    completedCleanupPolicy: settings.completedCleanupPolicy,
    maxParallel: settings.maxParallel,
    spreadDownloadsAcrossPackages: settings.spreadDownloadsAcrossPackages,
    maxParallelExtract: settings.maxParallelExtract,
    retryLimit: settings.retryLimit,
    offlineSkipScope: settings.offlineSkipScope,
    speedLimitEnabled: settings.speedLimitEnabled,
    speedLimitKbps: settings.speedLimitKbps,
    speedLimitMode: settings.speedLimitMode,
    proxyDownloadEnabled: settings.proxyDownloadEnabled,
    proxyListPath: settings.proxyListPath,
    proxyApiProxyIndex: settings.proxyApiProxyIndex,
    proxySingleIp: settings.proxySingleIp,
    proxyConnectionsPerDownload: settings.proxyConnectionsPerDownload,
    updateRepo: settings.updateRepo,
    autoUpdateCheck: settings.autoUpdateCheck,
    clipboardWatch: settings.clipboardWatch,
    switchToCollectorOnClipboard: settings.switchToCollectorOnClipboard,
    minimizeToTray: settings.minimizeToTray,
    theme: settings.theme,
    themePreference: settings.themePreference,
    logStorageLocation: settings.logStorageLocation,
    collapseNewPackages: settings.collapseNewPackages,
    animatePackageDisclosure: settings.animatePackageDisclosure,
    historyRetentionMode: settings.historyRetentionMode,
    historyMaxEntries: settings.historyMaxEntries,
    historyMaxAgeDays: settings.historyMaxAgeDays,
    accountListShowDetailedDebridLinkKeys: settings.accountListShowDetailedDebridLinkKeys,
    autoSortPackagesByProgress: settings.autoSortPackagesByProgress,
    autoSkipExtracted: settings.autoSkipExtracted,
    hideExtractedItems: settings.hideExtractedItems,
    confirmDeleteSelection: settings.confirmDeleteSelection,
    backupIncludeDownloads: settings.backupIncludeDownloads,
    backupIncludeRemoteDiagnostics: settings.backupIncludeRemoteDiagnostics,
    archivePasswordListConfigured: Boolean(settings.archivePasswordList.trim()),
    notifyUrlConfigured: Boolean(settings.notifyUrl.trim()),
    notifyMention: settings.notifyMention,
    notifyOnPackageCompleted: settings.notifyOnPackageCompleted,
    notifyOnPackageFailed: settings.notifyOnPackageFailed,
    notifyOnRunFinished: settings.notifyOnRunFinished,
    notifyPackageSuccessMode: settings.notifyPackageSuccessMode,
    notifyOnRemainingBelow: settings.notifyOnRemainingBelow,
    notifyRemainingThresholdGb: settings.notifyRemainingThresholdGb,
    notifyOnDownloadStall: settings.notifyOnDownloadStall,
    notifyStallAfterSeconds: settings.notifyStallAfterSeconds,
    notifyStallCooldownMinutes: settings.notifyStallCooldownMinutes,
    notifyOnDownloadRecovery: settings.notifyOnDownloadRecovery,
    totalDownloadedAllTime: settings.totalDownloadedAllTime,
    totalCompletedFilesAllTime: settings.totalCompletedFilesAllTime,
    totalRuntimeAllTimeMs: settings.totalRuntimeAllTimeMs,
    bandwidthSchedules: settings.bandwidthSchedules.map((entry) => ({ ...entry })),
    columnOrder: [...settings.columnOrder],
    columnOrderVersion: settings.columnOrderVersion,
    extractCpuPriority: settings.extractCpuPriority,
    autoExtractWhenStopped: settings.autoExtractWhenStopped,
    downloadDiskReserveGb: settings.downloadDiskReserveGb,
    failedExtractionCleanupMinutes: settings.failedExtractionCleanupMinutes,
    disabledProviders: [...settings.disabledProviders],
    hosterRouting: { ...settings.hosterRouting },
    providerDailyLimitBytes: { ...settings.providerDailyLimitBytes },
    providerDailyUsageBytes: { ...settings.providerDailyUsageBytes },
    providerTotalUsageBytes: { ...settings.providerTotalUsageBytes },
    debridLinkApiKeyDailyLimitBytes: { ...settings.debridLinkApiKeyDailyLimitBytes },
    debridLinkApiKeyDailyUsageBytes: { ...settings.debridLinkApiKeyDailyUsageBytes },
    debridLinkApiKeyTotalUsageBytes: { ...settings.debridLinkApiKeyTotalUsageBytes },
    megaDebridDisabledAccountIds: [...settings.megaDebridDisabledAccountIds],
    megaDebridApiDisabledAccountIds: [...settings.megaDebridApiDisabledAccountIds],
    megaDebridWebDisabledAccountIds: [...settings.megaDebridWebDisabledAccountIds],
    megaDebridAccountDailyLimitBytes: { ...settings.megaDebridAccountDailyLimitBytes },
    megaDebridAccountDailyUsageBytes: { ...settings.megaDebridAccountDailyUsageBytes },
    megaDebridAccountTotalUsageBytes: { ...settings.megaDebridAccountTotalUsageBytes },
    debridAccountStatuses: Object.fromEntries(Object.entries(settings.debridAccountStatuses).map(([id, status]) => [id, safeStatus(status, redactions)])),
    providerDailyUsageDay: settings.providerDailyUsageDay,
    dailyStartEnabled: settings.dailyStartEnabled,
    dailyStartMinuteOfDay: settings.dailyStartMinuteOfDay,
    dailyStartFirstLocalDate: settings.dailyStartFirstLocalDate,
    dailyStartLastHandledLocalDate: settings.dailyStartLastHandledLocalDate,
    dailyStartPendingLocalDate: settings.dailyStartPendingLocalDate,
    dailyStartLastOutcome: settings.dailyStartLastOutcome,
    scheduledStartEpochMs: settings.scheduledStartEpochMs,
    nextDailyStartEpochMs: nextDailyStartEpochMs(settings)
  } as RendererSettings;
}

export function createRendererState(settings: AppSettings): { settings: RendererSettings; accounts: RendererAccount[] } {
  const redactions = collectAccountStatusRedactionValues(settings);
  const accounts = createRendererAccounts(settings, redactions);
  return {
    settings: createRendererSettings(settings, accounts, redactions),
    accounts
  };
}
