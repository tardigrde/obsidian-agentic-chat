import { reconcileMovedMcpServers } from "../mcp/server-state";
import type { AgenticChatSettings } from "../settings-schema";
import { clearMcpPerToolApprovals } from "../agent/approval";
import { createMcpServerState } from "../mcp/settings";
import { pruneMcpState } from "../mcp/server-state";
import { packageFolder, pluginMcpServerId, type LoadedPlugin } from "./loader";
import type { McpServerSettings } from "../mcp/settings";

/**
 * The one writer for the plugin-owned parts of settings: `plugins.enabled`,
 * `plugins.sources`, and `plugins.mcpState`. Each function mutates `settings`
 * in place and reports whether it changed anything; the caller decides when to
 * save.
 */

/** Drop settings whose package is gone from `plugins` (the fresh scan). */
export function pruneOrphanPluginSettings(settings: AgenticChatSettings, plugins: LoadedPlugin[]): boolean {
  const aliveIds = new Set<string>();
  const presentOwners = new Set<string>();
  const presentFolders = new Set<string>();
  let brokenPresent = false;
  let backfilled = false;
  const markOwner = (id: string, owner: string, folder: string): void => {
    const state = settings.plugins.mcpState[id];
    if (!state) return;
    if (state.pluginName === undefined) {
      state.pluginName = owner;
      backfilled = true;
    }
    if (state.pluginFolder === undefined && folder) {
      state.pluginFolder = folder;
      backfilled = true;
    }
  };
  for (const plugin of plugins) {
    const folder = packageFolder(plugin.rootPath);
    const emptyManifestless = Boolean(plugin.manifestMissing && !plugin.manifestName);
    if (emptyManifestless) continue;
    if (plugin.name) presentOwners.add(plugin.name);
    if (plugin.manifestName) presentOwners.add(plugin.manifestName);
    if (folder) presentFolders.add(folder);
    const broken = Boolean((plugin.manifestProblem && !plugin.manifestMissing) || plugin.mcpValidation?.ok === false);
    if (broken) {
      // A broken package cannot prove which saved ids it owns; its listed ids
      // and folder/family ownership are kept below, and legacy owner-less state
      // stays while any broken package is present.
      brokenPresent = true;
      const ownerName = plugin.manifestProblem && !plugin.manifestName ? undefined : plugin.manifestName ?? plugin.name;
      if (plugin.ownedMcpIds) {
        for (const id of plugin.ownedMcpIds) {
          aliveIds.add(id);
          if (ownerName) markOwner(id, ownerName, folder);
        }
      }
      continue;
    }
    for (const server of plugin.mcpServers) {
      aliveIds.add(server.id);
      markOwner(server.id, plugin.name, folder);
    }
    // A declared entry that failed validation still belongs to this package.
    for (const entry of plugin.mcpValidation?.servers ?? []) {
      const id = pluginMcpServerId(plugin.name, entry.key);
      aliveIds.add(id);
      markOwner(id, plugin.name, folder);
    }
  }
  let mutated = pruneMcpState(settings, aliveIds, (id) => {
    if (aliveIds.has(id)) return true;
    const state = settings.plugins.mcpState[id];
    if (!state) return false;
    if (state.pluginName === undefined) return brokenPresent;
    if (presentOwners.has(state.pluginName)) return true;
    return Boolean(state.pluginFolder && presentFolders.has(state.pluginFolder));
  }) || backfilled;
  const aliveNames = new Set<string>();
  for (const plugin of plugins) {
    aliveNames.add(plugin.name);
    if (plugin.manifestName) aliveNames.add(plugin.manifestName);
  }
  for (const name of Object.keys(settings.plugins.enabled)) {
    if (!aliveNames.has(name)) {
      delete settings.plugins.enabled[name];
      mutated = true;
    }
  }
  for (const name of Object.keys(settings.plugins.sources)) {
    if (!aliveNames.has(name)) {
      delete settings.plugins.sources[name];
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
