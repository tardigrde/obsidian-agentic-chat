import { DEFAULT_PLUGINS_FOLDER } from "../plugins/loader";
import type { App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { IgnoreMatcher } from "../vault/ignore";
import type { ReadMemo } from "../vault/read-memo";
import { BUILTIN_TOOL_NAMES, type BuiltinToolName } from "./tool-contracts";
import { createReadTool, createVaultInspectTool } from "./vault/read-tools";
import { createDeleteTool, createEditTool, createRenameTool, createWriteTool } from "./vault/write-tools";
import { createSetPropertiesTool } from "./vault/graph-tools";
import type { VaultToolFactoryContext } from "./vault/shared";

export { MUTATING_TOOLS } from "./tool-contracts";
export { TEXT_EXTENSIONS } from "./vault/shared";

/**
 * All built-in vault tools, bound to the active Obsidian app.
 *
 * `isIgnored` makes paths invisible to the agent: ignored files cannot be read,
 * listed, searched, or mutated, and report as "not found" so the model cannot
 * even infer their existence. Defaults to a permit-all matcher.
 */
export function createVaultTools(
  app: App,
  isIgnored: IgnoreMatcher = () => false,
  memo?: ReadMemo,
  pluginsFolder: string = DEFAULT_PLUGINS_FOLDER,
): AgentTool[] {
  // The default folder stays protected when the setting points elsewhere.
  const pluginsFolders = [DEFAULT_PLUGINS_FOLDER, pluginsFolder];
  const context: VaultToolFactoryContext = { app, isIgnored, memo, pluginsFolders };
  return BUILTIN_TOOL_NAMES.map((name) => VAULT_TOOL_FACTORIES[name](context));
}

const VAULT_TOOL_FACTORIES: Record<BuiltinToolName, (context: VaultToolFactoryContext) => AgentTool> = {
  read: ({ app, isIgnored, memo }) => createReadTool(app, isIgnored, memo),
  vault_inspect: ({ app, isIgnored }) => createVaultInspectTool(app, isIgnored),
  write: ({ app, isIgnored, memo, pluginsFolders }) => createWriteTool(app, isIgnored, memo, pluginsFolders),
  edit: ({ app, isIgnored, memo, pluginsFolders }) => createEditTool(app, isIgnored, memo, pluginsFolders),
  rename: ({ app, isIgnored, memo, pluginsFolders }) => createRenameTool(app, isIgnored, memo, pluginsFolders),
  delete: ({ app, isIgnored, memo, pluginsFolders }) => createDeleteTool(app, isIgnored, memo, pluginsFolders),
  set_properties: ({ app, isIgnored, pluginsFolders }) => createSetPropertiesTool(app, isIgnored, pluginsFolders),
};
