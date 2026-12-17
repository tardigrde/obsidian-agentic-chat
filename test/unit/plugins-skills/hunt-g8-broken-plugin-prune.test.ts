import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { PluginService } from "../../../src/plugins/service";
import { loadPlugins, pluginMcpServerId, type LoadedPlugin } from "../../../src/plugins/loader";
import { createMcpServerSettings } from "../../../src/mcp/settings";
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
      pluginName: "broken-pkg",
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
      pluginName: "broken-pkg",
      enabled: true,
      approval: "deny",
      lastUrl: "https://mcp.example.com/mcp",
    } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const broken = {
      rootPath: ".agentic-plugins/broken-pkg",
      name: "broken-pkg",
      manifestName: "broken-pkg",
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
      pluginName: "pkg",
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
      pluginName: "pkg",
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

  it("A12-M2: a folder without plugin.json is not a package: its state is pruned", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("not-a-pkg", "files");
    settings.plugins.mcpState[id] = { id, enabled: true, approval: "deny", lastUrl: "https://mcp.example.com/mcp" } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const plugin = {
      rootPath: ".agentic-plugins/not-a-pkg",
      name: "not-a-pkg",
      manifestProblem: "plugin.json is missing; the plugin root must contain a manifest.",
      manifestMissing: true as const,
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports: [],
      auditStatus: "failed" as const,
    };
    pruneOrphanPluginSettings(settings, [plugin]);
    expect(settings.plugins.mcpState[id]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBeUndefined();
  });

  it("A12-M2: a broken package keeps its ids while a package gone from disk is still pruned", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const brokenId = pluginMcpServerId("broken-pkg", "files");
    const goneId = pluginMcpServerId("gone-pkg", "files");
    settings.plugins.mcpState[brokenId] = { id: brokenId, pluginName: "broken-pkg", enabled: true, approval: "deny" } as never;
    settings.plugins.mcpState[goneId] = { id: goneId, pluginName: "gone-pkg", enabled: true, approval: "allow" } as never;
    settings.approval.perTool[`mcp__${brokenId}__write`] = "deny";
    settings.approval.perTool[`mcp__${goneId}__write`] = "allow";
    const broken = {
      rootPath: ".agentic-plugins/broken-pkg",
      name: "broken-pkg",
      manifestName: "broken-pkg",
      manifestProblem: "plugin.json is invalid",
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports: [],
      auditStatus: "failed" as const,
    };
    expect(pruneOrphanPluginSettings(settings, [broken])).toBe(true);
    expect(settings.plugins.mcpState[brokenId]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${brokenId}__write`]).toBe("deny");
    expect(settings.plugins.mcpState[goneId]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${goneId}__write`]).toBeUndefined();
  });

  async function loadBrokenPackage(folder: string, manifestName: string): Promise<LoadedPlugin[]> {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(`.agentic-plugins/${folder}`);
    await app.vault.create(
      `.agentic-plugins/${folder}/plugin.json`,
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: manifestName,
        version: 42,
      }),
    );
    await app.vault.create(
      `.agentic-plugins/${folder}/mcp.json`,
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { files: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    return loadPlugins(app as unknown as App);
  }

  it("A12-M2: a broken package keeps state saved under its manifest name when the folder name differs", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("real-name", "files");
    settings.plugins.mcpState[id] = { id, enabled: true, approval: "deny", lastUrl: "https://mcp.example.com/mcp" } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const plugins = await loadBrokenPackage("broken-folder", "real-name");
    expect(plugins[0]?.manifestName).toBe("real-name");
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
  });

  it("A12-M2: a broken package keeps its own declared ids and does not keep a gone package with an overlapping prefix", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const ownId = pluginMcpServerId("a", "files");
    const goneId = pluginMcpServerId("a_b", "files");
    expect(goneId.startsWith("plugin_a_")).toBe(true);
    settings.plugins.mcpState[ownId] = { id: ownId, pluginName: "a", enabled: true, approval: "deny" } as never;
    settings.plugins.mcpState[goneId] = { id: goneId, pluginName: "a_b", enabled: true, approval: "allow" } as never;
    settings.approval.perTool[`mcp__${ownId}__write`] = "deny";
    settings.approval.perTool[`mcp__${goneId}__write`] = "allow";
    const plugins = await loadBrokenPackage("a", "a");
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[ownId]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${ownId}__write`]).toBe("deny");
    expect(settings.plugins.mcpState[goneId]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${goneId}__write`]).toBeUndefined();
  });

  it("A12-M2: an unreadable mcp.json keeps only ids whose state names the broken package as owner", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const ownId = pluginMcpServerId("a", "files");
    const goneId = pluginMcpServerId("a_b", "files");
    expect(goneId.startsWith("plugin_a_")).toBe(true);
    settings.plugins.mcpState[ownId] = { id: ownId, pluginName: "a", enabled: true, approval: "deny" } as never;
    settings.plugins.mcpState[goneId] = { id: goneId, pluginName: "a_b", enabled: true, approval: "allow" } as never;
    settings.approval.perTool[`mcp__${ownId}__write`] = "deny";
    settings.approval.perTool[`mcp__${goneId}__write`] = "allow";
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/a");
    await app.vault.create(
      ".agentic-plugins/a/plugin.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "a",
        version: "1.0.0",
      }),
    );
    await app.vault.create(".agentic-plugins/a/mcp.json", "{ not json");
    const plugins = await loadPlugins(app as unknown as App);
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[ownId]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${ownId}__write`]).toBe("deny");
    expect(settings.plugins.mcpState[goneId]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${goneId}__write`]).toBeUndefined();
  });

  it("A12-M2: keeps legacy state without pluginName while a broken package is present", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("broken-pkg", "files");
    settings.plugins.mcpState[id] = { id, enabled: true, approval: "deny" } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const broken: LoadedPlugin = {
      rootPath: ".agentic-plugins/broken-pkg",
      name: "broken-pkg",
      manifestName: "broken-pkg",
      manifestProblem: "plugin.json is invalid",
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports: [],
      auditStatus: "failed",
    };
    pruneOrphanPluginSettings(settings, [broken]);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
  });

  it("A12-M2: backfills pluginName on healthy load before a later failure", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const server = createMcpServerSettings({
      id: pluginMcpServerId("pkg", "files"),
      name: "pkg: files",
      url: "https://mcp.example.com/mcp",
    });
    settings.plugins.mcpState[server.id] = { id: server.id, enabled: true, approval: "deny" } as never;
    const plugin: LoadedPlugin = {
      rootPath: ".agentic-plugins/pkg",
      name: "pkg",
      manifestProblem: null,
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [server],
      reports: [],
      auditStatus: "ok",
    };
    expect(pruneOrphanPluginSettings(settings, [plugin])).toBe(true);
    expect(settings.plugins.mcpState[server.id]?.pluginName).toBe("pkg");
  });

  it("A12-M2: unreadable manifest keeps state saved under the manifest name when folder differs", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("real-name", "files");
    settings.plugins.mcpState[id] = { id, pluginName: "real-name", enabled: true, approval: "deny" } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/broken-folder");
    await app.vault.create(".agentic-plugins/broken-folder/plugin.json", "{ not json");
    await app.vault.create(
      ".agentic-plugins/broken-folder/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { files: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const plugins = await loadPlugins(app as unknown as App);
    expect(plugins[0]?.manifestName).toBeUndefined();
    expect(plugins[0]?.ownedMcpIds).toBeUndefined();
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
  });

  it("A12-M2: a package folder with no plugin.json is pruned through the real scan", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("empty", "files");
    settings.plugins.mcpState[id] = { id, enabled: true, approval: "deny" } as never;
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/empty");
    // Even a stray mcp.json in a manifest-less folder does not make it a package.
    await app.vault.create(
      ".agentic-plugins/empty/mcp.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { files: {} } }),
    );
    const plugins = await loadPlugins(app as unknown as App);
    expect(plugins[0]?.manifestMissing).toBe(true);
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[id]).toBeUndefined();
  });
});
