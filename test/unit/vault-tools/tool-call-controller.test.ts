import { describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { buildApprovalAuditEvent, type ApprovalAuditInput, type CheckpointAuditInput } from "../../../src/agent/action-audit-log";
import type { FileCheckpoint } from "../../../src/agent/file-checkpoints";
import {
  AgentToolCallController,
  STOPPED_APPROVAL_REASON,
  type ToolApprovalRequest,
  type UserApprovalChoice,
} from "../../../src/agent/tool-call-controller";
import { createSubagentTool, SubagentRegistry } from "../../../src/tools/subagent-tool";
import { createWriteTool } from "../../../src/tools/vault/write-tools";
import type { Subagent } from "../../../src/agent/subagents";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { createMcpServerState } from "../../../src/mcp/settings";
import type { AgentMode } from "../../../src/agent/modes";
import { vaultBackedApp } from "../../support/agent-service-harness";

type TestSettings = Partial<AgenticChatSettings> & { mode?: AgentMode };

function makeController(
  options: {
    settings?: TestSettings;
    confirmToolCall?: (request: ToolApprovalRequest, signal?: AbortSignal) => Promise<UserApprovalChoice>;
    tools?: AgentTool[];
    subagents?: Subagent[];
    app?: App;
    recordApproval?: (input: ApprovalAuditInput) => Promise<void> | void;
    onRecordFailed?: () => void;
    recordCheckpoint?: (input: CheckpointAuditInput) => Promise<void> | void;
    recordFileCheckpoint?: (checkpoint: FileCheckpoint) => Promise<void> | void;
    getMode?: () => AgentMode;
  } = {},
): { controller: AgentToolCallController; requests: ToolApprovalRequest[]; undoNotifications: { count: number } } {
  const { mode = "safe", ...settingsOverrides } = options.settings ?? {};
  const settings: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    ...settingsOverrides,
    approval: { ...DEFAULT_SETTINGS.approval, ...(settingsOverrides.approval ?? {}) },
  };
  const requests: ToolApprovalRequest[] = [];
  const undoNotifications = { count: 0 };
  const controller = new AgentToolCallController({
    app: options.app ?? vaultBackedApp().app,
    getSettings: () => settings,
    onRecordFailed: options.onRecordFailed,
    getMode: options.getMode ?? (() => mode),
    confirmToolCall: async (request, signal) => {
      requests.push(request);
      return options.confirmToolCall ? options.confirmToolCall(request, signal) : { approved: true, remember: false };
    },
    getTools: () => options.tools ?? [{ name: "write", label: "Write file" } as AgentTool],
    onUndoApplied: () => {
      undoNotifications.count += 1;
    },
    recordApproval: options.recordApproval,
    recordCheckpoint: options.recordCheckpoint,
    recordFileCheckpoint: options.recordFileCheckpoint,
    subagentRegistry: new SubagentRegistry(),
  });
  return { controller, requests, undoNotifications };
}

describe("approval audit: Allow once vs Always allow (U3 #1)", () => {
  it("records remember on the user's approval decision, so a log can tell the two apart", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const choices: UserApprovalChoice[] = [
      { approved: true, remember: false },
      { approved: true, remember: true },
    ];
    const { controller } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => choices.shift() ?? { approved: false, remember: false },
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    await controller.beforeToolCall({ toolCall: { id: "once", name: "write" }, args: { path: "A.md", content: "a" } });
    await controller.beforeToolCall({ toolCall: { id: "always", name: "write" }, args: { path: "B.md", content: "b" } });

    const decided = approvals.filter((approval) => approval.decision === "approved").map((approval) => buildApprovalAuditEvent(approval));
    expect(decided.map((event) => [event.toolCallId, event.remember])).toEqual([
      ["once", false],
      ["always", true],
    ]);
  });
});

describe("a path the file tools refuse (chaos A4, A13)", () => {
  it("fails before any approval card, with the real path error and no approval record", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller, requests } = makeController({
      settings: { approval: { perTool: {} } },
      recordApproval: (input) => {
        approvals.push(input);
      },
    });
    for (const args of [{ path: "../outside.md", content: "x" }, { path: "/tmp/outside.md", content: "x" }]) {
      const decision = await controller.beforeToolCall({ toolCall: { id: args.path, name: "write" }, args });
      expect(decision).toMatchObject({ block: true });
      expect(decision?.reason).toMatch(/^This path is not allowed\. Path must/);
    }
    expect(requests).toHaveLength(0);
    expect(approvals).toHaveLength(0);
  });
});

describe("Allow in this chat (A5)", () => {
  const write = (id: string) => ({ toolCall: { id, name: "write" }, args: { path: `${id}.md`, content: id } });

  function setup(approval: AgenticChatSettings["approval"], getMode?: () => AgentMode) {
    let remember = true;
    const made = makeController({
      settings: { approval },
      getMode,
      confirmToolCall: async () => {
        const choice = { approved: true, remember };
        remember = false;
        return choice;
      },
    });
    return made;
  }

  it("lasts for this chat only and never writes settings", async () => {
    const approval = { perTool: {} };
    const { controller, requests } = setup(approval);

    await controller.beforeToolCall(write("a"));
    expect(await controller.beforeToolCall(write("b"))).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(approval.perTool).toEqual({});

    controller.clearSessionState();
    await controller.beforeToolCall(write("c"));
    expect(requests).toHaveLength(2);
  });

  it("wins over a settings Ask, but a settings Deny still wins over it", async () => {
    const approval = { perTool: { write: "ask" as const } };
    const { controller, requests } = setup(approval);
    await controller.beforeToolCall(write("a"));
    expect(await controller.beforeToolCall(write("b"))).toBeUndefined();
    expect(requests).toHaveLength(1);

    approval.perTool.write = "deny" as never;
    expect(await controller.beforeToolCall(write("c"))).toMatchObject({ block: true });
  });

  it("is cleared by clearChatGrants (the view calls it on a switch to Safe)", async () => {
    const approval = { perTool: { write: "ask" as const } };
    const { controller, requests } = setup(approval, () => "yolo");
    await controller.beforeToolCall(write("a"));
    expect(requests).toHaveLength(1);
    controller.clearChatGrants();
    await controller.beforeToolCall(write("b"));
    expect(requests).toHaveLength(2);
  });

  it("does not cover a recursive delete", async () => {
    const approval = { perTool: {} };
    const { controller, requests } = setup(approval);
    await controller.beforeToolCall({ toolCall: { id: "d1", name: "delete" }, args: { path: "A.md" } });
    await controller.beforeToolCall({ toolCall: { id: "d2", name: "delete" }, args: { path: "Folder", recursive: true } });
    expect(requests).toHaveLength(2);
  });
});

describe("AgentToolCallController", () => {
  it("passes the turn abort signal to the approval prompt", async () => {
    const abort = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const { controller } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async (_request, signal) => {
        receivedSignal = signal;
        return { approved: false, remember: false };
      },
    });

    await controller.beforeToolCall(
      {
        toolCall: { id: "call-1", name: "write" },
        args: { path: "Notes/a.md", content: "hi" },
      },
      abort.signal,
    );

    expect(receivedSignal).toBe(abort.signal);
  });

  it("latches a stopped approval once for the turn", async () => {
    const { controller } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({
        approved: false,
        remember: false,
        reason: STOPPED_APPROVAL_REASON,
        stopped: true,
      }),
    });

    controller.beginTurn();
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-stop", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toMatchObject({ block: true, terminate: true });
    expect(controller.consumeStopRequested()).toBe(true);
    expect(controller.consumeStopRequested()).toBe(false);
  });

  it("blocks sibling calls in the same batch after a stopped approval", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({
        approved: false,
        remember: false,
        reason: STOPPED_APPROVAL_REASON,
        stopped: true,
      }),
    });

    controller.beginTurn();
    const first = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });
    const sibling = await controller.beforeToolCall({
      toolCall: { id: "call-2", name: "write" },
      args: { path: "Notes/b.md", content: "hi" },
    });

    expect(first).toMatchObject({ block: true, terminate: true });
    expect(sibling).toEqual({ block: true, reason: STOPPED_APPROVAL_REASON, terminate: true });
    expect(requests).toHaveLength(1);
  });

  it("does not block the next turn after an unconsumed stop", async () => {
    let call = 0;
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => {
        call += 1;
        return call === 1
          ? { approved: false, remember: false, reason: STOPPED_APPROVAL_REASON, stopped: true }
          : { approved: true, remember: false };
      },
    });

    const stopped = await controller.beforeToolCall({
      toolCall: { id: "call-stop", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });
    expect(stopped).toMatchObject({ block: true, terminate: true });

    // Nothing consumed the stop; a new turn must still start clean.
    controller.beginTurn();
    const next = await controller.beforeToolCall({
      toolCall: { id: "call-next", name: "write" },
      args: { path: "Notes/b.md", content: "hi" },
    });
    expect(next).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(controller.consumeStopRequested()).toBe(false);
  });

  it("does not stop the turn when a deny reuses the stop text as its reason", async () => {
    const { controller } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({
        approved: false,
        remember: false,
        reason: STOPPED_APPROVAL_REASON,
      }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-deny", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: `The user denied this call. Their reason: ${STOPPED_APPROVAL_REASON}` });
    expect(controller.consumeStopRequested()).toBe(false);
  });

  it("prompts ask-policy tool calls with the registered tool label", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: "The user declined this action." });
    expect(requests).toEqual([{ toolName: "write", label: "Write file", args: { path: "Notes/a.md", content: "hi" }, toolCallId: "call-1" }]);
    expect(controller.canUndo()).toBe(false);
  });

  it("echoes the user's deny reason back to the agent", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({ approved: false, remember: false, reason: "Wrong file — edit Notes/b.md instead" }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    // The result says it was a denial; the bare words read as tool output.
    expect(decision).toEqual({ block: true, reason: "The user denied this call. Their reason: Wrong file — edit Notes/b.md instead" });
    expect(requests).toHaveLength(1);
    const denied = approvals.find((approval) => approval.decision === "denied");
    expect(denied?.reason).toBe("Wrong file — edit Notes/b.md instead");
  });

  it("falls back to the generic denial message when the user gives no reason", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({ approved: false, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: "The user declined this action." });
    expect(approvals.find((approval) => approval.decision === "denied")?.reason).toBe(
      "The user declined this action.",
    );
  });

  it("prompts MCP tool calls through the server egress policy", async () => {
    const tool = { name: "mcp__docs__resolve_library_id", label: "Docs MCP: Resolve library" } as AgentTool;
    const { controller, requests } = makeController({
      settings: {
        plugins: {
          ...DEFAULT_SETTINGS.plugins,
          mcpState: {
            docs: createMcpServerState("docs", { enabled: true, approval: "ask" }),
          },
        },
      },
      tools: [tool],
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });

    const args = { libraryName: "obsidian" };
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: tool.name },
      args,
    });

    expect(decision).toEqual({ block: true, reason: "The user declined this MCP tool call." });
    expect(requests).toEqual([{ toolName: tool.name, label: tool.label, args, toolCallId: "call-1" }]);
  });


  it("honors MCP deny policy and per-tool allow overrides", async () => {
    const toolName = "mcp__docs__resolve_library_id";
    const mcpState = { docs: createMcpServerState("docs", { enabled: true, approval: "deny" }) };
    const denied = makeController({ settings: { plugins: { ...DEFAULT_SETTINGS.plugins, mcpState } } });

    await expect(
      denied.controller.beforeToolCall({ toolCall: { id: "call-1", name: toolName }, args: {} }),
    ).resolves.toEqual({
      block: true,
      reason: `The "${toolName}" MCP tool is disabled by your MCP approval settings.`,
    });

    const allowed = makeController({
      settings: {
        approval: { perTool: { [toolName]: "allow" } },
        plugins: { ...DEFAULT_SETTINGS.plugins, mcpState },
      },
    });
    await expect(
      allowed.controller.beforeToolCall({ toolCall: { id: "call-1", name: toolName }, args: {} }),
    ).resolves.toBeUndefined();
  });

  it("auto-approves read-only subagent dispatches", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      subagents: [
        {
          // Arbitrary fixture name, not a built-in role.
          name: "researcher",
          description: "Research",
          systemPrompt: "Research.",
          toolAllowlist: ["read", "grep", "find"],
        },
      ],
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "subagent" },
      args: { agent: "researcher", task: "look around" },
    });

    expect(decision).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("does not gate a dispatch on a role's mutating allowlist; the child calls are gated", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: { edit: "deny", write: "deny" } } },
      subagents: [
        {
          // Arbitrary fixture name, not a built-in role.
          name: "editor",
          description: "Vault editor role",
          systemPrompt: "Edit.",
          toolAllowlist: ["read", "edit"],
        },
      ],
      confirmToolCall: async () => ({ approved: true, remember: false }),
    });

    await expect(
      controller.beforeToolCall({
        toolCall: { id: "call-1", name: "subagent" },
        args: { agent: "editor", task: "fix it" },
      }),
    ).resolves.toBeUndefined();
    expect(requests).toEqual([]);
  });

  it.each(["ask", "deny"] as const)("lets status and stop through when the subagent policy is %s: they start nothing", async (policy) => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: { subagent: policy } } },
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });
    for (const args of [{ action: "status" }, { action: "stop", id: "sa-1" }]) {
      await expect(controller.beforeToolCall({ toolCall: { id: "call-1", name: "subagent" }, args })).resolves.toBeUndefined();
    }
    expect(requests).toEqual([]);
  });

  it("blocks a dispatch when the subagent per-tool policy is deny", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: { subagent: "deny" } } },
      subagents: [
        {
          name: "researcher",
          description: "Research",
          systemPrompt: "Research.",
          toolAllowlist: ["read"],
        },
      ],
      confirmToolCall: async () => ({ approved: true, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "subagent" },
      args: { agent: "researcher", task: "look around" },
    });

    expect(decision).toEqual({ block: true, reason: expect.stringMatching(/per-tool approval setting/i) });
    expect(requests).toEqual([]);
    expect(approvals.at(-1)?.decision).toBe("denied");
  });

  it("denied subagent answers with deny policy, not precheck, and audits denied", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const subagentTool = createSubagentTool({
      getSubagents: () => [
        { name: "researcher", description: "Research", systemPrompt: "Research.", toolAllowlist: ["read"] },
      ],
      createChildAgent: () => {
        throw new Error("must not start a child");
      },
    });
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: { subagent: "deny" } } },
      tools: [subagentTool as unknown as AgentTool],
      confirmToolCall: async () => ({ approved: true, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "subagent" },
      args: { agent: "nope", task: "look around" },
    });

    expect(decision).toEqual({ block: true, reason: expect.stringMatching(/per-tool approval setting/i) });
    expect(requests).toEqual([]);
    expect(approvals).toContainEqual(expect.objectContaining({ decision: "denied", toolName: "subagent" }));
  });

  it("denied subagent must not leak spend-cap figures via precheck and must audit denied", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const subagentTool = createSubagentTool({
      getSubagents: () => [
        { name: "researcher", description: "Research", systemPrompt: "Research.", toolAllowlist: ["read"] },
      ],
      createChildAgent: () => {
        throw new Error("must not start a child");
      },
      spendCapReason: () => "Spend cap reached ($5.00 of $5.00 spent).",
    });
    const { controller } = makeController({
      settings: { mode: "safe", approval: { perTool: { subagent: "deny" } } },
      tools: [subagentTool as unknown as AgentTool],
      confirmToolCall: async () => ({ approved: true, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "subagent" },
      args: { agent: "researcher", task: "look around" },
    });

    expect(approvals.filter((approval) => approval.decision === "denied")).toHaveLength(1);
    expect(decision?.reason).not.toContain("$5.00");
    expect(decision?.reason).toMatch(/per-tool approval setting/i);
  });

  it("denies a child call that would ask, without an approval card", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({ approved: true, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "subagent:1:call_1", name: "write" },
      args: { path: "Notes/a.md", content: "x" },
    });

    expect(decision).toEqual({ block: true, reason: expect.stringMatching(/subagent cannot ask/i) });
    expect(requests).toEqual([]);
    expect(approvals.at(-1)).toMatchObject({ decision: "denied", toolName: "write" });
  });

  it("denies a child MCP call that would ask, without an approval card", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller, requests } = makeController({
      settings: {
        mode: "safe",
        approval: { perTool: {} },
        plugins: {
          ...DEFAULT_SETTINGS.plugins,
          mcpState: { docs: createMcpServerState("docs", { enabled: true, approval: "ask" }) },
        },
      },
      confirmToolCall: async () => ({ approved: true, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "subagent:1:call_2", name: "mcp__docs__search" },
      args: {},
    });

    expect(decision).toEqual({ block: true, reason: expect.stringMatching(/subagent cannot ask/i) });
    expect(requests).toEqual([]);
    expect(approvals.at(-1)).toMatchObject({ decision: "denied", toolName: "mcp__docs__search" });
  });

  it("records undo only after a captured mutating call succeeds", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/a.md", "before");
    const { controller, undoNotifications } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "after" },
    });
    expect(decision).toBeUndefined();
    await vault.modify(file, "after");
    expect(controller.canUndo()).toBe(false);

    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: false });
    expect(controller.canUndo()).toBe(true);

    expect(await controller.undoLastChange()).toBe("Reverted Notes/a.md.");
    expect(vault.contentOf("Notes/a.md")).toBe("before");
    expect(undoNotifications.count).toBe(1);
  });

  it("preserves in-flight background subagent undo checkpoints when beginTurn starts a new parent turn", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/child.md", "before child");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "subagent:1:call-child", name: "write" },
      args: { path: "Notes/child.md", content: "after child" },
    });
    expect(decision).toBeUndefined();
    controller.beginTurn();
    await vault.modify(file, "after child");

    await controller.afterToolCall({ toolCall: { id: "subagent:1:call-child" }, isError: false });
    expect(controller.canUndo()).toBe(true);
    expect(await controller.undoLastChange()).toBe("Reverted Notes/child.md.");
    expect(vault.contentOf("Notes/child.md")).toBe("before child");
  });

  it("audits approval decisions and pre-change checkpoints", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    await vault.create("Notes/a.md", "before");
    const approvals: ApprovalAuditInput[] = [];
    const checkpoints: CheckpointAuditInput[] = [];
    const fileCheckpoints: FileCheckpoint[] = [];
    const { controller } = makeController({
      app,
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => ({ approved: true, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
      recordCheckpoint: (input) => {
        checkpoints.push(input);
      },
      recordFileCheckpoint: (checkpoint) => {
        fileCheckpoints.push(checkpoint);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "after", apiKey: "secret" },
    });

    expect(decision).toBeUndefined();
    expect(approvals.map((approval) => approval.decision)).toEqual(["requested", "approved"]);
    expect(approvals.map((approval) => approval.toolCallId)).toEqual(["call-1", "call-1"]);
    expect(checkpoints).toEqual([
      {
        toolCallId: "call-1",
        toolName: "write",
        undo: expect.objectContaining({ kind: "content", path: "Notes/a.md", before: "before" }),
      },
    ]);
    expect(fileCheckpoints).toEqual([
      expect.objectContaining({
        id: "checkpoint-call-1",
        toolCallId: "call-1",
        toolName: "write",
        entries: [
          expect.objectContaining({ kind: "content", path: "Notes/a.md", before: "before" }),
        ],
      }),
    ]);
  });

  it("undoes successful mutations newest-first", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const fileA = await vault.create("Notes/a.md", "before a");
    const fileB = await vault.create("Notes/b.md", "before b");
    const { controller, undoNotifications } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-a", name: "write" },
      args: { path: "Notes/a.md", content: "after a" },
    });
    await vault.modify(fileA, "after a");
    await controller.afterToolCall({ toolCall: { id: "call-a" }, isError: false });

    await controller.beforeToolCall({
      toolCall: { id: "call-b", name: "write" },
      args: { path: "Notes/b.md", content: "after b" },
    });
    await vault.modify(fileB, "after b");
    await controller.afterToolCall({ toolCall: { id: "call-b" }, isError: false });

    expect(await controller.undoLastChange()).toBe("Reverted Notes/b.md.");
    expect(vault.contentOf("Notes/a.md")).toBe("after a");
    expect(vault.contentOf("Notes/b.md")).toBe("before b");

    expect(await controller.undoLastChange()).toBe("Reverted Notes/a.md.");
    expect(vault.contentOf("Notes/a.md")).toBe("before a");
    expect(controller.canUndo()).toBe(false);
    expect(undoNotifications.count).toBe(2);
  });

  it("keeps the undo entry available when applying undo fails", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/new.md", content: "created" },
    });
    await vault.create("Notes/new.md", "created");
    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: false });

    const fileManager = app.fileManager as unknown as { trashFile: (file: TFile) => Promise<void> };
    const originalTrashFile = fileManager.trashFile;
    fileManager.trashFile = async () => {
      throw new Error("trash unavailable");
    };

    expect(await controller.undoLastChange()).toBe("Could not undo: trash unavailable");
    expect(controller.canUndo()).toBe(true);
    expect(vault.contentOf("Notes/new.md")).toBe("created");

    fileManager.trashFile = originalTrashFile;
    expect(await controller.undoLastChange()).toBe("Removed Notes/new.md (it didn't exist before, trashed as Notes/new.md.undo-0).");
    expect(controller.canUndo()).toBe(false);
    expect(vault.getAbstractFileByPath("Notes/new.md")).toBeNull();
  });

  it("records what the edit tool actually wrote, not the capture-time prediction", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/a.md", "before");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "edit" },
      args: { path: "Notes/a.md", edits: [{ oldText: "before", newText: "predicted" }] },
    });
    // The edit ran against changed content and wrote something else than predicted.
    await vault.modify(file, "actual result");
    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: false });

    expect(await controller.undoLastChange()).toBe("Reverted Notes/a.md.");
    expect(vault.contentOf("Notes/a.md")).toBe("before");
  });

  it("records the post-write body for set_properties undo and refuses later user edits", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/a.md", "---\nstatus: draft\n---\nBody");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "set_properties" },
      args: { path: "Notes/a.md", properties: { status: "done" } },
    });
    await vault.modify(file, "---\nstatus: done\n---\nBody");
    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: false });
    await vault.modify(file, "---\nstatus: done\n---\nBody\n\nmy later paragraph");

    expect(await controller.undoLastChange()).toMatch(/changed after the agent's change/);
    expect(vault.contentOf("Notes/a.md")).toBe("---\nstatus: done\n---\nBody\n\nmy later paragraph");
  });

  it("reverts a successful set_properties call with the recorded post-write body", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const file = await vault.create("Notes/a.md", "---\nstatus: draft\n---\nBody");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "set_properties" },
      args: { path: "Notes/a.md", properties: { status: "done" } },
    });
    await vault.modify(file, "---\nstatus: done\n---\nBody");
    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: false });

    expect(await controller.undoLastChange()).toBe("Reverted Notes/a.md.");
    expect(vault.contentOf("Notes/a.md")).toBe("---\nstatus: draft\n---\nBody");
  });

  it("lets /undo skip a refused change and reach the earlier one", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    const fileA = await vault.create("Notes/a.md", "before a");
    const fileB = await vault.create("Notes/b.md", "before b");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-a", name: "write" },
      args: { path: "Notes/a.md", content: "after a" },
    });
    await vault.modify(fileA, "after a");
    await controller.afterToolCall({ toolCall: { id: "call-a" }, isError: false });
    await controller.beforeToolCall({
      toolCall: { id: "call-b", name: "write" },
      args: { path: "Notes/b.md", content: "after b" },
    });
    await vault.modify(fileB, "after b");
    await controller.afterToolCall({ toolCall: { id: "call-b" }, isError: false });
    await vault.modify(fileB, "after b\n\nmy later paragraph");

    expect(await controller.undoLastChange()).toMatch(/changed after the agent's change/);
    expect(controller.canUndo()).toBe(true);
    expect(await controller.undoLastChange()).toBe("Reverted Notes/a.md.");
    expect(vault.contentOf("Notes/a.md")).toBe("before a");
    expect(vault.contentOf("Notes/b.md")).toBe("after b\n\nmy later paragraph");
    expect(controller.canUndo()).toBe(false);
  });

  it("drops captured undo when the tool call fails", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.createFolder("Notes");
    await vault.create("Notes/a.md", "before");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { perTool: {} } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "after" },
    });
    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: true });

    expect(controller.canUndo()).toBe(false);
    expect(await controller.undoLastChange()).toBe("Nothing to undo.");
  });

  it("asks for recursive delete even in yolo mode", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "yolo", approval: { perTool: {} } },
    });
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "delete" },
      args: { path: "Full", recursive: true },
    });
    expect(decision).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolName).toBe("delete");
  });

  it("auto-approves non-recursive delete in yolo mode", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "yolo", approval: { perTool: {} } },
    });
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "delete" },
      args: { path: "Note.md" },
    });
    expect(decision).toBeUndefined();
    expect(requests).toHaveLength(0);
  });

  it("honors an explicit per-tool allow for recursive delete", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "yolo", approval: { perTool: { delete: "allow" } } },
    });
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "delete" },
      args: { path: "Full", recursive: true },
    });
    expect(decision).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
});

describe("write preview lifecycle (A02-M3)", () => {
  it("hands the precheck the id execute will receive, even under a child namespace", async () => {
    const seen: (string | undefined)[] = [];
    const tool = {
      name: "write",
      label: "Write file",
      precheck: (_args: unknown, callId?: string) => {
        seen.push(callId);
        return null;
      },
    } as unknown as AgentTool;
    const { controller } = makeController({ tools: [tool] });
    await controller.beforeToolCall({
      toolCall: { id: "child-1:call-1", name: "write" },
      args: { path: "A.md", content: "x" },
      originToolCallId: "call-1",
    });
    expect(seen).toEqual(["call-1"]);
  });

  it("a card denial discards the preview, so the approved retry of the same write runs", async () => {
    const { app, vault } = vaultBackedApp();
    await vault.create("A.md", "v1");
    const previews = new Map<string, string | null>();
    const tool = createWriteTool(app, () => false, undefined, undefined, previews);
    const choices: UserApprovalChoice[] = [{ approved: false, remember: false }, { approved: true, remember: false }];
    const { controller } = makeController({
      app,
      tools: [tool as AgentTool],
      settings: { mode: "safe", approval: { perTool: {} } },
      confirmToolCall: async () => choices.shift() ?? { approved: false, remember: false },
    });
    const args = { path: "A.md", content: "agent text" };

    const denied = await controller.beforeToolCall({ toolCall: { id: "c1", name: "write" }, args });
    expect(denied).toMatchObject({ block: true });
    // The denial discarded c1's recorded preview; nothing lingers in the store.
    expect(previews.size).toBe(0);

    const allowed = await controller.beforeToolCall({ toolCall: { id: "c2", name: "write" }, args });
    expect(allowed).toBeUndefined();
    expect(previews.size).toBe(1);
    await tool.execute("c2", args);
    expect(vault.contentOf("A.md")).toBe("agent text");
  });
});

describe("the user's choice stands when the record of it fails (A05-M20)", () => {
  const failsOnDecision = (input: ApprovalAuditInput): void => {
    if (input.decision !== "requested") throw new Error("journal write failed");
  };
  const call = { toolCall: { id: "c1", name: "write" }, args: { path: "A.md", content: "a" } };

  it("Allow still runs the tool", async () => {
    const { controller } = makeController({ settings: { approval: { perTool: {} } }, recordApproval: failsOnDecision });
    await expect(controller.beforeToolCall(call)).resolves.toBeUndefined();
  });

  it("Deny keeps the user's reason", async () => {
    const { controller } = makeController({
      settings: { approval: { perTool: {} } },
      recordApproval: failsOnDecision,
      confirmToolCall: async () => ({ approved: false, remember: false, reason: "wrong note" }),
    });
    const decision = await controller.beforeToolCall(call);
    expect(decision?.reason).toContain("wrong note");
  });
});

describe("a failing journal never blocks a call (owner 2026-12-20)", () => {
  const failsAlways = (): void => {
    throw new Error("journal write failed");
  };

  it("a chat grant still allows the next call when the journal fails", async () => {
    let cards = 0;
    const { controller } = makeController({
      settings: { approval: { perTool: {} } },
      recordApproval: failsAlways,
      confirmToolCall: async () => {
        cards += 1;
        return { approved: true, remember: true };
      },
    });
    const call = (id: string) => ({ toolCall: { id, name: "write" }, args: { path: "A.md", content: "a" } });
    await expect(controller.beforeToolCall(call("c1"))).resolves.toBeUndefined();
    await expect(controller.beforeToolCall(call("c2"))).resolves.toBeUndefined();
    // The second call ran on the grant: no second card, and the failing journal did not stop it.
    expect(cards).toBe(1);
  });

  it("a call allowed by a per-tool Allow runs, and the host is told when the journal fails", async () => {
    const failed = vi.fn();
    const { controller } = makeController({ settings: { approval: { perTool: { write: "allow" } } }, recordApproval: failsAlways, onRecordFailed: failed });
    await expect(controller.beforeToolCall({ toolCall: { id: "c1", name: "write" }, args: { path: "A.md", content: "a" } })).resolves.toBeUndefined();
    expect(failed).toHaveBeenCalled();
  });

  it("a denied call keeps its policy reason", async () => {
    const { controller } = makeController({ settings: { approval: { perTool: { write: "deny" } } }, recordApproval: failsAlways });
    const decision = await controller.beforeToolCall({ toolCall: { id: "c1", name: "write" }, args: { path: "A.md", content: "a" } });
    expect(decision?.block).toBe(true);
  });
});

describe("undo after a change it cannot revert (A03-M24)", () => {
  it("a download stops /undo from reverting the edit before it", async () => {
    const { controller } = makeController({ settings: { mode: "yolo" } });
    const write = { toolCall: { id: "w", name: "write" }, args: { path: "A.md", content: "a" } };
    const download = { toolCall: { id: "d", name: "download_file" }, args: { url: "https://example.com/a.png", path: "a.png" } };
    for (const call of [write, download]) {
      await controller.beforeToolCall(call);
      await controller.afterToolCall({ ...call, isError: false } as never);
    }
    expect(await controller.undoLastChange()).toMatch(/download_file a\.png/);
  });
});
