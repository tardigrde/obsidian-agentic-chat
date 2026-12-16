import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { PluginService } from "../../../src/plugins/service";
import { pluginMcpServerId } from "../../../src/plugins/loader";
import { FakeApp } from "../../helpers/fake-vault";

describe("M6: a present-but-broken plugin package on reload", () => {
  it.fails("A05-M6: keeps its MCP state and per-tool approvals", async () => {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/broken-pkg");
    // Fatal manifest: the loader still reports the package, with no servers.
    await app.vault.create(".agentic-plugins/broken-pkg/plugin.json", "{}");

    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("broken-pkg", "files");
    settings.plugins.mcpState[id] = {
      id,
      enabled: true,
      approval: "deny",
      authType: "none",
      authHeaderName: "",
      authHeaderValue: "",
      authHeaderValueSecretId: "",
      oauth: {} as never,
      knownTools: [],
      enabledTools: [],
      disabledTools: [],
      lastUrl: "https://mcp.example.com/mcp",
    } as never;
    const toolName = `mcp__${id}__write`;
    settings.approval.perTool[toolName] = "deny";

    const service = new PluginService(app as unknown as App, () => settings, () => undefined);
    await service.reload();

    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[toolName]).toBe("deny");
  });
});
