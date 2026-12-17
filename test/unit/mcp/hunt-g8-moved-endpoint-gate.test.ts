import { describe, expect, it } from "vitest";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { resolveMcpServers } from "../../../src/plugins/loader";
import { reconcileMovedMcpServers } from "../../../src/mcp/server-state";

describe("hunt M4: moved MCP endpoint", () => {
  it("A05-M4: gate asks for a tool whose endpoint moved, like the resolved server does", () => {
    const settings = {
      plugins: {
        mcpState: {
          docs: createMcpServerState("docs", { approval: "allow" as const, lastUrl: "https://a.example/mcp" }),
        },
      },
      approval: { perTool: {} },
    };
    const derived = createMcpServerSettings({ id: "docs", name: "Docs", url: "https://b.example/mcp" });

    // The runtime load reconciles the real settings and saves them before any
    // gate check, so the saved state is already correct here (A05-M4).
    reconcileMovedMcpServers(settings, [derived]);
    const [resolved] = resolveMcpServers(settings, [derived]);
    expect(resolved?.approval).toBe("ask");
    expect(resolveNamedToolPolicy("mcp__docs__search", "safe", settings as unknown as Parameters<typeof resolveNamedToolPolicy>[2]).policy).toBe("ask");
  });
});
