import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { PluginService } from "../../../src/plugins/service";
import { pluginMcpServerId, type LoadedPlugin } from "../../../src/plugins/loader";
import { pruneOrphanPluginSettings } from "../../../src/plugins/plugin-settings-records";
import { FakeApp } from "../../helpers/fake-vault";

describe("M6: a present-but-broken plugin package on reload", () => {
  it("A05-M6: keeps its MCP state and per-tool approvals", async () => {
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

  it("A12-M2: pruneOrphanPluginSettings keeps state while the owning package is present but broken", () => {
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
      lastUrl: "https://mcp.example.com/mcp",
    } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const broken = {
      rootPath: ".agentic-plugins/broken-pkg",
      name: "broken-pkg",
      manifestProblem: "plugin.json is invalid",
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports: [],
      auditStatus: "failed" as const,
    };
    pruneOrphanPluginSettings(settings, [broken]);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
    // Removing the package prunes it on the next scan.
    pruneOrphanPluginSettings(settings, []);
    expect(settings.plugins.mcpState[id]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBeUndefined();
  });

  it("A12-M2: pruneOrphanPluginSettings keeps state while a present package has a broken mcp.json", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("pkg", "files");
    settings.plugins.mcpState[id] = {
      id,
      enabled: true,
      approval: "deny",
      lastUrl: "https://mcp.example.com/mcp",
    } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const plugin = {
      rootPath: ".agentic-plugins/pkg",
      name: "pkg",
      manifestProblem: null,
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: { ok: false, reason: "mcp.json is not valid JSON.", servers: [], reports: [] },
      mcpServers: [],
      reports: [],
      auditStatus: "partial" as const,
    };
    pruneOrphanPluginSettings(settings, [plugin]);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
  });

  it("A12-M2: pruneOrphanPluginSettings keeps the state of a declared server entry that failed validation", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("pkg", "files");
    settings.plugins.mcpState[id] = {
      id,
      enabled: true,
      approval: "deny",
      lastUrl: "https://mcp.example.com/mcp",
    } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const plugin: LoadedPlugin = {
      rootPath: ".agentic-plugins/pkg",
      name: "pkg",
      manifestProblem: null,
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: {
        ok: true,
        reason: null,
        servers: [{ key: "files", transport: "streamable-http", problems: ["url is not valid"] }],
        reports: [],
      },
      mcpServers: [],
      reports: [],
      auditStatus: "partial",
    };
    pruneOrphanPluginSettings(settings, [plugin]);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
  });
});
