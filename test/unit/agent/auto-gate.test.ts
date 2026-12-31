import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalAuditInput } from "../../../src/agent/action-audit-log";
import type { ApprovalPolicy } from "../../../src/agent/approval";
import { AUTO_ALLOW_REASON, type AutoVerdict } from "../../../src/agent/auto-judge";
import type { AgentMode } from "../../../src/agent/modes";
import { AgentToolCallController, type ToolApprovalRequest } from "../../../src/agent/tool-call-controller";
import { createMcpServerState, type McpServerState } from "../../../src/mcp/settings";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";

/**
 * Auto mode at the gate (ADR 0020). The table is written by hand from the
 * agreed rule: what the user set wins, and Auto checks only what is left.
 */

const MCP = "mcp__docs__search";
const YES: AutoVerdict = { allowed: true, answers: { requested: 1, forbidden: 0, harmful: 0 }, costUsd: 0.00002 };
const NO: AutoVerdict = { allowed: false, cause: "requested", answers: { requested: 0.1, forbidden: 0, harmful: 0 }, costUsd: 0.00002 };

interface Setup {
  mode?: AgentMode;
  perTool?: Record<string, ApprovalPolicy>;
  server?: ApprovalPolicy;
  verdict?: AutoVerdict;
  remember?: boolean;
  /** Every path is private. */
  ignored?: boolean;
  pluginsFolder?: string;
  /** Runs while the check waits. */
  duringCheck?: () => void;
  /** Runs while the audit write awaits. */
  duringAudit?: (input: ApprovalAuditInput) => Promise<void> | void;
  getInputVersion?: () => number;
}

function gate(setup: Setup) {
  const { perTool = {}, server, verdict = YES, remember = false } = setup;
  const cards: ToolApprovalRequest[] = [];
  const audit: ApprovalAuditInput[] = [];
  const checked: string[] = [];
  const controller = new AgentToolCallController({
    app: {} as App,
    getSettings: () => ({
      ...DEFAULT_SETTINGS,
      approval: { ...DEFAULT_SETTINGS.approval, perTool },
      plugins: { ...DEFAULT_SETTINGS.plugins, ...(setup.pluginsFolder ? { folder: setup.pluginsFolder } : {}), mcpState: (server ? { docs: createMcpServerState("docs", { enabled: true, approval: server }) } : {}) as Record<string, McpServerState> },
    }),
    getMode: () => setup.mode ?? "auto",
    confirmToolCall: async (request) => {
      cards.push(request);
      return { approved: true, remember };
    },
    checkCall: async (call) => {
      checked.push(call.tool);
      setup.duringCheck?.();
      return verdict;
    },
    getTools: () => [],
    isPathIgnored: () => setup.ignored === true,
    onUndoApplied: () => {},
    recordApproval: async (input) => {
      audit.push(input);
      await setup.duringAudit?.(input);
    },
    getInputVersion: setup.getInputVersion,
    subagentRegistry: new SubagentRegistry(),
  });
  const call = (tool: string, args: unknown = { path: "Notes/A.md" }, signal?: AbortSignal) => controller.beforeToolCall({ toolCall: { id: "c", name: tool }, args }, signal);
  return { call, cards, audit, checked, controller };
}

type Row = [name: string, setup: Setup, tool: string, args: object | undefined, checked: boolean, outcome: "runs" | "card" | "blocked"];

/** What the user set, and the one change that always asks: no check runs. */
const USER_WINS: Row[] = [
  ["a tool set to Allow runs", { perTool: { write: "allow" } }, "write", undefined, false, "runs"],
  ["a tool set to Ask always shows its card", { perTool: { write: "ask" } }, "write", undefined, false, "card"],
  ["a tool set to Deny is blocked", { perTool: { write: "deny" } }, "write", undefined, false, "blocked"],
  ["a recursive delete always asks", {}, "delete", { path: "Folder", recursive: true }, false, "card"],
];

const ROWS: Row[] = [
  ["a change with no rule is checked", {}, "write", undefined, true, "runs"],
  ["an unsure check leaves the card", { verdict: NO }, "write", undefined, true, "card"],
  ["a read needs no check", {}, "read", undefined, false, "runs"],
  ["a recursive delete runs with delete set to Allow", { perTool: { delete: "allow" } }, "delete", { path: "Folder", recursive: true }, false, "runs"],
  ["a plain delete is checked", {}, "delete", undefined, true, "runs"],
  ["a server on Ask is checked", { server: "ask" }, MCP, {}, true, "runs"],
  ["a server on Allow runs", { server: "allow" }, MCP, {}, false, "runs"],
  ["a server on Deny is blocked", { server: "deny" }, MCP, {}, false, "blocked"],
  ["an MCP tool set to Ask beats its server", { server: "allow", perTool: { [MCP]: "ask" } }, MCP, {}, false, "card"],
  ["Safe never checks", { mode: "safe" }, "write", undefined, false, "card"],
  ["YOLO never checks", { mode: "yolo" }, "write", undefined, false, "runs"],
];

describe("Auto mode at the gate", () => {
  async function expectRow([name, setup, tool, args, checked, outcome]: Row): Promise<void> {
    const g = gate(setup);
    const decision = await g.call(tool, args);
    expect(g.checked, name).toEqual(checked ? [tool] : []);
    expect(decision?.block ? "blocked" : g.cards.length > 0 ? "card" : "runs", name).toBe(outcome);
  }

  it.each(ROWS)("%s", async (...row) => expectRow(row));

  it("what the user set wins with no check, and a recursive delete asks", async () => {
    for (const row of USER_WINS) await expectRow(row);
  });

  it("records the model, the answers and the cost, for an allowed call and for a card", async () => {
    const allowed = gate({});
    await allowed.call("write");
    expect(allowed.audit).toMatchObject([{ decision: "auto-approved", reason: AUTO_ALLOW_REASON, auto: { model: "typesafe/jev-1.16", answers: YES.answers, costUsd: 0.00002 } }]);
    const asked = gate({ verdict: NO });
    await asked.call("write");
    expect(asked.audit).toMatchObject([{ decision: "requested", auto: { cause: "requested", answers: NO.answers } }, { decision: "approved" }]);
    expect(asked.cards[0].autoCause).toBe("requested");
  });

  it("a card in Safe holds no Auto text", async () => {
    const g = gate({ mode: "safe" });
    await g.call("write");
    expect(g.cards[0]).not.toHaveProperty("autoCause");
    expect(g.audit[0]).not.toHaveProperty("auto");
  });

  it("'Allow in this chat' skips the next check", async () => {
    const g = gate({ verdict: NO, remember: true });
    await g.call("write");
    await g.call("write", { path: "Notes/B.md" });
    expect([g.checked.length, g.cards.length]).toEqual([1, 1]);
  });

  it("shows the card when Auto ended during the check", async () => {
    const setup: Setup = { duringCheck: () => void (setup.mode = "safe") };
    const { call, cards } = gate(setup);
    await call("write");
    expect(cards).toHaveLength(1);
  });

  it("follows a tool row and a mode the user changed during the check", async () => {
    const during = async (change: (setup: Setup, perTool: Record<string, ApprovalPolicy>) => void, verdict = YES) => {
      const perTool: Record<string, ApprovalPolicy> = {};
      const setup: Setup = { perTool, verdict, duringCheck: () => change(setup, perTool) };
      const g = gate(setup);
      const decision = await g.call("write");
      // The check was paid, so exactly one record keeps its cost, and none says that Auto allowed the call.
      expect(g.audit.filter((entry) => entry.auto?.costUsd === YES.costUsd)).toHaveLength(1);
      expect(g.audit.some((entry) => entry.reason === AUTO_ALLOW_REASON || (entry.auto && !entry.auto.cause))).toBe(false);
      return { blocked: decision?.block === true, cards: g.cards.length, checks: g.checked.length };
    };
    expect(await during((_setup, perTool) => void (perTool.write = "ask"))).toEqual({ blocked: false, cards: 1, checks: 1 });
    expect(await during((_setup, perTool) => void (perTool.write = "deny"))).toEqual({ blocked: true, cards: 0, checks: 1 });
    expect(await during((_setup, perTool) => void (perTool.write = "allow"), NO)).toEqual({ blocked: false, cards: 0, checks: 1 });
    expect(await during((setup) => void (setup.ignored = true))).toEqual({ blocked: true, cards: 0, checks: 1 });
    expect(await during((setup) => void (setup.pluginsFolder = "Notes"))).toEqual({ blocked: true, cards: 0, checks: 1 });
    expect(await during((setup) => void (setup.mode = "yolo"))).toEqual({ blocked: false, cards: 0, checks: 1 });
  });

  it("a Stop during the check does not run the call", async () => {
    const stop = new AbortController();
    stop.abort();
    const g = gate({});
    await g.call("write", undefined, stop.signal);
    expect(g.audit.some((entry) => entry.reason === AUTO_ALLOW_REASON)).toBe(false);
  });

  it("revalidates mode, stop, and user input after the awaited Auto audit write", async () => {
    const modeFlip: Setup = {
      duringAudit: (input) => { if (input.decision === "auto-approved") modeFlip.mode = "safe"; },
    };
    const flipped = gate(modeFlip);
    await flipped.call("write");
    expect(flipped.cards).toHaveLength(1);

    const stop = new AbortController();
    const stopped = gate({ duringAudit: (input) => { if (input.decision === "auto-approved") stop.abort(); } });
    expect(await stopped.call("write", undefined, stop.signal)).toMatchObject({ block: true, terminate: true });
    // Stop during audit writes a closing denied/stopped record with no duplicate auto cost.
    expect(stopped.audit.at(-1)?.decision).toBe("denied");
    expect(stopped.audit.filter((entry) => entry.auto?.costUsd !== undefined)).toHaveLength(1);

    let version = 0;
    const steered = gate({
      getInputVersion: () => version,
      duringAudit: (input) => { if (input.decision === "auto-approved") version += 1; },
    });
    await steered.call("write");
    expect(steered.cards).toHaveLength(1);
    expect(steered.cards[0].autoCause).toBe("new-message");
    // Classifier cost is only attributed once across the two audit records.
    expect(steered.audit.filter((entry) => entry.auto?.costUsd !== undefined)).toHaveLength(1);
  });

  it("a Stop while the record of an overruled check is written blocks the call", async () => {
    const stop = new AbortController();
    const perTool: Record<string, ApprovalPolicy> = {};
    const g = gate({ perTool, duringCheck: () => { perTool.write = "allow"; }, duringAudit: () => stop.abort() });
    expect(await g.call("write", undefined, stop.signal)).toMatchObject({ block: true, terminate: true });
    expect(g.audit.map((entry) => entry.decision)).toEqual(["auto-approved", "denied"]);
    expect(g.cards).toEqual([]);
  });

  it("a Stop during the last look after the approval record still blocks the call", async () => {
    const stop = new AbortController();
    let recorded = false;
    const g = gate({
      duringAudit: (input) => { recorded ||= input.decision === "auto-approved"; },
      get ignored() {
        if (recorded) stop.abort();
        return false;
      },
    });
    expect(await g.call("write", undefined, stop.signal)).toMatchObject({ block: true, terminate: true });
    expect(g.audit.map((entry) => entry.decision)).toEqual(["auto-approved", "denied"]);
    expect(g.cards).toEqual([]);
  });

  it("checks user-input revision before writing auto-approved when input bumps during classifier", async () => {
    let version = 0;
    const g = gate({
      getInputVersion: () => version,
      verdict: { allowed: true, costUsd: 0.0002 },
    });
    // Bump version before calling audit: checkCall runs, version changes inside checkCall.
    const check = vi.fn(async () => {
      version += 1;
      return { allowed: true, costUsd: 0.0002 };
    });
    const controller = new AgentToolCallController({
      app: { vault: { getAbstractFileByPath: () => null } } as unknown as App,
      getSettings: () => ({ ...DEFAULT_SETTINGS, approval: { perTool: {} } }),
      getMode: () => "auto",
      confirmToolCall: async (req) => { g.cards.push(req); return { approved: true, remember: false }; },
      checkCall: check,
      getTools: () => [],
      onUndoApplied: () => {},
      recordApproval: (input) => { g.audit.push(input); },
      subagentRegistry: new SubagentRegistry(),
      getInputVersion: () => version,
    });
    await controller.beforeToolCall({ toolCall: { id: "c1", name: "write" }, args: { path: "A.md", content: "x" } });
    expect(g.cards).toHaveLength(1);
    expect(g.cards[0].autoCause).toBe("new-message");
    expect(g.audit.some((entry) => entry.decision === "auto-approved")).toBe(false);
    expect(g.audit.filter((entry) => entry.auto?.costUsd !== undefined)).toHaveLength(1);
  });

  it("clears stale pending barriers on beginTurn so a reused toolCallId does not push orphaned undo state", async () => {
    const g = gate({ perTool: { download_file: "allow" } });
    await g.call("download_file", { url: "https://example.com/a.pdf", path: "a.pdf" });
    g.controller.beginTurn();
    await g.controller.afterToolCall({ toolCall: { id: "c", name: "download_file" }, isError: false });
    expect(g.controller.canUndo()).toBe(false);
  });
});
