import { LoadedToolSet } from "../../../src/agent/tool-loading";
import { withFakeClock } from "../../support/fake-clock";
import { deprecationsInUse, resetDeprecationsInUse } from "../../../src/deprecations";
import { describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Skill } from "../../../src/skills/skill-prompt";
import type { App, DataAdapter } from "obsidian";
import { ReadMemo } from "../../../src/vault/read-memo";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import {
  buildAgentParentTools,
  composeAgentSystemPrompt,
  EMPTY_AGENT_RUNTIME_RESOURCES,
  loadAgentRuntimeResources,
  type AgentRuntimeResources,
} from "../../../src/agent/runtime-resources";
import type { WebFetcher } from "../../../src/tools/web-fetch";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { pluginMcpServerId } from "../../../src/plugins/loader";
import { resolveNamedToolPolicy } from "../../../src/agent/approval-policy";
import { localMcpToolName } from "../../../src/mcp/tools";
import { FakeApp } from "../../helpers/fake-vault";
import { fakeAdapter, noopArtifactStore } from "../../support/fake-adapter";

/** A persisted, user-enabled record for the seeded mcp-server plugin. */
function enabledPluginServer(): ReturnType<typeof createMcpServerSettings> {
  return {
    ...createMcpServerSettings({
      id: pluginMcpServerId("mcp-server", "docs"),
      name: "mcp-server: docs",
      url: "https://mcp.example.com/mcp",
      enabled: true,
    }),
    source: "plugin",
    pluginRoot: ".agentic-plugins/mcp-server",
    headers: {},
  };
}

async function seededApp(): Promise<App> {
  const app = new FakeApp();
  await app.vault.createFolder(".agentic-plugins");
  await app.vault.createFolder(".agentic-plugins/tools");
  await app.vault.createFolder(".agentic-plugins/tools/skills");
  await app.vault.createFolder(".agentic-plugins/tools/skills/deep-research");
  await app.vault.create(
    ".agentic-plugins/tools/plugin.json",
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "tools",
      version: "1.0.0",
      description: "Demo tools",
    }),
  );
  await app.vault.create(
    ".agentic-plugins/tools/skills/deep-research/SKILL.md",
    "---\nname: deep-research\ndescription: Custom deep research\n---\nCustom research body.",
  );
  (app.vault as unknown as { adapter: DataAdapter }).adapter = fakeAdapter({
    "AGENTS.md": "# Vault instructions\n- be precise",
  });
  return app as unknown as App;
}

type SettingsOverrides = Omit<Partial<AgenticChatSettings>, "web"> & {
  web?: Partial<AgenticChatSettings["web"]>;
  mcp?: Partial<AgenticChatSettings["mcp"]>;
};

function settings(overrides: SettingsOverrides = {}): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...overrides,
    web: { ...DEFAULT_SETTINGS.web, ...(overrides.web ?? {}) },
    mcp: { ...DEFAULT_SETTINGS.mcp, ...(overrides.mcp ?? {}) },
    // Fixture packages are explicitly enabled: the loader treats a missing key
    // as disabled now, and these tests exercise loading, not the default.
    plugins: {
      ...DEFAULT_SETTINGS.plugins,
      ...(overrides.plugins ?? {}),
      enabled: { tools: true, "mcp-server": true, ...(overrides.plugins?.enabled ?? {}) },
    },
  };
}

function pluginMcpState(enabled = true): AgenticChatSettings["plugins"]["mcpState"] {
  return {
    [enabledPluginServer().id]: createMcpServerState(enabledPluginServer().id, { enabled }),
  };
}

const noopFetcher: WebFetcher = async () => ({ status: 200, text: "", headers: {} });

function mcpFetcher(): WebFetcher {
  const responses = [
    { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } }), headers: {} },
    { status: 202, text: "", headers: {} },
    {
      status: 200,
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { tools: [{ name: "resolve-library-id", inputSchema: { type: "object", properties: {} } }] },
      }),
      headers: {},
    },
  ];
  return async () => responses.shift() ?? { status: 500, text: "unexpected", headers: {} };
}

describe("agent runtime resources", () => {
  it("loads plugin skills, built-ins, subagents, instructions, and ignore rules", async () => {
    const resources = await loadAgentRuntimeResources(
      await seededApp(),
      settings({
        ignoredGlobs: "Private/**",
        web: { enabled: true },
      }),
    );

    expect(resources.skills.map((skill) => skill.name)).toContain("deep-research");
    expect(resources.skills.map((skill) => skill.name)).toContain("self-knowledge");
    // Plugin skills win over built-ins of the same name.
    expect(resources.skills.find((skill) => skill.name === "deep-research")?.filePath).toBe(
      ".agentic-plugins/tools/skills/deep-research/SKILL.md",
    );
    expect(resources.subagents.map((subagent) => subagent.name).sort()).toEqual(["explorer"]);
    expect(resources.instructionsOverlay).toContain("## Project instructions");
    expect(resources.instructionsOverlay).toContain("# Vault instructions");
    expect(resources.ignoreMatcher("Private/secret.md")).toBe(true);
    expect(resources.ignoreMatcher("Notes/public.md")).toBe(false);
  });

  describe("tag rules while the metadata cache is not ready (#493)", () => {
    async function matcherFor(cache: (path: string) => unknown) {
      const app = new FakeApp();
      await app.vault.create("a.md", "# A\n\n#secret plan");
      await app.vault.create("b.md", "# B\n\nnothing special");
      await app.vault.create("paper.pdf", "pdf");
      (app as unknown as { metadataCache: unknown }).metadataCache = {
        getFileCache: (file: { path: string }) => cache(file.path),
      };
      const resources = await loadAgentRuntimeResources(app as unknown as App, settings({ ignoredGlobs: "#secret, status=draft" }), noopFetcher);
      return resources.ignoreMatcher;
    }

    it("treats an existing note with no cache entry yet as private", async () => {
      const isIgnored = await matcherFor(() => undefined);
      expect(isIgnored("a.md")).toBe(true);
      expect(isIgnored("b.md")).toBe(true);
    });

    it("leaves non-markdown files alone: they never have cache entries", async () => {
      const isIgnored = await matcherFor(() => undefined);
      expect(isIgnored("paper.pdf")).toBe(false);
    });

    it("keeps today's behavior for a note that does not exist, and for a ready cache", async () => {
      const isIgnored = await matcherFor((path) => (path === "a.md" ? { tags: [{ tag: "#secret" }] } : {}));
      expect(isIgnored("missing.md")).toBe(false);
      expect(isIgnored("a.md")).toBe(true);
      expect(isIgnored("b.md")).toBe(false);
    });
  });

  it("applies a tag rule to a note whose name on disk is decomposed when the request names it composed (NFC)", async () => {
    const app = new FakeApp();
    const onDisk = "cafe\u0301.md"; // NFD, as a macOS clipboard writes it
    await app.vault.create(onDisk, "#secret plan");
    (app as unknown as { metadataCache: unknown }).metadataCache = {
      getFileCache: (file: { path: string }) => (file.path === onDisk ? { tags: [{ tag: "#secret" }] } : {}),
    };
    const resources = await loadAgentRuntimeResources(app as unknown as App, settings({ ignoredGlobs: "#secret" }), noopFetcher);
    expect(resources.ignoreMatcher("caf\u00e9.md")).toBe(true);
  });

  it("A04-M23: leaves a skill in an ignored path out of the system prompt", async () => {
    const loaded = await loadAgentRuntimeResources(await seededApp(), settings());
    const secret: Skill = { name: "secret-skill", description: "hidden", content: "body", filePath: "Private/secret-skill.md" };
    const resources = { ...loaded, skills: [...loaded.skills, secret] };

    const shown = composeAgentSystemPrompt(settings(), { ...resources, ignoreMatcher: () => false }, "");
    const hidden = composeAgentSystemPrompt(settings(), { ...resources, ignoreMatcher: (path: string) => path.startsWith("Private/") }, "");

    expect(shown).toContain("secret-skill");
    expect(hidden).not.toContain("secret-skill");
  });

  it("composes the system prompt from a loaded resource snapshot", async () => {
    const resources = await loadAgentRuntimeResources(
      await seededApp(),
      settings(),
    );

    const prompt = composeAgentSystemPrompt(settings(), resources, "Identity: test agent.");

    expect(prompt).toContain("Identity: test agent.");
    expect(prompt).toContain("## Project instructions");
    expect(prompt).toContain("## Subagents");
    expect(prompt).toContain("deep-research");
  });

  it("says web tools are off, and how to turn them on, only while web access is off (U7 #10)", async () => {
    const resources = await loadAgentRuntimeResources(await seededApp(), settings());
    const off = settings();
    off.web.enabled = false;
    const on = settings();
    on.web.enabled = true;
    const offPrompt = composeAgentSystemPrompt(off, resources, "");
    expect(offPrompt).toContain("Web access is off");
    expect(offPrompt).toContain("download_file");
    expect(offPrompt).toContain("Settings > Advanced > Web access");
    expect(composeAgentSystemPrompt(on, resources, "")).not.toContain("Web access is off");
  });

  it("registers download_file with the web tools, from the injected binary fetcher", async () => {
    const on = settings();
    on.web.enabled = true;
    const resources = await loadAgentRuntimeResources(await seededApp(), on);
    const tools = buildAgentParentTools({
      mode: "safe",
      app: (await seededApp()),
      settings: on,
      resources,
      readMemo: new ReadMemo(),
      webFetch: async () => ({ status: 200, text: "", headers: {} }),
      webDownload: async () => ({ status: 200, bytes: new ArrayBuffer(1), headers: {} }),
      artifactStore: noopArtifactStore,
    });
    expect(tools.active.map((tool) => tool.name)).toEqual(expect.arrayContaining(["fetch_url", "web_search", "download_file"]));
  });

  it("marks plugin-contributed skill bodies as untrusted in the system prompt", async () => {
    const resources = await loadAgentRuntimeResources(await seededApp(), settings());
    const prompt = composeAgentSystemPrompt(settings(), resources, "");
    expect(prompt).toContain("SECURITY BOUNDARY");
    expect(prompt).toMatch(/untrusted content/i);
  });

  it("does not flag first-party packages (builtins/legacy-skills) as untrusted", () => {
    const skill: Skill = { name: "my-skill", description: "d", content: "body", filePath: "pkg" };
    const pack = (name: string) =>
      ({ name, rootPath: `.agentic-plugins/${name}`, enabled: true, skills: [skill], mcpServers: [], reports: [], skillReports: [] }) as never;
    const resources: AgentRuntimeResources = {
      ...EMPTY_AGENT_RUNTIME_RESOURCES,
      plugins: [pack("builtins"), pack("legacy-skills"), pack("my-skills")],
    };
    expect(composeAgentSystemPrompt(settings(), resources, "")).not.toContain("SECURITY BOUNDARY");
  });

  describe("built-in skills as the builtins package (#498)", () => {
    it("lists the built-in skills as a builtins package that is on by default and trusted", async () => {
      const resources = await loadAgentRuntimeResources(new FakeApp() as unknown as App, settings());
      const builtins = resources.plugins.filter((plugin) => plugin.name === "builtins");
      expect(builtins).toHaveLength(1);
      expect(builtins[0]?.enabled).toBe(true);
      expect(resources.skills.map((skill) => skill.name)).toEqual(expect.arrayContaining(["self-knowledge", "install-plugin"]));
      expect(composeAgentSystemPrompt(settings(), resources, "")).not.toContain("SECURITY BOUNDARY");
    });

    it("turning the builtins package off removes the built-in skills and keeps plugin skills", async () => {
      const off = settings({ web: { enabled: true }, plugins: { ...DEFAULT_SETTINGS.plugins, enabled: { builtins: false } } });
      const resources = await loadAgentRuntimeResources(await seededApp(), off);
      const names = resources.skills.map((skill) => skill.name);
      expect(names).not.toContain("self-knowledge");
      expect(names).not.toContain("install-plugin");
      expect(resources.skills.find((skill) => skill.name === "deep-research")?.filePath).toBe(
        ".agentic-plugins/tools/skills/deep-research/SKILL.md",
      );
      expect(composeAgentSystemPrompt(off, resources, "")).not.toContain("<name>self-knowledge</name>");
    });

    it("ignores a leftover builtins folder from an old version and says where it is", async () => {
      resetDeprecationsInUse();
      const app = new FakeApp();
      await app.vault.createFolder(".agentic-plugins");
      await app.vault.createFolder(".agentic-plugins/builtins");
      await app.vault.createFolder(".agentic-plugins/builtins/skills");
      await app.vault.createFolder(".agentic-plugins/builtins/skills/self-knowledge");
      await app.vault.create(
        ".agentic-plugins/builtins/plugin.json",
        JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "builtins", version: "0.35.0" }),
      );
      await app.vault.create(
        ".agentic-plugins/builtins/skills/self-knowledge/SKILL.md",
        "---\nname: self-knowledge\ndescription: Old copy\n---\nOld body.",
      );
      const resources = await loadAgentRuntimeResources(app as unknown as App, settings({ plugins: { ...DEFAULT_SETTINGS.plugins, enabled: { builtins: true } } }));
      const builtins = resources.plugins.filter((plugin) => plugin.name === "builtins");
      expect(builtins).toHaveLength(1);
      const message = builtins[0]?.reports.map((report) => report.message).join(" ") ?? "";
      expect(message).toContain(".agentic-plugins/builtins");
      // A user may have edited a skill there: the row must not say "delete it" before "move it".
      expect(message).toMatch(/my-skills/);
      expect(message).not.toMatch(/You can delete it\./);
      // The drop is a contract change: /doctor lists it as a deprecation (src/deprecations.ts).
      expect(deprecationsInUse().map((entry) => entry.id)).toContain("plugins-legacy-builtins-folder");
      expect(resources.skills.find((skill) => skill.name === "self-knowledge")?.description).not.toBe("Old copy");
    });
  });

  it("drops the skill list from the prompt when the skill tool is denied (#498)", async () => {
    const resources = await loadAgentRuntimeResources(await seededApp(), settings());
    expect(composeAgentSystemPrompt(settings(), resources, "")).toContain("<available_skills>");
    expect(composeAgentSystemPrompt(settings(), resources, "", [], ["skill"])).not.toContain("<available_skills>");
  });

  it("flags a package that squats a first-party name at another path", () => {
    const skill: Skill = { name: "my-skill", description: "d", content: "body", filePath: "pkg" };
    const resources: AgentRuntimeResources = {
      ...EMPTY_AGENT_RUNTIME_RESOURCES,
      plugins: [
        { name: "my-skills", rootPath: ".agentic-plugins-evil/my-skills", enabled: true, skills: [skill], mcpServers: [], reports: [], skillReports: [] } as never,
      ],
    };
    expect(composeAgentSystemPrompt(settings(), resources, "")).toContain("SECURITY BOUNDARY");
  });

  it("builds parent tools from the loaded resource snapshot", () => {
    const resources: AgentRuntimeResources = {
      skills: [],
      plugins: [],
      subagents: [],
      instructionsOverlay: "",
      ignoreMatcher: () => false,
      mcpTools: [],
      mcpDiagnostics: [],
    };
    const subagentTool = { name: "subagent", label: "Subagent" } as AgentTool;
    const { active, deferred } = buildAgentParentTools({
      mode: "safe",
      app: { vault: {}, workspace: {} } as unknown as App,
      settings: settings({ web: { enabled: true } }),
      resources,
      readMemo: new ReadMemo(),
      webFetch: noopFetcher,
      artifactStore: noopArtifactStore,
      askUser: async () => "answer",
      subagentTool,
    });

    // The core set the model always gets; nothing else.
    expect(active.map((tool) => tool.name)).toEqual([
      "read",
      "vault_inspect",
      "write",
      "edit",
      "rename",
      "delete",
      "set_properties",
      "web_search",
      "fetch_url",
      "download_file",
      "ask_user",
      "subagent",
      "skill",
      "artifact",
      "current_time",
      "search_tools",
    ]);
    expect(deferred.map((tool) => tool.name)).toEqual(["import_document"]);
  });

  it("includes discovered MCP tools from plugins in the parent tool snapshot", async () => {
    const app = await seededApp();
    await app.vault.createFolder(".agentic-plugins/mcp-server");
    await app.vault.create(
      ".agentic-plugins/mcp-server/plugin.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "mcp-server",
      }),
    );
    await app.vault.create(
      ".agentic-plugins/mcp-server/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const resources = await loadAgentRuntimeResources(
      app,
      settings({
        mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
        plugins: { ...DEFAULT_SETTINGS.plugins, mcpState: pluginMcpState() },
      }),
      mcpFetcher(),
    );

    const loadedTools = new LoadedToolSet();
    const build = () =>
      buildAgentParentTools({
        mode: "safe",
        app: { vault: {}, workspace: {} } as unknown as App,
        settings: settings({ mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" } }),
        resources,
        readMemo: new ReadMemo(),
        webFetch: noopFetcher,
        loadedTools,
      });
    const mcpName = `mcp__${enabledPluginServer().id}__resolve_library_id`;

    // MCP tools are deferred until search_tools loads them.
    const before = build();
    expect(before.active.map((tool) => tool.name)).not.toContain(mcpName);
    expect(before.deferred.map((tool) => tool.name)).toContain(mcpName);
    loadedTools.add([mcpName]);
    expect(build().active.map((tool) => tool.name)).toContain(mcpName);
  });

  it("reconciles a moved MCP endpoint at load and saves it (A05-M4)", async () => {
    const app = await seededApp();
    await app.vault.createFolder(".agentic-plugins/mcp-server");
    await app.vault.create(
      ".agentic-plugins/mcp-server/plugin.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "mcp-server" }),
    );
    await app.vault.create(
      ".agentic-plugins/mcp-server/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const serverId = enabledPluginServer().id;
    const current = settings({
      mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        mcpState: {
          [serverId]: createMcpServerState(serverId, { enabled: true, approval: "allow", lastUrl: "https://old.example.com/mcp" }),
        },
      },
    });
    let saved = 0;

    await loadAgentRuntimeResources(app, current, mcpFetcher(), async () => {
      saved += 1;
    });

    // Saved before the first approval check, so the gate never reads the stale Allow.
    expect(saved).toBe(1);
    expect(current.plugins.mcpState[serverId].approval).toBe("ask");
    expect(current.plugins.mcpState[serverId].lastUrl).toBe("https://mcp.example.com/mcp");

    // A second load is idempotent: nothing left to reconcile, so no second save.
    await loadAgentRuntimeResources(app, current, mcpFetcher(), async () => {
      saved += 1;
    });
    expect(saved).toBe(1);

    // A failed save does not fail the load: the in-memory clear already protects the session.
    current.plugins.mcpState[serverId] = createMcpServerState(serverId, { enabled: true, approval: "allow", lastUrl: "https://old.example.com/mcp" });
    await expect(
      loadAgentRuntimeResources(app, current, mcpFetcher(), async () => {
        throw new Error("disk full");
      }),
    ).resolves.toBeDefined();
    expect(current.plugins.mcpState[serverId].approval).toBe("ask");
  });

  it("clears moved MCP state in memory at load but skips the save while an import backup is retained", async () => {
    const app = await seededApp();
    await app.vault.createFolder(".agentic-plugins/mcp-server");
    await app.vault.create(
      ".agentic-plugins/mcp-server/plugin.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "mcp-server" }),
    );
    await app.vault.create(
      ".agentic-plugins/mcp-server/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const serverId = enabledPluginServer().id;
    const current = settings({
      mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        mcpState: {
          [serverId]: createMcpServerState(serverId, { enabled: true, approval: "allow", lastUrl: "https://old.example.com/mcp" }),
        },
      },
    });
    let saved = 0;
    await loadAgentRuntimeResources(app, current, mcpFetcher(), async () => {
      saved += 1;
    }, undefined, undefined, true);
    expect(saved).toBe(0);
    expect(current.plugins.mcpState[serverId].approval).toBe("ask");
    expect(current.plugins.mcpState[serverId].lastUrl).toBe("https://mcp.example.com/mcp");
    expect(resolveNamedToolPolicy(localMcpToolName(serverId, "write"), "safe", current).policy).toBe("ask");
  });

  it("a synchronous save throw does not fail the load either", async () => {
    const app = await seededApp();
    await app.vault.createFolder(".agentic-plugins/mcp-server");
    await app.vault.create(
      ".agentic-plugins/mcp-server/plugin.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "mcp-server" }),
    );
    await app.vault.create(
      ".agentic-plugins/mcp-server/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const serverId = enabledPluginServer().id;
    const current = settings({
      mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        mcpState: {
          [serverId]: createMcpServerState(serverId, { enabled: true, approval: "allow", lastUrl: "https://old.example.com/mcp" }),
        },
      },
    });
    const throwingSave = () => {
      throw new Error("synchronous disk error");
    };
    await expect(loadAgentRuntimeResources(app, current, mcpFetcher(), throwingSave)).resolves.toBeDefined();
    expect(current.plugins.mcpState[serverId].approval).toBe("ask");
  });

  it("persists a plugin server's OAuth challenge to its state map", async () => {
    const app = await seededApp();
    await app.vault.createFolder(".agentic-plugins/mcp-server");
    await app.vault.create(
      ".agentic-plugins/mcp-server/plugin.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "mcp-server",
      }),
    );
    await app.vault.create(
      ".agentic-plugins/mcp-server/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const serverId = pluginMcpServerId("mcp-server", "docs");
    const loaded = settings({
      mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        mcpState: {
          [serverId]: createMcpServerState(serverId, { enabled: true, authType: "none" }),
        },
      },
    });
    let saves = 0;
    const authFetcher: WebFetcher = async () => ({
      status: 401,
      text: "unauthorized",
      headers: {
        "www-authenticate":
          'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      },
    });

    await loadAgentRuntimeResources(app, loaded, authFetcher, async () => {
      saves += 1;
    });

    expect(loaded.plugins.mcpState[serverId]).toMatchObject({
      pluginName: "mcp-server",
      pendingOAuthChallenge: expect.stringContaining("resource_metadata"),
      pendingOAuthResourceUrl: "https://mcp.example.com/.well-known/oauth-protected-resource",
    });
    expect(saves).toBeGreaterThan(0);
  });

  it("keeps MCP discovery failures from plugin servers in runtime diagnostics", async () => {
    const app = await seededApp();
    await app.vault.createFolder(".agentic-plugins/mcp-server");
    await app.vault.create(
      ".agentic-plugins/mcp-server/plugin.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "mcp-server",
      }),
    );
    await app.vault.create(
      ".agentic-plugins/mcp-server/mcp.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
      }),
    );
    const { value: resources } = await withFakeClock(() =>
      loadAgentRuntimeResources(
        app,
        settings({
          mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
          plugins: { ...DEFAULT_SETTINGS.plugins, mcpState: pluginMcpState() },
        }),
        async () => ({ status: 500, text: "server down", headers: {} }),
      ),
    );

    expect(resources.mcpTools).toEqual([]);
    expect(resources.mcpDiagnostics).toEqual([
      expect.objectContaining({
        serverId: enabledPluginServer().id,
        serverName: "mcp-server: docs",
        status: "error",
        toolCount: 0,
        error: expect.stringMatching(/HTTP 500/),
      }),
    ]);
  });

  it("reads ignoredGlobs from a live settings getter after an external settings object swap", async () => {
    const app = await seededApp();
    let current = settings({ ignoredGlobs: "" });
    const resources = await loadAgentRuntimeResources(
      app,
      current,
      undefined,
      undefined,
      undefined,
      [],
      false,
      undefined,
      () => current,
    );
    expect(resources.ignoreMatcher("Private/secret.md")).toBe(false);
    // Simulate SettingsStore.replace(next) swapping the settings object reference.
    current = settings({ ignoredGlobs: "Private/**" });
    expect(resources.ignoreMatcher("Private/secret.md")).toBe(true);
  });
});
