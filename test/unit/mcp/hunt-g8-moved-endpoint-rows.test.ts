import { describe, expect, it } from "vitest";
import { reconcileMovedMcpServers } from "../../../src/mcp/server-state";
import { createMcpServerState } from "../../../src/mcp/settings";

// Known bugs of the 1.3.1 hunt (G8). Fix one, then turn its it.fails into it.
/** Hunt A05 checks: M5 (moved MCP endpoint keeps per-tool Ask/Deny), M23 (ignored skills not listed). */

describe("A05-M5 a moved MCP endpoint", () => {
  it.fails("A05-M5: drops per-tool Allow but keeps per-tool Deny and Ask", () => {
    const settings = {
      plugins: {
        mcpState: {
          docs: createMcpServerState("docs", { approval: "allow" as const, lastUrl: "https://a.example/mcp" }),
        },
      },
      approval: {
        perTool: {
          mcp__docs__search: "deny" as const,
          mcp__docs__list: "ask" as const,
          mcp__docs__write: "allow" as const,
        },
      },
    };
    expect(reconcileMovedMcpServers(settings, [{ id: "docs", url: "https://b.example/mcp" }])).toBe(true);
    expect(settings.plugins.mcpState.docs.approval).toBe("ask");
    expect(settings.approval.perTool).toEqual({
      mcp__docs__search: "deny",
      mcp__docs__list: "ask",
    });
  });
});
