import { describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { createMcpTools } from "../src/main/mcp/tools";
import { McpFiles } from "../src/main/mcp/files";
import { validateSchema, type Schema } from "../src/main/mcp/security";
import type { AppController } from "../src/main/app-controller";
import type { McpScope } from "../src/shared/mcp";
import AdmZip from "adm-zip";
import { createRendererAccounts } from "../src/main/renderer-state";

vi.mock("../src/main/windows-host-diagnostics", () => ({ getWindowsHostDiagnostics: () => ({ testHost: true }), getWindowsHostDiagnosticsAsync: async () => ({ testHost: true }) }));
vi.mock("../src/main/host-resources", () => ({ sampleHostResources: async (seconds: number) => ({ testResources: true, seconds }) }));
vi.mock("../src/main/storage-probe", () => ({ startStorageProbe: (mode: string) => ({ mode, state: 'running' }), getStorageProbe: () => ({ state: 'idle' }), cancelStorageProbe: () => ({ requested: false }) }));
vi.mock("../src/main/debrid", () => ({ getProviderRuntimeSnapshot: () => ({ testProvider: true }) }));

function fixture(installerUploads?: any, windowsMaintenance?: any) {
  let settings = defaultSettings();
  settings.token = "private-api-credential";
  settings.realDebridApiTokens = "private-api-credential";
  const updateSettings = vi.fn(async patch => { settings = { ...settings, ...patch }; return {}; });
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  const explicit: Record<string, unknown> = {
    getSettings: () => settings,
    getSnapshot: () => ({ session: { packages: { p: { id: "p", name: "package", itemIds: ["i"], extractProgress: { percent: 40, completed: 2, active: 1, total: 5 } } }, items: { i: { id: "i", packageId: "p", status: "queued", fullStatus: "Wartet", statusInfo: { phase: "queued" } } } } }),
    getHistory: () => [{ id: "h" }],
    getCollectorState: () => ({ packages: [], collapsedPackageIds: [] }),
    exportQueue: () => JSON.stringify({ packages: [], items: [] }),
    exportBackup: () => Buffer.from("encrypted backup"),
    exportSupportBundle: async () => { const zip = new AdmZip(); zip.addFile("test.json", Buffer.from('{"token":"private-api-credential"}')); return { buffer: zip.toBuffer(), defaultFileName: "test.zip" }; },
    getVersion: () => "test"
  };
  explicit.resetProviderDailyUsage = () => settings;
  explicit.resetDebridLinkApiKeyDailyUsage = () => settings;
  const controller = new Proxy({}, { get: (_target, property) => {
    if (typeof property !== "string") return undefined;
    if (explicit[property]) return explicit[property];
    if (!calls.has(property)) calls.set(property, vi.fn(() => ({})));
    return calls.get(property);
  } }) as AppController;
  const files = new McpFiles(() => []);
  for (const method of ["listRoots", "list", "read", "hash", "allowedPath", "remove"] as const) vi.spyOn(files, method).mockImplementation((() => method === "allowedPath" ? Promise.resolve("C:/test.dlc") : Promise.resolve({})) as any);
  vi.spyOn(files, "openBinary").mockResolvedValue({ handle: { read: async () => ({ bytesRead: 0 }), close: async () => {} }, stat: { size: 0 }, fileName: "test.rar", validate: async () => {} } as any);
  const scopes: McpScope[] = ["read", "control", "files", "transfer", "secrets"];
  const tools = createMcpTools({ controller, files, installerUploads, windowsMaintenance, updates: { start: vi.fn(async () => ({})), status: vi.fn(async () => ({})) } as any, updateSettings, getScopes: () => scopes, getSecrets: () => ["private-api-credential"], restart: vi.fn(), quit: vi.fn() });
  return { tools, calls, updateSettings, settings, scopes };
}
function sample(schema: Schema, key = ""): unknown {
  if (schema.enum) return schema.enum[0];
  if (schema.type === "object") return Object.fromEntries((schema.required || []).map(name => [name, sample(schema.properties![name], name)]));
  if (schema.type === "array") return [sample(schema.items!, key)];
  if (schema.type === "boolean") return true;
  if (schema.type === "integer" || schema.type === "number") return schema.minimum || 0;
  if (key === "expectedVersion") return "2.0.101";
  if (key === "requestKey") return "test-update-1";
  return key === "packageId" || key === "packageIds" ? "p" : key === "itemId" || key === "itemIds" ? "i" : key === "entryIds" ? "h" : "x";
}
const context = { signal: new AbortController().signal, sessionId: "s", principalId: "p", requestId: "r" };
describe("complete MCP tool catalog", () => {
  it("shows the write pacing in the performance output", async () => {
    const performanceTool = fixture().tools.find(tool => tool.name === "mdd_performance")!;
    expect(await performanceTool.run({}, context)).toMatchObject({
      diskPacing: { mode: "off", capBps: 0, activeExtractions: 0, waitingWriters: 0, writers: [], downloadWrites: { baseLimit: 3, effectiveLimit: 3 } }
    });
  });
  it("restricts Windows maintenance to explicit fixed actions with the local updates grant", async () => {
    const maintenance = { start: vi.fn(async () => ({ state: 'queued' })), get: vi.fn(async () => ({ state: 'idle' })) };
    const tool = fixture(undefined, maintenance).tools.find(entry => entry.name === 'mdd_windows_maintenance_start')!;
    expect(tool.scopes).toEqual(['control', 'updates']);
    expect(tool.destructive).toBe(true);
    expect(tool.confirmationBypassScope).toBe('updates');
    const args = { action: 'scan', requestKey: 'scan-one', expectedBuild: '20348', backupConfirmed: true };
    validateSchema(args, tool.inputSchema);
    await tool.run(args, context);
    expect(maintenance.start).toHaveBeenCalledWith(args);
    expect(() => validateSchema({ ...args, action: 'shell' }, tool.inputSchema)).toThrow();
    expect(() => validateSchema({ ...args, command: 'cmd.exe' }, tool.inputSchema)).toThrow();
  });
  it("lists the typed status of links and the extraction progress of packages", async () => {
    const { tools } = fixture();
    const run = (name: string) => tools.find((tool) => tool.name === name)!.run({}, context);

    expect(JSON.stringify(await run("mdd_items_list"))).toContain('"statusInfo":{"phase":"queued"}');
    expect(JSON.stringify(await run("mdd_packages_list"))).toContain('"extractProgress":{"percent":40,"completed":2,"active":1,"total":5}');
  });
  it("limits the extraction grant to extraction tools", () => {
    const h = fixture();
    for (const name of ["mdd_extract_now", "mdd_extract_retry"]) {
      const tool = h.tools.find(tool => tool.name === name)!;
      expect(tool.scopes).toContain("control");
      expect(tool.destructive).toBe(true);
      expect(tool.confirmationBypassScope).toBe("extraction");
    }
    for (const tool of h.tools.filter(tool => tool.confirmationBypassScope === "extraction")) {
      expect(["mdd_extract_now", "mdd_extract_retry"]).toContain(tool.name);
    }
  });
  it("requires the local updates grant for every direct-upload operation and passes the authenticated principal", async () => {
    const upload = { begin: vi.fn(), chunk: vi.fn(), status: vi.fn(), commit: vi.fn(), cancel: vi.fn() };
    const h = fixture(upload);
    const tools = h.tools.filter(tool => tool.name.startsWith("mdd_update_upload_"));
    expect(tools).toHaveLength(5);
    for (const tool of tools) expect(tool.scopes).toEqual(["control", "updates"]);
    const begin = tools.find(tool => tool.name.endsWith("_begin"))!;
    const manifest = { version: "2.0.105", baseVersion: "2.0.104", bytes: 131072, sha256: "a".repeat(64), expiresAt: Date.now() + 60000, installationId: "11111111-1111-4111-8111-111111111111", requestKey: "request-key-1" };
    await begin.run({ manifest, signature: "test-signature" }, context);
    expect(upload.begin).toHaveBeenCalledWith(manifest, "test-signature", context.principalId);
    const commit = tools.find(tool => tool.name.endsWith("_commit"))!;
    expect(commit.destructive).toBe(true);
    expect(commit.confirmationBypassScope).toBe("updates");
    expect(() => validateSchema({ uploadId: "id", filePath: "C:/arbitrary.exe" }, commit.inputSchema)).toThrow();
  });
  it.each(fixture().tools.map(tool => tool.name))("executes the explicit %s adapter with valid inputs", async name => {
    const h = fixture();
    const tool = h.tools.find(entry => entry.name === name)!;
    let args = sample(tool.inputSchema) as Record<string, unknown>;
    if (name === "mdd_settings_update") args = { patch: { maxParallel: 2 } };
    if (name === "mdd_collector_replace") args = { state: { packages: [], collapsedPackageIds: [] } };
    if (name === "mdd_collector_inspect") args = { rawText: "https://example.org/file" };
    if (name === "mdd_account_enabled") args = { accountId: createRendererAccounts(h.settings)[0].accountId, enabled: true };
    if (name === "mdd_backup_restore") args = { base64: "YQ==", passphrase: "password" };
    if (name === "mdd_cpu_profile") args = { seconds: 1 };
    if (name.startsWith("mdd_artifact_")) args = { artifactId: (await h.tools.find(entry => entry.name === "mdd_queue_export")!.run({}, context) as { artifactId: string }).artifactId };
    if (name.startsWith("mdd_files_transfer_") && !name.endsWith("_open") && !name.endsWith("_list")) {
      const info = await h.tools.find(entry => entry.name === "mdd_files_transfer_open")!.run({ rootId: "test", relativePath: "test" }, context) as { transferId: string };
      await new Promise(resolve => setTimeout(resolve, 1));
      args = { transferId: info.transferId, ...(name.endsWith("_read") ? { offset: 0 } : {}) };
    }
    if (name === "mdd_jobs_get" || name === "mdd_jobs_cancel") args = { jobId: (await h.tools.find(entry => entry.name === "mdd_files_hash_start")!.run({ rootId: "test", relativePath: "test" }, context) as { jobId: string }).jobId };
    validateSchema(args, tool.inputSchema);
    await expect(Promise.resolve(tool.run(args, context))).resolves.not.toBeInstanceOf(Error);
  });
  it("has explicit schemas, scopes and unique non-shell tools", () => {
    const { tools } = fixture();
    expect(tools.length).toBeGreaterThanOrEqual(60);
    expect(new Set(tools.map(tool => tool.name)).size).toBe(tools.length);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(15);
      expect(tool.scopes.length).toBeGreaterThan(0);
      expect(() => validateSchema({ ...sample(tool.inputSchema) as object, unknown_argument: true }, tool.inputSchema)).toThrow();
      expect(tool.name).not.toMatch(/shell|exec|powershell|javascript|ipc/);
    }
  });
  it("dispatches every tool through an explicit approved adapter", async () => {
    const h = fixture();
    const skip = new Set(["mdd_providers", "mdd_host_diagnostics", "mdd_logs_read", "mdd_jobs_get", "mdd_jobs_cancel", "mdd_files_transfer_get", "mdd_files_transfer_read", "mdd_files_transfer_close"]);
    const overrides: Record<string, object> = {
      mdd_settings_update: { patch: { maxParallel: 2 } },
      mdd_collector_replace: { state: { packages: [], collapsedPackageIds: [] } },
      mdd_collector_inspect: { rawText: "https://example.org/file" },
      mdd_account_enabled: { accountId: "rda_legacy_0", enabled: true },
      mdd_backup_restore: { base64: "YQ==", passphrase: "password" },
      mdd_account_check: { kind: "realdebrid-api", secret: "test-key" },
      mdd_cpu_profile: { seconds: 1 }
    };
    const queueExport = h.tools.find(t => t.name === "mdd_queue_export")!;
    const exported = await queueExport.run({}, context) as { artifactId: string };
    for (const tool of h.tools) {
      if (skip.has(tool.name) || tool.name === "mdd_account_enabled") continue;
      const args = (overrides[tool.name] || (tool.name.startsWith("mdd_artifact_") ? { artifactId: exported.artifactId } : sample(tool.inputSchema))) as Record<string, unknown>;
      validateSchema(args, tool.inputSchema);
      await expect(Promise.resolve(tool.run(args, context)), tool.name).resolves.not.toBeInstanceOf(Error);
    }
    expect(h.calls.get("start")).toHaveBeenCalledOnce();
    expect(h.calls.get("executeAccountCommand")).toHaveBeenCalledTimes(4);
  });
  it("refuses dangerous settings and preserves proxy-only", async () => {
    const h = fixture();
    const tool = h.tools.find(t => t.name === "mdd_settings_update")!;
    for (const patch of [{ outputDir: "C:/" }, { updateRepo: "attacker/repo" }, { proxyDownloadEnabled: false }, { unknown: true }]) await expect(Promise.resolve().then(() => tool.run({ patch }, context))).rejects.toThrow();
    expect(h.updateSettings).not.toHaveBeenCalled();
  });
  it("rechecks secret permissions when an artifact is read", async () => {
    const h = fixture();
    const artifact = await h.tools.find(t => t.name === "mdd_backup_export")!.run({ passphrase: "password" }, context) as { artifactId: string };
    const read = h.tools.find(t => t.name === "mdd_artifact_read")!;
    const result = await read.run({ artifactId: artifact.artifactId }, context) as { base64: string };
    expect(Buffer.from(result.base64, "base64").toString()).toBe("encrypted backup");
    h.scopes.splice(h.scopes.indexOf("secrets"), 1);
    expect(() => read.run({ artifactId: artifact.artifactId }, context)).toThrow();
  });
});
