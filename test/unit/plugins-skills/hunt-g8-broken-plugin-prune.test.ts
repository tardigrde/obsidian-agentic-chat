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

  it("drops a server removed from a healthy package's mcp.json while a broken package keeps its state", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const keptId = pluginMcpServerId("healthy", "keep");
    const removedId = pluginMcpServerId("healthy", "removed");
    const brokenId = pluginMcpServerId("broken", "files");
    for (const [id, pluginName, pluginFolder] of [
      [keptId, "healthy", "healthy"],
      [removedId, "healthy", "healthy"],
      [brokenId, "broken", "broken"],
    ] as const) {
      settings.plugins.mcpState[id] = {
        id,
        pluginName,
        pluginFolder,
        enabled: true,
        approval: "allow",
        lastUrl: "https://mcp.example.com/mcp",
      } as never;
      settings.approval.perTool[`mcp__${id}__write`] = "allow";
    }
    const healthy: LoadedPlugin = {
      rootPath: ".agentic-plugins/healthy",
      name: "healthy",
      manifestName: "healthy",
      manifestProblem: null,
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: { ok: true, reason: null, servers: [], reports: [] },
      mcpServers: [createMcpServerSettings({ id: keptId, name: "healthy: keep", url: "https://mcp.example.com/mcp" })],
      reports: [],
      auditStatus: "ok",
    };
    const broken: LoadedPlugin = {
      rootPath: ".agentic-plugins/broken",
      name: "broken",
      manifestName: "broken",
      manifestProblem: "plugin.json is invalid",
      enabled: true,
      skills: [],
      skillReports: [],
      mcpValidation: null,
      mcpServers: [],
      reports: [],
      auditStatus: "failed",
    };
    expect(pruneOrphanPluginSettings(settings, [healthy, broken])).toBe(true);
    expect(settings.plugins.mcpState[keptId]).toBeDefined();
    expect(settings.plugins.mcpState[removedId]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${removedId}__write`]).toBeUndefined();
    expect(settings.plugins.mcpState[brokenId]).toBeDefined();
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

  it("A12-M2: keeps legacy state without pluginName while a nameless broken package is present", () => {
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

  it("A12-M2: keeps legacy state and prunes known gone state while a known broken package is present", () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const ownId = pluginMcpServerId("broken-pkg", "files");
    const legacyGone = pluginMcpServerId("legacy-gone", "files");
    const knownGone = pluginMcpServerId("gone-pkg", "files");
    settings.plugins.mcpState[ownId] = { id: ownId, pluginName: "broken-pkg", enabled: true, approval: "deny" } as never;
    settings.plugins.mcpState[legacyGone] = { id: legacyGone, enabled: true, approval: "allow" } as never;
    settings.plugins.mcpState[knownGone] = { id: knownGone, pluginName: "gone-pkg", enabled: true, approval: "allow" } as never;
    settings.approval.perTool[`mcp__${ownId}__write`] = "deny";
    settings.approval.perTool[`mcp__${legacyGone}__write`] = "allow";
    settings.approval.perTool[`mcp__${knownGone}__write`] = "allow";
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
    expect(settings.plugins.mcpState[ownId]).toBeDefined();
    expect(settings.plugins.mcpState[legacyGone]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${legacyGone}__write`]).toBe("allow");
    expect(settings.plugins.mcpState[knownGone]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${knownGone}__write`]).toBeUndefined();
  });

  it("A12-M2: keeps enabled and sources keyed by manifest name while a package with a different folder name is broken", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        enabled: { "real-name": true },
        sources: { "real-name": "github:example/real" },
        mcpState: {},
      },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("real-name", "files");
    settings.plugins.mcpState[id] = { id, pluginName: "real-name", enabled: true, approval: "deny" } as never;
    const plugins = await loadBrokenPackage("broken-folder", "real-name");
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.enabled["real-name"]).toBe(true);
    expect(settings.plugins.sources["real-name"]).toBe("github:example/real");
    expect(settings.plugins.mcpState[id]).toBeDefined();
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

  it("A12-M2: unreadable manifest keeps its folder-owned state and prunes a gone package", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("real-name", "files");
    const goneId = pluginMcpServerId("gone", "files");
    settings.plugins.mcpState[id] = { id, pluginName: "real-name", pluginFolder: "broken-folder", enabled: true, approval: "deny" } as never;
    settings.plugins.mcpState[goneId] = { id: goneId, pluginName: "gone", enabled: true, approval: "allow" } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    settings.approval.perTool[`mcp__${goneId}__write`] = "allow";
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
    expect(settings.plugins.mcpState[goneId]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${goneId}__write`]).toBeUndefined();
  });

  it("A12-M2: an empty manifest-less folder is pruned through the real scan", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("empty", "files");
    settings.plugins.mcpState[id] = { id, pluginName: "empty", enabled: true, approval: "deny" } as never;
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/empty");
    const plugins = await loadPlugins(app as unknown as App);
    expect(plugins[0]?.manifestMissing).toBe(true);
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[id]).toBeUndefined();
  });

  it("A12-M2: a manifest-less folder with mcp.json keeps its state until the manifest returns", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
    };
    const id = pluginMcpServerId("old-name", "files");
    const goneId = pluginMcpServerId("gone", "files");
    settings.plugins.mcpState[id] = { id, pluginName: "old-name", pluginFolder: "half-written", enabled: true, approval: "deny" } as never;
    settings.plugins.mcpState[goneId] = { id: goneId, pluginName: "gone", enabled: true, approval: "allow" } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "deny";
    settings.approval.perTool[`mcp__${goneId}__write`] = "allow";
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/half-written");
    await app.vault.create(
      ".agentic-plugins/half-written/mcp.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { files: {} } }),
    );
    const plugins = await loadPlugins(app as unknown as App);
    expect(plugins[0]?.manifestMissing).toBeUndefined();
    pruneOrphanPluginSettings(settings, plugins);
    expect(settings.plugins.mcpState[id]).toBeDefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBe("deny");
    expect(settings.plugins.mcpState[goneId]).toBeUndefined();
  });

  it("A12-M2: removing a broken package forgets state by manifest name and folder even with no declared ids", async () => {
    const settings: AgenticChatSettings = {
      ...DEFAULT_SETTINGS,
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        enabled: { "real-name": true },
        sources: { "real-name": "github:example/real" },
        mcpState: {},
      },
      approval: { ...DEFAULT_SETTINGS.approval, perTool: {}, perMcpTool: {} },
    };
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    await app.vault.createFolder(".agentic-plugins/broken");
    await app.vault.create(
      ".agentic-plugins/broken/plugin.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "real-name", version: 42 }),
    );
    await app.vault.createFolder(".agentic-plugins/nameless");
    await app.vault.create(".agentic-plugins/nameless/plugin.json", "{}");
    const service = new PluginService(app as unknown as App, () => settings);
    await service.reload();
    const id = pluginMcpServerId("real-name", "files");
    settings.plugins.mcpState[id] = {
      id,
      pluginName: "real-name",
      pluginFolder: "broken",
      enabled: true,
      approval: "allow",
      lastUrl: "https://mcp.example.com/mcp",
    } as never;
    settings.approval.perTool[`mcp__${id}__write`] = "allow";
    settings.approval.perMcpTool = { [id]: { write: "allow" } };
    const otherId = pluginMcpServerId("other", "files");
    settings.plugins.mcpState[otherId] = { id: otherId, pluginName: "other", enabled: true, approval: "allow" } as never;
    settings.plugins.enabled["other"] = true;
    settings.plugins.sources["other"] = "github:example/other";
    await service.removePackage("broken", ".agentic-plugins/broken");
    expect(settings.plugins.mcpState[id]).toBeUndefined();
    expect(settings.approval.perTool[`mcp__${id}__write`]).toBeUndefined();
    expect(settings.approval.perMcpTool?.[id]).toBeUndefined();
    expect(settings.plugins.enabled["real-name"]).toBeUndefined();
    expect(settings.plugins.sources["real-name"]).toBeUndefined();
    expect(settings.plugins.mcpState[otherId]).toBeDefined();
    expect(settings.plugins.enabled["other"]).toBe(true);
    expect(settings.plugins.sources["other"]).toBe("github:example/other");
  });
});
