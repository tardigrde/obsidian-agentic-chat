import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { RunGrant } from "../../../src/agent/decide";
import type { ApprovalAuditInput } from "../../../src/agent/action-audit-log";
import { setPerToolApproval } from "../../../src/agent/approval";
import { AgentToolCallController, type ScriptCallGateDecision } from "../../../src/agent/tool-call-controller";
import type { AgentMode } from "../../../src/agent/modes";
import { HostCalls, type ScriptCallGate } from "../../../src/codemode/host-calls";
import { MAX_FETCHES, MAX_HOST_CALLS, MAX_IMPORTS, MAX_REFUSED_CALLS, MAX_WEB_SEARCHES } from "../../../src/codemode/limits";
import { withScriptData } from "../../../src/tools/result";
import { wrapToolOutput } from "../../../src/tools/tool-output-wrapper";
import { SubagentRegistry } from "../../../src/tools/subagent-tool";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { vaultBackedApp } from "../../support/agent-service-harness";

type Executed = { name: string; id: string; args: unknown };

function fakeTool(name: string, executed: Executed[], result: (args: Record<string, unknown>) => AgentToolResult<unknown> = () => ({ content: [{ type: "text", text: `${name} ok` }], details: {} })): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: Type.Object({ path: Type.Optional(Type.String()), query: Type.Optional(Type.String()), url: Type.Optional(Type.String()) }),
    execute: async (id, args) => {
      executed.push({ name, id, args });
      return result(args as Record<string, unknown>);
    },
  } as AgentTool;
}

function grant(declared: string[], approved: string[] = []): RunGrant {
  return { declared: new Set(declared), approved: new Set(approved) };
}

/** A gate that records the order of events and answers from a table. */
function recordingGate(events: string[], answer: (toolName: string) => ScriptCallGateDecision = () => undefined): ScriptCallGate {
  return {
    gateScriptCall: async (context) => {
      events.push(`gate:${context.toolCall.name}:${context.toolCall.id}`);
      return answer(context.toolCall.name);
    },
    afterToolCall: async (context) => {
      events.push(`after:${context.toolCall.id}`);
      return undefined;
    },
  };
}

function hostCalls(tools: AgentTool[], runGrant: RunGrant, gate: ScriptCallGate): HostCalls {
  return new HostCalls({ toolCallId: "call-7", tools: new Map(tools.map((tool) => [tool.name, tool])), runGrant, gate });
}

const signal = new AbortController().signal;

describe("script host calls", () => {
  it("ends the run after too many refused calls, and keeps the records bounded (I-8)", async () => {
    let runaways = 0;
    const calls = new HostCalls({ toolCallId: "call-7", tools: new Map(), runGrant: grant([]), gate: recordingGate([]), onRunaway: () => (runaways += 1) });
    for (let index = 0; index < MAX_REFUSED_CALLS + 50; index += 1) await calls.call("read", {}, signal);
    expect(runaways).toBe(1);
    expect(calls.records).toHaveLength(MAX_REFUSED_CALLS + 1);
    expect(await calls.call("read", {}, signal)).toEqual({ ok: false, error: "Stopped: the script made too many refused calls." });
  });

  it("fails a result too large for a script: a read over the size limit, an MCP result moved to an artifact", async () => {
    const executed: Executed[] = [];
    const read = fakeTool("read", executed, () => ({ content: [{ type: "text", text: "Big.md is too large. Read it in parts." }], details: { path: "Big.md", tooLarge: true } }));
    const dump = fakeTool("mcp__srv__dump", executed, () => ({ content: [{ type: "text", text: "Stored as artifact a-1." }], details: { isError: false, artifactId: "a-1", structuredContentStored: true } }));
    const calls = hostCalls([read, dump], grant(["read", "mcp__srv__dump"]), recordingGate([]));
    expect(await calls.call("read", { path: "Big.md" }, signal)).toEqual({ ok: false, error: "TooLarge: Big.md is too large. Read it in parts." });
    expect(await calls.call("mcp__srv__dump", {}, signal)).toEqual({ ok: false, error: "TooLarge: the result of tools.mcp__srv__dump is too large for a script; ask for less." });
  });

  it("passes every call through the gate before the tool runs, with a run_script id (I-2)", async () => {
    const events: string[] = [];
    const executed: Executed[] = [];
    const read = fakeTool("read", executed);
    const execute = read.execute.bind(read);
    read.execute = async (...args) => {
      events.push("execute");
      return execute(...args);
    };
    const calls = hostCalls([read], grant(["read"]), recordingGate(events));

    const reply = await calls.call("read", { path: "A.md" }, signal);

    expect(reply).toEqual({ ok: true, value: { text: "read ok" } });
    expect(events).toEqual(["gate:read:run_script:call-7:1", "execute", "after:run_script:call-7:1"]);
    expect(executed[0]?.id).toBe("run_script:call-7:1");
  });

  it("never runs a tool the script did not declare (I-3)", async () => {
    const events: string[] = [];
    const executed: Executed[] = [];
    const calls = hostCalls([fakeTool("read", executed), fakeTool("web_search", executed)], grant(["read"]), recordingGate(events));

    const reply = await calls.call("web_search", { query: "q" }, signal);

    expect(reply).toEqual({ ok: false, error: "NotDeclared: tools.web_search is not in this script's tools list." });
    expect(executed).toEqual([]);
    expect(events).toEqual([]);
  });

  it("maps a gate block to the error kind and never runs the tool", async () => {
    const executed: Executed[] = [];
    const reasons: Record<string, ScriptCallGateDecision> = {
      read: { block: true, reason: "Private/Secret.md is private.", cause: "private-path" },
      vault_inspect: { block: true, reason: "This path is not allowed. ../x", cause: "bad-path" },
      mcp__srv__lookup: { block: true, reason: 'The "mcp__srv__lookup" tool call was denied because a script cannot ask you for approval.', cause: "cannot-ask" },
    };
    const tools = ["read", "vault_inspect", "mcp__srv__lookup"].map((name) => fakeTool(name, executed));
    const calls = hostCalls(tools, grant(Object.keys(reasons)), recordingGate([], (name) => reasons[name]));

    expect(await calls.call("read", { path: "Private/Secret.md" }, signal)).toEqual({ ok: false, error: "PrivatePath: Private/Secret.md is private." });
    expect(await calls.call("vault_inspect", { path: "../x" }, signal)).toEqual({ ok: false, error: "BadPath: This path is not allowed. ../x" });
    expect(await calls.call("mcp__srv__lookup", {}, signal)).toMatchObject({ ok: false, error: expect.stringMatching(/^Denied: /) });
    expect(executed).toEqual([]);
  });

  it("rejects arguments the tool schema refuses before the gate", async () => {
    const events: string[] = [];
    const executed: Executed[] = [];
    const calls = hostCalls([fakeTool("read", executed)], grant(["read"]), recordingGate(events));

    const reply = await calls.call("read", { path: { nested: true } }, signal);

    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/^BadArgs: Validation failed for tool "read"/) });
    expect(reply.ok === false && reply.error).not.toContain("Received arguments");
    expect(events).toEqual([]);
    expect(executed).toEqual([]);
  });

  it("gives the text without untrusted markers, the script data, and MCP structured content", async () => {
    const executed: Executed[] = [];
    const read = fakeTool("read", executed, () => withScriptData({ content: [{ type: "text", text: wrapToolOutput("note body", "read") }], details: { path: "A.md" } }, { path: "A.md", content: "note body" }));
    const mcp = fakeTool("mcp__srv__lookup", executed, () => ({ content: [{ type: "text", text: "rows" }], details: { isError: false, structuredContent: { rows: [1, 2] } } }));
    const calls = hostCalls([read, mcp], grant(["read", "mcp__srv__lookup"]), recordingGate([]));

    expect(await calls.call("read", { path: "A.md" }, signal)).toEqual({ ok: true, value: { text: "note body", data: { path: "A.md", content: "note body" } } });
    expect(await calls.call("mcp__srv__lookup", {}, signal)).toEqual({ ok: true, value: { text: "rows", data: { rows: [1, 2] } } });
  });

  it("turns a thrown tool error and an MCP error result into ToolFailed", async () => {
    const executed: Executed[] = [];
    const broken = fakeTool("read", executed, () => {
      throw new Error("File not found: Missing.md");
    });
    const remote = fakeTool("mcp__srv__lookup", executed, () => ({ content: [{ type: "text", text: "quota exceeded" }], details: { isError: true } }));
    const calls = hostCalls([broken, remote], grant(["read", "mcp__srv__lookup"]), recordingGate([]));

    expect(await calls.call("read", { path: "Missing.md" }, signal)).toEqual({ ok: false, error: "ToolFailed: File not found: Missing.md" });
    expect(await calls.call("mcp__srv__lookup", {}, signal)).toEqual({ ok: false, error: "ToolFailed: quota exceeded" });
    expect(calls.records).toEqual([
      { tool: "read", ok: false, kind: "ToolFailed" },
      { tool: "mcp__srv__lookup", ok: false, kind: "ToolFailed" },
    ]);
  });

  it("caps calls, web searches, and page fetches per run (I-8)", async () => {
    const executed: Executed[] = [];
    const tools = ["read", "web_search", "fetch_url"].map((name) => fakeTool(name, executed));
    const searches = hostCalls(tools, grant(["read", "web_search", "fetch_url"]), recordingGate([]));
    for (let index = 0; index < MAX_WEB_SEARCHES; index += 1) expect((await searches.call("web_search", { query: `q${index}` }, signal)).ok).toBe(true);
    expect(await searches.call("web_search", { query: "one more" }, signal)).toEqual({ ok: false, error: `TooManyWebSearches: a script can make at most ${MAX_WEB_SEARCHES} web searches.` });

    const fetches = hostCalls(tools, grant(["fetch_url"]), recordingGate([]));
    for (let index = 0; index < MAX_FETCHES; index += 1) expect((await fetches.call("fetch_url", { url: `https://a.example/${index}` }, signal)).ok).toBe(true);
    expect(await fetches.call("fetch_url", { url: "https://a.example/more" }, signal)).toMatchObject({ ok: false, error: expect.stringMatching(/^TooManyFetches: /) });

    const imports = hostCalls([fakeTool("import_document", executed)], grant(["import_document"]), recordingGate([]));
    for (let index = 0; index < MAX_IMPORTS; index += 1) expect((await imports.call("import_document", { path: `${index}.pdf` }, signal)).ok).toBe(true);
    expect(await imports.call("import_document", { path: "more.pdf" }, signal)).toMatchObject({ ok: false, error: expect.stringMatching(/^TooManyImports: /) });

    const reads = hostCalls(tools, grant(["read"]), recordingGate([]));
    for (let index = 0; index < MAX_HOST_CALLS; index += 1) await reads.call("read", { path: `N${index}.md` }, signal);
    expect(await reads.call("read", { path: "one-more.md" }, signal)).toMatchObject({ ok: false, error: expect.stringMatching(/^TooManyCalls: /) });
  });

  it("answers Stopped once the run is aborted", async () => {
    const stop = new AbortController();
    stop.abort();
    const executed: Executed[] = [];
    const calls = hostCalls([fakeTool("read", executed)], grant(["read"]), recordingGate([]));
    expect(await calls.call("read", { path: "A.md" }, stop.signal)).toEqual({ ok: false, error: "Stopped: the run was stopped." });
    expect(executed).toEqual([]);
  });
});

describe("script calls through the real controller (I-2, I-4, I-5)", () => {
  function controller(options: { settings?: AgenticChatSettings; mode?: AgentMode; tools: AgentTool[]; isPathIgnored?: (path: string) => boolean }) {
    const audits: ApprovalAuditInput[] = [];
    const cards: string[] = [];
    let settings = options.settings ?? { ...DEFAULT_SETTINGS, approval: { ...DEFAULT_SETTINGS.approval } };
    const instance = new AgentToolCallController({
      app: vaultBackedApp().app,
      getSettings: () => settings,
      getMode: () => options.mode ?? "safe",
      confirmToolCall: async (request) => {
        cards.push(request.toolName);
        return { approved: true, remember: false };
      },
      getTools: () => options.tools,
      onUndoApplied: () => undefined,
      recordApproval: (input) => {
        audits.push(input);
      },
      subagentRegistry: new SubagentRegistry(),
      ...(options.isPathIgnored ? { isPathIgnored: options.isPathIgnored } : {}),
    });
    return { instance, audits, cards, setSettings: (next: AgenticChatSettings) => (settings = next) };
  }

  it("blocks a private path with the controller's reason and no content", async () => {
    const executed: Executed[] = [];
    const read = fakeTool("read", executed, () => ({ content: [{ type: "text", text: "SECRET BODY" }], details: {} }));
    const { instance } = controller({ tools: [read], isPathIgnored: (path) => path.startsWith("Private/") });
    const calls = hostCalls([read], grant(["read"]), instance);

    const reply = await calls.call("read", { path: "Private/Plan.md" }, signal);

    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/^PrivatePath: /) });
    expect(JSON.stringify(reply)).not.toContain("SECRET BODY");
    expect(executed).toEqual([]);
  });

  it("allows an asking tool that the script card approved, and audits why, without a card", async () => {
    const executed: Executed[] = [];
    const mcp = fakeTool("mcp__srv__lookup", executed);
    const { instance, audits, cards } = controller({ tools: [mcp] });
    const calls = hostCalls([mcp], grant(["mcp__srv__lookup"], ["mcp__srv__lookup"]), instance);

    expect(await calls.call("mcp__srv__lookup", {}, signal)).toEqual({ ok: true, value: { text: "mcp__srv__lookup ok" } });
    expect(cards).toEqual([]);
    expect(audits).toEqual([expect.objectContaining({ decision: "auto-approved", toolCallId: "run_script:call-7:1", reason: "Approved on the script card." })]);
  });

  it("denies an asking tool that the run grant does not cover, without a card", async () => {
    const executed: Executed[] = [];
    const mcp = fakeTool("mcp__srv__lookup", executed);
    const { instance, cards } = controller({ tools: [mcp] });
    const calls = hostCalls([mcp], grant(["mcp__srv__lookup"]), instance);

    const reply = await calls.call("mcp__srv__lookup", {}, signal);

    expect(reply).toEqual({ ok: false, error: 'Denied: The "mcp__srv__lookup" tool call was denied because a script cannot ask you for approval.' });
    expect(cards).toEqual([]);
    expect(executed).toEqual([]);
  });

  it("denies the rest of a run after a setting changes to Deny mid-run", async () => {
    const executed: Executed[] = [];
    const web = fakeTool("web_search", executed);
    const { instance, setSettings } = controller({ tools: [web] });
    const calls = hostCalls([web], grant(["web_search"]), instance);
    expect((await calls.call("web_search", { query: "first" }, signal)).ok).toBe(true);

    const denied = { ...DEFAULT_SETTINGS, approval: { ...DEFAULT_SETTINGS.approval } };
    setPerToolApproval(denied.approval, "web_search", "deny");
    setSettings(denied);

    expect(await calls.call("web_search", { query: "second" }, signal)).toEqual({ ok: false, error: 'Denied: The "web_search" tool is disabled by your approval settings.' });
    expect(executed.map((call) => (call.args as { query: string }).query)).toEqual(["first"]);
  });
});
