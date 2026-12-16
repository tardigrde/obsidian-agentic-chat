import { describe, expect, it } from "vitest";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { resolveMcpServers } from "../../../src/plugins/loader";

describe("hunt M4: moved MCP endpoint", () => {
  it.fails("A05-M4: gate asks for a tool whose endpoint moved, like the resolved server does", () => {
    const settings = {
      plugins: {
        mcpState: {
          docs: createMcpServerState("docs", { approval: "allow" as const, lastUrl: "https://a.example/mcp" }),
        },
      },
      approval: { perTool: {} },
    };
    const derived = createMcpServerSettings({ id: "docs", name: "Docs", url: "https://b.example/mcp" });

    // The runtime copy drops the old-host allow (clearAuthForUrlChange intent).
    const [resolved] = resolveMcpServers(settings, [derived]);
    expect(resolved?.approval).toBe("ask");

    // The approval gate must agree before any settings reconcile has run.
    expect(resolveNamedToolPolicy("mcp__docs__search", "safe", settings as unknown as Parameters<typeof resolveNamedToolPolicy>[2]).policy).toBe("ask");
  });
});
