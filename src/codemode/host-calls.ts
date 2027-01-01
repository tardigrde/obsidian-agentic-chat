import { runToolCall, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { BlockCause, RunGrant } from "../agent/decide";
import type { AfterToolCallContext, BeforeToolCallContext, ScriptCallGateDecision } from "../agent/tool-call-controller";
import { MCP_TOOL_PREFIX } from "../mcp/tool-names";
import { scriptDataOf } from "../tools/result";
import { TOOL_OUTPUT_BEGIN_PREFIX, unwrapToolOutput } from "../tools/tool-output-wrapper";
import { MAX_ERROR_TEXT_CHARS, MAX_FETCHES, MAX_HOST_CALLS, MAX_IMPORTS, MAX_MESSAGE_BYTES, MAX_REFUSED_CALLS, MAX_WEB_SEARCHES } from "./limits";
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
  gateScriptCall(context: BeforeToolCallContext, runGrant: RunGrant, signal?: AbortSignal): Promise<ScriptCallGateDecision>;
  afterToolCall(context: AfterToolCallContext): Promise<{ details?: unknown; isError?: boolean } | undefined>;
}

export interface HostCallsOptions {
  /** The `run_script` call; its inner calls get `run_script:<id>:<seq>`. */
  toolCallId: string;
  /** Each declared tool, by name, as the script calls it. */
  tools: ReadonlyMap<string, AgentTool>;
  runGrant: RunGrant;
  gate: ScriptCallGate;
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

export class HostCalls {
  private seq = 0;
  private webSearches = 0;
  private fetches = 0;
  private imports = 0;
  private refused = 0;
  private readonly calls: HostCallRecord[] = [];

  constructor(private readonly options: HostCallsOptions) {}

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
    this.seq += 1;
    if (tool === "web_search") this.webSearches += 1;
    if (tool === "fetch_url") this.fetches += 1;
    if (tool === "import_document") this.imports += 1;
    const id = `${RUN_SCRIPT_TOOL_NAME}:${this.options.toolCallId}:${this.seq}`;
    const seen: { gated: boolean; gate: ScriptCallGateDecision } = { gated: false, gate: undefined };
    const outcome = await runToolCall(
      { type: "toolCall", id, name: tool, arguments: args as AssistantToolArguments },
      {
        tools: [instance],
        assistantMessage: SCRIPT_MESSAGE,
        context: { messages: [], tools: [instance] },
        signal,
        beforeToolCall: async (context, hookSignal) => {
          seen.gated = true;
          seen.gate = await this.options.gate.gateScriptCall({ toolCall: { id, name: tool }, args: context.args, tool: instance }, this.options.runGrant, hookSignal);
          return seen.gate;
        },
        afterToolCall: (context) => this.options.gate.afterToolCall({ toolCall: { id, name: tool }, isError: context.isError, result: context.result }),
      },
    );
    if (signal.aborted) return this.fail(tool, "Stopped", "the run was stopped.");
    const text = unwrapToolOutput(textOf(outcome.result));
    // The call failed its argument check: the gate never saw it.
    if (!seen.gated) return this.fail(tool, "BadArgs", text.split("\n\nReceived arguments")[0]);
    if (seen.gate?.block) return this.fail(tool, KIND_BY_CAUSE[seen.gate.cause], seen.gate.reason);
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

  private capFor(tool: string): { kind: string; message: string } | undefined {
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

/** An MCP server can answer with an error result instead of failing the call. */
function remoteError(tool: string, result: AgentToolResult<unknown>): boolean {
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
