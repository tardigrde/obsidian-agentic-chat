import { MCP_TOOL_PREFIX } from "../mcp/tool-names";

/**
 * Which tools a script calls while it runs: the ones that only read.
 * `import_document` writes only to the plugin's own artifact store. The tools
 * that change the vault only plan (`change-list.ts`). Every other tool nests
 * an agent or needs the user mid-run.
 */

export const RUN_SCRIPT_TOOL_NAME = "run_script";

export const SCRIPT_VAULT_TOOLS: ReadonlySet<string> = new Set(["read", "vault_inspect"]);

const SCRIPTABLE_BUILTIN_TOOLS: ReadonlySet<string> = new Set([...SCRIPT_VAULT_TOOLS, "current_time", "web_search", "fetch_url", "artifact", "import_document"]);

export function isScriptableTool(toolName: string): boolean {
  return SCRIPTABLE_BUILTIN_TOOLS.has(toolName) || toolName.startsWith(MCP_TOOL_PREFIX);
}
