import type { AgenticChatSettings } from "../settings-schema";
import { sanitizeServerName } from "./tool-loading";
import { MCP_TOOL_PREFIX } from "../mcp/tool-names";
import { mcpServerIdFromToolName } from "../mcp/tools";

/**
 * The model could not tell "web tools are off" from "web tools were cut" and
 * invented a "tool budget" (the PDF chat, 2026-11-22). A denied tool is hidden
 * the same way (#541). Say which tools do not exist and where the user turns
 * them back on. The main agent and every subagent child get this text.
 */
export function unavailableToolsNotice(
  settings: AgenticChatSettings,
  deniedTools: readonly string[] = [],
  /** MCP servers whose tool discovery failed. */
  failedServers: readonly string[] = [],
): string {
  const lines: string[] = [];
  if (!settings.web.enabled) {
    lines.push(
      "Web access is off, so fetch_url, web_search and download_file do not exist (not cut, not deferred). " +
        "If the user needs the web, say so and tell them to turn on Settings > Advanced > Web access.",
    );
  }
  const builtin = deniedTools.filter((name) => !name.startsWith(MCP_TOOL_PREFIX));
  if (builtin.length > 0) {
    lines.push(
      `The user's approval settings deny ${builtin.join(", ")}, so they are not in your tools. ` +
        "If a task needs one, say so and tell the user to change it under Settings > Agent > Approval gates.",
    );
  }
  const mcp = deniedTools.filter((name) => name.startsWith(MCP_TOOL_PREFIX));
  if (mcp.length > 0) {
    const servers = [...new Set(mcp.map((name) => mcpServerIdFromToolName(name) ?? "?"))];
    lines.push(
      `The user's MCP settings deny ${mcp.length} tool(s) of the server(s) ${servers.join(", ")}, so they are not in your tools. ` +
        "If a task needs one, say so and tell the user to change it under Settings > Advanced > MCP.",
    );
  }
  if (failedServers.length > 0) {
    lines.push(
      `The MCP server(s) ${failedServers.map(sanitizeServerName).join(", ")} did not answer, so their tools do not exist now. ` +
        "If a task needs them, say so and tell the user to check them under Settings > Advanced > MCP.",
    );
  }
  return lines.join("\n\n");
}
