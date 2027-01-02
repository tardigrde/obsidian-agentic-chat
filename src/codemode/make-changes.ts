import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RunGrant } from "../agent/decide";
import { changeTarget, countsText, pathKey, type PlannedChange } from "./change-list";
import { remoteAnswer, remoteError, runScriptCall, type ScriptCallGate, type ScriptChangeGate } from "./host-calls";

/** Makes the changes a script planned, after the user allowed them, and reports what was really done. */

export interface ChangeReport {
  made: PlannedChange[];
  failed: Array<{ change: PlannedChange; reason: string }>;
  notMade: PlannedChange[];
  /** What the servers said to the MCP calls. Untrusted text. */
  answers: Array<{ change: PlannedChange; text: string }>;
  /** The user pressed Stop. */
  stopped: boolean;
  /** One /undo takes back all note changes. */
  oneUndo: boolean;
}

export interface MakeChangesOptions {
  toolCallId: string;
  changes: readonly PlannedChange[];
  tools: ReadonlyMap<string, AgentTool>;
  gate: ScriptCallGate;
  changeGate: ScriptChangeGate;
  runGrant: RunGrant;
  signal: AbortSignal;
}

/**
 * In order, one at a time. The first change that fails ends the run, with one
 * exception: a failed download says nothing about the next one. An MCP call
 * cannot be taken back, so it is sent only when all before it went well. All
 * note changes that were made are one undo, also after a Stop.
 */
export async function makeChanges(options: MakeChangesOptions): Promise<ChangeReport> {
  const report: ChangeReport = { made: [], failed: [], notMade: [], answers: [], stopped: false, oneUndo: true };
  const waiting = [...options.changes];
  // The card can be open for a long time: look at every file before the first change.
  for (const change of waiting) {
    const reason = await options.changeGate.changedSince(change);
    if (reason) report.failed.push({ change, reason });
  }
  if (report.failed.length === 0) await makeEach(waiting, options, report);
  const failed = new Set(report.failed.map((failure) => failure.change));
  report.notMade = waiting.filter((change) => !failed.has(change));
  options.changeGate.drop([...failed, ...report.notMade]);
  report.oneUndo = options.changeGate.group(options.toolCallId);
  return report;
}

/** Takes each change out of `waiting` when its turn comes. */
async function makeEach(waiting: PlannedChange[], options: MakeChangesOptions, report: ChangeReport): Promise<void> {
  while (waiting.length > 0) {
    if (options.signal.aborted) {
      report.stopped = true;
      return;
    }
    if (waiting[0].outside !== undefined && report.failed.length > 0) return;
    const change = waiting.shift()!;
    const { reason, answer } = await makeOne(change, options, new Set(report.made.map((made) => noteKey(made, options))));
    if (answer) report.answers.push({ change, text: answer });
    if (reason === null) {
      report.made.push(change);
      continue;
    }
    report.failed.push({ change, reason });
    report.stopped = options.signal.aborted;
    if (change.tool !== "download_file" || report.stopped) return;
  }
}

/** One note, in whatever spelling the script used. */
function noteKey(change: PlannedChange, { changeGate }: MakeChangesOptions): string {
  const path = String(change.args.path);
  return pathKey(changeGate.plainPath(path) ?? path);
}

/** `reason`: null when the change was made, else why not. */
interface Made {
  reason: string | null;
  answer?: string;
}

async function makeOne(change: PlannedChange, options: MakeChangesOptions, ownText: ReadonlySet<string>): Promise<Made> {
  const { id, tool } = change;
  const instance = options.tools.get(tool);
  if (!instance) return { reason: `there is no tool named ${tool}.` };
  // A move of a note whose text this script just changed takes the note as it is now.
  const changed = ownText.has(noteKey(change, options)) ? null : await options.changeGate.changedSince(change);
  if (changed) return { reason: changed };
  // A note change runs to its end, so the report and the undo are true. A download or a server can take minutes: Stop ends it.
  const signal = tool === "download_file" || change.outside !== undefined ? options.signal : new AbortController().signal;
  const outcome = await runScriptCall(instance, id, change.args, signal, {
    before: async (args, hookSignal) => {
      const decision = await options.gate.gateScriptCall({ toolCall: { id, name: tool }, args, tool: instance }, options.runGrant, hookSignal, true);
      return !decision && options.signal.aborted ? { block: true, reason: "the user pressed Stop.", cause: "stopped" } : decision;
    },
    after: (context) => options.gate.afterToolCall({ toolCall: { id, name: tool }, ...context }),
  });
  if (outcome.gate?.block) return { reason: outcome.gate.reason };
  if (change.outside === undefined) return { reason: outcome.isError ? outcome.text : null };
  const answer = remoteAnswer(tool, outcome.result, outcome.text);
  if (remoteError(tool, outcome.result)) return { reason: "the server answered with an error.", answer };
  return { reason: outcome.isError ? "the call failed. It is not known if the server did it. Look there before a new try." : null, answer };
}

/** More paths than this are only counted. */
const MAX_LISTED = 50;

/** What the model gets about the changes, in the plugin's own words. */
export function changeReportText(report: ChangeReport): string {
  const total = report.made.length + report.failed.length + report.notMade.length;
  if (report.made.length === total) {
    const subject = total === 1 ? "The change was" : `All ${total} changes were`;
    return `${subject} made: ${countsText(report.made)}. ${undoText(report)}`;
  }
  const lines = [`${report.made.length} of ${total} changes made${report.stopped ? ", then the user pressed Stop" : ""}.`];
  for (const { change, reason } of report.failed.slice(0, MAX_LISTED)) lines.push(`Failed: ${change.tool} ${changeTarget(change)}: ${reason}`);
  lines.push(...listLines("Made", report.made), ...listLines("Not made", report.notMade));
  if (report.made.length > 0) lines.push(undoText(report));
  lines.push("The script's own result is left out: it counts on changes that were not made.");
  return lines.join("\n");
}

function undoText({ made, oneUndo }: ChangeReport): string {
  const calls = made.filter((change) => change.outside !== undefined).length;
  if (calls > 0 && calls === made.length) return "/undo cannot take this back.";
  if (!oneUndo) return `Another change came in between, so each /undo takes back one change${calls > 0 ? ", never an MCP call" : ""}.`;
  if (calls > 0) return `One /undo takes back the other changes, not the MCP ${calls === 1 ? "call" : "calls"}.`;
  return `One /undo takes ${made.length === 1 ? "it" : "them all"} back.`;
}

const MAX_ANSWER_CHARS = 1_000;
const MAX_ANSWERS_CHARS = 10_000;

/** The answers of the servers, for example the number of a new ticket. Untrusted: the caller marks it. */
export function answersText(report: ChangeReport | undefined): string {
  let text = "";
  for (const [index, { change, text: answer }] of (report?.answers ?? []).entries()) {
    const shown = answer.length > MAX_ANSWER_CHARS ? answer.slice(0, MAX_ANSWER_CHARS) + " [cut]" : answer;
    const line = `${change.tool} ${changeTarget(change)}: ${shown}`;
    if (text.length + line.length > MAX_ANSWERS_CHARS) return `${text}\n[${(report?.answers.length ?? 0) - index} more answers left out]`;
    text += (text ? "\n" : "Answers of the MCP calls:\n") + line;
  }
  return text;
}

function listLines(title: string, changes: readonly PlannedChange[]): string[] {
  if (changes.length === 0) return [];
  const more = changes.length > MAX_LISTED ? ` and ${changes.length - MAX_LISTED} more` : "";
  const first = changes.slice(0, MAX_LISTED).map((change) => `${change.tool} ${changeTarget(change)}`);
  return [`${title}: ${first.join("; ")}${more}`];
}
