import { describe, expect, it } from "vitest";
import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import { McpSettingsSection } from "../../../src/settings-mcp-section";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

function rowTitles(server: McpServerSettings): string[] {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const section = new McpSettingsSection({ plugin: { settings } } as never) as unknown as {
    mcpToolApprovalDefinitions: (
      s: typeof settings,
      server: McpServerSettings,
    ) => Array<{ name?: string; render?: unknown }>;
  };
  return section
    .mcpToolApprovalDefinitions(settings, server)
    .filter((item) => item.render && item.name && item.name !== "Tool approvals")
    .map((item) => item.name as string);
}

describe("P4 D2 MCP per-tool approval rows", () => {
  it("shows approval rows only for tools the current filters expose, so colliding hidden tools cannot clash with live rows", () => {
    const base = createMcpServerSettings({ id: "srv", name: "Srv", url: "https://mcp.example.com/mcp" });
    const server: McpServerSettings = {
      ...base,
      enabledTools: ["x"],
      knownTools: [
        { name: "X!", localName: "mcp__srv__x", title: "X!", readOnlyHint: false },
        { name: "x", localName: "mcp__srv__x_2", title: "x", readOnlyHint: false },
      ],
    };
    expect(rowTitles(server)).toEqual(["x"]);
  });
});
