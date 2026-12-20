import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { PluginService } from "../../../src/plugins/service";
import { FakeApp } from "../../helpers/fake-vault";

const ENCODER = new TextEncoder();
function treeOf(entries: Record<string, string>): Map<string, Uint8Array> {
  return new Map(Object.entries(entries).map(([p, t]) => [p, ENCODER.encode(t)]));
}
function settings(): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
    approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
  };
}

describe("A11-M34: standalone mcp.json entries are checked like manifest entries", () => {
  it("warns on and does not silently rewrite/count dropped standalone entries", async () => {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    const current = settings();
    const service = new PluginService(app as unknown as App, () => current, () => undefined);
    const tree = treeOf({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "x-pack", version: "1.0.0", description: "x" }),
      "skills/x-pack/SKILL.md": "---\nname: x-pack\ndescription: X\n---\n# X\n",
      "mcp.json": JSON.stringify({
        mcpServers: {
          "sse-srv": { type: "sse", url: "https://sse.example.com/mcp" },
          "auth-srv": { type: "streamable-http", url: "https://a.example.com/mcp", headers: { Authorization: "Bearer x" } },
          plain: { type: "http", url: "http://plain.example.com/mcp" },
        },
      }),
    });

    const result = await service.installFromTree(tree, "test:x-pack");
    const plugins = await service.reload();
    const pkg = plugins.find((p) => p.name === "x-pack");
    expect(result.warnings.join(" ")).toMatch(/sse-srv/);
    expect(result.warnings.join(" ")).toMatch(/authorization/);
    expect(pkg).toBeDefined();
    expect(result.mcpServers).toBe(pkg?.mcpServers.length);
  });
});
