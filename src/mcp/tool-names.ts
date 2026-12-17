// The one place that builds a local MCP tool name. It has no imports, so both the
// MCP layer and the approvals can use it without a dependency cycle (#426 item 3).

export const MCP_TOOL_PREFIX = "mcp__";

export function sanitizeToolPart(input: string): string {
  const sanitized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return sanitized || "tool";
}

/** The prefix every local tool name of one server starts with. */
export function mcpToolPrefix(serverId: string): string {
  return `${MCP_TOOL_PREFIX}${sanitizeToolPart(serverId)}__`;
}

