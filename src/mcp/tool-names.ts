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

const MAX_SHOWN_CHARS = 120;

/** Text of a server on one line: no characters that hide text or turn it around on a card. */
function shownToolText(text: string): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\u{200C}" || char === "\u{200D}" ? char : " ")).replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length > MAX_SHOWN_CHARS ? `${chars.slice(0, MAX_SHOWN_CHARS - 1).join("")}…` : clean;
}

/** The server's title of a tool, or its name. */
export function shownToolTitle(tool: { name: string; title?: string }): string {
  return shownToolText(tool.title ?? "") || shownToolText(tool.name) || "unnamed tool";
}

/** Both, when they differ: the settings show which tool of the server a title means. */
export function shownToolTitleAndName(tool: { name: string; title?: string }): string {
  const title = shownToolTitle(tool);
  const name = shownToolText(tool.name);
  return name && name !== title ? `${title} (${name})` : title;
}
