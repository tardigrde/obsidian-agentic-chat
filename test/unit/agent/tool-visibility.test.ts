import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import type { ApprovalAuditInput } from "../../../src/agent/action-audit-log";
import type { ApprovalPolicy } from "../../../src/agent/approval";
import { isToolDenied } from "../../../src/agent/approval-policy";
import type { AgentMode } from "../../../src/agent/modes";
import type { Subagent } from "../../../src/agent/subagents";
import { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { createMcpServerState } from "../../../src/mcp/settings";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { createSubagentTool, SubagentRegistry } from "../../../src/tools/subagent-tool";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  buildAgentParentTools,
  composeAgentSystemPrompt,
  EMPTY_AGENT_RUNTIME_RESOURCES,
} from "../../../src/agent/runtime-resources";
import { unavailableToolsNotice } from "../../../src/agent/unavailable-tools";
import { isDeferredToolName } from "../../../src/agent/tool-loading";
import { ReadMemo } from "../../../src/vault/read-memo";
import { noopArtifactStore } from "../../support/fake-adapter";
import { SELF_KNOWLEDGE_SKILL } from "../../../src/skills/builtin-skills";

/**
 * A denied tool is hidden from the model (#541). The tool list and the
 * call-time gate must agree on "denied", or a hidden tool would have run, or a
 * listed tool would always be blocked.
 */

const EXPLORER: Subagent = { name: "explorer", description: "Read-only explorer", systemPrompt: "", toolAllowlist: ["read"] };

interface Setup {
  mode: AgentMode;
  perTool?: ApprovalPolicy;
  server?: ApprovalPolicy;
}

function settingsFor(tool: string, setup: Setup): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    web: { ...DEFAULT_SETTINGS.web, enabled: true },
    approval: { perTool: setup.perTool ? { [tool]: setup.perTool } : {} },
    plugins: {
      ...DEFAULT_SETTINGS.plugins,
      mcpState: setup.server ? { docs: createMcpServerState("docs", { enabled: true, approval: setup.server }) } : {},
    },
  };
}

describe("isToolDenied", () => {
  const cases: Array<[string, string, Setup, boolean]> = [
    ["read is never denied without a row", "read", { mode: "safe" }, false],
    ["write is not denied without a row in Safe (it asks)", "write", { mode: "safe" }, false],
    ["YOLO lifts a mutating Ask", "write", { mode: "yolo" }, false],
    ["a per-tool Deny on write holds in Safe", "write", { mode: "safe", perTool: "deny" }, true],
    ["a per-tool deny wins in YOLO", "write", { mode: "yolo", perTool: "deny" }, true],
    ["a per-tool deny hides a read tool", "read", { mode: "safe", perTool: "deny" }, true],
    ["an MCP server set to Deny hides its tools", "mcp__docs__search", { mode: "safe", server: "deny" }, true],
    ["an MCP server Deny holds in YOLO", "mcp__docs__search", { mode: "yolo", server: "deny" }, true],
    ["an MCP per-tool Allow beats a server Deny", "mcp__docs__search", { mode: "safe", server: "deny", perTool: "allow" }, false],
    ["an MCP per-tool Deny beats a server Allow", "mcp__docs__search", { mode: "safe", server: "allow", perTool: "deny" }, true],
    ["subagent per-tool Deny hides it", "subagent", { mode: "yolo", perTool: "deny" }, true],
    ["subagent is not denied without a row", "subagent", { mode: "safe" }, false],
  ];
  for (const [name, tool, setup, denied] of cases) {
    it(name, () => {
      expect(isToolDenied(tool, setup.mode, settingsFor(tool, setup))).toBe(denied);
    });
  }
});

const MCP_TOOL = { name: "mcp__docs__search", label: "search", description: "Search docs.", parameters: {}, execute: async () => ({ content: [], details: {} }) } as unknown as AgentTool;
const RESOURCES = { ...EMPTY_AGENT_RUNTIME_RESOURCES, subagents: [EXPLORER], mcpTools: [MCP_TOOL] };
const SUBAGENT_TOOL = createSubagentTool({
  getSubagents: () => [EXPLORER],
  createChildAgent: () => {
    throw new Error("n/a");
  },
}) as unknown as AgentTool;

function buildFor(settings: AgenticChatSettings, mode: AgentMode = "safe") {
  return buildAgentParentTools({
    mode,
    app: { vault: {}, workspace: {} } as unknown as App,
    settings,
    resources: RESOURCES,
    readMemo: new ReadMemo(),
    webFetch: async () => ({ status: 200, text: "", headers: {} }),
    artifactStore: noopArtifactStore,
    askUser: async () => "answer",
    subagentTool: SUBAGENT_TOOL,
  });
}

describe("the tool list and the gate agree on deny", () => {
  const tools: Array<{ name: string; args: unknown }> = [
    { name: "search_tools", args: { query: "docs" } },
    { name: "read", args: { path: "Notes/A.md" } },
    { name: "write", args: { path: "Notes/A.md", content: "x" } },
    { name: "set_properties", args: { path: "Notes/A.md", properties: {} } },
    { name: "web_search", args: { query: "x" } },
    { name: "mcp__docs__search", args: {} },
    { name: "subagent", args: { agent: "explorer", task: "look" } },
  ];
  const policies: Array<ApprovalPolicy | undefined> = [undefined, "allow", "ask", "deny"];
  const setups: Setup[] = [];
  for (const mode of ["safe", "yolo"] as const) {
    for (const perTool of policies) {
      for (const server of policies) setups.push({ mode, perTool, server });
    }
  }

  for (const tool of tools) {
    it(`${tool.name}: listed if and only if the gate does not deny it`, async () => {
      for (const setup of setups) {
        const settings = settingsFor(tool.name, setup);
        const approvals: ApprovalAuditInput[] = [];
        const controller = new AgentToolCallController({
          app: {} as App,
          getSettings: () => settings,
          getMode: () => setup.mode,
          confirmToolCall: async () => ({ approved: true, remember: false }),
          getTools: () => [{ name: tool.name, label: tool.name } as never],
          onUndoApplied: () => {},
          recordApproval: (input) => {
            approvals.push(input);
          },
          subagentRegistry: new SubagentRegistry(),
        });
        await controller.beforeToolCall({ toolCall: { id: "call-1", name: tool.name }, args: tool.args });
        const gateDenied = approvals.some((approval) => approval.decision === "denied");
        const built = buildFor(settings, setup.mode);
        const sent = [...built.active, ...built.deferred].some((entry) => entry.name === tool.name);
        // A wiring test, not a policy oracle: the tool list and the gate call the same
        // resolver, so this proves they agree; test/unit/agent/approval-matrix.test.ts holds the expected policy.
        expect({ setup, denied: isToolDenied(tool.name, setup.mode, settings), sent }).toEqual({
          setup,
          denied: gateDenied,
          sent: !gateDenied,
        });
      }
    });
  }
});

describe("the system prompt names only tools the model has", () => {
  const build = (settings: AgenticChatSettings) => buildFor(settings);
  const webOn: AgenticChatSettings = { ...DEFAULT_SETTINGS, web: { ...DEFAULT_SETTINGS.web, enabled: true } };
  const everyTool = build(webOn).all.map((tool) => tool.name);

  /** Tool names the prompt mentions as code: `name`, or a snake_case name. */
  function namedTools(prompt: string): string[] {
    return everyTool.filter((name) => prompt.includes(`\`${name}\``) || (name.includes("_") && new RegExp(`\\b${name}\\b`).test(prompt)));
  }

  // The roles section (it names `subagent`) and the deferred catalog (it names
  // `search_tools`) are in the prompt, so both are covered.
  for (const denied of everyTool.filter((name) => !name.startsWith("mcp__"))) {
    it(`does not name ${denied} once it is denied`, () => {
      const settings: AgenticChatSettings = { ...webOn, approval: { perTool: { [denied]: "deny" } } };
      const tools = build(settings);
      const prompt = composeAgentSystemPrompt(
        settings,
        RESOURCES,
        "",
        tools.all.filter((tool) => isDeferredToolName(tool.name)),
        tools.denied,
      );
      expect(tools.denied).toEqual([denied]);
      // The notice that says which tools are off is the one place a denied name belongs.
      const rest = prompt.replace(unavailableToolsNotice(settings, tools.denied), "");
      expect(namedTools(rest)).not.toContain(denied);
    });
  }
});

describe("the self-knowledge pointer follows the skill tool (#577 G2)", () => {
  const withSelfKnowledge = { ...RESOURCES, skills: [SELF_KNOWLEDGE_SKILL] };
  const compose = (settings: AgenticChatSettings, resources = withSelfKnowledge) =>
    composeAgentSystemPrompt(settings, resources, "", [], buildFor(settings).denied);

  it("points at the self-knowledge skill while the model can load it", () => {
    expect(compose(DEFAULT_SETTINGS)).toContain("`self-knowledge` skill");
  });

  it("does not tell the model to load a skill when the skill tool is denied", () => {
    const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, approval: { perTool: { skill: "deny" } } };
    const prompt = compose(settings);
    expect(prompt).not.toContain("self-knowledge");
    expect(prompt).toContain("You are an AI assistant running inside **agentic-chat**");
    expect(prompt).toContain("Use tools proactively:");
  });

  it("does not point at self-knowledge when the builtins row is off and the skill is not loaded", () => {
    const prompt = compose(DEFAULT_SETTINGS, { ...RESOURCES, skills: [] });
    expect(prompt).not.toContain("self-knowledge");
    expect(prompt).toContain("Use tools proactively:");
  });
});

describe("unavailableToolsNotice", () => {
  it("sends a denied MCP tool to the MCP settings and names its server", () => {
    const notice = unavailableToolsNotice({ ...DEFAULT_SETTINGS, web: { ...DEFAULT_SETTINGS.web, enabled: true } }, [
      "write",
      "mcp__docs__search",
      "mcp__docs__fetch",
    ]);
    expect(notice).toContain("The user's approval settings deny write");
    expect(notice).toContain("deny 2 tool(s) of the server(s) docs");
    expect(notice).toContain("Settings > Advanced > MCP");
  });
});
