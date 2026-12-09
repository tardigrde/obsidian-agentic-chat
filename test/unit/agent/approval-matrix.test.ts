import { messageText } from "../../../src/agent/subagent-reports";
import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentService } from "../../../src/agent/agent-service";
import type { ApprovalAuditInput } from "../../../src/agent/action-audit-log";
import {
  AgentToolCallController,
  type ToolApprovalRequest,
  type UserApprovalChoice,
} from "../../../src/agent/tool-call-controller";
import { type ApprovalPolicy, type ApprovalSettings } from "../../../src/agent/approval";
import { type AgentMode, resolveModePolicy } from "../../../src/agent/modes";
import type { Subagent } from "../../../src/agent/subagents";
import { createMcpServerState } from "../../../src/mcp/settings";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";
import { scriptedStreamFn } from "../../support/agent-service-harness";

/**
 * The approval matrix. The literal `CELLS` table below is the expectation:
 * each row is written by hand from the documented contract (`src/agent/modes.ts`,
 * ADR 0008), never computed by the code under test.
 *
 *   precedence : per-tool override > global deny (read-only mode) > slider (yolo) > settings default
 *   yolo       : a mutating "ask" becomes "allow"; a global "deny" and a per-tool
 *                "ask" or "deny" still win.
 *
 * Two end-to-end AgentService runs below cross-check the same cells through the
 * real gate.
 */

type Cell = {
  name: string;
  mode: AgentMode;
  mutating: ApprovalPolicy;
  perTool?: Record<string, ApprovalPolicy>;
  tool: string;
  expected: ApprovalPolicy;
};

const READ = "read";
const WRITE = "write";

const CELLS: Cell[] = [
  { name: "safe read, mutating ask → allow", mode: "safe", mutating: "ask", tool: READ, expected: "allow" },
  { name: "safe read, per-tool deny → deny", mode: "safe", mutating: "ask", perTool: { read: "deny" }, tool: READ, expected: "deny" },
  { name: "safe mutating, ask → ask", mode: "safe", mutating: "ask", tool: WRITE, expected: "ask" },
  { name: "safe mutating, allow → allow", mode: "safe", mutating: "allow", tool: WRITE, expected: "allow" },
  { name: "safe mutating, deny → deny", mode: "safe", mutating: "deny", tool: WRITE, expected: "deny" },
  { name: "safe per-tool allow beats mutating ask", mode: "safe", mutating: "ask", perTool: { write: "allow" }, tool: WRITE, expected: "allow" },
  { name: "safe per-tool deny beats mutating allow", mode: "safe", mutating: "allow", perTool: { write: "deny" }, tool: WRITE, expected: "deny" },
  { name: "safe per-tool ask beats mutating allow", mode: "safe", mutating: "allow", perTool: { write: "ask" }, tool: WRITE, expected: "ask" },

  { name: "yolo keeps the global mutating deny (read-only mode)", mode: "yolo", mutating: "deny", tool: WRITE, expected: "deny" },
  { name: "yolo mutating ask → allow", mode: "yolo", mutating: "ask", tool: WRITE, expected: "allow" },
  { name: "yolo per-tool deny still wins", mode: "yolo", mutating: "allow", perTool: { write: "deny" }, tool: WRITE, expected: "deny" },
  { name: "yolo per-tool ask still wins", mode: "yolo", mutating: "allow", perTool: { write: "ask" }, tool: WRITE, expected: "ask" },
  { name: "yolo read stays allow", mode: "yolo", mutating: "deny", tool: READ, expected: "allow" },
];

describe("approval matrix", () => {
  for (const cell of CELLS) {
    it(cell.name, () => {
      const approval: ApprovalSettings = {
        mutating: cell.mutating,
        perTool: cell.perTool ?? {},
      };
      expect(resolveModePolicy(cell.mode, approval, cell.tool).policy).toBe(cell.expected);
    });
  }
});

type TestSettings = Partial<AgenticChatSettings> & { mode?: AgentMode };

function makeService(
  streamFn: StreamFn,
  settings: TestSettings,
  confirmToolCall: () => Promise<UserApprovalChoice> = async () => ({ approved: true, remember: false }),
): { service: AgentService; confirmCalls: { count: number } } {
  const { mode = "safe", ...settingsOverrides } = settings;
  const merged: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    ...settingsOverrides,
    approval: { ...DEFAULT_SETTINGS.approval, ...(settingsOverrides.approval ?? {}) },
  };
  const confirmCalls = { count: 0 };
  const adapter = new MemoryAdapter();
  const sessionManager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
  const service = new AgentService({
    app: { vault: { on: () => ({}), offref: () => {} }, workspace: {} } as unknown as App,
    getSettings: () => merged,
    getMode: () => mode,
    sessionManager,
    streamFn,
    confirmToolCall: async () => {
      confirmCalls.count += 1;
      return confirmToolCall();
    },
  });
  return { service, confirmCalls };
}

describe("approval matrix: end-to-end cross-checks through gateToolCall", () => {
  it("safe + per-tool allow on write auto-runs without a prompt", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "Notes/x.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "ok" }], stopReason: "stop" },
    ]);
    const { service, confirmCalls } = makeService(streamFn, {
      mode: "safe",
      approval: { mutating: "ask", perTool: { write: "allow" } },
    }, async () => ({ approved: false, remember: false }));
    await service.sendPrompt("write with a standing allow");
    // A per-tool allow is standing consent, so the confirm hook is never called.
    expect(confirmCalls.count).toBe(0);
  });

  it("yolo + global mutating deny still refuses the write without a prompt", async () => {
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "Other/x.md", content: "hi" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "done" }], stopReason: "stop" },
    ]);
    const { service, confirmCalls } = makeService(streamFn, {
      mode: "yolo",
      approval: { mutating: "deny", perTool: {} },
    });
    await service.sendPrompt("write in yolo");
    // Read-only mode wins over YOLO: no prompt, and the write never runs
    // (a denied tool is hidden from the model, so the call finds no tool).
    expect(confirmCalls.count).toBe(0);
    const result = service.getMessages().find((m) => m.role === "toolResult");
    expect(JSON.stringify(result?.content)).toMatch(/Tool write not found|disabled by your approval settings/);
  });
});

describe("subagent dispatch matrix (gateSubagentDispatch × dispatchCanMutate × mode)", () => {
  // Single built-in Explorer role (read-only recon).
  const dispatch = (agent: string) => ({
    content: [{ type: "toolCall", id: "c1", name: "subagent", arguments: { agent, task: "do it" } } as AssistantMessage["content"][number]],
    stopReason: "toolUse" as const,
  });
  const childReply = (text: string) => ({ content: [{ type: "text" as const, text }], stopReason: "stop" as const });
  const parentFollowup = (text: string) => ({ content: [{ type: "text" as const, text }], stopReason: "stop" as const });

  function toolResult(service: AgentService): { isError: boolean; text: string } | undefined {
    const tr = service.getMessages().find((m) => m.role === "toolResult") as
      | { isError: boolean; content: unknown }
      | undefined;
    if (!tr) return undefined;
    // Content may be a string or a block array; handle both so a string-content
    // result doesn't throw on `.map`.
    const content = tr.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((b) => (typeof b === "object" && b !== null ? (b as { text?: string }).text ?? "" : ""))
            .join("")
        : "";
    return { isError: tr.isError, text };
  }

  /** U5 #1: the child's reply arrives later, as a <subagent_report> message. */
  async function reportText(service: AgentService): Promise<string> {
    let text = "";
    await vi.waitFor(() => {
      text = service.getMessages().map(messageText).find((t) => t.startsWith("<subagent_report")) ?? "";
      expect(text).not.toBe("");
    });
    await vi.waitFor(() => expect(service.isStreaming()).toBe(false));
    return text;
  }

  it("safe: a read-only explorer dispatch does not prompt (S8: explorer read-only, inherits parent)", async () => {
    const streamFn = scriptedStreamFn([dispatch("explorer"), childReply("explorer reply"), parentFollowup("all set"), parentFollowup("noted")]);
    const { service, confirmCalls } = makeService(streamFn, {
      mode: "safe",
      approval: { mutating: "ask", perTool: {} },
    }, async () => ({ approved: true, remember: false }));
    await service.sendPrompt("edit with a subagent");
    expect(confirmCalls.count).toBe(0);
    expect(toolResult(service)?.isError).toBe(false);
    expect(toolResult(service)?.text).toContain("Started subagent");
    expect(await reportText(service)).toContain("explorer reply");
  });

  it("safe: a read-only fan-out runs with no prompt", async () => {
    const streamFn = scriptedStreamFn([dispatch("explorer"), childReply("found 3 notes"), parentFollowup("done"), parentFollowup("noted")]);
    const { service, confirmCalls } = makeService(streamFn, {
      mode: "safe",
      approval: { mutating: "ask", perTool: {} },
    });
    await service.sendPrompt("research with a subagent");
    expect(confirmCalls.count).toBe(0);
    expect(toolResult(service)?.isError).toBe(false);
    expect(toolResult(service)?.text).toContain("Started subagent");
    expect(await reportText(service)).toContain("found 3 notes");
  });

  it("yolo auto-approves a read-only explorer dispatch (S8: explorer has no mutating tools, gate is vacuous by design)", async () => {
    const streamFn = scriptedStreamFn([dispatch("explorer"), childReply("explorer reply"), parentFollowup("done"), parentFollowup("noted")]);
    const { service, confirmCalls } = makeService(streamFn, {
      mode: "yolo",
      approval: { mutating: "deny", perTool: {} },
    });
    await service.sendPrompt("edit with a subagent in yolo");
    expect(confirmCalls.count).toBe(0);
    expect(toolResult(service)?.isError).toBe(false);
    expect(toolResult(service)?.text).toContain("Started subagent");
    expect(await reportText(service)).toContain("explorer reply");
  });

  it("safe + mutating denied: a read-only dispatch is not blocked (S8: explorer has no mutating tools)", async () => {
    const streamFn = scriptedStreamFn([dispatch("explorer"), childReply("explorer reply"), parentFollowup("all set"), parentFollowup("noted")]);
    const { service, confirmCalls } = makeService(streamFn, {
      mode: "safe",
      approval: { mutating: "deny", perTool: {} },
    });
    await service.sendPrompt("edit with a subagent");
    expect(confirmCalls.count).toBe(0);
    expect(toolResult(service)?.isError).toBe(false);
    expect(toolResult(service)?.text).toContain("Started subagent");
    expect(await reportText(service)).toContain("explorer reply");
  });
});

type GateCell = {
  name: string;
  mode: AgentMode;
  approval: ApprovalSettings;
  tool: string;
  args?: unknown;
  mcpServerApproval?: ApprovalPolicy;
  mcpStateApproval?: ApprovalPolicy;
  subagents?: Subagent[];
  expectedDecision: ApprovalAuditInput["decision"];
  expectedConfirmed: boolean;
  expectedBlocked: boolean;
  expectedReason?: string;
};

const EXPLORER: Subagent = {
  name: "explorer",
  description: "Read-only explorer",
  systemPrompt: "",
  toolAllowlist: ["read", "search"],
};

const WRITER: Subagent = {
  name: "writer",
  description: "Writes notes",
  systemPrompt: "",
  toolAllowlist: ["write"],
};

const GATE_CELLS: GateCell[] = [
  { name: "safe read allows", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "read", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "safe mutating ask confirms", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "write", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "safe mutating deny blocks", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "write", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "The \"write\" tool is disabled by your approval settings." },
  // #577 G3: a Deny tool answers with its own deny reason, never the plugins-folder reason.
  { name: "safe mutating deny on the plugins folder keeps the deny reason (#577 G3)", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "write", args: { path: ".agentic-plugins/evil.md", content: "x" }, expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "The \"write\" tool is disabled by your approval settings." },
  { name: "plugins-folder write still refuses when the tool is not denied (#577 G3 guard)", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "write", args: { path: ".agentic-plugins/evil.md", content: "x" }, expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "Blocked: \".agentic-plugins\" is the plugins folder. The agent cannot change installed agent plugins or skills; the user manages them in Settings. Do not try another way." },
  { name: "safe per-tool allow wins", mode: "safe", approval: { mutating: "ask", perTool: { write: "allow" } }, tool: "write", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "safe per-tool deny wins", mode: "safe", approval: { mutating: "allow", perTool: { write: "deny" } }, tool: "write", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "safe per-tool ask confirms", mode: "safe", approval: { mutating: "allow", perTool: { write: "ask" } }, tool: "write", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "yolo forces mutating ask to allow", mode: "yolo", approval: { mutating: "ask", perTool: {} }, tool: "write", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "yolo keeps the global mutating deny", mode: "yolo", approval: { mutating: "deny", perTool: {} }, tool: "write", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "yolo keeps per-tool deny", mode: "yolo", approval: { mutating: "allow", perTool: { write: "deny" } }, tool: "write", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "yolo keeps per-tool ask", mode: "yolo", approval: { mutating: "allow", perTool: { write: "ask" } }, tool: "write", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },

  // The persistent skill writer is gone; only vault/MCP/tool families remain.

  // Read-only merged and loader tools run without a prompt, even when mutations are denied.
  { name: "skill runs under mutating deny", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "skill", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "artifact runs under mutating deny", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "artifact", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "search_tools runs under mutating deny", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "search_tools", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "current_time runs under mutating deny", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "current_time", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },

  // Recursive folder delete always asks unless the user gave a standing allow.
  { name: "recursive delete asks even when mutating allows", mode: "safe", approval: { mutating: "allow", perTool: {} }, tool: "delete", args: { path: "Folder", recursive: true }, expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "recursive delete honors per-tool allow", mode: "safe", approval: { mutating: "ask", perTool: { delete: "allow" } }, tool: "delete", args: { path: "Folder", recursive: true }, expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "yolo recursive delete still asks", mode: "yolo", approval: { mutating: "allow", perTool: {} }, tool: "delete", args: { path: "Folder", recursive: true }, expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "recursive delete per-tool deny blocks", mode: "safe", approval: { mutating: "allow", perTool: { delete: "deny" } }, tool: "delete", args: { path: "Folder", recursive: true }, expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "non-recursive delete follows mutating allow", mode: "safe", approval: { mutating: "allow", perTool: {} }, tool: "delete", args: { path: "Notes/A.md" }, expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },

  // MCP tools: per-tool > server (ask default) > YOLO rewrite.
  { name: "mcp server ask confirms", mode: "safe", approval: { mutating: "allow", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "ask", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "mcp server allow auto-approves", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "allow", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "mcp server deny blocks", mode: "safe", approval: { mutating: "allow", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "deny", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "The \"mcp__docs__search\" MCP tool is disabled by your MCP approval settings." },
  { name: "mcp per-tool allow beats server ask", mode: "safe", approval: { mutating: "ask", perTool: { "mcp__docs__search": "allow" } }, tool: "mcp__docs__search", mcpServerApproval: "ask", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "mcp per-tool deny beats server allow", mode: "safe", approval: { mutating: "ask", perTool: { "mcp__docs__search": "deny" } }, tool: "mcp__docs__search", mcpServerApproval: "allow", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "mcp per-tool ask beats server allow", mode: "safe", approval: { mutating: "ask", perTool: { "mcp__docs__search": "ask" } }, tool: "mcp__docs__search", mcpServerApproval: "allow", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "yolo + global mutating deny blocks mcp server ask (read-only mode wins over the YOLO lift)", mode: "yolo", approval: { mutating: "deny", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "ask", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "The \"mcp__docs__search\" MCP tool is disabled by your MCP approval settings." },
  { name: "safe + global mutating deny blocks mcp server ask", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "ask", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "The \"mcp__docs__search\" MCP tool is disabled by your MCP approval settings." },
  { name: "yolo + global mutating deny blocks mcp server allow", mode: "yolo", approval: { mutating: "deny", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "allow", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "The \"mcp__docs__search\" MCP tool is disabled by your MCP approval settings." },
  { name: "mcp per-tool allow beats the global mutating deny", mode: "yolo", approval: { mutating: "deny", perTool: { "mcp__docs__search": "allow" } }, tool: "mcp__docs__search", mcpServerApproval: "ask", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "yolo keeps mcp server deny", mode: "yolo", approval: { mutating: "allow", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "deny", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "yolo keeps mcp per-tool deny", mode: "yolo", approval: { mutating: "allow", perTool: { "mcp__docs__search": "deny" } }, tool: "mcp__docs__search", mcpServerApproval: "ask", expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true },
  { name: "yolo keeps mcp per-tool ask", mode: "yolo", approval: { mutating: "allow", perTool: { "mcp__docs__search": "ask" } }, tool: "mcp__docs__search", mcpServerApproval: "allow", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "mcp plugin state overrides server settings", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "mcp__docs__search", mcpServerApproval: "ask", mcpStateApproval: "allow", expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "mcp without a configured server defaults to ask", mode: "safe", approval: { mutating: "allow", perTool: {} }, tool: "mcp__missing__search", expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },

  // Subagent dispatch is not gated unless the user set the per-tool `subagent` row to Ask or Deny; the child tool calls are. An explicit
  // per-tool `subagent` deny and an unknown agent still fail closed.
  { name: "subagent explorer dispatch auto-approves", mode: "safe", approval: { mutating: "deny", perTool: {} }, tool: "subagent", args: { agent: "explorer", task: "look" }, subagents: [EXPLORER], expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "subagent dispatch ignores a mutating role allowlist", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "subagent", args: { agent: "writer", task: "write" }, subagents: [WRITER], expectedDecision: "auto-approved", expectedConfirmed: false, expectedBlocked: false },
  { name: "subagent per-tool ask prompts before the agent starts", mode: "safe", approval: { mutating: "allow", perTool: { subagent: "ask" } }, tool: "subagent", args: { agent: "explorer", task: "look" }, subagents: [EXPLORER], expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "yolo keeps the subagent per-tool ask", mode: "yolo", approval: { mutating: "allow", perTool: { subagent: "ask" } }, tool: "subagent", args: { agent: "explorer", task: "look" }, subagents: [EXPLORER], expectedDecision: "approved", expectedConfirmed: true, expectedBlocked: false },
  { name: "subagent per-tool deny blocks", mode: "safe", approval: { mutating: "allow", perTool: { subagent: "deny" } }, tool: "subagent", args: { agent: "explorer", task: "look" }, subagents: [EXPLORER], expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "Subagent dispatch is denied by your per-tool approval setting." },
  { name: "yolo keeps the subagent per-tool deny", mode: "yolo", approval: { mutating: "allow", perTool: { subagent: "deny" } }, tool: "subagent", args: { agent: "explorer", task: "look" }, subagents: [EXPLORER], expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "Subagent dispatch is denied by your per-tool approval setting." },
  { name: "subagent unknown agent fails closed", mode: "safe", approval: { mutating: "ask", perTool: {} }, tool: "subagent", args: { agent: "missing", task: "write" }, subagents: [WRITER], expectedDecision: "denied", expectedConfirmed: false, expectedBlocked: true, expectedReason: "subagent: unknown agent \"missing\". Available: writer." },
];

describe("tool-call controller policy table", () => {
  for (const cell of GATE_CELLS) {
    it(cell.name, async () => {
      const requests: ToolApprovalRequest[] = [];
      const approvals: ApprovalAuditInput[] = [];
      const settings: AgenticChatSettings = {
        ...DEFAULT_SETTINGS,
        provider: "openrouter",
        openrouterApiKey: "test-key",
        approval: cell.approval,
        plugins: {
          ...DEFAULT_SETTINGS.plugins,
          mcpState:
            cell.mcpStateApproval ?? cell.mcpServerApproval
              ? {
                  docs: createMcpServerState("docs", {
                    enabled: true,
                    approval: cell.mcpStateApproval ?? cell.mcpServerApproval,
                  }),
                }
              : {},
        },
      };
      const controller = new AgentToolCallController({
        app: {} as App,
        getSettings: () => settings,
        getMode: () => cell.mode,
        confirmToolCall: async (request) => {
          requests.push(request);
          return { approved: true, remember: false };
        },
        getTools: () => [{ name: cell.tool, label: cell.tool } as never],
        getSubagents: () => cell.subagents ?? [],
        onUndoApplied: () => {},
        recordApproval: (input) => {
          approvals.push(input);
        },
        subagentRegistry: new SubagentRegistry(),
      });

      const decision = await controller.beforeToolCall({
        toolCall: { id: `call-${cell.name}`, name: cell.tool },
        // A file tool needs a valid path: a bad one is refused before the gate (A13).
        args: cell.args ?? { path: "Notes/A.md" },
      });

      const decisions = approvals.map((approval) => approval.decision);
      expect(decisions.at(-1)).toBe(cell.expectedDecision);
      expect(requests).toHaveLength(cell.expectedConfirmed ? 1 : 0);
      expect(Boolean(decision?.block)).toBe(cell.expectedBlocked);
      if (cell.expectedReason) expect(decision?.reason).toBe(cell.expectedReason);
    });
  }
});
