import { describe, expect, it } from "vitest";
import { createMcpServerState } from "../../../src/mcp/settings";
import { reconcileMovedMcpServers } from "../../../src/mcp/server-state";

describe("a moved MCP endpoint", () => {
  it("loses its server allow and its per-tool allows", () => {
    const settings = {
      plugins: { mcpState: { docs: createMcpServerState("docs", { approval: "allow", lastUrl: "https://a.example/mcp" }) } },
      approval: { mutating: "ask" as const, perTool: { mcp__docs__search: "allow" as const } },
    };
    expect(reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://b.example/mcp" }])).toBe(true);
    expect(settings.plugins.mcpState.docs.approval).toBe("ask");
    expect(settings.approval.perTool).toEqual({});
  });
});
