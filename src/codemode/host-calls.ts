import { runToolCall, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { BlockCause, RunGrant } from "../agent/decide";
import type { AfterToolCallContext, BeforeToolCallContext, ScriptCallGateDecision } from "../agent/tool-approval-types";
import { MCP_TOOL_PREFIX } from "../mcp/tool-names";
import { scriptDataOf, toolResult } from "../tools/result";
import { TOOL_OUTPUT_BEGIN_PREFIX, unwrapToolOutput } from "../tools/tool-output-wrapper";
import { ChangeList, changeTarget, isChangeTool, type PlannedChange } from "./change-list";
import { MAX_CHANGES, MAX_DOWNLOADS, MAX_ERROR_TEXT_CHARS, MAX_FETCHES, MAX_HOST_CALLS, MAX_IMPORTS, MAX_MESSAGE_BYTES, MAX_REFUSED_CALLS, MAX_WEB_SEARCHES } from "./limits";
import { jsonBytes } from "./protocol";
import { RUN_SCRIPT_TOOL_NAME } from "./scriptable-tools";
import type { HostCallReply } from "./script-runner";

/**
 * The only place where a script's call reaches a tool. Each call runs the
 * same steps as a model call (`runToolCall`: argument checks, the controller
 * gate, the tool, `afterToolCall`), so the bad-path, private-path, and ladder
 * rules are the ones a discrete call gets.
 */

export interface ScriptCallGate {
  /** `planned`: the call passed its checks when the script planned it. */
  gateScriptCall(context: BeforeToolCallContext, runGrant: RunGrant, signal?: AbortSignal, planned?: boolean): Promise<ScriptCallGateDecision>;
  afterToolCall(context: AfterToolCallContext): Promise<{ details?: unknown; isError?: boolean } | undefined>;
  /** Absent for a script that can only read. */
  changes?: ScriptChangeGate;
}

export type ScriptChangeCheck = { block: NonNullable<ScriptCallGateDecision> } | Pick<PlannedChange, "state" | "overwrites">;

export interface ScriptChangeGate {
  /** The path as the tools read it, or undefined when they refuse it. */
  plainPath(path: string): string | undefined;
  /** Every check of the real call. It changes nothing. */
  check(context: BeforeToolCallContext, signal?: AbortSignal): Promise<ScriptChangeCheck>;
  /** Why a planned change must not be made any more, or null. */
  changedSince(change: PlannedChange): Promise<string | null>;
  /** Forget what `check` recorded for changes that will not be made. */
  drop(changes: readonly PlannedChange[]): void;
  /** One undo for all changes of this run; false when they stay single undos. */
  group(toolCallId: string): boolean;
  /** "Allow small script edits in this chat" was chosen. */
  smallEditsAllowed(): boolean;
}

export interface HostCallsOptions {
  /** The `run_script` call; its inner calls get `run_script:<id>:<seq>`. */
  toolCallId: string;
  /** Each declared tool, by name, as the script calls it. */
  tools: ReadonlyMap<string, AgentTool>;
  runGrant: RunGrant;
  gate: ScriptCallGate;
  /** The declared MCP tools that change something: they only plan, like the change tools. */
  plannedMcp?: ReadonlySet<string>;
  /** Called once when the program keeps calling after it was refused; the caller ends the run. */
  onRunaway?: () => void;
}

export interface HostCallRecord {
  tool: string;
  ok: boolean;
  kind?: string;
}

const KIND_BY_CAUSE: Record<BlockCause, string> = {
  stopped: "Stopped",
  "bad-path": "BadPath",
  "private-path": "PrivatePath",
  impossible: "ToolFailed",
  refused: "Denied",
  policy: "Denied",
  "cannot-ask": "Denied",
};

/** The hooks read only the call; this stands in for the model message a discrete call has. */
const SCRIPT_MESSAGE: AssistantMessage = {
  role: "assistant",
  content: [],
  api: "openai-completions",
  provider: "openrouter",
  model: RUN_SCRIPT_TOOL_NAME,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "toolUse",
  timestamp: 0,
};

interface ScriptCallHooks {
  before: (args: unknown, signal?: AbortSignal) => Promise<ScriptCallGateDecision>;
  after?: (context: { isError: boolean; result: AgentToolResult<unknown> }) => ReturnType<ScriptCallGate["afterToolCall"]>;
}

/** One call through the same steps as a model call. `gated` is false when the arguments did not pass the tool's schema. */
export async function runScriptCall(
  instance: AgentTool,
  id: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  hooks: ScriptCallHooks,
): Promise<{ gated: boolean; gate: ScriptCallGateDecision; isError: boolean; result: AgentToolResult<unknown>; text: string }> {
  const seen: { gated: boolean; gate: ScriptCallGateDecision } = { gated: false, gate: undefined };
  const outcome = await runToolCall(
    { type: "toolCall", id, name: instance.name, arguments: args as AssistantToolArguments },
    {
      tools: [instance],
      assistantMessage: SCRIPT_MESSAGE,
      context: { messages: [], tools: [instance] },
      signal,
      beforeToolCall: async (context, hookSignal) => {
        seen.gated = true;
        seen.gate = await hooks.before(context.args, hookSignal);
        return seen.gate;
      },
      afterToolCall: async (context) => hooks.after?.({ isError: context.isError, result: context.result }),
    },
  );
  return { ...seen, isError: outcome.isError, result: outcome.result, text: unwrapToolOutput(textOf(outcome.result)) };
}

export class HostCalls {
  /** What the script wants to change; nothing of it is done while the script runs. */
  readonly changes: ChangeList;
  private changeCalls = 0;
  private seq = 0;
  private webSearches = 0;
  private fetches = 0;
  private imports = 0;
  private refused = 0;
  private readonly calls: HostCallRecord[] = [];

  constructor(private readonly options: HostCallsOptions) {
    this.changes = new ChangeList((path) => options.gate.changes?.plainPath(path));
  }

  /** Every call the program made, in order, with its outcome. */
  get records(): readonly HostCallRecord[] {
    return this.calls;
  }

  async call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<HostCallReply> {
    if (this.refused > MAX_REFUSED_CALLS) return { ok: false, error: "Stopped: the script made too many refused calls." };
    const instance = this.options.tools.get(tool);
    if (!instance || !this.options.runGrant.declared.has(tool)) return this.refuse(tool, "NotDeclared", `tools.${tool} is not in this script's tools list.`);
    const cap = this.capFor(tool);
    if (cap) return this.refuse(tool, cap.kind, cap.message);
    if (this.plans(tool)) return await this.plan(instance, args, signal);
    this.seq += 1;
    if (tool === "web_search") this.webSearches += 1;
    if (tool === "fetch_url") this.fetches += 1;
    if (tool === "import_document") this.imports += 1;
    const id = `${RUN_SCRIPT_TOOL_NAME}:${this.options.toolCallId}:${this.seq}`;
    const outcome = await runScriptCall(instance, id, args, signal, {
      before: (checked, hookSignal) => this.options.gate.gateScriptCall({ toolCall: { id, name: tool }, args: checked, tool: instance }, this.options.runGrant, hookSignal),
      after: (context) => this.options.gate.afterToolCall({ toolCall: { id, name: tool }, ...context }),
    });
    const refused = this.callProblem(tool, outcome, signal);
    if (refused) return refused;
    const text = outcome.text;
    if (remoteError(tool, outcome.result)) return this.fail(tool, "ToolFailed", remoteErrorText(text));
    if (outcome.isError) return this.fail(tool, "ToolFailed", text);
    const tooLarge = tooLargeReason(tool, outcome.result, text);
    if (tooLarge) return this.fail(tool, "TooLarge", tooLarge);
    const data = dataOf(tool, outcome.result);
    const value = data === undefined ? { text } : { text, data };
    if ((jsonBytes(value) ?? Infinity) > MAX_MESSAGE_BYTES) return this.fail(tool, "TooLarge", `the result of tools.${tool} is too large for a script; ask for less.`);
    this.calls.push({ tool, ok: true });
    return { ok: true, value };
  }

  private plans(tool: string): boolean {
    return isChangeTool(tool) || this.options.plannedMcp?.has(tool) === true;
  }

  /** A change tool: checked like the real call, then added to the list. */
  private async plan(instance: AgentTool, given: Record<string, unknown>, signal: AbortSignal): Promise<HostCallReply> {
    const tool = instance.name;
    const gate = this.options.gate.changes;
    if (!gate) return this.refuse(tool, "NotDeclared", `this script cannot call ${tool}.`);
    this.changeCalls += 1;
    const outside = isChangeTool(tool) ? undefined : instance.label;
    const placed = outside === undefined ? this.changes.place(tool, given) : { args: given };
    if ("refused" in placed) return this.fail(tool, "Refused", placed.refused);
    const id = `${RUN_SCRIPT_TOOL_NAME}:${this.options.toolCallId}:change-${this.changeCalls}`;
    let planned: PlannedChange | undefined;
    const outcome = await runScriptCall({ ...instance, execute: async () => toolResult("Planned.") }, id, placed.args, signal, {
      before: async (checked, hookSignal) => {
        const args = checked as Record<string, unknown>;
        const result = await gate.check({ toolCall: { id, name: tool }, args, tool: instance }, hookSignal);
        if ("block" in result) return result.block;
        planned = { id, tool, args, ...result, ...(outside === undefined ? {} : { outside }) };
        return undefined;
      },
    });
    const noChange = outcome.gate?.cause === "impossible" && outcome.gate.reason.startsWith("No change: ");
    if (noChange && !signal.aborted) return this.planReply(tool, outcome.gate?.reason ?? "", { planned: false });
    const refused = this.callProblem(tool, outcome, signal);
    if (refused || !planned) {
      if (planned) gate.drop([planned]);
      return refused ?? this.fail(tool, "ToolFailed", outcome.text);
    }
    this.changes.add(planned);
    if (outside !== undefined) {
      this.calls.push({ tool, ok: true });
      // Not an object: a program that reads a field of the answer stops, so "undefined" never gets into a note.
      return { ok: true, value: null };
    }
    return this.planReply(tool, `Planned: ${tool} ${changeTarget(planned)}. Nothing is changed yet.`, { planned: true });
  }

  private planReply(tool: string, text: string, data: { planned: boolean }): HostCallReply {
    this.calls.push({ tool, ok: true });
    return { ok: true, value: { text, data } };
  }

  /** The reply for a call that did not run or failed, or undefined. */
  private callProblem(tool: string, outcome: Awaited<ReturnType<typeof runScriptCall>>, signal: AbortSignal): HostCallReply | undefined {
    if (signal.aborted) return this.fail(tool, "Stopped", "the run was stopped.");
    // The call failed its argument check: the gate never saw it.
    if (!outcome.gated) return this.fail(tool, "BadArgs", outcome.text.split("\n\nReceived arguments")[0]);
    if (outcome.gate?.block) return this.fail(tool, KIND_BY_CAUSE[outcome.gate.cause], outcome.gate.reason);
    return undefined;
  }

  private capFor(tool: string): { kind: string; message: string } | undefined {
    if (this.plans(tool)) {
      if (this.changeCalls >= MAX_CHANGES) return { kind: "TooManyChanges", message: `a script can plan at most ${MAX_CHANGES} changes.` };
      if (tool === "download_file" && this.changes.downloads >= MAX_DOWNLOADS) return { kind: "TooManyDownloads", message: `a script can download at most ${MAX_DOWNLOADS} files.` };
      return undefined;
    }
    if (this.seq >= MAX_HOST_CALLS) return { kind: "TooManyCalls", message: `a script can make at most ${MAX_HOST_CALLS} tool calls.` };
    if (tool === "web_search" && this.webSearches >= MAX_WEB_SEARCHES) {
      return { kind: "TooManyWebSearches", message: `a script can make at most ${MAX_WEB_SEARCHES} web searches.` };
    }
    if (tool === "fetch_url" && this.fetches >= MAX_FETCHES) return { kind: "TooManyFetches", message: `a script can fetch at most ${MAX_FETCHES} pages.` };
    if (tool === "import_document" && this.imports >= MAX_IMPORTS) return { kind: "TooManyImports", message: `a script can import at most ${MAX_IMPORTS} documents.` };
    return undefined;
  }

  /** A refusal costs no tool run, so a loop can make many; past the limit the run ends. */
  private refuse(tool: string, kind: string, reason: string): HostCallReply {
    this.refused += 1;
    if (this.refused > MAX_REFUSED_CALLS) this.options.onRunaway?.();
    return this.fail(tool, kind, reason);
  }

  private fail(tool: string, kind: string, reason: string): HostCallReply {
    this.calls.push({ tool, ok: false, kind });
    return { ok: false, error: `${kind}: ${reason}`.slice(0, MAX_ERROR_TEXT_CHARS) };
  }
}

type AssistantToolArguments = Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"];

/** The server's own error text: for the model, a notice stands before the untrusted-output wrapper. */
function remoteErrorText(text: string): string {
  return unwrapToolOutput(text.slice(Math.max(0, text.indexOf(TOOL_OUTPUT_BEGIN_PREFIX))));
}

function textOf(result: AgentToolResult<unknown>): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * A result the script cannot use as data: `read` refused a large note (its text is the guidance), or an
 * MCP result was moved to an artifact or cut, so its structured content is gone.
 */
function tooLargeReason(tool: string, result: AgentToolResult<unknown>, text: string): string | undefined {
  const details = result.details as { tooLarge?: unknown; artifactId?: unknown; truncated?: unknown } | undefined;
  if (details?.tooLarge === true) return text;
  if (tool.startsWith(MCP_TOOL_PREFIX) && (details?.artifactId !== undefined || details?.truncated === true)) {
    return `the result of tools.${tool} is too large for a script; ask for less.`;
  }
  return undefined;
}

/** What an MCP server answered, as short as possible: its structured content says all, and the text repeats it. */
export function remoteAnswer(tool: string, result: AgentToolResult<unknown>, text: string): string {
  if (remoteError(tool, result)) return remoteErrorText(text);
  const data = dataOf(tool, result);
  return data === undefined ? text : JSON.stringify(data);
}

/** An MCP server can answer with an error result instead of failing the call. */
export function remoteError(tool: string, result: AgentToolResult<unknown>): boolean {
  return tool.startsWith(MCP_TOOL_PREFIX) && (result.details as { isError?: unknown } | undefined)?.isError === true;
}

/** The structured output: the tool's script data, or an MCP server's `structuredContent`. Plain JSON only. */
function dataOf(tool: string, result: AgentToolResult<unknown>): unknown {
  const data = scriptDataOf(result) ?? (tool.startsWith(MCP_TOOL_PREFIX) ? (result.details as { structuredContent?: unknown } | undefined)?.structuredContent : undefined);
  if (data === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(data)) as unknown;
  } catch {
    return undefined;
  }
}
