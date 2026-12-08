import { describe, expect, it, vi } from "vitest";
import { TFolder, type App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import {
  PluginService,
  defaultOffPluginsNotice,
  pluginsWithoutEnabledRecord,
} from "../../../src/plugins/service";
import { pluginMcpServerId, type LoadedPlugin } from "../../../src/plugins/loader";
import { AGENT_PLUGINS_SCHEMA_ID } from "../../../src/plugins/manifest";
import { FakeApp } from "../../helpers/fake-vault";

async function seed(): Promise<App> {
  const app = new FakeApp();
  await app.vault.createFolder(".agentic-plugins");
  return app as unknown as App;
}

function settings(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {} },
    ...overrides,
  };
}

function serviceFor(app: App, current: AgenticChatSettings, onSave?: () => void | Promise<void>) {
  return new PluginService(app, () => current, onSave);
}

describe("PluginService.generateMcpServerPackage", () => {
  it("writes a real package with plugin.json and mcp.json", async () => {
    const app = await seed();
    const result = await serviceFor(app, settings()).generateMcpServerPackage({
      serverName: "Deploy API",
      url: "https://deploy.example.com/mcp",
    });

    expect(result).toMatchObject({
      rootPath: ".agentic-plugins/deploy-api",
      pluginName: "deploy-api",
      serverKey: "deploy_api",
    });
    const manifest = app.vault.getAbstractFileByPath(".agentic-plugins/deploy-api/plugin.json");
    expect(manifest).not.toBeNull();
    const mcp = app.vault.getAbstractFileByPath(".agentic-plugins/deploy-api/mcp.json");
    expect(mcp).not.toBeNull();
  });

  it("writes spec-valid documents the loader accepts", async () => {
    const app = await seed();
    await serviceFor(app, settings()).generateMcpServerPackage({
      serverName: "docs",
      url: "https://docs.example.com/mcp",
    });

    const current = settings();
    const plugins = await serviceFor(app, current).reload();
    expect(plugins.filter((plugin) => !plugin.builtin)).toHaveLength(1);
    expect(plugins[0]).toMatchObject({ name: "docs", auditStatus: "ok" });
    expect(plugins[0]?.mcpServers.map((server) => server.id)).toEqual([
      pluginMcpServerId("docs", "docs"),
    ]);
    expect(plugins[0]?.mcpServers[0]?.url).toBe("https://docs.example.com/mcp");
  });

  it("picks a suffixed name when the package already exists", async () => {
    const app = await seed();
    await serviceFor(app, settings()).generateMcpServerPackage({
      serverName: "docs",
      url: "https://docs.example.com/mcp",
    });
    const second = await serviceFor(app, settings()).generateMcpServerPackage({
      serverName: "docs",
      url: "https://docs.example.com/mcp",
    });

    expect(second.pluginName).toBe("docs-2");
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs-2/plugin.json")).not.toBeNull();
  });

  it("picks a suffixed name when Obsidian does not index the dot folder (A8)", async () => {
    const app = await seed();
    await serviceFor(app, settings()).generateMcpServerPackage({ serverName: "docs", url: "https://docs.example.com/mcp" });
    // Obsidian does not index dot folders such as `.agentic-plugins`: only the adapter sees them.
    const lookup = app.vault.getAbstractFileByPath.bind(app.vault);
    app.vault.getAbstractFileByPath = ((path: string) => (path === ".agentic-plugins" ? null : lookup(path))) as never;

    const second = await serviceFor(app, settings()).generateMcpServerPackage({ serverName: "docs", url: "https://docs.example.com/mcp" });

    expect(second.pluginName).toBe("docs-2");
  });
});

describe("generated MCP packages", () => {
  it("serializes plugin.json with the canonical schema id", async () => {
    const app = await seed();
    const service = serviceFor(app, settings());
    await service.generateMcpServerPackage({ serverName: "docs", url: "https://docs.example.com/mcp" });
    const manifest = app.vault.getAbstractFileByPath(".agentic-plugins/docs/plugin.json");
    expect(manifest).not.toBeNull();
    const raw = await app.vault.cachedRead(manifest as never);
    expect(JSON.parse(raw)).toMatchObject({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "docs" });
  });

  it("records a generated package as enabled", async () => {
    const app = await seed();
    const current = settings();
    await serviceFor(app, current).generateMcpServerPackage({ serverName: "docs", url: "https://docs.example.com/mcp" });
    expect(current.plugins.enabled.docs).toBe(true);
  });
});

describe("plugin enable defaults", () => {
  it("enables a newly scaffolded package but never re-enables an explicit false", async () => {
    const app = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    await service.scaffoldSkill({ name: "fresh", description: "d", body: "# x" });
    expect(current.plugins.enabled.fresh).toBe(true);

    current.plugins.enabled.fresh = false;
    await service.scaffoldSkill({ name: "fresh", description: "d", body: "# y" }, { allowOverwrite: true });
    expect(current.plugins.enabled.fresh).toBe(false);
  });

  it("names only packages with no enable record in the one default-off notice", () => {
    // The builtins row is on by default, so it is never named (#498).
    const plugins = [{ name: "absent" }, { name: "off" }, { name: "on" }, { name: "builtins", builtin: true }] as LoadedPlugin[];
    expect(pluginsWithoutEnabledRecord(plugins, { off: false, on: true })).toEqual(["absent"]);
    expect(defaultOffPluginsNotice(["absent", "other"])).toContain("absent, other");
    expect(defaultOffPluginsNotice(["absent"])).toContain("Settings > Advanced > Agent plugins");
    expect(defaultOffPluginsNotice([])).toBe("");
  });

  it("notifies once per service instance for packages found without an enable record", async () => {
    const app = await seed();
    await app.vault.createFolder(".agentic-plugins/legacy-notes");
    await app.vault.create(
      ".agentic-plugins/legacy-notes/plugin.json",
      JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "legacy-notes", version: "1.0.0", description: "Found" }),
    );
    const current = settings();
    const service = serviceFor(app, current);
    const { Notice } = await import("../../mocks/obsidian");
    Notice.instances.length = 0;
    await service.reload();
    await service.reload();
    const messages = Notice.instances.map((notice) => notice.message);
    expect(messages.filter((message) => message.includes("legacy-notes"))).toHaveLength(1);
  });
});

describe("PluginService.install recovery", () => {
  it("restores a backup when the target is missing before sweeping", async () => {
    const app = await seed();
    const manifest = JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_ID,
      name: "docs",
      version: "1.0.0",
      description: "Docs tools",
    });
    await app.vault.createFolder(".agentic-plugins/.importing-backup-docs");
    await app.vault.create(".agentic-plugins/.importing-backup-docs/plugin.json", manifest);

    const plugins = await serviceFor(app, settings()).reload();

    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs/plugin.json")).not.toBeNull();
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/.importing-backup-docs")).toBeNull();
    expect(plugins.map((plugin) => plugin.name)).toContain("docs");
  });

  it("removes a traversal backup name without renaming outside the plugins folder", async () => {
    const app = await seed();
    await app.vault.createFolder(".agentic-plugins/.importing-backup-..");
    await app.vault.create(".agentic-plugins/.importing-backup-../plugin.json", "{}");
    const renames: Array<[string, string]> = [];
    const adapter = app.vault.adapter;
    const originalRename = adapter.rename.bind(adapter);
    adapter.rename = async (from, to) => {
      renames.push([from, to]);
      return originalRename(from, to);
    };

    await serviceFor(app, settings()).reload();

    expect(renames).toEqual([]);
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/.importing-backup-..")).toBeNull();
    expect(app.vault.getAbstractFileByPath(".agentic-plugins")).not.toBeNull();
  });

  it("keeps a backup when a regular file occupies the target", async () => {
    const app = await seed();
    const manifest = JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_ID,
      name: "docs",
      version: "1.0.0",
      description: "Docs tools",
    });
    await app.vault.create(".agentic-plugins/docs", "not a folder");
    await app.vault.createFolder(".agentic-plugins/.importing-backup-docs");
    await app.vault.create(".agentic-plugins/.importing-backup-docs/plugin.json", manifest);

    await serviceFor(app, settings()).reload();

    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs")).not.toBeNull();
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/.importing-backup-docs")).not.toBeNull();
  });

  it("restores every backup after the first restore mutates the folder list", async () => {
    const root = new TFolder();
    root.path = ".agentic-plugins";
    root.name = ".agentic-plugins";
    const backup = (name: string): TFolder => {
      const folder = new TFolder();
      folder.path = `.agentic-plugins/.importing-backup-${name}`;
      folder.name = `.importing-backup-${name}`;
      return folder;
    };
    const alpha = backup("alpha");
    const beta = backup("beta");
    root.children = [alpha, beta];
    const renames: Array<[string, string]> = [];
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) => (path === root.path ? root : undefined),
        adapter: {
          exists: async () => false,
          rename: async (from: string, to: string) => {
            renames.push([from, to]);
            // Real vault trees drop the renamed child from the live array.
            const index = root.children.findIndex((child) => child.path === from);
            if (index >= 0) root.children.splice(index, 1);
          },
        },
      },
    } as unknown as App;

    await serviceFor(app, settings()).sweepImportStages();

    expect(renames).toEqual([
      [alpha.path, ".agentic-plugins/alpha"],
      [beta.path, ".agentic-plugins/beta"],
    ]);
  });
});

describe("PluginService cache invalidation", () => {
  it("invalidateFor drops the cache only for paths inside the plugins folder", async () => {
    const app = await seed();
    await app.vault.createFolder(".agentic-plugins/docs");
    const current = settings();
    const service = serviceFor(app, current);

    await service.load();
    expect(service.hasCache()).toBe(true);

    expect(service.invalidateFor("Notes/elsewhere.md")).toBe(false);
    expect(service.hasCache()).toBe(true);

    expect(service.invalidateFor(".agentic-plugins/docs/plugin.json")).toBe(true);
    expect(service.hasCache()).toBe(false);
    expect(service.getLoaded()).toEqual([]);
  });

  it("invalidateFor matches the folder itself", async () => {
    const app = await seed();
    const service = serviceFor(app, settings());
    await service.load();
    expect(service.invalidateFor(".agentic-plugins")).toBe(true);
    expect(service.hasCache()).toBe(false);
  });

  it("runs one import sweep for concurrent reloads", async () => {
    const app = await seed();
    const service = serviceFor(app, settings());
    const sweep = vi.spyOn(service, "sweepImportStages");

    const [first, second] = await Promise.all([service.reload(), service.reload()]);

    expect(sweep).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
  });

  it("retries after a failed reload instead of leaving it in flight", async () => {
    const app = await seed();
    const service = serviceFor(app, settings());
    const sweep = vi.spyOn(service, "sweepImportStages").mockRejectedValueOnce(new Error("sweep failed"));

    await expect(service.reload()).rejects.toThrow("sweep failed");
    expect((await service.reload()).filter((plugin) => !plugin.builtin)).toEqual([]);
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
