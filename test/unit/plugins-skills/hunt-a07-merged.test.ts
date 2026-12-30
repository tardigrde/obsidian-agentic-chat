import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { attemptAsync } from "../support/attempt";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { AgentSubagentRuntime } from "../../../src/agent/subagent-runtime";
import { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { createReplayStreamController, replayTextTurn, replayToolCallTurn } from "../../../src/agent/replay-stream";
import type { Subagent } from "../../../src/agent/subagents";
import type { SubagentReport } from "../../../src/tools/subagent-tool";
import type { AgentRuntimeResources } from "../../../src/agent/runtime-resources";
import { loadAgentRuntimeResources, composeAgentSystemPrompt, EMPTY_AGENT_RUNTIME_RESOURCES } from "../../../src/agent/runtime-resources";
import { resolveSkillCommand } from "../../../src/agent/command-dispatcher";
import { materializeLegacySkills } from "../../../src/plugins/materialize";
import { PluginVault } from "../../../src/plugins/plugin-vault";
import { createSkillTool } from "../../../src/tools/skill-tool";
import { substituteArgs } from "../../../src/skills/command-args";
import { sanitizeSkillDoc } from "../../../src/plugins/import/convert";
import { AgentRuntimeResourceState } from "../../../src/agent/runtime-resource-state";
import { ReadMemo } from "../../../src/vault/read-memo";
import { showSkillList } from "../../../src/ui/slash/agents";
import type { SlashContext } from "../../../src/ui/slash/context";
import { messageText, parseSubagentReport, reportChildDetails, subagentReportMessage } from "../../../src/agent/subagent-reports";
import { unwrapToolOutput } from "../../../src/tools/tool-output-wrapper";
import { ChatTurn, type ChatTurnDeps } from "../../../src/ui/chat-turn";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import type { ChatTab } from "../../../src/ui/chat-tabs";
import type { AgentService } from "../../../src/agent/agent-service";
import { FakeApp } from "../../helpers/fake-vault";
import type { PluginVault as PluginVaultType } from "../../../src/plugins/plugin-vault";

const tick = (ms = 25): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function baseSettings(overrides: Partial<AgenticChatSettings> = {}): AgenticChatSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    openrouterApiKey: "test-key",
    ...overrides,
    approval: { ...DEFAULT_SETTINGS.approval, ...(overrides.approval ?? {}) },
  } as AgenticChatSettings;
}

function resourcesWith(subagents: Subagent[]): AgentRuntimeResources {
  return { ...EMPTY_AGENT_RUNTIME_RESOURCES, subagents, ignoreMatcher: () => false };
}

const RESEARCHER: Subagent = {
  name: "researcher",
  description: "research",
  systemPrompt: "research",
  toolAllowlist: ["read", "web_search", "fetch_url"],
};

describe("M2: continued child keeps web tools after Web is turned off", () => {
  it("A07-M2: a continue after web.enabled=false sends no web tools", async () => {
    const current = baseSettings({ web: { ...DEFAULT_SETTINGS.web, enabled: true } });
    const replay = createReplayStreamController([replayTextTurn("first"), replayTextTurn("second")], { missingTurn: "error" });
    const reports: SubagentReport[] = [];
    const waiters = new Map<string, (r: SubagentReport) => void>();
    const runtime: AgentSubagentRuntime = new AgentSubagentRuntime({
      app: { vault: {}, workspace: {} } as unknown as App,
      getSettings: () => current,
      getResources: () => resourcesWith([RESEARCHER]),
      buildStreamFn: () => replay.streamFn,
      recordUsage: () => undefined,
      webFetch: async () => ({ status: 200, text: "", headers: {} }),
      toolCalls: { beforeToolCall: async () => undefined, afterToolCall: async () => undefined },
      background: {
        deliverReport: (report) => {
          reports.push(report);
          waiters.get(report.toolCallId)?.(report);
        },
      },
    });
    const tool = runtime.createTool();
    const settled = (id: string) =>
      new Promise<SubagentReport>((resolve) => {
        const hit = reports.find((r) => r.toolCallId === id);
        if (hit) resolve(hit);
        else waiters.set(id, resolve);
      });
    await tool.execute("c1", { agent: "researcher", task: "first" } as never, undefined);
    await settled("c1");
    expect(replay.calls[0]?.toolNames).toContain("web_search");

    current.web.enabled = false;
    await tool.execute("c2", { action: "continue", id: "sa-1", task: "follow up" } as never, undefined);
    await settled("c2");

    expect(replay.calls[1]?.toolNames).not.toContain("web_search");
    expect(replay.calls[1]?.toolNames).not.toContain("fetch_url");
  });
});

describe("M5: parent approval Stop ends a background child as done", () => {
  it("A07-M5: the child completes its work after a stopped parent approval (SUB-2)", async () => {
    const fake = new FakeApp();
    await fake.vault.create("Notes/A.md", "body A");
    const current = baseSettings();
    let releaseHold!: () => void;
    const holdPromise = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const replay = createReplayStreamController(
      [
        { ...replayToolCallTurn("r1", "read", { path: "Notes/A.md" }), hold: true },
        replayTextTurn("completed findings"),
      ],
      { missingTurn: "error", waitForRelease: () => holdPromise },
    );
    const reports: SubagentReport[] = [];
    const waiters = new Map<string, (r: SubagentReport) => void>();
    const runtime: AgentSubagentRuntime = new AgentSubagentRuntime({
      app: fake as unknown as App,
      getSettings: () => current,
      getResources: () => resourcesWith([{ ...RESEARCHER, toolAllowlist: ["read"] }]),
      buildStreamFn: () => replay.streamFn,
      recordUsage: () => undefined,
      webFetch: async () => ({ status: 200, text: "", headers: {} }),
      toolCalls: {
        beforeToolCall: (context, signal) => controller.beforeToolCall(context, signal),
        afterToolCall: (context) => controller.afterToolCall(context),
      },
      background: {
        deliverReport: (report) => {
          reports.push(report);
          waiters.get(report.toolCallId)?.(report);
        },
      },
    });
    const controller: AgentToolCallController = new AgentToolCallController({
      app: fake as unknown as App,
      getSettings: () => current,
      confirmToolCall: async () => ({ approved: false, remember: false, stopped: true }),
      getTools: () => [],
      onUndoApplied: () => undefined,
      onStopRequested: () => undefined,
      subagentRegistry: runtime.registry,
      isPathIgnored: Object.assign(() => false, { isProtected: () => false }),
    });
    controller.beginTurn();

    const tool = runtime.createTool();
    await tool.execute("call-1", { agent: "researcher", task: "read A" } as never, undefined);
    await tick(30);
    // Parent approval card Stop: latches the turn stop in the shared controller.
    await controller.beforeToolCall({ toolCall: { id: "parent-write", name: "write" }, args: { path: "Notes/B.md" } });
    releaseHold();
    const report = await new Promise<SubagentReport>((resolve) => {
      const hit = reports.find((r) => r.toolCallId === "call-1");
      if (hit) resolve(hit);
      else waiters.set("call-1", resolve);
    });
    // SUB-2: stopping the parent turn does not stop a subagent.
    expect(report.details.children[0]?.summary).toContain("completed findings");
  }, 10000);
});

describe("M8: interrupted legacy-skills migration is abandoned", () => {
  it("A07-M8: retries when the folder/files exist but plugin.json was never written", async () => {
    const fake = new FakeApp();
    const app = fake as unknown as App;
    await fake.vault.create("skills/my-skill/SKILL.md", "---\nname: My Skill\ndescription: Legacy skill\n---\n# Body\n");
    // Interrupted first attempt: folder and one skill file, no plugin.json.
    await fake.vault.create(
      ".agentic-plugins/legacy-skills/skills/my-skill/SKILL.md",
      '---\nname: "my-skill"\ndescription: "Legacy skill"\n---\n\n# Body\n',
    );
    const vault: PluginVaultType = new PluginVault(app, () => DEFAULT_SETTINGS.plugins.folder);
    const created = await materializeLegacySkills(vault, ["skills"]);
    expect(created).toBe(true);
    expect(fake.vault.contentOf(".agentic-plugins/legacy-skills/plugin.json")).toBeTruthy();
  });
});

describe("M11: skill resource read misses the other Unicode normalization", () => {
  it("A07-M11: reads an NFC-stored café.md when asked with the NFD spelling", async () => {
    const fake = new FakeApp();
    const skillPath = ".agentic-plugins/notes/skills/notes";
    const nfc = "references/café.md";
    await fake.vault.createFolder(`${skillPath}/references`);
    await fake.vault.create(`${skillPath}/${nfc}`, "accented body");
    const skill = { name: "notes", description: "d", content: "# Notes", filePath: `${skillPath}/SKILL.md` };
    const tool = createSkillTool(fake as unknown as App, [skill]);
    const outcome = await attemptAsync(() => tool.execute("c1", { name: "notes", path: "references/café.md" } as never, undefined));
    expect(outcome.error).toBeUndefined();
    const text = outcome.value?.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toContain("accented body");
  });
});

describe("M14: ignored-path skill is still listed and runs", () => {
  it("A07-M14: a skill under an ignored path is not loaded, listed, or invocable", async () => {
    const fake = new FakeApp();
    await fake.vault.createFolder(".agentic-plugins");
    await fake.vault.createFolder(".agentic-plugins/tools");
    await fake.vault.createFolder(".agentic-plugins/tools/skills");
    await fake.vault.createFolder(".agentic-plugins/tools/skills/secret-skill");
    await fake.vault.create(
      ".agentic-plugins/tools/plugin.json",
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "tools", version: "1.0.0", description: "Demo" }),
    );
    await fake.vault.create(
      ".agentic-plugins/tools/skills/secret-skill/SKILL.md",
      "---\nname: secret-skill\ndescription: SECRET-DESC\n---\nSECRET-BODY",
    );
    const settings = baseSettings({
      ignoredGlobs: ".agentic-plugins/tools/**",
      plugins: { ...DEFAULT_SETTINGS.plugins, enabled: { tools: true } },
    } as Partial<AgenticChatSettings>);
    const resources = await loadAgentRuntimeResources(fake as unknown as App, settings);
    expect(resources.skills.map((s) => s.name)).not.toContain("secret-skill");
    expect(composeAgentSystemPrompt(settings, resources, "")).not.toContain("SECRET-DESC");
    expect(resolveSkillCommand(resources, "secret-skill").type).toBe("error");
  });
});

describe("M23: substituteArgs re-expands placeholders inside an argument", () => {
  it("A07-M23: inserts arguments verbatim in one pass", () => {
    expect(substituteArgs("Summarize $1. Tags: $ARGUMENTS", ["$@", "SECOND"])).toBe("Summarize $@. Tags: $@ SECOND");
    expect(substituteArgs("Cost: $ARGUMENTS", ["$$5"])).toBe("Cost: $$5");
    expect(substituteArgs("Wrap $1", ["${@:2}"])).toBe("Wrap ${@:2}");
  });
});

describe("M26: context breakdown counts denied skills", () => {
  it("A07-M26: contextParts reports no skills when the skill tool is denied", async () => {
    const denied = baseSettings({ approval: { ...DEFAULT_SETTINGS.approval, perTool: { skill: "deny" } } });
    const fake = new FakeApp();
    const state = new AgentRuntimeResourceState({
      app: fake as unknown as App,
      getSettings: () => denied,
      readMemo: new ReadMemo(),
      webFetch: async () => ({ status: 200, text: "", headers: {} }),
    });
    await state.reload();
    expect(state.getSkills().length).toBeGreaterThan(0);
    const parts = state.contextParts(denied, []);
    expect(parts.skills ?? "").toBe("");
  });
});

describe("M29: replayed stopped row loses its stop reason", () => {
  it("A07-M29: the replayed summary is the live stop reason, not the model-facing sentence", () => {
    const report: SubagentReport = {
      childId: "sa-1",
      agent: "explorer",
      task: "map",
      toolCallId: "call-1",
      details: {
        kind: "subagent",
        children: [{ agent: "explorer", task: "map", status: "aborted", childId: "sa-1", summary: "Stopped by the spend cap" }],
      },
      text: 'Subagent "explorer" was stopped before it finished. Do not start the same task again unless the user asks.',
    };
    const parsed = parseSubagentReport(messageText(subagentReportMessage(report)));
    expect(parsed).not.toBeNull();
    const replayed = reportChildDetails(parsed!, unwrapToolOutput(parsed!.body));
    expect(replayed.children[0]?.summary).toContain("spend cap");
  });
});

describe("M32: empty /skill picker points at a settings control that does not exist", () => {
  it("A07-M32: names a real control (builtins toggle or New skill) instead of a skills folder", () => {
    const seen: string[] = [];
    const ctx = {
      service: { getSkills: () => [] },
      clearEmptyState: () => undefined,
      renderInfoMessage: (_title: string, entries: Array<[string, string]>) => {
        for (const [, value] of entries) seen.push(value);
      },
    } as unknown as SlashContext;
    showSkillList(ctx);
    const text = seen.join("\n");
    expect(text).not.toMatch(/skills folder/i);
    expect(text).toMatch(/builtins|New skill/i);
  });
});

describe("M17: queued message bounces off a report-started turn", () => {
  it("A07-M17: flush waits while a turn is starting (in flight but not yet streaming)", async () => {
    // A report-started turn is in flight (pre-stream setup) but not streaming:
    // submit() already guards this window with isTurnInFlight (chat-turn.ts:99-103).
    const fakeService = {
      isStreaming: () => false,
      isTurnInFlight: () => true,
      getSessionSwapState: () => "idle",
    };
    const state = freshChatTabState();
    state.queued = [{ text: "queued follow-up", attachments: [] }];
    const input = { value: "" };
    const sendPrompt = vi.fn(async () => {});
    const tab = { service: fakeService, state } as unknown as ChatTab;
    const deps = {
      app: {} as App,
      service: () => fakeService as unknown as AgentService,
      activeTab: () => tab,
      state: () => state,
      isLiveTab: () => true,
      isRestoring: () => false,
      inputEl: () => input as unknown as HTMLTextAreaElement,
      statusEl: () => ({ setText: vi.fn() }) as unknown as HTMLElement,
      transcript: () => ({}),
      chrome: () => ({ setRunning: vi.fn(), notifyTurnComplete: vi.fn() }),
      composer: () => ({
        queueComposerPrompt: vi.fn(),
        pushHistory: vi.fn(),
        clearQueuedPrompt: vi.fn(),
        endEditing: vi.fn(),
        setComposerValueQuiet: vi.fn(),
        editIndex: null,
      }),
      clearEmptyState: vi.fn(),
      effectiveActiveNote: () => null,
      handleSlashCommand: async () => false,
      sendPrompt,
      renderErrorMessage: vi.fn(),
      renderOutgoingUserMessage: vi.fn(),
      renderTranscript: vi.fn(),
      showServiceError: vi.fn(),
      scrollToBottom: vi.fn(),
      renderChips: vi.fn(),
      syncChrome: vi.fn(),
    } as unknown as ChatTurnDeps;
    await new ChatTurn(deps).flushQueuedPromptIfReady();
    // It must stay queued for the next flush (after the report turn), not be
    // delivered into the already-starting guard and bounce back to the composer.
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(state.queued.map((message) => message.text)).toEqual(["queued follow-up"]);
    expect(input.value).toBe("");
  });
});

describe("M35: installing a skill silently drops unknown frontmatter keys", () => {
  it("A07-M35: warns about each dropped unsupported frontmatter key", () => {
    const warnings: string[] = [];
    const out = sanitizeSkillDoc("---\nname: real-name\ndescription: A skill\nauthor: Ada\nmaintainer: Ada\n---\nBody\n", "real-name", warnings);
    expect(out).not.toContain("author");
    expect(out).not.toContain("maintainer");
    expect(warnings.some((w) => w.includes("author"))).toBe(true);
    expect(warnings.some((w) => w.includes("maintainer"))).toBe(true);
  });
});
