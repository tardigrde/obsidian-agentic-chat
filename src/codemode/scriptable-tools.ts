import { MCP_TOOL_PREFIX } from "../mcp/tool-names";

/**
 * Which tools a script may call (v1 reads only). Every other tool writes to
 * the vault, nests an agent, or needs the user mid-run. `import_document`
 * writes only to the plugin's own artifact store.
 */

export const RUN_SCRIPT_TOOL_NAME = "run_script";

export const SCRIPT_VAULT_TOOLS: ReadonlySet<string> = new Set(["read", "vault_inspect"]);

const SCRIPTABLE_BUILTIN_TOOLS: ReadonlySet<string> = new Set([...SCRIPT_VAULT_TOOLS, "current_time", "web_search", "fetch_url", "artifact", "import_document"]);

export function isScriptableTool(toolName: string): boolean {
  return SCRIPTABLE_BUILTIN_TOOLS.has(toolName) || toolName.startsWith(MCP_TOOL_PREFIX);
}
