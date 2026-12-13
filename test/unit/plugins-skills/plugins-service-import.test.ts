import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { PluginService } from "../../../src/plugins/service";
import { pluginMcpServerId } from "../../../src/plugins/loader";
import { AGENT_PLUGINS_SCHEMA_ID } from "../../../src/plugins/manifest";
import { FakeApp, FakeVault } from "../../helpers/fake-vault";
import { gzipSync } from "../../../src/vendor/fflate";

async function seed(): Promise<{ app: App; vault: FakeVault }> {
  const app = new FakeApp();
  await app.vault.createFolder(".agentic-plugins");
  return { app: app as unknown as App, vault: app.vault };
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

const ENCODER = new TextEncoder();

function claudePluginTree(): Map<string, Uint8Array> {
  return new Map(
    Object.entries({
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "docs-helper",
        displayName: "Docs Helper",
        version: "2.1.0",
        description: "Write better docs.",
        mcpServers: {
          files: { type: "http", url: "https://mcp.example.com/mcp", headersHelper: "helper.js", headers: { "x-a": "b" } },
          local: { type: "stdio", command: "npx", args: ["foo"] },
        },
      }),
      "skills/docs-helper/SKILL.md": "---\nname: docs-helper\ndescription: D\nmetadata: {v: 1}\n---\n# Docs\n",
      "skills/docs-helper/references/style.md": "# Style guide",
      "commands/format.md": "# /format",
      "README.md": "# readme",
    }).map(([path, text]) => [path, ENCODER.encode(text)]),
  );
}

describe("PluginService.installFromTree", () => {
  it("records a new package as enabled", async () => {
    const { app } = await seed();
    const current = settings();
    await serviceFor(app, current).installFromTree(claudePluginTree(), "github:example/docs-helper");
    expect(current.plugins.enabled["docs-helper"]).toBe(true);
  });

  it("does not re-enable a disabled package on re-install", async () => {
    const { app } = await seed();
    const current = settings();
    current.plugins.enabled["docs-helper"] = false;
    await serviceFor(app, current).installFromTree(claudePluginTree(), "github:example/docs-helper");
    expect(current.plugins.enabled["docs-helper"]).toBe(false);
  });
  it("converts a Claude plugin into a loadable Agent Plugins package", async () => {
    const { app, vault } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    const result = await service.installFromTree(claudePluginTree(), "github:example/docs-helper");

    expect(result).toMatchObject({
      rootPath: ".agentic-plugins/docs-helper",
      name: "docs-helper",
      updated: false,
      skills: 1,
      mcpServers: 1,
    });
    const manifest = JSON.parse(vault.contentOf(".agentic-plugins/docs-helper/plugin.json") as string);
    expect(manifest).toMatchObject({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "docs-helper", version: "2.1.0" });
    expect(manifest.displayName).toBeUndefined();
    expect(vault.contentOf(".agentic-plugins/docs-helper/skills/docs-helper/SKILL.md")).toContain("name: \"docs-helper\"");
    expect(vault.contentOf(".agentic-plugins/docs-helper/skills/docs-helper/references/style.md")).toBe("# Style guide");
    expect(vault.contentOf(".agentic-plugins/docs-helper/README.md")).toBe("# readme");
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs-helper/commands/format.md")).toBeNull();

    const mcp = JSON.parse(vault.contentOf(".agentic-plugins/docs-helper/mcp.json") as string);
    expect(mcp.mcpServers.files).toMatchObject({ type: "streamable-http", url: "https://mcp.example.com/mcp" });
    expect(mcp.mcpServers.files.headersHelper).toBeUndefined();
    expect(mcp.mcpServers.local).toBeUndefined();
    expect(result.warnings.some((w) => w.includes("stdio"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("headersHelper"))).toBe(true);
  });

  it("slugs a foreign display name so the installed package passes its own validation", async () => {
    const { app, vault } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    const tree = new Map<string, Uint8Array>([
      [
        ".claude-plugin/plugin.json",
        ENCODER.encode(JSON.stringify({ name: "My Awesome Plugin", version: "1.0.0", mcpServers: {} })),
      ],
      ["skills/my-awesome-plugin/SKILL.md", ENCODER.encode("---\nname: my-awesome-plugin\ndescription: D\n---\nBody")],
    ]);
    const result = await service.installFromTree(tree, "github:example/my-awesome-plugin");

    expect(result.name).toBe("my-awesome-plugin");
    const manifest = JSON.parse(vault.contentOf(".agentic-plugins/my-awesome-plugin/plugin.json") as string);
    expect(manifest.name).toBe("my-awesome-plugin");
    const plugins = await service.reload();
    expect(plugins[0]).toMatchObject({ name: "my-awesome-plugin", auditStatus: "ok" });
    expect(plugins[0]?.skills.map((skill) => skill.name)).toEqual(["my-awesome-plugin"]);
    expect(current.plugins.sources["my-awesome-plugin"]).toBe("github:example/my-awesome-plugin");
  });

  it("rejects a native package whose manifest fails validation at install time", async () => {
    const { app, vault } = await seed();
    const service = serviceFor(app, settings());
    const tree = new Map<string, Uint8Array>([
      [
        "plugin.json",
        ENCODER.encode(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "My Native Plugin" })),
      ],
      ["skills/x/SKILL.md", ENCODER.encode("---\nname: x\ndescription: D\n---\nBody")],
    ]);
    await expect(service.installFromTree(tree, "github:example/native")).rejects.toThrow(/plugin.json is invalid/);
    expect(vault.contentOf(".agentic-plugins/my-native-plugin/plugin.json")).toBeUndefined();
  });

  it("records the source label and persists imported MCP servers disabled by default", async () => {
    const { app } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    await service.installFromTree(claudePluginTree(), "github:example/docs-helper");

    expect(current.plugins.sources["docs-helper"]).toBe("github:example/docs-helper");
    const id = pluginMcpServerId("docs-helper", "files");
    expect(current.plugins.mcpState[id]?.enabled).toBe(false);
    expect(current.plugins.mcpState[id]).toBeDefined();
  });

  it("re-importing the same name updates the package in place", async () => {
    const { app, vault } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    const first = await service.installFromTree(claudePluginTree(), "github:example/docs-helper");
    expect(first.updated).toBe(false);

    const secondTree = claudePluginTree();
    secondTree.set(".claude-plugin/plugin.json", ENCODER.encode(JSON.stringify({ name: "docs-helper", version: "3.0.0" })));
    const second = await service.installFromTree(secondTree, "github:example/docs-helper");
    expect(second.updated).toBe(true);
    const manifest = JSON.parse(vault.contentOf(".agentic-plugins/docs-helper/plugin.json") as string);
    expect(manifest.version).toBe("3.0.0");
  });

  it("does not sweep the stage of an in-flight install", async () => {
    const { app, vault } = await seed();
    const service = serviceFor(app, settings());
    await service.installFromTree(claudePluginTree(), "first");
    const secondTree = claudePluginTree();
    secondTree.set(
      ".claude-plugin/plugin.json",
      ENCODER.encode(JSON.stringify({ name: "docs-helper", version: "3.0.0" })),
    );

    const adapter = (
      app.vault as unknown as {
        adapter: { rename: (from: string, to: string) => Promise<void> };
      }
    ).adapter;
    const originalRename = adapter.rename.bind(adapter);
    let renameStarted!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      renameStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    adapter.rename = async (from, to) => {
      if (!blocked && from === ".agentic-plugins/docs-helper" && to.includes(".importing-backup-docs-helper")) {
        blocked = true;
        renameStarted();
        await gate;
      }
      return originalRename(from, to);
    };

    const install = service.installFromTree(secondTree, "second");
    await startedPromise;
    const sweep = service.sweepImportStages();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();

    await expect(install).resolves.toMatchObject({ updated: true });
    await expect(sweep).resolves.toBeUndefined();
    const manifestText = vault.contentOf(".agentic-plugins/docs-helper/plugin.json");
    expect(manifestText).toBeDefined();
    const manifest = JSON.parse(manifestText as string);
    expect(manifest.version).toBe("3.0.0");
  });

  it("runs a later install after a rejected install", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    const badTree = new Map([
      [
        ".claude-plugin/plugin.json",
        ENCODER.encode(JSON.stringify({ name: "builtins", version: "1.0.0" })),
      ],
      ["skills/x/SKILL.md", ENCODER.encode("---\nname: x\ndescription: D\n---\nBody")],
    ]);

    await expect(service.installFromTree(badTree, "bad")).rejects.toThrow(/first-party/i);
    await expect(service.installFromTree(claudePluginTree(), "good")).resolves.toMatchObject({
      name: "docs-helper",
    });
  });

  it("keeps helper files when installing a bare root SKILL.md package", async () => {
    const { app, vault } = await seed();
    const service = serviceFor(app, settings());
    await service.installFromTree(
      new Map([
        ["SKILL.md", ENCODER.encode("---\nname: my-skill\ndescription: D\n---\nBody")],
        ["scripts/run.sh", ENCODER.encode("#!/bin/sh")],
        ["node_modules/ignored.js", ENCODER.encode("x")],
      ]),
      "local folder",
    );
    expect(vault.contentOf(".agentic-plugins/my-skill/skills/my-skill/scripts/run.sh")).toBe("#!/bin/sh");
    expect(vault.contentOf(".agentic-plugins/my-skill/skills/my-skill/node_modules/ignored.js")).toBeUndefined();
  });

  it("keeps a native package's mcp.json verbatim, unsupported transports included", async () => {
    const { app, vault } = await seed();
    const service = serviceFor(app, settings());
    const mcpJson = JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" },
        legacy: { type: "sse", url: "https://sse.example.com/stream" },
      },
    });
    await service.installFromTree(
      new Map([
        ["plugin.json", ENCODER.encode(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "native-mcp" }))],
        ["mcp.json", ENCODER.encode(mcpJson)],
      ]),
      "github:example/native-mcp",
    );
    expect(vault.contentOf(".agentic-plugins/native-mcp/mcp.json")).toBe(`${mcpJson}\n`);
    const plugins = await service.reload();
    expect(plugins[0]?.auditStatus).toBe("partial");
    expect(plugins[0]?.mcpServers.map((server) => server.id)).toEqual([pluginMcpServerId("native-mcp", "docs")]);
  });

  it("keeps a native package's mcp.json verbatim even when nothing converts", async () => {
    const { app, vault } = await seed();
    const service = serviceFor(app, settings());
    const mcpJson = JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { legacy: { type: "sse", url: "" } },
    });
    await service.installFromTree(
      new Map([
        ["plugin.json", ENCODER.encode(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "native-empty" }))],
        ["mcp.json", ENCODER.encode(mcpJson)],
      ]),
      "github:example/native-empty",
    );
    // The verbatim mcp.json must survive even though zero servers converted.
    expect(vault.contentOf(".agentic-plugins/native-empty/mcp.json")).toBe(`${mcpJson}\n`);
    const plugins = await service.reload();
    expect(plugins[0]?.mcpServers).toEqual([]);
  });

  it("installs a bare single-skill tree under a skills folder", async () => {
    const { app, vault } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    await service.installFromTree(
      new Map([["skills/my-skill/SKILL.md", ENCODER.encode("---\nname: my-skill\ndescription: D\n---\nBody")]]),
      "local folder",
    );
    expect(vault.contentOf(".agentic-plugins/my-skill/skills/my-skill/SKILL.md")).toContain("name: \"my-skill\"");
    const plugins = (await service.reload()).filter((plugin) => !plugin.builtin);
    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject({ name: "my-skill", auditStatus: "ok" });
  });

  it("rejects trees that contain nothing installable", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    await expect(service.installFromTree(new Map([["readme.txt", ENCODER.encode("hi")]]), "x")).rejects.toThrow(/No agent plugin package/);
  });
});

describe("PluginService.installFromSource", () => {
  it("downloads a tarball through the injected fetcher and installs it", async () => {
    const { app, vault } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    const tarball = (await import("../../../src/vendor/fflate")).gzipSync(
      makeTar({ "demo/plugin.json": JSON.stringify({ name: "demo", version: "1.0.0" }), "demo/skills/demo/SKILL.md": "# d" }),
    );
    const fetcher = {
      fetchBytes: async (url: string) => {
        expect(url).toBe("https://codeload.github.com/owner/repo/tar.gz/HEAD");
        return { status: 200, bytes: tarball as Uint8Array, contentType: "application/gzip" };
      },
    };
    const result = await service.installFromSource("owner/repo", fetcher);
    expect(result.name).toBe("demo");
    expect(vault.contentOf(".agentic-plugins/demo/plugin.json")).toContain(AGENT_PLUGINS_SCHEMA_ID);
  });

  it("keeps the native manifest verbatim for root-level packages and persists provenance without MCP", async () => {
    const { app, vault } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    const manifest = {
      $schema: AGENT_PLUGINS_SCHEMA_ID,
      name: "rootly",
      version: "1.2.3",
      description: "Native root-level package",
    };
    const tarball = gzipSync(makeTar({
      "rootly/plugin.json": JSON.stringify(manifest),
      "rootly/skills/rootly/SKILL.md": "---\nname: rootly\ndescription: R\n---\n# Rootly",
      "rootly/README.md": "# Rootly",
    }));
    const fetcher = {
      fetchBytes: async (url: string) => {
        expect(url).toBe("https://codeload.github.com/owner/repo/tar.gz/HEAD");
        return { status: 200, bytes: tarball, contentType: "application/gzip" };
      },
    };
    const result = await service.installFromSource("owner/repo", fetcher);
    expect(result.name).toBe("rootly");
    expect(JSON.parse(vault.contentOf(".agentic-plugins/rootly/plugin.json") as string)).toEqual(manifest);
    expect(current.plugins.sources["rootly"]).toBe("github:owner/repo");
    expect(current.plugins.mcpState).toEqual({});
  });

  it("rejects HTTP failures instead of installing error pages", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    const fetcher = {
      fetchBytes: async () =>
        ({ status: 404, bytes: ENCODER.encode("<html>Not Found</html>"), contentType: "text/html" }),
    };
    await expect(service.installFromSource("https://github.com/owner/repo/blob/main/skills/x/SKILL.md", fetcher))
      .rejects.toThrow(/HTTP 404/);
    const fetcher404 = {
      fetchBytes: async () =>
        ({ status: 404, bytes: ENCODER.encode("<html>Not Found</html>"), contentType: "text/html" }),
    };
    await expect(service.installFromSource("https://github.com/owner/repo", fetcher404)).rejects.toThrow(/HTTP 404/);
  });

  it("fetches a single raw SKILL.md for blob-style URLs", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    const fetcher = {
      fetchBytes: async (url: string) => {
        expect(url).toBe("https://raw.githubusercontent.com/owner/repo/main/skills/x/SKILL.md");
        return { status: 200, bytes: ENCODER.encode("---\nname: x\ndescription: X\n---\n# X"), contentType: "text/plain" };
      },
    };
    const result = await service.installFromSource("https://github.com/owner/repo/blob/main/skills/x/SKILL.md", fetcher);
    expect(result.skills).toBe(1);
    const plugins = await service.reload();
    expect(plugins[0]?.skills.map((s) => s.name)).toEqual(["x"]);
  });

  it("createImportBytesFetcher enforces size limits and surfaces status-0 errors", async () => {
    const { createImportBytesFetcher } = await import("../../../src/plugins/import/url-source");
    const networkFailure = createImportBytesFetcher(async () => ({
      status: 0,
      bytes: new ArrayBuffer(0),
      headers: {},
      errorText: "offline",
    }));
    await expect(networkFailure.fetchBytes("https://example.com/a.tgz")).rejects.toThrow("offline");

    const oversized = createImportBytesFetcher(async () => {
      const headers: Record<string, string> = { "content-length": String(999_999_999) };
      return { status: 200, bytes: new ArrayBuffer(0), headers };
    });
    await expect(oversized.fetchBytes("https://example.com/a.tgz")).rejects.toThrow(/byte limit/);
  });

  it("import download settles with a timeout when the server stalls", async () => {
    const { createImportBytesFetcher } = await import("../../../src/plugins/import/url-source");
    vi.useFakeTimers();
    try {
      const fetcher = createImportBytesFetcher(() => new Promise<never>(() => undefined));
      const outcome = fetcher.fetchBytes("https://example.com/a.tgz").then(
        () => "resolved",
        () => "rejected",
      );
      await vi.advanceTimersByTimeAsync(600_000);
      const settled = await Promise.race([outcome, Promise.resolve("pending")]);
      expect(settled).toBe("rejected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("import passes an abort signal to the binary fetcher and aborts it on timeout", async () => {
    const { createImportBytesFetcher } = await import("../../../src/plugins/import/url-source");
    let seenSignal: AbortSignal | undefined;
    const binaryFetcher = (async (...args: unknown[]) => {
      const request = args[0] as { signal?: AbortSignal };
      seenSignal = (args[1] as AbortSignal | undefined) ?? request.signal;
      return new Promise<never>(() => undefined);
    }) as unknown as Parameters<typeof createImportBytesFetcher>[0];
    vi.useFakeTimers();
    try {
      const fetcher = createImportBytesFetcher(binaryFetcher);
      const pending = fetcher.fetchBytes("https://example.com/a.tgz");
      void pending.catch(() => undefined);
      await Promise.resolve();
      expect(seenSignal).toBeInstanceOf(AbortSignal);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("import download rejects on caller abort and aborts the fetcher signal", async () => {
    const { createImportBytesFetcher } = await import("../../../src/plugins/import/url-source");
    let seenSignal: AbortSignal | undefined;
    const binaryFetcher = (async (_request: unknown, signal?: AbortSignal) => {
      seenSignal = signal;
      return new Promise<never>(() => undefined);
    }) as unknown as Parameters<typeof createImportBytesFetcher>[0];
    const fetcher = createImportBytesFetcher(binaryFetcher);
    const controller = new AbortController();
    const outcome = fetcher.fetchBytes("https://example.com/a.tgz", controller.signal).then(
      () => "resolved",
      (error: unknown) => `rejected:${error instanceof Error ? error.message : String(error)}`,
    );
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    const settled = await Promise.race([outcome, Promise.resolve("pending")]);
    expect(settled).toBe("rejected:Aborted.");
    expect(seenSignal?.aborted).toBe(true);
  });

});

describe("built-in skills are served from code (U4 #12)", () => {
  it("the plugin never writes a builtins package to the vault", async () => {
    const { app, vault } = await seed();
    const service = serviceFor(app, settings());
    await service.ensureMySkillsMaterialized();
    await service.reload();
    expect(vault.getAllLoadedFiles().map((entry) => entry.path).filter((path) => path.includes("builtins"))).toEqual([]);
    expect("ensureBuiltinsMaterialized" in service).toBe(false);
  });
});

describe("PluginService.removePackage", () => {
  it("removes the folder, its MCP records, and its settings entries", async () => {
    const { app } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    await service.installFromTree(claudePluginTree(), "github:example/docs-helper");
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs-helper/plugin.json")).not.toBeNull();

    await service.removePackage("docs-helper", ".agentic-plugins/docs-helper");
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs-helper")).toBeNull();
    expect(current.plugins.mcpState).toEqual({});
    expect(current.plugins.sources["docs-helper"]).toBeUndefined();
  });

  it("removes by rootPath, so a renamed folder is removed instead of a guessed path", async () => {
    const { app } = await seed();
    const current = settings();
    const service = serviceFor(app, current);
    await service.installFromTree(claudePluginTree(), "github:example/docs-helper");
    // Simulate the folder having been renamed on disk after install.
    await app.vault.adapter.rename(".agentic-plugins/docs-helper", ".agentic-plugins/docs-helper-renamed");

    await service.removePackage("docs-helper", ".agentic-plugins/docs-helper-renamed");
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/docs-helper-renamed")).toBeNull();
    expect(current.plugins.sources["docs-helper"]).toBeUndefined();
  });
});

describe("PluginService.scaffoldSkill", () => {
  it("persists the recorded source label when it scaffolds a skill", async () => {
    const { app } = await seed();
    const current = settings();
    let saves = 0;
    const service = serviceFor(app, current, () => {
      saves += 1;
    });
    await service.scaffoldSkill({ name: "Release Notes", description: "", body: "# x\n" });

    expect(current.plugins.sources["release-notes"]).toBe("New skill wizard");
    expect(current.plugins.enabled["release-notes"]).toBe(true);
    expect(saves).toBe(1);
  });

  it("creates a spec-valid single-skill package", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    const result = await service.scaffoldSkill({ name: "Release Notes", description: "Writes release notes", body: "# Steps\n" });
    expect(result.name).toBe("release-notes");
    const plugins = await service.reload();
    expect(plugins[0]?.skills.map((s) => s.name)).toEqual(["release-notes"]);
  });

  it("rejects names without any letter or digit", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    await expect(service.scaffoldSkill({ name: "!!!", description: "", body: "# x\n" }))
      .rejects.toThrow(/letter or digit/);
  });

  it("refuses to install over a first-party package name", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    for (const name of ["my-skills", "builtins", "legacy-skills", "My Skills"]) {
      await expect(service.scaffoldSkill({ name, description: "x", body: "# x\n" })).rejects.toThrow(
        /first-party/i,
      );
    }
  });

  it("refuses silent overwrite of an existing package without allowOverwrite", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    await service.scaffoldSkill({ name: "notes", description: "a", body: "# a\n" });
    await expect(service.scaffoldSkill({ name: "notes", description: "b", body: "# b\n" })).rejects.toThrow(
      /already exists/i,
    );
    const result = await service.scaffoldSkill(
      { name: "notes", description: "b", body: "# b\n" },
      { allowOverwrite: true },
    );
    expect(result.updated).toBe(true);
  });

  it("reports whether a package name is already installed", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    expect(await service.packageExists("release-notes")).toBe(false);
    await service.scaffoldSkill({ name: "Release Notes", description: "", body: "# x\n" });
    expect(await service.packageExists("release-notes")).toBe(true);
  });
});

describe("PluginService.materializeLegacySkills", () => {
  it("migrates a legacy skills folder into a loadable package", async () => {
    const { app, vault } = await seed();
    await vault.create("skills/my-skill/SKILL.md", "---\nname: My Skill\ndescription: Legacy skill\n---\n# Body\n");
    await vault.create("skills/top-note.md", "---\nname: top-note\ndescription: A note\n---\nTop body");
    await vault.create("skills/deep/other.md", "not a direct child, must be ignored");

    const service = serviceFor(app, settings());
    expect(await service.materializeLegacySkills(["skills"])).toBe(true);

    const plugins = await service.reload();
    const pkg = plugins.find((plugin) => plugin.name === "legacy-skills");
    expect(pkg?.auditStatus).toBe("ok");
    expect(pkg?.enabled).toBe(true);
    expect(pkg?.skills.map((skill) => skill.name).sort()).toEqual(["my-skill", "top-note"]);
  });

  it("does not overwrite an existing legacy-skills package", async () => {
    const { app, vault } = await seed();
    await vault.create(".agentic-plugins/legacy-skills/plugin.json", '{"$schema":"x","name":"legacy-skills"}');
    const service = serviceFor(app, settings());
    expect(await service.materializeLegacySkills(["skills"])).toBe(false);
  });

  it("returns false when the folders hold no skills", async () => {
    const { app } = await seed();
    const service = serviceFor(app, settings());
    expect(await service.materializeLegacySkills(["nonexistent"])).toBe(false);
  });
});

/** Minimal tar archive (ustar, no gzip) for the fetcher fixture. */
function makeTar(files: Record<string, string>): Uint8Array {
  const blocks: number[][] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = new TextEncoder().encode(content);
    const header = new Uint8Array(512);
    for (let i = 0; i < name.length; i += 1) header[i] = name.charCodeAt(i);
    const size = body.length.toString(8).padStart(11, "0") + "\0";
    for (let i = 0; i < size.length; i += 1) header[124 + i] = size.charCodeAt(i);
    header[156] = 0x30;
    blocks.push([...header]);
    const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
    padded.set(body);
    blocks.push([...padded]);
  }
  blocks.push(new Array(512).fill(0), new Array(512).fill(0));
  return new Uint8Array(blocks.flat());
}
describe("PluginService install persistence", () => {
  it("saves the new source label when reinstalling a package whose MCP state already exists", async () => {
    const { app } = await seed();
    const current = settings();
    const persisted: Array<Record<string, string>> = [];
    const service = serviceFor(app, current, () => {
      persisted.push({ ...current.plugins.sources });
    });

    await service.installFromTree(claudePluginTree(), "github:example/docs-helper");
    // The second install keeps the existing MCP state, so only the label changes.
    await service.installFromTree(claudePluginTree(), "https://example.com/docs-helper.zip");

    expect(persisted.at(-1)).toEqual({ "docs-helper": "https://example.com/docs-helper.zip" });
  });
});
