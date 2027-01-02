import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";
import type { DeclaredToolDecision, RunGrant } from "../agent/decide";
import { SCRIPT_STOPPED_REASON } from "../agent/denied-results";
import type { ToolApprovalRequest, ToolGateDecision } from "../agent/tool-approval-types";
import { textContent, toolResult, untrustedToolResult } from "../tools/result";
import { SMALL_SCRIPT_EDITS_GRANT, changeTarget, countsText, isChangeTool, type ChangeList, type PlannedChange } from "./change-list";
import { HostCalls, type HostCallRecord, type ScriptCallGate } from "./host-calls";
import { answersText, changeReportText, makeChanges, type ChangeReport } from "./make-changes";
import { RUN_SCRIPT_DESCRIPTION } from "./prompt";
import { MAX_DECLARED_TOOLS, MAX_REFUSED_CALLS, MAX_RESULT_CHARS, MAX_SOURCE_CHARS, MAX_SUMMARY_CHARS, TIMEOUT_MS } from "./limits";
import { scriptToolRow, type ScriptApprovalPreview, type ScriptToolFacts } from "./script-card";
import { runScript, type ScriptRunOutcome, type ScriptRunRequest } from "./script-runner";
import { isScriptableTool, RUN_SCRIPT_TOOL_NAME } from "./scriptable-tools";

export const RUN_SCRIPT_LABEL = "Run script";

const RunScriptParameters = Type.Object({
  summary: Type.String({ description: `One sentence: what the script does (max ${MAX_SUMMARY_CHARS} characters).` }),
  tools: Type.Array(Type.String(), { description: `The real name of every tool the program calls (max ${MAX_DECLARED_TOOLS}); [] when it only calculates.` }),
  source: Type.String({ description: "Plain JavaScript. The top-level return value is the result." }),
});

type RunScriptParams = Static<typeof RunScriptParameters>;

/** `partial`: the program ended well, but not all of its changes were made. */
export type RunScriptStatus = ScriptRunOutcome["status"] | "declined" | "partial";

/** The step record of one run. Outside the 1.x contract while the experiment runs (ADR 0018). */
export interface RunScriptDetails {
  v: 1;
  status: RunScriptStatus;
  summary: string;
  tools: string[];
  durationMs: number;
  calls: number;
  failedCalls: number;
  /** The first calls, in order. */
  callLog: HostCallRecord[];
  changes?: ScriptChangeLog;
  error?: { kind: string; message: string };
  truncated?: boolean;
}

/** The changes of one run: what was planned, and what was really done. */
export interface ScriptChangeLog {
  planned: number;
  made: number;
  /** The first changes that were made, in order. */
  list: Array<{ tool: string; target: string }>;
}

const MAX_CALL_LOG = 50;
const MAX_ERROR_CHARS = 500;

export interface ScriptGate extends ScriptCallGate {
  declaredToolDecision(toolName: string, tool?: AgentTool): DeclaredToolDecision;
  confirmScriptRun(request: ToolApprovalRequest & { toolCallId: string }, grants: readonly string[], signal?: AbortSignal): Promise<ToolGateDecision>;
}

export interface RunScriptToolOptions {
  /** Read at run time: the controller can be built after the tool. */
  gate(): ScriptGate;
  /** The tools the model has now; a script can declare only these. */
  activeTools(): readonly AgentTool[];
  /** Tools that exist but are not in the active list: deferred ones, and ones the settings hide. */
  hiddenTools(): { deferred: ReadonlySet<string>; denied: ReadonlySet<string> };
  /** Script copies of tools whose shared instance keeps chat state (a `read` without the read memo). */
  scriptTools?: readonly AgentTool[];
  cardFacts?: (tool: AgentTool) => Pick<ScriptToolFacts, "webProvider" | "mcp">;
  run?: (request: ScriptRunRequest) => Promise<ScriptRunOutcome>;
  /** For an agent with fewer tools than the main one. */
  description?: string;
}

type Rejection = { kind: string; message: string };

export function createRunScriptTool(options: RunScriptToolOptions): AgentTool<typeof RunScriptParameters, RunScriptDetails> {
  const run = options.run ?? ((request: ScriptRunRequest) => runScript(request));
  return {
    name: RUN_SCRIPT_TOOL_NAME,
    label: RUN_SCRIPT_LABEL,
    description: options.description ?? RUN_SCRIPT_DESCRIPTION,
    parameters: RunScriptParameters,
    // Two scripts that change the same note at the same time would lose a change.
    executionMode: "sequential",
    execute: async (toolCallId, params, signal) => {
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      const declared = Array.isArray(params.tools) ? params.tools : [];
      const base = { summary, tools: declared };
      const rejected = limitProblem(params) ?? declaredToolProblem(declared, options);
      if (rejected) return finish(base, "rejected", { error: rejected });

      const gate = options.gate();
      const active = options.activeTools();
      // Without a change list (a script of a subagent) nothing can be planned.
      const plannedMcp = new Set(gate.changes ? declared.filter((name) => changesOutside(active.find((tool) => tool.name === name), options)) : []);
      const plans = (name: string) => isChangeTool(name) || plannedMcp.has(name);
      const decisions = new Map(declared.map((name) => [name, gate.declaredToolDecision(name, active.find((tool) => tool.name === name))]));
      // A change tool asks after the run, with the real changes on the card.
      const asked = declared.filter((name) => decisions.get(name)?.kind === "ask" && !plans(name));
      const blocked = await askBeforeRun(gate, { toolCallId, summary, source: params.source, declared, asked, decisions }, options, signal);
      if (blocked) return finish(base, blocked.terminate ? "stopped" : "declined", { text: blocked.reason });

      const chatGranted = declared.filter((name) => isChatGrant(decisions.get(name)) && !plans(name));
      const runGrant: RunGrant = { declared: new Set(declared), approved: new Set([...asked, ...chatGranted]) };
      const tools = scriptToolMap(declared, options);
      const runaway = new AbortController();
      const hostCalls = new HostCalls({ toolCallId, tools, runGrant, gate, plannedMcp, onRunaway: () => runaway.abort() });
      const runSignal = signal ? AbortSignal.any([signal, runaway.signal]) : runaway.signal;
      const noChanges = () => gate.changes?.drop(hostCalls.changes.changes);
      const outcome = await run({ source: params.source, toolNames: declared, hostCall: (tool, args, callSignal) => hostCalls.call(tool, args, callSignal), signal: runSignal });
      if (runaway.signal.aborted && !signal?.aborted) {
        noChanges();
        return finish(base, "script-error", {
          durationMs: outcome.durationMs,
          records: hostCalls.records,
          planned: hostCalls.changes.size,
          error: { kind: "TooManyCalls", message: `the script kept calling after ${MAX_REFUSED_CALLS} refused calls, so it was ended.` },
        });
      }
      const ended = { durationMs: outcome.durationMs, records: hostCalls.records, planned: hostCalls.changes.size, plannedMcp: hostCalls.changes.changes.some((change) => change.outside !== undefined) };
      if (outcome.status !== "ok") {
        noChanges();
        return finish(base, outcome.status, { ...ended, ...(outcome.error ? { error: outcome.error } : {}) });
      }
      const result = { ...ended, value: outcome.value, truncated: outcome.truncated === true };
      if (hostCalls.changes.size === 0 || !gate.changes) return finish(base, "ok", result);

      const answer = await askForChanges(gate, toolCallId, summary, hostCalls.changes, options, signal);
      if (typeof answer === "object") {
        noChanges();
        return finish(base, answer.terminate ? "stopped" : "declined", { ...ended, text: answer.reason });
      }
      const report = await makeChanges({
        toolCallId,
        changes: hostCalls.changes.changes,
        tools,
        gate,
        changeGate: gate.changes,
        runGrant: { declared: runGrant.declared, approved: new Set(answer === "user" ? declared.filter(plans) : []) },
        signal: signal ?? new AbortController().signal,
      });
      return finish(base, report.made.length === hostCalls.changes.size ? "ok" : "partial", { ...result, report });
    },
  };
}

/** An MCP tool whose server says that it changes something. */
function changesOutside(tool: AgentTool | undefined, options: RunScriptToolOptions): boolean {
  return tool !== undefined && options.cardFacts?.(tool).mcp?.changes === true;
}

interface PendingRun {
  toolCallId: string;
  summary: string;
  source: string;
  declared: string[];
  asked: string[];
  decisions: ReadonlyMap<string, DeclaredToolDecision>;
}

/** The one card before the run, when a declared tool or the `run_script` row asks; undefined lets the run start. */
async function askBeforeRun(gate: ScriptGate, run: PendingRun, options: RunScriptToolOptions, signal?: AbortSignal): Promise<ToolGateDecision> {
  const scriptRowAsks = gate.declaredToolDecision(RUN_SCRIPT_TOOL_NAME).kind === "ask";
  if (run.asked.length === 0 && !scriptRowAsks) return undefined;
  return gate.confirmScriptRun(
    {
      toolName: RUN_SCRIPT_TOOL_NAME,
      label: RUN_SCRIPT_LABEL,
      // The audit keeps the summary and the tools; the source is in the stored call.
      args: { summary: run.summary, tools: run.declared },
      toolCallId: run.toolCallId,
      script: { ...preview(run.summary, run.source, run.declared, run.decisions, options), ...(scriptRowAsks ? { asksItself: true } : {}) },
    },
    [...run.asked, ...(scriptRowAsks ? [RUN_SCRIPT_TOOL_NAME] : [])],
    signal,
  );
}

/**
 * The card with every planned change, unless the settings (or YOLO mode) allow
 * each tool of the list, or the chat allows small lists. An "Allow in this
 * chat" for a direct tool does not count: it was given for one call at a time.
 */
async function askForChanges(
  gate: ScriptGate,
  toolCallId: string,
  summary: string,
  list: ChangeList,
  options: RunScriptToolOptions,
  signal?: AbortSignal,
): Promise<NonNullable<ToolGateDecision> | "user" | "settings"> {
  const active = options.activeTools();
  const allowed = [...new Set(list.changes.map((change) => change.tool))].every((name) => {
    const decision = gate.declaredToolDecision(name, active.find((tool) => tool.name === name));
    return decision.kind === "allow" && decision.by === "settings";
  });
  // Then each change asks the settings again: a row that the user sets to Ask meanwhile counts.
  if (allowed) return "settings";
  if (list.small && gate.changes?.smallEditsAllowed()) return "user";
  const changes = list.changes;
  const refused = await gate.confirmScriptRun(
    {
      toolName: RUN_SCRIPT_TOOL_NAME,
      label: RUN_SCRIPT_LABEL,
      // The audit keeps the counts and the first targets; each change that is made gets its own record.
      args: { summary, changes: countsText(changes), targets: changes.slice(0, MAX_CALL_LOG).map(changeText) },
      toolCallId,
      changes: { summary, changes, small: list.small },
    },
    list.small ? [SMALL_SCRIPT_EDITS_GRANT] : [],
    signal,
  );
  return refused ?? "user";
}

function changeText(change: PlannedChange): string {
  return `${change.tool} ${changeTarget(change)}`;
}

function isChatGrant(decision: DeclaredToolDecision | undefined): boolean {
  return decision?.kind === "allow" && decision.by === "chat";
}

/** The instances a script calls: the script copy of a tool first (a `read` without the read memo), else the active tool. */
function scriptToolMap(declared: readonly string[], options: RunScriptToolOptions): Map<string, AgentTool> {
  const active = options.activeTools();
  const tools = new Map<string, AgentTool>();
  for (const name of declared) {
    const tool = options.scriptTools?.find((entry) => entry.name === name) ?? active.find((entry) => entry.name === name);
    if (tool) tools.set(name, tool);
  }
  return tools;
}

function limitProblem(params: RunScriptParams): Rejection | undefined {
  const summary = typeof params.summary === "string" ? params.summary.trim() : "";
  if (!summary || summary.length > MAX_SUMMARY_CHARS) return { kind: "BadSummary", message: `summary must be one sentence of 1-${MAX_SUMMARY_CHARS} characters.` };
  const tools: unknown = params.tools;
  if (!Array.isArray(tools) || tools.length > MAX_DECLARED_TOOLS || tools.some((name) => typeof name !== "string" || !name)) {
    return { kind: "BadTools", message: `tools must be a list of at most ${MAX_DECLARED_TOOLS} tool names.` };
  }
  if (new Set(tools).size !== tools.length) return { kind: "BadTools", message: "tools must not list a name twice." };
  if (typeof params.source !== "string" || !params.source.trim()) return { kind: "BadSource", message: "source is empty." };
  if (params.source.length > MAX_SOURCE_CHARS) return { kind: "BadSource", message: `source is longer than ${MAX_SOURCE_CHARS} characters.` };
  return undefined;
}

/** The first declared tool a script cannot use, with the reason. */
function declaredToolProblem(declared: readonly string[], options: RunScriptToolOptions): Rejection | undefined {
  const active = new Map(options.activeTools().map((tool) => [tool.name, tool]));
  const hidden = options.hiddenTools();
  for (const name of declared) {
    if (!active.has(name) && !hidden.denied.has(name) && !hidden.deferred.has(name)) return { kind: "UnknownTool", message: `there is no tool named ${name}.` };
    if (!isScriptableTool(name) && !(isChangeTool(name) && options.gate().changes)) {
      return { kind: "NotScriptable", message: `scripts cannot call ${name}. Use the tool directly, after the script.` };
    }
    if (hidden.denied.has(name)) return { kind: "Denied", message: `the "${name}" tool is disabled by your approval settings.` };
    if (hidden.deferred.has(name)) return { kind: "NotLoaded", message: `load ${name} with search_tools first.` };
    const decision = options.gate().declaredToolDecision(name, active.get(name));
    if (decision.kind === "deny") return { kind: "Denied", message: decision.reason };
  }
  return undefined;
}

function preview(
  summary: string,
  source: string,
  declared: readonly string[],
  decisions: ReadonlyMap<string, DeclaredToolDecision>,
  options: RunScriptToolOptions,
): ScriptApprovalPreview {
  const active = options.activeTools();
  return {
    summary,
    source,
    tools: declared.map((name) => {
      const tool = active.find((candidate) => candidate.name === name);
      const decision = decisions.get(name);
      return scriptToolRow({
        name,
        label: tool?.label ?? name,
        ...(decision?.kind === "allow" ? { allowedBy: decision.by } : {}),
        ...(tool ? options.cardFacts?.(tool) : {}),
      });
    }),
  };
}

interface Finish {
  text?: string;
  value?: unknown;
  truncated?: boolean;
  error?: { kind: string; message: string };
  durationMs?: number;
  records?: readonly HostCallRecord[];
  /** How many changes the program planned. */
  planned?: number;
  /** One of them is an MCP call: the program got null for it. */
  plannedMcp?: boolean;
  report?: ChangeReport;
}

function finish(base: { summary: string; tools: string[] }, status: RunScriptStatus, input: Finish): AgentToolResult<RunScriptDetails> {
  const records = input.records ?? [];
  const error = input.error ? { kind: input.error.kind, message: input.error.message.slice(0, MAX_ERROR_CHARS) } : undefined;
  const result = resultText(status, { ...input, error });
  const details: RunScriptDetails = {
    v: 1,
    status,
    summary: base.summary.slice(0, MAX_SUMMARY_CHARS),
    tools: base.tools.slice(0, MAX_DECLARED_TOOLS).map((name) => String(name).slice(0, 200)),
    durationMs: input.durationMs ?? 0,
    calls: records.length,
    failedCalls: records.filter((record) => !record.ok).length,
    callLog: records.slice(0, MAX_CALL_LOG),
    ...(error ? { error } : {}),
    ...(result.truncated ? { truncated: true } : {}),
    ...(input.planned ? { changes: changeLog(input.planned, input.report) } : {}),
  };
  const answers = answersText(input.report);
  if (status === "ok") return withReport(untrustedToolResult(answers ? `${result.text}\n\n${answers}` : result.text, details, RUN_SCRIPT_TOOL_NAME), input.report);
  // A program error can carry tool output (a thrown note text); the other texts are ours, plain, so the step row knows a stop or a decline.
  if (status === "script-error") return { ...untrustedToolResult(result.text, details, RUN_SCRIPT_TOOL_NAME), isError: true };
  const own = toolResult(result.text, details);
  if (answers) own.content.push(...untrustedToolResult(answers, {}, RUN_SCRIPT_TOOL_NAME).content);
  return { ...own, isError: true };
}

function changeLog(planned: number, report: ChangeReport | undefined): ScriptChangeLog {
  const made = report?.made ?? [];
  return { planned, made: made.length, list: made.slice(0, MAX_CALL_LOG).map((change) => ({ tool: change.tool, target: changeTarget(change) })) };
}

/** What was changed, in the plugin's words, before the program's own result. */
function withReport(result: AgentToolResult<RunScriptDetails>, report: ChangeReport | undefined): AgentToolResult<RunScriptDetails> {
  return report ? { ...result, content: [textContent(`${changeReportText(report)}\n`), ...result.content] } : result;
}

/** A failed program changed nothing: the model must know it, or it repairs changes that were never made. */
function plannedNote(input: Finish): string {
  return input.planned ? `\nNone of its ${input.planned} planned changes were made.` : "";
}

function resultText(status: RunScriptStatus, input: Finish): { text: string; truncated: boolean } {
  switch (status) {
    case "partial":
      return { text: input.report ? changeReportText(input.report) : "", truncated: false };
    case "ok":
      return valueText(input.value, input.truncated === true);
    case "script-error":
      return { text: `The script failed. ${input.error?.kind ?? "Error"}: ${input.error?.message ?? ""}`.trim() + valueHint(input) + plannedNote(input), truncated: false };
    case "timeout":
      return { text: `The script ran longer than ${TIMEOUT_MS / 1000} seconds and was stopped. Make it do less, or split the work.${plannedNote(input)}`, truncated: false };
    case "stopped":
      return { text: input.text ?? SCRIPT_STOPPED_REASON, truncated: false };
    case "declined":
      return { text: input.text ?? "The user declined this script.", truncated: false };
    case "rejected":
      return { text: `The script did not run. ${input.error?.kind ?? "Rejected"}: ${input.error?.message ?? ""}`.trim(), truncated: false };
  }
}

/** A model that skips `.data` sees only "undefined"; after a tool call, say where the values are. */
function valueHint(input: Finish): string {
  const message = input.records?.length ? (input.error?.message ?? "") : "";
  if (input.plannedMcp && /\bnull\b/.test(message)) {
    return "\nAn MCP call that changes something gives null: it is sent after the script. Use two scripts: this one only makes the calls, the next one uses their answers.";
  }
  if (message.includes("Cannot read properties of undefined")) return "\nTool values are under .data, for example (await tools.read({ path })).data.content";
  if (message.includes("requires an iterable value") && input.records?.some((record) => record.tool === "read" && record.ok)) {
    return "\nA looped value is missing. If it is the tags of a read: a note that Obsidian has not indexed has none. Use (data.tags ?? []) and say so.";
  }
  return "";
}

function valueText(value: unknown, engineCut: boolean): { text: string; truncated: boolean } {
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  if (value === undefined || raw === "") return { text: "The script returned no value.", truncated: false };
  const cut = raw.length > MAX_RESULT_CHARS;
  const text = cut ? raw.slice(0, MAX_RESULT_CHARS) : raw;
  const note = cut || engineCut ? "\n[The result was cut. Return less.]" : "";
  return { text: `${text}${note}`, truncated: cut || engineCut };
}
