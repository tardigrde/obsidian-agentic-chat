import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { AgentSubagentRuntime } from "../../../src/agent/subagent-runtime";
import type { AgentRuntimeResources } from "../../../src/agent/runtime-resources";
import type { Subagent } from "../../../src/agent/subagents";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import type { SubagentReport } from "../../../src/tools/subagent-tool";
import type { WebFetcher } from "../../../src/tools/web-fetch";
import type { AgentToolCallController } from "../../../src/agent/tool-call-controller";
import { vaultBackedApp } from "../../support/agent-service-harness";
/** How a child settles when its run ends early: the loop guard fired, or its reply was cut at the output limit (A07-M9, A07-M21). */
function assistant(model: Model<"openai-completions">, content: unknown[], stopReason: string) {
  return {
    role: "assistant" as const,
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}


type Script = (n: number, model: Model<"openai-completions">, who: string) => ReturnType<typeof assistant>;

const toolTurn = (model: Model<"openai-completions">, id: string, stopReason = "toolUse") =>
  assistant(model, [{ type: "toolCall" as const, id, name: "read", arguments: { path: "Notes/Missing.md" } }], stopReason);
const textTurn = (model: Model<"openai-completions">, text: string, stopReason = "stop") =>
  assistant(model, [{ type: "text" as const, text }], stopReason);

function setup(script: Script, backed?: App) {
  let calls = 0;
  const perChild = new Map<string, number>();
  const streamFn: StreamFn = ((model: Model<"openai-completions">, context: { messages: unknown }) => {
    calls += 1;
    const who = JSON.stringify(context.messages).includes("TASK-B") ? "b" : "a";
    perChild.set(who, (perChild.get(who) ?? 0) + 1);
    const message = script(perChild.get(who) as number, model, who);
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } } as never);
      stream.push({ type: "done", reason: message.stopReason, message } as never);
      stream.end(message as never);
    });
    return stream;
  }) as unknown as StreamFn;
  const settings: AgenticChatSettings = { ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" };
  const role: Subagent = { name: "editor", description: "Edit notes", systemPrompt: "child prompt-a", model: "child/model", toolAllowlist: ["read"] };
  const roleB: Subagent = { ...role, name: "writer", systemPrompt: "child prompt-b" };
  const resources: AgentRuntimeResources = {
    skills: [],
    plugins: [],
    subagents: [role, roleB],
    instructionsOverlay: "",
    ignoreMatcher: () => false,
    mcpTools: [],
    mcpDiagnostics: [],
  };
  const noopWebFetch: WebFetcher = async () => ({ status: 200, text: "", headers: {} });
  const toolCalls: Pick<AgentToolCallController, "beforeToolCall" | "afterToolCall"> = {
    beforeToolCall: async () => undefined,
    afterToolCall: async () => undefined,
  };
  const reports: SubagentReport[] = [];
  const runtime = new AgentSubagentRuntime({
    app: backed ?? ({ vault: {}, workspace: {} } as unknown as App),
    getSettings: () => settings,
    getResources: () => resources,
    buildStreamFn: () => streamFn,
    recordUsage: () => undefined,
    webFetch: noopWebFetch,
    toolCalls,
    background: { deliverReport: (report) => reports.push(report) },
  });
  const run = async (params: Record<string, unknown>, expected: number) => {
    await runtime.createTool().execute("call", params as never, undefined);
    await vi.waitFor(() => expect(reports).toHaveLength(expected), { timeout: 5000 });
    return reports[expected - 1].details.children[0];
  };
  return { run, calls: () => calls, runtime, reports };
}

describe("a child that ends early does not settle as done", () => {
  it("A07-M9: two children running together keep separate streaks", async () => {
    // Child a repeats a call 3 times (below the limit) and answers; child b repeats it 5 times. Only b may be stopped.
    const { runtime, reports } = setup((n, model, who) =>
      who === "a" ? (n <= 3 ? toolTurn(model, `a${n}`) : textTurn(model, "a report")) : n <= 5 ? toolTurn(model, `b${n}`) : textTurn(model, "b report"),
    );
    const tool = runtime.createTool();
    await Promise.all([
      tool.execute("c1", { agent: "editor", task: "read the missing note" } as never, undefined),
      tool.execute("c2", { agent: "writer", task: "TASK-B read the missing note" } as never, undefined),
    ]);
    await vi.waitFor(() => expect(reports).toHaveLength(2), { timeout: 5000 });
    const byAgent = Object.fromEntries(reports.map((r) => [r.details.children[0].agent, r.details.children[0]]));
    expect(byAgent.editor.status).toBe("done");
    expect(byAgent.writer.status).toBe("error");
    expect(byAgent.writer.summary).toMatch(/loop guard/i);
  });

  it("A07-M9: a child the loop guard ended settles as an error that names the loop", async () => {
    const { run } = setup((n, model) => (n <= 8 ? toolTurn(model, `c${n}`) : textTurn(model, "finally")));
    const child = await run({ agent: "editor", task: "read the missing note" }, 1);
    expect(child.status).toBe("error");
    expect(child.summary).toMatch(/loop guard/i);
  });

  it("A07-M9: a continued child starts with a fresh streak", async () => {
    // Calls 1-4 loop (the guard fires at 4). The continue repeats the same call 3 times, which is below the limit.
    const { run, calls } = setup((n, model) => (n <= 7 ? toolTurn(model, `c${n}`) : textTurn(model, "complete report")));
    const first = await run({ agent: "editor", task: "read the missing note" }, 1);
    expect(first.status).toBe("error");
    const second = await run({ action: "continue", id: first.childId, task: "try again" }, 2);
    expect(calls()).toBe(8);
    expect(second.status).toBe("done");
  });

  it("A07-M9: a child that ended on an error also starts its continue with a fresh streak", async () => {
    // Three identical batches, then a provider error; the continue repeats the same call 3 times and then answers.
    const { run, calls } = setup((n, model) =>
      n <= 3 || (n >= 5 && n <= 7)
        ? toolTurn(model, `c${n}`)
        : n === 4
          ? { ...textTurn(model, "", "error"), errorMessage: "provider failed" }
          : textTurn(model, "complete report"),
    );
    const first = await run({ agent: "editor", task: "read the missing note" }, 1);
    expect(first.status).toBe("error");
    const second = await run({ action: "continue", id: first.childId, task: "try again" }, 2);
    expect(calls()).toBe(8);
    expect(second.status).toBe("done");
  });

  it("A07-M21: a child cut off at the output limit settles as an error that names the limit", async () => {
    const { run } = setup((_n, model) => textTurn(model, "partial findings cut mid-sentence", "length"));
    const child = await run({ agent: "editor", task: "find X" }, 1);
    expect(child.status).toBe("error");
    expect(child.summary).toMatch(/output length limit/i);
  });

  it("A07-M21: a cut-off reply that the model then finished is a finished report", async () => {
    const { run } = setup((n, model) => (n === 1 ? toolTurn(model, "c1", "length") : textTurn(model, "complete report")));
    const child = await run({ agent: "editor", task: "find X" }, 1);
    expect(child.status).toBe("done");
  });

  it("A07-M21: a continued child is judged on its own run, not on the earlier cut-off", async () => {
    const { run } = setup((n, model) => (n === 1 ? textTurn(model, "cut", "length") : textTurn(model, "complete report")));
    const first = await run({ agent: "editor", task: "find X" }, 1);
    expect(first.status).toBe("error");
    const second = await run({ action: "continue", id: first.childId, task: "go on" }, 2);
    expect(second.status).toBe("done");
  });
});

describe("what the parent learns from a child", () => {
  it("A07-M20: a failed child passes up the text it had written", async () => {
    const { run, reports } = setup((_n, model) => ({ ...textTurn(model, "found two of the notes", "error"), errorMessage: "provider failed" }));
    await run({ agent: "editor", task: "find X" }, 1);
    expect(reports[0].text).toContain("provider failed");
    expect(reports[0].text).toContain("found two of the notes");
  });

  it("R-1: a child that read more files than are cited says the list is cut", async () => {
    const reads = (model: Model<"openai-completions">, count: number) =>
      assistant(model, Array.from({ length: count }, (_, i) => ({ type: "toolCall" as const, id: `r${i}`, name: "read", arguments: { path: `Notes/${i}.md` } })), "toolUse");
    for (const [count, cut] of [[21, true], [20, false]] as const) {
      const { app, vault } = vaultBackedApp();
      await vault.createFolder("Notes");
      for (let i = 0; i < count; i += 1) await vault.create(`Notes/${i}.md`, "x");
      const { run, reports } = setup((n, model) => (n === 1 ? reads(model, count) : textTurn(model, "done")), app);
      await run({ agent: "editor", task: "read them all" }, 1);
      expect(reports[0].text.includes("only the first 20 are cited")).toBe(cut);
    }
  });
});
