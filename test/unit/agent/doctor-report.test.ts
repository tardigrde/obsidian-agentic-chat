import { describe, expect, it } from "vitest";
import type { AgentRuntimeDiagnostics } from "../../../src/agent/diagnostics";
import { buildDoctorReport, doctorDiagnosticsSummary, doctorStatusLine, type DoctorInput } from "../../../src/agent/doctor-report";
import type { LoadedPlugin } from "../../../src/plugins/loader";
import { withBuiltinPackage } from "../../../src/plugins/builtin-package";

/** U4 #17: `/doctor` as one object; problems first; a redacted summary for the session. */

const NOW = Date.parse("2026-11-21T12:00:00Z");

function diagnostics(overrides: Partial<AgentRuntimeDiagnostics> = {}): AgentRuntimeDiagnostics {
  return {
    session: { id: "s1", path: "sessions/s1.jsonl", name: "Plan", messageCount: 12 },
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    contextWindow: 163_840,
    thinkingLevel: "off",
    mode: "safe",
    approval: { perToolOverrides: 0 },
    tools: ["read", "write", "vault_inspect"],
    resources: {
      skillCount: 3,
      subagentCount: 1,
      hasInstructionsOverlay: false,
      lastReloadAt: null,
      mcpServers: [
        {
          serverId: "notion",
          serverName: "Notion",
          url: "https://mcp.notion.example/secret-path?token=abc",
          status: "error",
          error: "401 Unauthorized",
          authType: "oauth",
          approval: "ask",
          checkedAt: "2026-11-21T11:00:00Z",
          toolCount: 0,
          toolNames: [],
        } as never,
      ],
    },
    observability: { enabled: false, backend: "langfuse", endpointConfigured: false, payloadMode: "metadata", sampleRate: 100, exportHealth: { attemptedExports: 0, successfulExports: 0, failedExports: 0, droppedTraces: 0 } as never },
    state: { isStreaming: false, canUndo: false, lastError: null, contextPercent: 41, compactionCount: 1, totalTokens: 52_000 },
    recentEvents: ["agent_start", "tool_execution_start:read#c1"],
    ...overrides,
  };
}

function plugin(name: string, auditStatus: string, skills: string[]): LoadedPlugin {
  return { name, enabled: true, auditStatus, skills: skills.map((skill) => ({ name: skill })) } as unknown as LoadedPlugin;
}

function input(overrides: Partial<DoctorInput> = {}): DoctorInput {
  return {
    diagnostics: diagnostics(),
    plugins: [plugin("builtins", "ok", ["self-knowledge"]), plugin("broken", "failed", [])],
    pluginsFolder: ".agentic-plugins",
    catalog: { fetchedAt: NOW - 2 * 24 * 3_600_000, outdated: true, models: 477, lastError: "OpenRouter models API returned 503", failedAttempts: 2 },
    sessionCostUsd: 0.0123,
    subagentCostUsd: 0.004,
    hasApiKey: true,
    builtinSkillNames: ["self-knowledge", "deep-research", "install-plugin"],
    now: NOW,
    ...overrides,
  };
}

describe("buildDoctorReport", () => {
  it("shows what is known about the model and which source said it", () => {
    const report = buildDoctorReport(input({
      capabilities: {
        reasoning: "yes",
        levels: ["low", "medium", "high"],
        canDisable: true,
        contextWindow: 200_000,
        sources: { reasoning: "LiteLLM /model_group/info", levels: "LiteLLM /model_group/info", contextWindow: "settings" },
      },
    }));
    const section = report.sections.find((entry) => entry.title === "Model capabilities");
    expect(section?.summary).toBe("3 of 6 known");
    expect(section?.rows).toEqual([
      ["Reasoning", "yes · LiteLLM /model_group/info"],
      ["Effort levels", "low, medium, high (can turn off) · LiteLLM /model_group/info"],
      ["Context window", "200,000 · settings"],
      ["Max output", "unknown"],
      ["Images", "unknown"],
      ["Price", "unknown"],
    ]);
  });

  it("an on/off model shows that it can turn off, not an unknown level list", () => {
    const report = buildDoctorReport(input({
      capabilities: { reasoning: "yes", canDisable: true, sources: { reasoning: "LM Studio /api/v1/models", levels: "LM Studio /api/v1/models" } },
    }));
    const section = report.sections.find((entry) => entry.title === "Model capabilities");
    expect(section?.rows).toContainEqual(["Effort levels", "on/off, no levels · LM Studio /api/v1/models"]);
  });

  it("lists problems first, each with a fix: a failed plugin, a failing MCP server, a stale catalog", () => {
    const report = buildDoctorReport(input());
    expect(report.status).toBe("warn");
    expect(doctorStatusLine(report)).toBe("⚠️ 3 problems");
    expect(report.problems.map((problem) => problem.code)).toEqual(["plugin_failed", "mcp_error", "catalog_stale"]);
    expect(report.problems.find((problem) => problem.code === "catalog_stale")?.text).toMatch(/^Model list 2 days old, last fetch failed/);
    expect(report.problems.every((problem) => problem.fix.length > 0)).toBe(true);
  });

  it("says what to do after a spend cap stop: raise that cap, not switch the model", () => {
    const fix = (lastError: string) =>
      buildDoctorReport(input({ diagnostics: diagnostics({ state: { ...diagnostics().state, lastError } }) })).problems.find((problem) => problem.code === "last_error")?.fix;
    expect(fix("Spend cap of $0.05 reached — stopped this turn.")).toBe('Raise "Spend cap per conversation" in the settings, or start a new chat.');
    expect(fix('Spend cap of $5.00 reached across all conversations ($5.01 spent). Raise "Spend cap, all conversations" in settings to continue. Stopped this turn.')).toBe('Raise "Spend cap, all conversations" in the settings.');
    expect(fix("503: Service Unavailable")).toBe("Ask again, or switch the model.");
  });

  it("names a failing MCP server once, with one full stop, and no unknown category", () => {
    const server = { ...diagnostics().resources.mcpServers[0], serverName: "broken", authType: "none", error: "MCP broken request failed: net::ERR_CONNECTION_REFUSED.", errorCategory: "unknown" } as never;
    const report = (overrides: object = {}) => buildDoctorReport(input({ diagnostics: diagnostics({ resources: { ...diagnostics().resources, mcpServers: [Object.assign({}, server, overrides)] } }) }));
    expect(report().problems.find((problem) => problem.code === "mcp_error")?.text).toBe('MCP server "broken" fails: net::ERR_CONNECTION_REFUSED.');
    const row = (built: ReturnType<typeof report>) => built.sections.find((section) => section.title === "MCP")?.rows.find(([name]) => name === "MCP server: broken")?.[1];
    expect(row(report())).toBe("error: net::ERR_CONNECTION_REFUSED");
    expect(row(report({ error: "MCP broken request failed (HTTP 401).", errorCategory: "auth" }))).toBe("error: auth: request failed (HTTP 401)");
  });

  it("says how many tools have their own rule", () => {
    const mode = (perToolOverrides: number) => buildDoctorReport(input({ diagnostics: diagnostics({ approval: { perToolOverrides } }) })).essentials.find(([name]) => name === "Mode")?.[1];
    expect([0, 1, 3].map(mode)).toEqual(["safe", "safe · 1 tool with its own rule", "safe · 3 tools with their own rules"]);
  });

  it("all fine reads ✅ All OK, with the session cost including subagents in the essentials", () => {
    const report = buildDoctorReport(
      input({
        diagnostics: diagnostics({ resources: { ...diagnostics().resources, mcpServers: [] } }),
        plugins: [],
        catalog: { fetchedAt: NOW - 3_600_000, outdated: false, models: 477, lastError: null, failedAttempts: 0 },
      }),
    );
    expect(doctorStatusLine(report)).toBe("✅ All OK");
    expect(report.essentials).toContainEqual(["Cost", "$0.01 (subagents $0.0040)"]);
    // U5 #4: the thinking level moved here from the removed `/status`.
    expect(report.essentials).toContainEqual(["Thinking", "off"]);
  });

  it("names a leftover builtins folder, and does not call the built-in row an override (#498)", () => {
    const leftover = plugin("builtins", "ok", ["self-knowledge"]);
    const report = buildDoctorReport(input({ plugins: withBuiltinPackage([leftover], {}) }));
    expect(report.notes).toEqual([
      `ℹ️ The folder ${leftover.rootPath} is a leftover from an old version and is ignored. If you edited a skill there, move it to my-skills first; then you can delete the folder.`,
    ]);
  });

  it("warns when observability is on without an endpoint", () => {
    const report = buildDoctorReport(
      input({
        diagnostics: diagnostics({
          resources: { ...diagnostics().resources, mcpServers: [] },
          observability: {
            enabled: true,
            backend: "otlp",
            endpointConfigured: false,
            payloadMode: "metadata",
            sampleRate: 100,
            exportHealth: { attemptedExports: 0, successfulExports: 0, failedExports: 0, droppedTraces: 0 } as never,
          },
        }),
        plugins: [],
        catalog: { fetchedAt: NOW - 3_600_000, outdated: false, models: 477, lastError: null, failedAttempts: 0 },
      }),
    );
    expect(report.problems.map((problem) => problem.code)).toEqual(["observability_endpoint"]);
  });

  it("OWN-8: an enabled MCP server with no tools is a problem, not ok", () => {
    const report = buildDoctorReport(
      input({
        diagnostics: diagnostics({
          resources: {
            ...diagnostics().resources,
            mcpServers: [
              {
                serverId: "gh",
                serverName: "gh",
                url: "https://api.githubcopilot.com/mcp/",
                status: "ok",
                authType: "header",
                approval: "ask",
                checkedAt: "2026-11-21T11:00:00Z",
                toolCount: 0,
                toolNames: [],
              } as never,
            ],
          },
        }),
      }),
    );
    expect(report.status).not.toBe("ok");
    expect(report.problems.some((problem) => problem.code === "mcp_no_tools" && /gh/.test(problem.text))).toBe(true);
    expect(report.sections.find((section) => section.title === "MCP")?.summary).toBe("0 ok, 1 failing");
  });

  it("names the tool filter when an MCP server's tools are all hidden", () => {
    const report = buildDoctorReport(
      input({
        diagnostics: diagnostics({
          resources: {
            ...diagnostics().resources,
            mcpServers: [
              {
                serverId: "gh",
                serverName: "gh",
                url: "https://api.githubcopilot.com/mcp/",
                status: "ok",
                authType: "header",
                approval: "ask",
                checkedAt: "2026-11-21T11:00:00Z",
                toolCount: 0,
                remoteToolCount: 2,
                toolNames: [],
              } as never,
            ],
          },
        }),
      }),
    );
    const problem = report.problems.find((entry) => entry.code === "mcp_no_tools");
    expect(problem?.text).toBe('MCP server "gh" is connected but all 2 tools are hidden by your tool filter.');
  });

  it("OWN-9: a leftover builtins folder shows one info line, not two", () => {
    const leftover = plugin("builtins", "ok", ["self-knowledge"]);
    const report = buildDoctorReport(
      input({
        plugins: withBuiltinPackage([leftover], {}),
        deprecations: [
          {
            id: "plugins-legacy-builtins-folder",
            what: "a builtins folder written into the vault by versions 0.35 to 0.x is ignored (the built-in skills now ship in the plugin); skills edited in it do not load",
            replacement: "my-skills for any skill you edited there",
            removeIn: "2.0.0",
          },
        ],
      }),
    );
    expect(report.notes.filter((note) => /builtins|leftover/i.test(note))).toHaveLength(1);
  });

  it("PR746-N4: a disabled failed plugin is not warned about", () => {
    const report = buildDoctorReport(
      input({ plugins: [plugin("broken", "failed", []), { ...plugin("off", "failed", []), enabled: false }] }),
    );
    expect(report.problems.filter((problem) => problem.code === "plugin_failed").map((problem) => problem.text)).toEqual([
      'Agent plugin "broken" did not load.',
    ]);
  });

  it("does not count a disabled failed plugin as loaded", () => {
    const report = buildDoctorReport(
      input({ plugins: [plugin("broken", "failed", []), { ...plugin("off", "failed", []), enabled: false }] }),
    );
    const plugins = report.sections.find((section) => section.title === "Plugins");
    expect(plugins?.summary).toBe("0 loaded, 1 failed · 3 skills");
  });

  it("notes a vault skill that overrides a built-in, and folds names into sections with counts on top", () => {
    const report = buildDoctorReport(input());
    expect(report.notes).toEqual(['ℹ️ The vault skill "self-knowledge" (plugin builtins) overrides the built-in one.']);
    expect(report.sections.map((section) => `${section.title} · ${section.summary}`)).toEqual([
      "Session and cost · 12 messages · $0.01 · 1 compactions",
      "Plugins · 1 loaded, 1 failed · 3 skills",
      "MCP · 0 ok, 1 failing",
      "Tools · 3 active",
      "Debug · 2 recent events",
    ]);
  });

  it("the session summary holds codes and counts only: no names, URLs, or error text", () => {
    const report = buildDoctorReport(input());
    const summary = doctorDiagnosticsSummary(report, input());
    expect(summary).toMatchObject({
      status: "warn",
      problems: ["plugin_failed", "mcp_error", "catalog_stale"],
      counts: { plugins: 2, pluginsFailed: 1, mcp: 1, mcpFailed: 1, tools: 3, skills: 3, messages: 12, compactions: 1 },
      contextPercent: 41,
      catalogAgeHours: 48,
    });
    const text = JSON.stringify(summary);
    for (const leak of ["Notion", "notion.example", "token", "401", "broken", "Plan"]) expect(text).not.toContain(leak);
  });

  it("notes each legacy path in use with the release that removes it", () => {
    const report = buildDoctorReport(
      input({
        deprecations: [
          { what: "the retired ask, plan, and agent modes load as Safe mode", removeIn: "2.0.0" },
          { what: "an old name", replacement: "the new name", removeIn: "2.0.0" },
        ],
      }),
    );
    expect(report.notes.filter((note) => note.includes("Deprecated"))).toEqual([
      "ℹ️ Deprecated, removed in 2.0.0: the retired ask, plan, and agent modes load as Safe mode.",
      "ℹ️ Deprecated, removed in 2.0.0: an old name. Use the new name.",
    ]);
  });
});

describe("a chat whose profile is lost (#806 review)", () => {
  it("is an error with the reason, and not a second key error", () => {
    const report = buildDoctorReport(input({ hasApiKey: false, lostProfile: "This chat's model profile no longer exists." }));
    expect(report.status).toBe("error");
    expect(report.problems.map((problem) => problem.code)).toContain("lost_profile");
    expect(report.problems.map((problem) => problem.code)).not.toContain("no_api_key");
  });
});
