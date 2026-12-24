import type {
  AddLinksPayload,
  AccountCheckScope,
  AccountCommandResult,
  AccountCredentialCheckInput,
  AccountSecretRequest,
  AccountSecretResult,
  ArchivePasswordListResult,
  AccountCreateCommand,
  AccountDeleteCommand,
  AccountReplaceCommand,
  AccountUpdateSecretCommand,
  AllDebridHostInfo,
  DebridAccountStatus,
  DebugSetupCheckResult,
  DebridLinkHostLimitInfo,
  DebridProvider,
  DuplicatePolicy,
  EnableRemoteDiagnosticsInput,
  ExtractionRequestResult,
  HistoryEntry,
  HistoryRevealResult,
  PackagePriority,
  RemoteDiagnosticsInfo,
  RendererSettings,
  RendererSettingsUpdate,
  RendererErrorReport,
  SessionStats,
  StartConflictEntry,
  StartConflictResolutionResult,
  SupportTraceConfig,
  UiSnapshot,
  UpdateCheckResult,
  UpdateInstallProgress,
  UpdateInstallResult
} from "./types";
import { isRealDebridWebAccountId } from "./real-debrid-accounts";
import type { OfflineSkipScope } from "./types";
import type { McpConfiguration, McpStatus } from "./mcp";
import type {
  CollectorEnrichmentRequest,
  CollectorEnrichmentProgress,
  CollectorInspectionResult,
  CollectorPersistenceState,
  CollectorTextPreparationRequest
} from "./collector";

export interface RealDebridLoginRequest {
  accountId: string;
  create?: boolean;
  dailyLimitBytes?: number;
}

export function validateRealDebridLoginRequest(value: unknown): Required<RealDebridLoginRequest> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Account-Payload ist ungültig");
  }
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== "accountId" && key !== "create" && key !== "dailyLimitBytes")
    || typeof raw.accountId !== "string"
    || !isRealDebridWebAccountId(raw.accountId)
    || (raw.create !== undefined && typeof raw.create !== "boolean")
    || (raw.dailyLimitBytes !== undefined && (typeof raw.dailyLimitBytes !== "number"
      || !Number.isFinite(raw.dailyLimitBytes)
      || raw.dailyLimitBytes < 0
      || raw.dailyLimitBytes > Number.MAX_SAFE_INTEGER))) {
    throw new Error("Account-Payload ist ungültig");
  }
  const create = raw.create === true;
  const dailyLimitBytes = Math.floor(Number(raw.dailyLimitBytes) || 0);
  if (!create && dailyLimitBytes !== 0) {
    throw new Error("Account-Payload ist ungültig");
  }
  return { accountId: raw.accountId.trim(), create, dailyLimitBytes: create ? dailyLimitBytes : 0 };
}

export interface ElectronApi {
  getMcpStatus(): Promise<McpStatus>;
  configureMcp(configuration: McpConfiguration): Promise<McpStatus>;
  rotateMcp(): Promise<McpStatus>;
  getMcpConnectionCode(): Promise<string>;
  getSnapshot: () => Promise<UiSnapshot>;
  getVersion: () => Promise<string>;
  checkUpdates: () => Promise<UpdateCheckResult>;
  installUpdate: () => Promise<UpdateInstallResult>;
  openExternal: (url: string) => Promise<boolean>;
  updateSettings: (settings: RendererSettingsUpdate) => Promise<RendererSettings>;
  resetProviderDailyUsage: (provider: DebridProvider) => Promise<RendererSettings>;
  resetDebridLinkApiKeyDailyUsage: (keyId: string) => Promise<RendererSettings>;
  createAccount: (command: AccountCreateCommand) => Promise<AccountCommandResult>;
  replaceAccount: (command: AccountReplaceCommand) => Promise<AccountCommandResult>;
  updateAccountSecret: (command: AccountUpdateSecretCommand) => Promise<AccountCommandResult>;
  deleteAccount: (command: AccountDeleteCommand) => Promise<AccountCommandResult>;
  addLinks: (payload: AddLinksPayload) => Promise<{ addedPackages: number; addedLinks: number; invalidCount: number }>;
  addContainers: (filePaths: string[]) => Promise<{ addedPackages: number; addedLinks: number }>;
  prepareCollectorText: (request: CollectorTextPreparationRequest) => Promise<CollectorInspectionResult>;
  prepareCollectorContainers: (filePaths: string[], addedAt: number) => Promise<CollectorInspectionResult>;
  enrichCollectorPackages: (request: CollectorEnrichmentRequest) => Promise<CollectorInspectionResult>;
  onCollectorEnrichmentProgress: (callback: (progress: CollectorEnrichmentProgress) => void) => () => void;
  getCollectorState: () => Promise<CollectorPersistenceState>;
  getCollectorStateSync: () => CollectorPersistenceState | null;
  saveCollectorState: (state: CollectorPersistenceState) => Promise<CollectorPersistenceState>;
  saveCollectorStateSync: (state: CollectorPersistenceState) => boolean;
  getPathForDroppedFile: (file: File) => string;
  getStartConflicts: () => Promise<StartConflictEntry[]>;
  resolveStartConflict: (packageId: string, policy: DuplicatePolicy) => Promise<StartConflictResolutionResult>;
  clearAll: () => Promise<void>;
  start: () => Promise<void>;
  startPackages: (packageIds: string[]) => Promise<void>;
  stop: () => Promise<void>;
  togglePause: () => Promise<boolean>;
  cancelPackage: (packageId: string) => Promise<void>;
  cancelPackages: (packageIds: string[]) => Promise<void>;
  removeOfflinePackages: (packageIds: string[], scope?: OfflineSkipScope) => Promise<number>;
  renamePackage: (packageId: string, newName: string) => Promise<void>;
  reorderPackages: (packageIds: string[]) => Promise<void>;
  removeItem: (itemId: string) => Promise<void>;
  removeItems: (itemIds: string[]) => Promise<void>;
  togglePackage: (packageId: string) => Promise<void>;
  exportPackageSelection: (packageIds: string[]) => Promise<{ saved: boolean; packageCount: number; linkCount: number; filePath?: string }>;
  exportItemSelection: (itemIds: string[]) => Promise<{ saved: boolean; packageCount: number; linkCount: number; filePath?: string }>;
  exportQueue: () => Promise<{ saved: boolean }>;
  importQueue: (json: string) => Promise<{ addedPackages: number; addedLinks: number }>;
  toggleClipboard: () => Promise<boolean>;
  writeClipboardText: (text: string) => Promise<boolean>;
  pickFolder: () => Promise<string | null>;
  pickProxyList: () => Promise<string | null>;
  pickContainers: () => Promise<string[]>;
  getSessionStats: () => Promise<SessionStats>;
  resetSessionStats: () => Promise<void>;
  resetDownloadStats: () => Promise<void>;
  restart: () => Promise<void>;
  quit: () => Promise<void>;
  exportBackup: (passphrase: string) => Promise<{ saved: boolean }>;
  selectBackupImport: () => Promise<{ selected: boolean; requiresPassphrase: boolean; message?: string }>;
  importBackup: (passphrase?: string) => Promise<{ restored: boolean; relaunch: boolean; message: string }>;
  cancelBackupImport: () => Promise<void>;
  exportOnlineBackup: () => Promise<{ key: string }>;
  importOnlineBackup: (key: string) => Promise<{ restored: boolean; relaunch: false; message: string }>;
  exportSupportBundle: () => Promise<{ saved: boolean; filePath?: string }>;
  openLog: () => Promise<void>;
  openLogDirectory: () => Promise<void>;
  openAuditLog: () => Promise<void>;
  openRenameLog: () => Promise<void>;
  openSessionLog: () => Promise<void>;
  openTraceLog: () => Promise<void>;
  openPackageLog: (packageId: string) => Promise<void>;
  openItemLog: (itemId: string) => Promise<void>;
  getDebugSetupCheck: () => Promise<DebugSetupCheckResult>;
  getRecentErrors: () => Promise<Array<{ ts: string; level: string; message: string }>>;
  testNotification: (url: string, mention: string) => Promise<boolean>;
  getTraceConfig: () => Promise<SupportTraceConfig>;
  setTraceEnabled: (enabled: boolean, note?: string, durationMinutes?: number) => Promise<SupportTraceConfig>;
  rotateDebugToken: () => Promise<{ path: string }>;
  getRemoteDiagnostics: () => Promise<RemoteDiagnosticsInfo>;
  enableRemoteDiagnostics: (input: EnableRemoteDiagnosticsInput) => Promise<RemoteDiagnosticsInfo>;
  disableRemoteDiagnostics: () => Promise<RemoteDiagnosticsInfo>;
  rotateRemoteDiagnosticsToken: () => Promise<RemoteDiagnosticsInfo>;
  openRealDebridLogin: (request?: RealDebridLoginRequest) => Promise<void>;
  openAllDebridLogin: () => Promise<void>;
  openDdownloadLogin: () => Promise<void>;
  importBestDebridCookies: () => Promise<number>;
  getAllDebridHostInfo: () => Promise<AllDebridHostInfo>;
  getDebridLinkHostLimits: () => Promise<DebridLinkHostLimitInfo[]>;
  checkDebridAccounts: (scope?: AccountCheckScope) => Promise<DebridAccountStatus[]>;
  checkAccountCredentials: (input: AccountCredentialCheckInput) => Promise<DebridAccountStatus>;
  revealAccountSecret: (input: AccountSecretRequest) => Promise<AccountSecretResult>;
  getArchivePasswordList: () => Promise<ArchivePasswordListResult>;
  retryExtraction: (packageId: string) => Promise<ExtractionRequestResult>;
  extractNow: (packageId: string) => Promise<ExtractionRequestResult>;
  resetPackage: (packageId: string) => Promise<void>;
  getHistory: () => Promise<HistoryEntry[]>;
  onHistoryEntryAdded: (callback: (entry: HistoryEntry) => void) => () => void;
  clearHistory: () => Promise<void>;
  removeHistoryEntry: (entryId: string) => Promise<void>;
  removeHistoryEntries: (entryIds: string[]) => Promise<void>;
  revealHistoryEntry: (entryId: string) => Promise<HistoryRevealResult>;
  setPackagePriority: (packageId: string, priority: PackagePriority) => Promise<void>;
  skipItems: (itemIds: string[]) => Promise<void>;
  resetItems: (itemIds: string[]) => Promise<void>;
  startItems: (itemIds: string[]) => Promise<void>;
  reportRendererError: (report: RendererErrorReport) => void;
  onStateUpdate: (callback: (snapshot: UiSnapshot) => void) => () => void;
  onClipboardDetected: (callback: (links: string[]) => void) => () => void;
  onUpdateInstallProgress: (callback: (progress: UpdateInstallProgress) => void) => () => void;
}
