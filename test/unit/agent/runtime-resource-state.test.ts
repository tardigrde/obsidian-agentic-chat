import { afterEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { App, DataAdapter } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { AgentRuntimeResourceState } from "../../../src/agent/runtime-resource-state";
import type { AgentMode } from "../../../src/agent/modes";
import { ReadMemo } from "../../../src/vault/read-memo";
import type { WebFetcher } from "../../../src/tools/web-fetch";
import type { ToolArtifactStoreLike } from "../../../src/artifacts/tool-artifact-store";
import { FakeApp } from "../../helpers/fake-vault";
import { loadPlugins, pluginMcpServerId } from "../../../src/plugins/loader";
import { createMcpServerState } from "../../../src/mcp/settings";
import { fakeAdapter } from "../../support/fake-adapter";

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
    // The fixture package is explicitly enabled: a missing key now means disabled.
    plugins: {
      ...DEFAULT_SETTINGS.plugins,
      ...(overrides.plugins ?? {}),
      enabled: { tools: true, ...(overrides.plugins?.enabled ?? {}) },
    },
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
      description: "Vault tools",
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

const noopFetcher: WebFetcher = async () => ({ status: 200, text: "", headers: {} });
const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

/** Construction only: the tools under test never touch the store. */
function fakeStore(): ToolArtifactStoreLike {
  return {} as ToolArtifactStoreLike;
}

function makeState(
  app: App,
  currentSettings: AgenticChatSettings,
  store?: ToolArtifactStoreLike,
  now?: () => Date,
  getMode?: () => AgentMode,
  writePreviews?: Map<string, string | null>,
): {
  state: AgentRuntimeResourceState;
} {
  const state = new AgentRuntimeResourceState({
    app,
    getSettings: () => currentSettings,
    readMemo: new ReadMemo(),
    writePreviews,
    webFetch: noopFetcher,
    artifactStore: store,
    now,
    getMode,
  });
  return { state };
}

describe("AgentRuntimeResourceState", () => {
  it("records write previews in the shared store from the state options (A02-M3)", async () => {
    const app = await seededApp();
    await app.vault.create("Notes/Note.md", "v1");
    const writePreviews = new Map<string, string | null>();
    const { state } = makeState(app, settings(), undefined, undefined, undefined, writePreviews);

    const write = state
      .prepareTurn(settings(), "test/model")
      .tools.find((tool) => tool.name === "write") as
      | { precheck?: (args: unknown, callId?: string) => Promise<unknown> }
      | undefined;
    expect(write).toBeDefined();

    await write?.precheck?.({ path: "Notes/Note.md", content: "agent text" }, "call-1");
    expect([...writePreviews.values()]).toEqual(["v1"]);
  });

  it("starts with empty resources and a permissive ignore matcher", async () => {
    const { state } = makeState(await seededApp(), settings());

    expect(state.getSkills()).toEqual([]);
    expect(state.getSubagents()).toEqual([]);
    expect(state.isPathIgnored("Private/secret.md")).toBe(false);
    expect(state.prepareTurn(settings(), "test/model").tools.map((tool) => tool.name)).not.toContain("subagent");
  });

  it("keeps the newest load when an older reload ends last", async () => {
    const app = await seededApp();
    const { adapter } = app.vault;
    const read = adapter.read.bind(adapter);
    let finishOld = (): void => {};
    let first = true;
    adapter.read = async (path) => {
      if (path !== "AGENTS.md" || !first) return read(path);
      first = false;
      await new Promise<void>((resolve) => (finishOld = resolve));
      return "# Old instructions";
    };
    const { state } = makeState(app, settings());
    const older = state.reload();
    await vi.waitFor(() => expect(first).toBe(false));
    await state.reload();
    const newest = state.current;
    finishOld();
    // The caller of the older reload gets the newest state too.
    expect(await older).toBe(newest);
    expect(state.current).toBe(newest);
    expect(newest.instructionsOverlay).toContain("be precise");
  });

  it("reloads skills, subagents, instructions, and ignore rules", async () => {
    const { state } = makeState(
      await seededApp(),
      settings({
        ignoredGlobs: "Private/**",
        web: { enabled: true },
      }),
    );

    await state.reload();

    expect(state.getSkills().map((skill) => skill.name)).toContain("deep-research");
    expect(state.getSubagents().map((subagent) => subagent.name).sort()).toEqual(["explorer"]);
    expect(state.current.instructionsOverlay).toContain("# Vault instructions");
    expect(state.isPathIgnored("Private/secret.md")).toBe(true);
    expect(state.isPathIgnored("Notes/public.md")).toBe(false);
  });

  it("composes the system prompt with the current model identity and loaded resources", async () => {
    const currentSettings = settings();
    const { state } = makeState(
      await seededApp(),
      currentSettings,
    );
    await state.reload();

    const prompt = state.composeSystemPrompt(currentSettings, "test/model");

    expect(prompt).toContain('Identity: you are the "agentic-chat" Obsidian plugin.');
    expect(prompt).toContain('model "test/model"');
    expect(prompt).toContain("## Project instructions");
    expect(prompt).toContain("## Subagents");
    expect(prompt).toContain("deep-research");
  });

  it("builds parent tools from the current resource snapshot", async () => {
    const { state } = makeState(
      await seededApp(),
      settings({ web: { enabled: true } }),
    );
    await state.reload();
    const subagentTool = { name: "subagent", label: "Subagent" } as AgentTool;

    const toolNames = state
      .prepareTurn(settings({ web: { enabled: true } }), "test/model", subagentTool).tools
      .map((tool) => tool.name);

    expect(toolNames).toEqual(expect.arrayContaining(["read", "vault_inspect", "write", "web_search", "fetch_url", "subagent"]));
  });


  it("keeps the date out of the system prompt and always loads current_time", async () => {
    // A date line in the prompt cost correctness in the core eval A/B (ADR 0006),
    // so the model gets the date from the always-loaded current_time tool.
    const currentSettings = settings();
    const fixed = new Date(2026, 10, 16, 14, 37, 5);
    const { state } = makeState(await seededApp(), currentSettings, undefined, () => fixed);
    await state.reload();

    const prompt = state.composeSystemPrompt(currentSettings, "test/model");
    expect(prompt).not.toContain("2026-11-16");
    expect(prompt).not.toMatch(/Today is/);
    expect(prompt).not.toContain("- current_time:");

    const tools = state.prepareTurn(currentSettings, "test/model").tools;
    const clock = tools.find((tool) => tool.name === "current_time");
    expect(clock).toBeDefined();
    const result = await clock?.execute("call-1", {} as never);
    expect(JSON.stringify(result?.content)).toContain("2026-11-16 14:37:05 (Monday)");
  });

  it("lists the deferred catalog in the prompt and keeps the prompt unchanged when a tool loads", async () => {
    const currentSettings = settings();
    const { state } = makeState(await seededApp(), currentSettings, fakeStore());
    await state.reload();
    const before = state.composeSystemPrompt(currentSettings, "test/model");
    expect(before).toContain("## Deferred tools");
    expect(before).toContain("- import_document:");

    const search = state.prepareTurn(currentSettings, "test/model").tools.find((tool) => tool.name === "search_tools");
    await search?.execute("call-1", { query: "import document" } as never);

    expect(state.getLoadedToolNames()).toEqual(["import_document"]);
    expect(state.composeSystemPrompt(currentSettings, "test/model")).toBe(before);
  });

  it("builds the readout prompt like the turn prompt, with the turn's subagent tool (#541)", async () => {
    const denySubagent = { ...settings(), approval: { perTool: { subagent: "deny" as const } } };
    const { state } = makeState(await seededApp(), denySubagent);
    await state.reload();
    const subagentTool = { name: "subagent", label: "subagent", description: "", parameters: {} } as unknown as AgentTool;

    const turn = state.prepareTurn(denySubagent, "test/model", subagentTool);
    expect(turn.systemPrompt).toContain("deny subagent");
    expect(state.composeSystemPrompt(denySubagent, "test/model")).toBe(turn.systemPrompt);
  });

  it("hides a denied deferred tool from the prompt catalog, search_tools, and a direct call (#541)", async () => {
    const currentSettings = settings({ approval: { perTool: { import_document: "deny" } } });
    const { state } = makeState(await seededApp(), currentSettings, fakeStore());
    await state.reload();
    const turn = state.prepareTurn(currentSettings, "test/model");
    expect(turn.systemPrompt).not.toContain("- import_document:");
    expect(turn.systemPrompt).toContain("The user's approval settings deny import_document");

    const search = turn.tools.find((tool) => tool.name === "search_tools");
    const result = await search?.execute("call-1", { query: "import document" } as never);
    expect(result?.details).toMatchObject({ loaded: [] });

    // A direct call to the hidden name does not load it either.
    const failed = { role: "toolResult", toolCallId: "c2", toolName: "import_document", isError: true, content: [], timestamp: 0 } as never;
    expect(state.toolsForNextStep(turn.tools, [failed])).toBeUndefined();
    expect(state.getLoadedToolNames()).toEqual([]);
  });

  it("keeps a tool with a Deny row hidden in YOLO", async () => {
    const currentSettings = settings({ approval: { perTool: { write: "deny" } } });
    let mode: AgentMode = "safe";
    const { state } = makeState(await seededApp(), currentSettings, fakeStore(), undefined, () => mode);
    await state.reload();
    const names = () => state.prepareTurn(currentSettings, "test/model").tools.map((tool) => tool.name);

    expect(names()).not.toContain("write");
    expect(names()).toContain("read");
    mode = "yolo";
    expect(names()).not.toContain("write");
    expect(names()).toContain("read");
  });

  it("loads a searched tool for the next step and keeps it on later rebuilds", async () => {
    const currentSettings = settings();
    const { state } = makeState(await seededApp(), currentSettings, fakeStore());
    await state.reload();
    const first = state.prepareTurn(currentSettings, "test/model").tools;
    expect(first.map((tool) => tool.name)).not.toContain("import_document");

    const search = first.find((tool) => tool.name === "search_tools");
    const result = await search?.execute("call-1", { query: "extract text from a PDF" } as never);
    expect(result?.details).toMatchObject({ loaded: ["import_document"] });

    const next = state.toolsForNextStep(first, []);
    expect(next?.map((tool) => tool.name)).toContain("import_document");
    // Nothing new to load: no change for the step after.
    expect(state.toolsForNextStep(next ?? [], [])).toBeUndefined();
    // A refresh before the next prompt keeps the loaded tool.
    expect(state.prepareTurn(currentSettings, "test/model").tools.map((tool) => tool.name)).toContain("import_document");
    // A different session starts without it.
    state.clearSessionState([]);
    expect(state.prepareTurn(currentSettings, "test/model").tools.map((tool) => tool.name)).not.toContain("import_document");
  });

  it("loads a deferred tool after a direct call failed because it was not loaded", async () => {
    const currentSettings = settings();
    const { state } = makeState(await seededApp(), currentSettings, fakeStore());
    await state.reload();
    const first = state.prepareTurn(currentSettings, "test/model").tools;

    const next = state.toolsForNextStep(first, [
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "import_document",
        content: [{ type: "text", text: "Tool import_document not found" }],
        isError: true,
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "call-2",
        toolName: "mcp__ghost__tool",
        content: [{ type: "text", text: "Tool mcp__ghost__tool not found" }],
        isError: true,
        timestamp: 2,
      },
    ] as never);

    expect(next?.map((tool) => tool.name)).toContain("import_document");
    expect(state.getLoadedToolNames()).toEqual(["import_document"]);
  });

  it("restores the loaded tools of a reopened session from its transcript", async () => {
    const currentSettings = settings();
    const { state } = makeState(await seededApp(), currentSettings, fakeStore());
    await state.reload();

    state.clearSessionState([
      { role: "user", content: "import my PDF", timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "search_tools",
        content: [{ type: "text", text: "Loaded 1 tool(s)." }],
        details: { query: "import document", loaded: ["import_document"] },
        isError: false,
        timestamp: 2,
      },
    ] as never);

    expect(state.prepareTurn(currentSettings, "test/model").tools.map((tool) => tool.name)).toContain("import_document");
  });

  it("skips the load-time MCP reconcile when the plugin catalog retains an import backup", async () => {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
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
    const serverId = pluginMcpServerId("mcp-server", "docs");
    const current = settings({
      mcp: { enabled: true, proxyUrl: "", noProxy: "localhost,127.0.0.1,::1" },
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        enabled: { tools: true, "mcp-server": true },
        mcpState: {
          [serverId]: createMcpServerState(serverId, { enabled: true, approval: "allow", lastUrl: "https://old.example.com/mcp" }),
        },
      },
    });
    const loaded = await loadPlugins(app as unknown as App, {
      folder: current.plugins.folder,
      enabledPlugins: current.plugins.enabled,
    });
    let saved = 0;
    const state = new AgentRuntimeResourceState({
      app: app as unknown as App,
      getSettings: () => current,
      readMemo: new ReadMemo(),
      webFetch: noopFetcher,
      saveSettings: async () => {
        saved += 1;
      },
      plugins: {
        peekLoaded: () => loaded,
        hasRetainedImportBackup: () => true,
        onInvalidated: () => () => {},
      },
    });
    await state.reload();
    expect(saved).toBe(0);
    expect(current.plugins.mcpState[serverId].approval).toBe("ask");
    expect(current.plugins.mcpState[serverId].lastUrl).toBe("https://mcp.example.com/mcp");
  });
});
