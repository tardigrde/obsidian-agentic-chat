/**
 * The MCP servers that the eval vault loads as plugin packages. The plugin
 * derives each server id from the package name and entry key
 * (`pluginMcpServerId`); a unit test keeps these ids equal to it.
 */
export const EVAL_MCP_PACKAGES = {
  /** The fake ticket system (`fixture-mcp-server.ts`). */
  fixture: { packageName: "eval-fixture", entryKey: "fixture", serverId: "plugin_eval_fixture_40fbcc244690" },
  /** The real filesystem server on a folder outside the vault (`filesystem-mcp.ts`). */
  files: { packageName: "eval-files", entryKey: "files", serverId: "plugin_eval_files_f_de47f918b862" },
} as const;

export type EvalMcpPackage = keyof typeof EVAL_MCP_PACKAGES;

/** The name the model sees for one tool of an eval MCP server. */
export function evalMcpToolName(pkg: EvalMcpPackage, tool: string): string {
  return `mcp__${EVAL_MCP_PACKAGES[pkg].serverId}__${tool}`;
}
