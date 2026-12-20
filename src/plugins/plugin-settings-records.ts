import { reconcileMovedMcpServers } from "../mcp/server-state";
import type { AgenticChatSettings } from "../settings-schema";
import { clearMcpPerToolApprovals } from "../agent/approval";
import { createMcpServerState } from "../mcp/settings";
import { pruneMcpState } from "../mcp/server-state";
import { packageFolder, pluginMcpServerId, type LoadedPlugin } from "./loader";
import type { McpServerSettings, McpServerState } from "../mcp/settings";

/**
 * The one writer for the plugin-owned parts of settings: `plugins.enabled`,
 * `plugins.sources`, and `plugins.mcpState`. Each function mutates `settings`
 * in place and reports whether it changed anything; the caller decides when to
 * save.
 */

/** Drop settings whose package is gone from `plugins` (the fresh scan). */
export function pruneOrphanPluginSettings(
  settings: AgenticChatSettings,
  plugins: LoadedPlugin[],
  retainedBackups: ReadonlySet<string> = new Set(),
): boolean {
  const alive = collectAliveMcp(settings, plugins);
  const keep = (id: string): boolean => {
    const state = settings.plugins.mcpState[id];
    return state ? keepSavedState(id, state, alive, retainedBackups) : false;
  };
  const pruned = pruneMcpState(settings, alive.aliveIds, keep) || alive.backfilled;
  return pruneDeadPluginNames(settings, aliveNames(plugins, retainedBackups)) || pruned;
}

interface AliveMcp {
  aliveIds: Set<string>;
  presentOwners: Set<string>;
  presentFolders: Set<string>;
  brokenPresent: boolean;
  backfilled: boolean;
}

function markStateOwner(state: McpServerState, owner: string, folder: string): boolean {
  let changed = false;
  if (state.pluginName === undefined) {
    state.pluginName = owner;
    changed = true;
  }
  if (state.pluginFolder === undefined && folder) {
    state.pluginFolder = folder;
    changed = true;
  }
  return changed;
}

function collectAliveMcp(settings: AgenticChatSettings, plugins: LoadedPlugin[]): AliveMcp {
  const alive: AliveMcp = {
    aliveIds: new Set(),
    presentOwners: new Set(),
    presentFolders: new Set(),
    brokenPresent: false,
    backfilled: false,
  };
  for (const plugin of plugins) collectPluginAlive(settings, plugin, alive);
  return alive;
}

function collectPluginAlive(settings: AgenticChatSettings, plugin: LoadedPlugin, alive: AliveMcp): void {
  if (plugin.manifestMissing && !plugin.manifestName) return;
  const folder = packageFolder(plugin.rootPath);
  const broken = Boolean((plugin.manifestProblem && !plugin.manifestMissing) || plugin.mcpValidation?.ok === false);
  if (broken) collectBrokenPluginAlive(settings, plugin, folder, alive);
  else collectHealthyPluginAlive(settings, plugin, folder, alive);
}

function collectBrokenPluginAlive(settings: AgenticChatSettings, plugin: LoadedPlugin, folder: string, alive: AliveMcp): void {
  if (plugin.name) alive.presentOwners.add(plugin.name);
  if (plugin.manifestName) alive.presentOwners.add(plugin.manifestName);
  if (folder) alive.presentFolders.add(folder);
  alive.brokenPresent = true;
  const ownerName = plugin.manifestProblem && !plugin.manifestName ? undefined : plugin.manifestName ?? plugin.name;
  for (const id of plugin.ownedMcpIds ?? []) {
    alive.aliveIds.add(id);
    if (ownerName) markOwner(settings, id, ownerName, folder, alive);
  }
}

function collectHealthyPluginAlive(settings: AgenticChatSettings, plugin: LoadedPlugin, folder: string, alive: AliveMcp): void {
  for (const server of plugin.mcpServers) {
    alive.aliveIds.add(server.id);
    markOwner(settings, server.id, plugin.name, folder, alive);
  }
  // A declared entry that failed validation still belongs to this package.
  for (const entry of plugin.mcpValidation?.servers ?? []) {
    const id = pluginMcpServerId(plugin.name, entry.key);
    alive.aliveIds.add(id);
    markOwner(settings, id, plugin.name, folder, alive);
  }
}

function markOwner(settings: AgenticChatSettings, id: string, owner: string, folder: string, alive: AliveMcp): void {
  const state = settings.plugins.mcpState[id];
  if (state && markStateOwner(state, owner, folder)) alive.backfilled = true;
}

function keepSavedState(id: string, state: McpServerState, alive: AliveMcp, retainedBackups: ReadonlySet<string>): boolean {
  if (alive.aliveIds.has(id)) return true;
  if (state.pluginName && retainedBackups.has(state.pluginName)) return true;
  if (state.pluginFolder && retainedBackups.has(state.pluginFolder)) return true;
  // Legacy state without an owner cannot be attributed: keep it while a backup exists.
  if (state.pluginName === undefined && state.pluginFolder === undefined) return retainedBackups.size > 0 || alive.brokenPresent;
  if (state.pluginName === undefined) return alive.brokenPresent;
  if (alive.presentOwners.has(state.pluginName)) return true;
  return Boolean(state.pluginFolder && alive.presentFolders.has(state.pluginFolder));
}

function aliveNames(plugins: LoadedPlugin[], retainedBackups: ReadonlySet<string>): Set<string> {
  const names = new Set<string>(retainedBackups);
  for (const plugin of plugins) {
    names.add(plugin.name);
    if (plugin.manifestName) names.add(plugin.manifestName);
  }
  return names;
}

function pruneDeadPluginNames(settings: AgenticChatSettings, alive: Set<string>): boolean {
  let mutated = false;
  for (const bucket of [settings.plugins.enabled, settings.plugins.sources]) {
    for (const name of Object.keys(bucket)) {
      if (alive.has(name)) continue;
      delete bucket[name];
      mutated = true;
    }
  }
  return mutated;
}

/** Record where a package came from ("github:owner/repo", a URL, a wizard). */
export function recordPluginSource(settings: AgenticChatSettings, name: string, label: string): void {
  settings.plugins.sources = { ...settings.plugins.sources, [name]: label };
}

/**
 * A package the user just created or installed starts enabled. Only a missing
 * key is filled in: an explicitly disabled package stays off when it is
 * re-installed, so a re-install cannot silently re-enable it.
 */
export function recordPluginEnabledByDefault(settings: AgenticChatSettings, name: string): boolean {
  if (Object.prototype.hasOwnProperty.call(settings.plugins.enabled, name)) return false;
  settings.plugins.enabled[name] = true;
  return true;
}

/** Ensure client-owned state exists for an imported plugin's MCP servers, defaulting to disabled. */
export function recordImportedMcpState(
  settings: AgenticChatSettings,
  pluginName: string,
  entries: ReadonlyArray<{ key: string; url: string }>,
  pluginFolder?: string,
): boolean {
  let mutated = false;
  for (const entry of entries) {
    const id = pluginMcpServerId(pluginName, entry.key);
    if (!settings.plugins.mcpState[id]) {
      const authType = isComposioServer(pluginName, entry.url) ? "oauth" : "none";
      settings.plugins.mcpState[id] = createMcpServerState(id, {
        enabled: false,
        authType,
        lastUrl: entry.url,
        pluginName,
        ...(pluginFolder ? { pluginFolder } : {}),
      });
      mutated = true;
    } else {
      if (!settings.plugins.mcpState[id].pluginName) {
        settings.plugins.mcpState[id].pluginName = pluginName;
        mutated = true;
      }
      if (pluginFolder && !settings.plugins.mcpState[id].pluginFolder) {
        settings.plugins.mcpState[id].pluginFolder = pluginFolder;
        mutated = true;
      }
    }
  }
  return mutated;
}

/**
 * Enable the server of a package the user generated from settings. The
 * generator is an explicit opt-in, unlike imported servers, which start
 * disabled.
 */
export function enableGeneratedMcpServer(
  settings: AgenticChatSettings,
  server: McpServerSettings,
  pluginName?: string,
  pluginFolder?: string,
): void {
  // A new endpoint under a known id loses the old one's auth and allows first.
  reconcileMovedMcpServers(settings, [server]);
  const existingState = settings.plugins.mcpState[server.id];
  if (existingState) {
    existingState.enabled = true;
    existingState.lastUrl = server.url;
    if (pluginName && !existingState.pluginName) existingState.pluginName = pluginName;
    if (pluginFolder && !existingState.pluginFolder) existingState.pluginFolder = pluginFolder;
    return;
  }
  settings.plugins.mcpState[server.id] = createMcpServerState(server.id, {
    enabled: true,
    approval: server.approval,
    lastUrl: server.url,
    ...(pluginName ? { pluginName } : {}),
    ...(pluginFolder ? { pluginFolder } : {}),
  });
}

/** Forget every setting a removed package owned. */
export function forgetPluginPackage(
  settings: AgenticChatSettings,
  name: string,
  rootPath: string,
  serverIds: readonly string[],
  manifestName?: string,
): void {
  const folder = packageFolder(rootPath);
  const owners = new Set<string>([name, ...(manifestName ? [manifestName] : [])]);
  const idsToForget = new Set<string>(serverIds);
  for (const [id, state] of Object.entries(settings.plugins.mcpState)) {
    if (state.pluginName === name || (manifestName && state.pluginName === manifestName)) idsToForget.add(id);
    if (folder && state.pluginFolder === folder) idsToForget.add(id);
  }
  for (const id of idsToForget) {
    const owner = settings.plugins.mcpState[id]?.pluginName;
    if (owner) owners.add(owner);
    delete settings.plugins.mcpState[id];
    clearMcpPerToolApprovals(settings.approval, id);
  }
  for (const owner of owners) {
    settings.plugins.enabled = omitKey(settings.plugins.enabled, owner);
    settings.plugins.sources = omitKey(settings.plugins.sources, owner);
  }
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

/** Copy a record without `key` (no in-place mutation of the settings object). */
function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}
