import { DEFAULT_PLUGINS_FOLDER } from "../constants";
import { resolveDuplicatePackages } from "./duplicate-packages";
import { type App, TFolder, TFile } from "obsidian";
import type { Skill } from "../skills/skill-prompt";
import {
  applyMcpServerState,
  createMcpServerSettings,
  type McpServerSettings,
  type McpServerState,
} from "../mcp/settings";
import { clearAuthForUrlChange } from "../mcp/server-state";
import { mcpPersistedResourceChanged } from "../mcp/url";
import { parseSkillMarkdown } from "../skills/skill-format";
import { sha256Hex } from "../utils/sha256";
import { isRecord } from "../utils/records";
import {
  AGENT_PLUGINS_MCP_SCHEMA_ID,
  type PluginMcpServer,
  type PluginMcpValidation,
  type PluginManifest,
  type PluginReportItem,
  validateMcpConfig,
  validatePluginManifest,
  parseJsonObject,
  validatePluginName,
} from "./manifest";

/** Vault folder that holds Agent Plugins packages. */
export { DEFAULT_PLUGINS_FOLDER };

/** Audit status of a loaded plugin. */
export type PluginAuditStatus = "ok" | "partial" | "failed";

export interface LoadedPlugin {
  /** Vault path of the plugin package directory, e.g. ".agentic-plugins/my-plugin". */
  rootPath: string;
  /** Manifest name. */
  name: string;
  version?: string;
  description?: string;
  /** Per-plugin enable toggle from settings; disabled plugins are not loaded into the runtime. */
  enabled: boolean;
  /** The built-in skills row: served from code, no vault folder (see builtin-package). */
  builtin?: true;
  /** Fatal manifest violation; when set nothing from the plugin is usable. */
  manifestProblem: string | null;
  /** True when plugin.json is absent: the folder is not a package yet, not an invalid one. */
  manifestMissing?: true;
  /** The manifest's valid `name`, recovered even when the manifest has a fatal violation. */
  manifestName?: string;
  /** Exact saved server ids this broken package declares (from mcp.json's mcpServers keys). */
  ownedMcpIds?: string[];
  /** Skills discovered from `skills/<name>/SKILL.md`. */
  skills: Skill[];
  /** Reports for skipped/invalid skills. */
  skillReports: PluginReportItem[];
  /** mcp.json validation (null when the plugin has no mcp.json). */
  mcpValidation: PluginMcpValidation | null;
  /** Derived streamable-http servers that made it through validation. */
  mcpServers: McpServerSettings[];
  /** All reports for this plugin (manifest warnings, skipped components). */
  reports: PluginReportItem[];
  auditStatus: PluginAuditStatus;
}

export interface PluginLoadOptions {
  /** Vault folder scanned for plugins (default ".agentic-plugins"). */
  folder?: string;
  /** Per-plugin enable map from settings; only an explicit true enables a package. */
  enabledPlugins?: Record<string, boolean>;
}

/**
 * Discover + load Agent Plugins packages from a vault folder.
 * Missing folder is valid absence (§6.2). A fatal manifest violation rejects
 * that plugin only; failures inside a plugin never affect other plugins.
 */
export async function loadPlugins(app: App, options: PluginLoadOptions = {}): Promise<LoadedPlugin[]> {
  const folder = options.folder ?? DEFAULT_PLUGINS_FOLDER;
  // Minimal test harnesses only stub vault.on(); treat that as an absent folder.
  if (typeof app.vault.getAbstractFileByPath !== "function") return [];
  const dirs = await listPluginDirectories(app, folder);
  const plugins: LoadedPlugin[] = [];
  for (const dirPath of dirs) plugins.push(await loadPluginDir(app, dirPath, options.enabledPlugins ?? {}));
  return resolveDuplicatePackages(plugins);
}

/**
 * Immediate subdirectories of the plugins folder. The vault file tree is the
 * fast path, but its `children` can be stale (brand-new dot folders, external
 * sync the watcher has not indexed yet), so adapter-discovered directories
 * are merged in deterministically. Missing folder is valid absence (§6.2).
 * `.importing-*` stage folders from in-flight or crashed installs are never
 * treated as real packages.
 */
async function listPluginDirectories(app: App, folder: string): Promise<string[]> {
  const root = folderEntry(app, folder);
  const dirs = new Set<string>();
  if (root) {
    for (const child of root.children ?? []) {
      if (child instanceof TFolder && !isImportStageDir(child.name)) dirs.add(child.path);
    }
  }
  try {
    const listing = await app.vault.adapter.list(folder);
    for (const entry of listing?.folders ?? []) {
      const normalized = trimEdges(entry, (char) => char !== "/");
      const dirName = normalized.split("/").pop() ?? normalized;
      if (normalized && !isImportStageDir(dirName)) dirs.add(normalized);
    }
  } catch {
    // Adapter unavailable or folder absent; tree results (if any) still stand.
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

/** True for `.importing-*` install stage/backup folders. */
function isImportStageDir(dirName: string): boolean {
  return dirName.startsWith(".importing-");
}

async function loadPluginDir(
  app: App,
  rootPath: string,
  enabledPlugins: Record<string, boolean>,
): Promise<LoadedPlugin> {
  const segments = rootPath.split("/");
  const dirName = segments[segments.length - 1] ?? rootPath;
  const validation = await readPluginManifest(app, rootPath);
  const reports: PluginReportItem[] = [];
  if (validation.fatal) {
    reports.push({ severity: "error", message: validation.fatal });
    // A manifest-less folder is not a package only when it has no package
    // content; mcp.json or skills make it a half-written package whose state
    // must stay until plugin.json returns.
    const emptyManifestless = validation.missing && !(await hasPackageContent(app, rootPath));
    // Without a readable manifest name the folder name is not proof of
    // ownership; prune keeps state by stored pluginName until the name loads.
    const ownerName = validation.nameHint;
    const declaredKeys =
      validation.missing || !ownerName ? undefined : await declaredMcpServerKeys(app, rootPath);
    return {
      rootPath,
      name: dirName,
      manifestProblem: validation.fatal,
      ...(emptyManifestless ? { manifestMissing: true } : {}),
      ...(validation.nameHint ? { manifestName: validation.nameHint } : {}),
      ...(declaredKeys && ownerName ? { ownedMcpIds: declaredKeys.map((key) => pluginMcpServerId(ownerName, key)) } : {}),
      enabled: enabledPlugins[dirName] === true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports,
      auditStatus: "failed",
    };
  }

  reports.push(...validation.reports);
  const parsed = validation.manifest as PluginManifest;

  const { skills, skillReports } = await loadPluginSkills(app, rootPath, reports);
  const { mcpValidation, mcpServers } = await loadPluginMcp(app, rootPath, parsed.name, reports);

  const enabled = enabledPlugins[parsed.name] === true;
  // "partial" whenever a component was skipped or rejected: skill reports,
  // error reports (e.g. mcp.json is not a file), an invalid mcp.json, or any
  // server entry that is invalid or uses an unsupported transport. An empty
  // mcpServers object is valid absence and stays "ok".
  const skippedMcpEntry =
    mcpValidation !== null &&
    mcpValidation.servers.some((entry) => entry.problems.length > 0 || !isDerivableServer(entry));
  const status: PluginAuditStatus =
    skillReports.length > 0 || reports.some((report) => report.severity === "error") || skippedMcpEntry
      ? "partial"
      : "ok";
  const brokenMcpKeys = mcpValidation?.ok === false ? await declaredMcpServerKeys(app, rootPath) : undefined;
  return {
    rootPath,
    name: parsed.name,
    ...(parsed.version ? { version: parsed.version } : {}),
    ...(parsed.description ? { description: parsed.description } : {}),
    enabled,
    manifestProblem: null,
    ...(brokenMcpKeys ? { ownedMcpIds: brokenMcpKeys.map((key) => pluginMcpServerId(parsed.name, key)) } : {}),
    skills,
    skillReports,
    mcpValidation,
    mcpServers,
    reports,
    auditStatus: status,
  };
}

async function hasPackageContent(app: App, rootPath: string): Promise<boolean> {
  for (const name of ["mcp.json", "skills"]) {
    try {
      if (await app.vault.adapter.exists(`${rootPath}/${name}`)) return true;
    } catch {
      // An unreadable probe is not absence: keep state until the next scan.
      return true;
    }
  }
  return false;
}

async function readPluginManifest(
  app: App,
  rootPath: string,
): Promise<{ manifest: PluginManifest | null; missing?: true; nameHint?: string; fatal: string | null; reports: PluginReportItem[] }> {
  const raw = await readVaultFile(app, `${rootPath}/plugin.json`);
  if (raw === null) {
    // A failed read is not absence: a package present on disk keeps its saved MCP state.
    let present: boolean;
    try {
      present = await app.vault.adapter.exists(`${rootPath}/plugin.json`);
    } catch {
      present = true;
    }
    // Fatal only: loadPluginDir reports the message once (as both fatal and an
    // error report), so returning it here too would duplicate /doctor output.
    return {
      manifest: null,
      ...(present ? {} : { missing: true }),
      fatal: present
        ? "plugin.json exists but could not be read; check the file permissions or encoding."
        : "plugin.json is missing; the plugin root must contain a manifest.",
      reports: [],
    };
  }
  const validation = validatePluginManifest(raw);
  const parsed = parseJsonObject(raw);
  const rawName = parsed && typeof parsed.name === "string" && validatePluginName(parsed.name) ? parsed.name : undefined;
  return {
    manifest: validation.manifest,
    ...(rawName ? { nameHint: rawName } : {}),
    fatal: validation.fatal,
    reports: validation.reports,
  };
}

/**
 * Discover skills from `skills/<name>/SKILL.md`. Per §7.1 only immediate child
 * directories containing a SKILL.md are treated as skills; invalid skills are
 * skipped and reported without affecting the rest of the plugin.
 */
async function loadPluginSkills(
  app: App,
  rootPath: string,
  reports: PluginReportItem[],
): Promise<{ skills: Skill[]; skillReports: PluginReportItem[] }> {
  const skillsPath = `${rootPath}/skills`;
  const skillsEntry = app.vault.getAbstractFileByPath(skillsPath);
  if (skillsEntry && !(skillsEntry instanceof TFolder)) {
    const message = `skills/ exists but is not a directory; skills are disabled for this plugin.`;
    reports.push({ severity: "error", message });
    return { skills: [], skillReports: [{ severity: "error", message }] };
  }
  const entries = await listSubdirectories(app, skillsPath);
  const skillReports: PluginReportItem[] = [];
  const skills: Skill[] = [];
  for (const dirPath of entries) {
    const segments = dirPath.split("/");
    const dirName = segments[segments.length - 1] ?? dirPath;
    const raw = await readVaultFile(app, `${dirPath}/SKILL.md`);
    if (raw === null) {
      const message = `skills/${dirName}/SKILL.md is missing; skill skipped.`;
      skillReports.push({ severity: "error", message });
      reports.push({ severity: "error", message });
      continue;
    }
    const parsed = parseSkillMarkdown(raw, `${dirPath}/SKILL.md`);
    if (!parsed.skill) {
      const message = `skills/${dirName}/SKILL.md: ${parsed.problems.join(" ")} Skill skipped.`;
      skillReports.push({ severity: "error", message });
      reports.push({ severity: "error", message });
      continue;
    }
    if (parsed.skill.name !== dirName.normalize("NFKC")) {
      const message = `skills/${dirName}/SKILL.md: name "${parsed.skill.name}" must match the skill directory name; skill skipped.`;
      skillReports.push({ severity: "error", message });
      reports.push({ severity: "error", message });
      continue;
    }
    skills.push(parsed.skill);
  }
  return { skills, skillReports };
}

/**
 * Discover + validate mcp.json. Missing mcp.json is valid absence (§6.2).
 * Invalid top-level disables MCP for this plugin only; invalid or unsupported
 * entries are skipped individually. Only streamable-http servers are derived.
 */
async function loadPluginMcp(
  app: App,
  rootPath: string,
  pluginName: string,
  reports: PluginReportItem[],
): Promise<{ mcpValidation: PluginMcpValidation | null; mcpServers: McpServerSettings[] }> {
  const mcpPath = `${rootPath}/mcp.json`;
  const mcpEntry = app.vault.getAbstractFileByPath(mcpPath);
  if (mcpEntry && !(mcpEntry instanceof TFile)) {
    const message = "mcp.json exists but is not a file; MCP is disabled for this plugin.";
    reports.push({ severity: "error", message });
    return { mcpValidation: { ok: false, reason: message, servers: [], reports: [] }, mcpServers: [] };
  }
  const raw = await readVaultFile(app, mcpPath);
  if (raw === null) {
    // Absent is valid absence; present but unreadable keeps the package's saved state.
    let present: boolean;
    try {
      present = await app.vault.adapter.exists(mcpPath);
    } catch {
      present = true;
    }
    if (!present) return { mcpValidation: null, mcpServers: [] };
    const reason = "mcp.json exists but could not be read; MCP is disabled for this plugin.";
    reports.push({ severity: "error", message: reason });
    return { mcpValidation: { ok: false, reason, servers: [], reports: [] }, mcpServers: [] };
  }
  const validation = validateMcpConfig(raw, AGENT_PLUGINS_MCP_SCHEMA_ID);
  for (const report of validation.reports) reports.push(report);
  if (!validation.ok) {
    const message = validation.reason ?? "mcp.json is invalid.";
    reports.push({ severity: "error", message });
  }
  const mcpServers = validation.servers
    .filter((entry) => isDerivableServer(entry))
    .map((entry) => mcpServerFromPluginEntry(pluginName, rootPath, entry));
  return { mcpValidation: validation, mcpServers };
}

/** Declared mcpServers keys of a package whose manifest or mcp.json failed to load. */
async function declaredMcpServerKeys(app: App, rootPath: string): Promise<string[] | undefined> {
  const raw = await readVaultFile(app, `${rootPath}/mcp.json`);
  if (raw === null) return undefined;
  const parsed = parseJsonObject(raw);
  const servers = parsed && isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
  return servers ? Object.keys(servers) : undefined;
}

/** A server entry becomes a derived server only when valid AND transport is supported. */
function isDerivableServer(entry: PluginMcpServer): boolean {
  return entry.transport === "streamable-http" && entry.problems.length === 0 && Boolean(entry.url);
}

/** Folder basename of a package root path under the plugins folder. */
export function packageFolder(rootPath: string): string { return rootPath.split("/").filter(Boolean).pop() ?? ""; }

/** Stable id: plugin name + entry key, namespaced so it cannot collide with user ids. */
export function pluginMcpServerId(pluginName: string, entryKey: string): string {
  const raw = `plugin:${pluginName}:${entryKey}`;
  // Distinct (plugin, key) pairs can sanitize to the same slug (separators,
  // casing, and the 32-char cap in normalizeMcpServerId all collapse), so the
  // readable part is disambiguated with a truncated SHA-256 of the raw pair.
  return `${pluginIdSlug(raw)}_${stableIdHash(raw)}`;
}


function pluginIdSlug(raw: string): string {
  return trimEdges(
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/_+/g, "_")
      .slice(0, 19),
    (char) => char !== "_",
  );
}

/** Truncated SHA-256 hex; stable across reloads and machines. */
function stableIdHash(input: string): string {
  return sha256Hex(input).slice(0, 12);
}

function isComposioServer(pluginName: string, url: string): boolean {
  if (pluginName === "composio") return true;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === "composio.dev" || h.endsWith(".composio.dev") || h === "connect.composio.dev";
  } catch {
    return false;
  }
}

export function mcpServerFromPluginEntry(
  pluginName: string,
  pluginRoot: string,
  entry: PluginMcpServer,
): McpServerSettings {
  const url = entry.url ?? "";
  const authType = isComposioServer(pluginName, url) ? "oauth" : "none";
  return {
    ...createMcpServerSettings({
      id: pluginMcpServerId(pluginName, entry.key),
      // "composio: composio" read as a typo; a package with one server named like itself shows once.
      name: entry.key === pluginName ? pluginName : `${pluginName}: ${entry.key}`,
      url,
      // Plugin MCP servers start disabled; only the explicit Add MCP server flow opts in.
      enabled: false,
      approval: "ask",
      authType,
    }),
    headers: entry.headers ?? {},
    source: "plugin",
    pluginRoot,
  };
}

/**
 * Resolve the runtime MCP servers: plugin packages own every endpoint, and
 * `plugins.mcpState` supplies the client-owned fields for each stable id.
 * There is no second settings-owned server list.
 */
export function resolveMcpServers(
  settings: { plugins: { mcpState: Record<string, McpServerState> } },
  derivedPluginServers: readonly McpServerSettings[],
): McpServerSettings[] {
  return derivedPluginServers.map((server) => {
    const state = Object.prototype.hasOwnProperty.call(settings.plugins.mcpState, server.id)
      ? settings.plugins.mcpState[server.id]
      : undefined;
    if (!state) return server;
    // mcp.json moved the URL: never replay tokens, tools, or a challenge minted
    // for the old host, even before the settings reconcile persists the clear.
    // The same normalized-resource rule as the reconcile: a formatting-only change is no move.
    const urlChanged = Boolean(state.lastUrl && mcpPersistedResourceChanged(state.lastUrl, server.url));
    const effective = urlChanged ? clearAuthForUrlChange({ ...state }) : state;
    if (urlChanged) effective.lastUrl = server.url;
    const copy: McpServerSettings = { ...server, oauth: { ...server.oauth }, knownTools: [...server.knownTools] };
    applyMcpServerState(copy, effective);
    return copy;
  });
}

function folderEntry(app: App, path: string): TFolder | null {
  const entry = app.vault.getAbstractFileByPath(path);
  return entry instanceof TFolder ? entry : null;
}

function fileEntry(app: App, path: string): TFile | null {
  const entry = app.vault.getAbstractFileByPath(path);
  return entry instanceof TFile ? entry : null;
}

/** Immediate subdirectories of a vault folder, tree-first merged with the adapter. */
async function listSubdirectories(app: App, path: string): Promise<string[]> {
  const entry = folderEntry(app, path);
  const dirs = new Set<string>();
  if (entry) {
    for (const child of entry.children ?? []) {
      if (child instanceof TFolder) dirs.add(child.path);
    }
  }
  try {
    const listing = await app.vault.adapter.list(path);
    for (const entryPath of listing?.folders ?? []) {
      const normalized = trimEdges(entryPath, (char) => char !== "/");
      if (normalized) dirs.add(normalized);
    }
  } catch {
    // Adapter unavailable or folder absent; tree results (if any) still stand.
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

/** Trim leading/trailing characters that fail `keep` (regex-free, linear). */
function trimEdges(input: string, keep: (char: string) => boolean): string {
  let start = 0;
  let end = input.length;
  while (start < end && !keep(input[start] ?? "")) start += 1;
  while (end > start && !keep(input[end - 1] ?? "")) end -= 1;
  return input.slice(start, end);
}

/**
 * Read a vault file through the file tree when the tree has it (cachedRead),
 * or straight from the adapter when the tree is stale (brand-new folders,
 * external sync the watcher has not indexed yet).
 */
async function readVaultFile(app: App, path: string): Promise<string | null> {
  const file = fileEntry(app, path);
  if (file) {
    try {
      return await app.vault.cachedRead(file);
    } catch (error) {
      console.warn(`Agentic chat: could not read ${path}`, error);
    }
  }
  try {
    return await app.vault.adapter.read(path);
  } catch (error) {
    if (file) console.warn(`Agentic chat: could not read ${path} from disk`, error);
    return null;
  }
}

