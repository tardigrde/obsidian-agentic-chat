import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { STOPPED_APPROVAL_REASON } from "../../../src/agent/approval-outcomes";
import type { DeclaredToolDecision } from "../../../src/agent/decide";
import { DECLINED_REASON, isDeniedOrStoppedResult } from "../../../src/agent/denied-results";
import type { ToolApprovalRequest, ToolGateDecision } from "../../../src/agent/tool-call-controller";
import { MAX_DECLARED_TOOLS, MAX_HOST_CALLS, MAX_REFUSED_CALLS, MAX_RESULT_CHARS, MAX_SOURCE_CHARS, MAX_SUMMARY_CHARS } from "../../../src/codemode/limits";
import { createRunScriptTool, type RunScriptDetails, type ScriptGate } from "../../../src/codemode/run-script-tool";
import type { ScriptRunOutcome, ScriptRunRequest } from "../../../src/codemode/script-runner";
import { runProgram } from "../../../src/codemode/worker/engine";
import { unwrapToolOutput } from "../../../src/tools/tool-output-wrapper";

/** The real engine in this process: the worker and its watchdog have their own tests. Like the runner, an abort ends the run at once. */
async function inProcess(request: ScriptRunRequest): Promise<ScriptRunOutcome> {
  const signal = request.signal ?? new AbortController().signal;
  const aborted = new Promise<ScriptRunOutcome>((resolve) => signal.addEventListener("abort", () => resolve({ status: "stopped", durationMs: 1 }), { once: true }));
  return await Promise.race([aborted, engineRun(request, signal)]);
}

async function engineRun(request: ScriptRunRequest, signal: AbortSignal): Promise<ScriptRunOutcome> {
  const result = await runProgram({
    source: request.source,
    toolNames: request.toolNames,
    limits: { timeoutMs: 5_000, maxOutputBytes: 64_000 },
    signal,
    hostCall: async (tool, args) => {
      // A terminated worker makes no more calls.
      if (signal.aborted) return await new Promise<never>(() => undefined);
      const reply = await request.hostCall(tool, args, signal);
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    },
  });
  return result.ok
    ? { status: "ok", value: result.value, ...(result.truncated ? { truncated: true } : {}), durationMs: 1 }
    : { status: "script-error", error: { kind: result.kind, message: result.message }, durationMs: 1 };
}

function tool(name: string, run: (args: Record<string, unknown>) => string = () => `${name} ok`): AgentTool {
  return {
    name,
    label: `Label ${name}`,
    description: name,
    parameters: Type.Object({}, { additionalProperties: true }),
    execute: async (_id, args): Promise<AgentToolResult<unknown>> => ({ content: [{ type: "text", text: run(args as Record<string, unknown>) }], details: {} }),
  } as AgentTool;
}

interface Harness {
  run: (params: Record<string, unknown>) => Promise<{ text: string; details: RunScriptDetails; isError: boolean }>;
  cards: ToolApprovalRequest[];
  cardGrants: string[][];
  started: () => number;
}

function harness(options: {
  active?: AgentTool[];
  decisions?: Record<string, DeclaredToolDecision>;
  deferred?: string[];
  denied?: string[];
  card?: ToolGateDecision;
  scriptTools?: AgentTool[];
  outcome?: ScriptRunOutcome;
} = {}): Harness {
  const cards: ToolApprovalRequest[] = [];
  const cardGrants: string[][] = [];
  let runs = 0;
  const gate: ScriptGate = {
    gateScriptCall: async () => undefined,
    afterToolCall: async () => undefined,
    declaredToolDecision: (name) => options.decisions?.[name] ?? { kind: "allow", by: "settings" },
    confirmScriptRun: async (request, grants) => {
      cards.push(request);
      cardGrants.push([...grants]);
      return options.card;
    },
  };
  const active = options.active ?? [tool("read"), tool("vault_inspect"), tool("write"), tool("mcp__srv__lookup")];
  const runScriptTool = createRunScriptTool({
    gate: () => gate,
    activeTools: () => active,
    hiddenTools: () => ({ deferred: new Set(options.deferred), denied: new Set(options.denied) }),
    scriptTools: options.scriptTools,
    run: (request) => {
      runs += 1;
      return options.outcome ? Promise.resolve(options.outcome) : inProcess(request);
    },
  });
  return {
    cards,
    cardGrants,
    started: () => runs,
    run: async (params) => {
      const result = await runScriptTool.execute("call-1", params as never);
      const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      return { text, details: result.details, isError: (result as { isError?: boolean }).isError === true };
    },
  };
}

const script = (source: string, tools: string[] = ["read"]) => ({ summary: "Count notes.", tools, source });

describe("run_script before the run", () => {
  it.each([
    ["a deferred tool", { deferred: ["mcp__srv__later"] }, "mcp__srv__later", "NotLoaded: load mcp__srv__later with search_tools first."],
    ["an unknown tool", {}, "nope", "UnknownTool: there is no tool named nope."],
    ["a write tool (I-1)", {}, "write", "NotScriptable: scripts cannot call write."],
    ["a nested agent", { denied: ["subagent"] }, "subagent", "NotScriptable: scripts cannot call subagent."],
    ["a tool the settings hide", { denied: ["web_search"] }, "web_search", 'Denied: the "web_search" tool is disabled by your approval settings.'],
    ["a tool the ladder denies", { decisions: { mcp__srv__lookup: { kind: "deny", reason: "The server is off." } as DeclaredToolDecision } }, "mcp__srv__lookup", "Denied: The server is off."],
  ])("rejects %s, with no card and no run", async (_name, setup, declared, message) => {
    const run = harness(setup);
    const result = await run.run(script("return 1", ["read", declared]));
    expect(result.isError).toBe(true);
    expect(result.details.status).toBe("rejected");
    expect(unwrapToolOutput(result.text)).toContain(`The script did not run. ${message}`);
    expect(run.cards).toEqual([]);
    expect(run.started()).toBe(0);
  });

  it.each([
    ["an empty summary", { summary: " ", tools: ["read"], source: "return 1" }, "BadSummary"],
    ["a long summary", { summary: "x".repeat(MAX_SUMMARY_CHARS + 1), tools: ["read"], source: "return 1" }, "BadSummary"],
    ["a tool list that is not a list", { summary: "s", tools: "read", source: "return 1" }, "BadTools"],
    ["too many tools", { summary: "s", tools: Array.from({ length: MAX_DECLARED_TOOLS + 1 }, (_, index) => `t${index}`), source: "return 1" }, "BadTools"],
    ["a tool twice", { summary: "s", tools: ["read", "read"], source: "return 1" }, "BadTools"],
    ["a long source", { summary: "s", tools: ["read"], source: "x".repeat(MAX_SOURCE_CHARS + 1) }, "BadSource"],
  ])("rejects %s (I-8)", async (_name, params, kind) => {
    const run = harness();
    const result = await run.run(params);
    expect(result.details).toMatchObject({ status: "rejected", error: { kind } });
    expect(run.started()).toBe(0);
  });
});

describe("run_script approval", () => {
  it("runs a script that only calculates and names no tool", async () => {
    const run = harness();
    const result = await run.run(script("return [1.25, 2.5].reduce((sum, value) => sum + value, 0)", []));
    expect(result.details).toMatchObject({ status: "ok", tools: [], calls: 0 });
    expect(unwrapToolOutput(result.text)).toBe("3.75");
    expect(run.cards).toEqual([]);
  });

  it("still asks for a script with no tool when the run_script row asks", async () => {
    const run = harness({ decisions: { run_script: { kind: "ask" } } });
    await run.run(script("return 1", []));
    expect(run.cards.map((card) => card.script?.tools)).toEqual([[]]);
    expect(run.cardGrants).toEqual([["run_script"]]);
  });

  it("runs with no card when every declared tool is allowed", async () => {
    const run = harness();
    const result = await run.run(script('const r = await tools.read({ path: "A.md" }); return r.text', ["read"]));
    expect(run.cards).toEqual([]);
    expect(result.details.status).toBe("ok");
    expect(unwrapToolOutput(result.text)).toBe("read ok");
  });

  it("shows one card when a declared tool asks, and grants only the tools that asked", async () => {
    const run = harness({ decisions: { mcp__srv__lookup: { kind: "ask" } } });
    await run.run(script("return 1", ["read", "mcp__srv__lookup"]));
    expect(run.cards).toHaveLength(1);
    expect(run.cards[0]).toMatchObject({ toolName: "run_script", toolCallId: "call-1", args: { summary: "Count notes.", tools: ["read", "mcp__srv__lookup"] } });
    expect(run.cards[0]?.script?.tools.map((row) => [row.name, row.allowedBy ?? "asks"])).toEqual([["read", "settings"], ["mcp__srv__lookup", "asks"]]);
    expect(run.cardGrants).toEqual([["mcp__srv__lookup"]]);
  });

  it("shows the card when the run_script row asks, even if every tool is allowed", async () => {
    const run = harness({ decisions: { run_script: { kind: "ask" } } });
    await run.run(script("return 1"));
    expect(run.cards).toHaveLength(1);
    expect(run.cardGrants).toEqual([["run_script"]]);
  });

  it("the card knows that the run_script row asks too, so it can name the whole grant", async () => {
    const run = harness({ decisions: { run_script: { kind: "ask" }, mcp__srv__lookup: { kind: "ask" } } });
    await run.run(script("return 1", ["read", "mcp__srv__lookup"]));
    expect(run.cardGrants).toEqual([["mcp__srv__lookup", "run_script"]]);
    expect(run.cards[0]?.script?.asksItself).toBe(true);
  });

  it("does not run a declined script", async () => {
    const run = harness({ decisions: { mcp__srv__lookup: { kind: "ask" } }, card: { block: true, reason: "The user declined this action." } });
    const result = await run.run(script("return 1", ["mcp__srv__lookup"]));
    expect(result.details.status).toBe("declined");
    expect(unwrapToolOutput(result.text)).toBe("The user declined this action.");
    expect(run.started()).toBe(0);
  });

  it("ends as stopped when the user pressed Stop on the card", async () => {
    const run = harness({ decisions: { mcp__srv__lookup: { kind: "ask" } }, card: { block: true, reason: "Stopped by the user.", terminate: true } });
    const result = await run.run(script("return 1", ["mcp__srv__lookup"]));
    expect(result.details.status).toBe("stopped");
    expect(run.started()).toBe(0);
  });
});

describe("run_script results the user caused", () => {
  it("answers a declined or stopped script in plain text, so the row shows it as not run", async () => {
    const ask = { decisions: { mcp__srv__lookup: { kind: "ask" } as DeclaredToolDecision } };
    const declined = await harness({ ...ask, card: { block: true, reason: DECLINED_REASON } }).run(script("return 1", ["mcp__srv__lookup"]));
    const stoppedOnCard = await harness({ ...ask, card: { block: true, reason: STOPPED_APPROVAL_REASON, terminate: true } }).run(script("return 1", ["mcp__srv__lookup"]));
    const stoppedInRun = await harness({ outcome: { status: "stopped", durationMs: 5 } }).run(script("return 1"));
    for (const result of [declined, stoppedOnCard, stoppedInRun]) {
      expect(result.isError).toBe(true);
      expect(result.text).not.toContain("UNTRUSTED");
      expect(isDeniedOrStoppedResult(result.text), result.text).toBe(true);
    }
  });
});

describe("run_script limits during the run", () => {
  it("keeps a long script error inside the error limit", async () => {
    const result = await harness().run(script('throw new Error("x".repeat(30000))'));
    expect(result.details.status).toBe("script-error");
    expect(unwrapToolOutput(result.text).length).toBeLessThan(1_000);
  });

  it("ends a program that keeps calling after the call cap (I-8)", async () => {
    const result = await harness().run(script('while (true) { try { await tools.read({ path: "a.md" }); } catch {} }', ["read"]));
    expect(result.details).toMatchObject({ status: "script-error", error: { kind: "TooManyCalls" } });
    expect(result.details.calls).toBe(MAX_HOST_CALLS + MAX_REFUSED_CALLS + 1);
  });
});

describe("run_script results", () => {
  it("fails an undeclared call inside the program (I-3)", async () => {
    const run = harness();
    const result = await run.run(script('try { await tools.vault_inspect({}); } catch (error) { return String(error.message); }', ["read"]));
    expect(unwrapToolOutput(result.text)).toMatch(/^NotDeclared: /);
  });

  it("uses the script's own copy of a tool when there is one", async () => {
    const run = harness({ scriptTools: [tool("read", () => "fresh read")] });
    const result = await run.run(script('return (await tools.read({ path: "A.md" })).text'));
    expect(unwrapToolOutput(result.text)).toBe("fresh read");
  });

  it("returns the value as untrusted tool output", async () => {
    const run = harness();
    const result = await run.run(script("return { count: 3, names: ['a', 'b'] }"));
    expect(result.text).toMatch(/^\[BEGIN_UNTRUSTED_TOOL_OUTPUT/);
    expect(JSON.parse(unwrapToolOutput(result.text))).toEqual({ count: 3, names: ["a", "b"] });
  });

  it("cuts a long result and says so", async () => {
    const run = harness();
    const result = await run.run(script(`return "x".repeat(${MAX_RESULT_CHARS + 500})`));
    const text = unwrapToolOutput(result.text);
    expect(text.length).toBeLessThan(MAX_RESULT_CHARS + 100);
    expect(text).toContain("[The result was cut. Return less.]");
    expect(result.details.truncated).toBe(true);
  });

  it("reports a script error with its kind", async () => {
    const run = harness();
    const result = await run.run(script("return undefinedName.x"));
    expect(result.isError).toBe(true);
    expect(result.details.status).toBe("script-error");
    expect(unwrapToolOutput(result.text)).toMatch(/^The script failed\. /);
  });

  it("says where the values are when a program reads past a tool result", async () => {
    const hint = /Tool values are under \.data/;
    const misread = await harness().run(script('const r = await tools.read({ path: "a.md" }); return r.content.trim()', ["read"]));
    expect(unwrapToolOutput(misread.text)).toMatch(hint);
    // Without a tool call the mistake is not about a result.
    const own = await harness().run(script("return ({}).a.b"));
    expect(unwrapToolOutput(own.text)).not.toMatch(hint);
  });

  it("says why a loop over a missing value fails after a read", async () => {
    const hint = /Obsidian has not indexed/;
    const misread = await harness().run(script('const r = await tools.read({ path: "a.md" }); for (const t of ({ text: r.text }).tags) {} return 1', ["read"]));
    expect(unwrapToolOutput(misread.text)).toMatch(hint);
    const other = await harness().run(script('await tools.vault_inspect({ action: "list" }); for (const t of ({}).a) {} return 1', ["vault_inspect"]));
    expect(unwrapToolOutput(other.text)).not.toMatch(hint);
    const own = await harness().run(script("for (const t of ({}).a) {} return 1"));
    expect(unwrapToolOutput(own.text)).not.toMatch(hint);
  });

  it("keeps the step record small after many calls", async () => {
    const run = harness();
    const result = await run.run(script('for (let i = 0; i < 200; i++) { await tools.read({ path: "N" + i + ".md" }); } return "done"'));
    expect(result.details).toMatchObject({ v: 1, status: "ok", calls: 200, failedCalls: 0 });
    expect(result.details.callLog).toHaveLength(50);
    expect(new TextEncoder().encode(JSON.stringify(result.details)).length).toBeLessThan(32_000);
  });
});
