import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RunGrant } from "../agent/decide";
import { changeTarget, countsText, pathKey, type PlannedChange } from "./change-list";
import { runScriptCall, type ScriptCallGate, type ScriptChangeGate } from "./host-calls";

/** Makes the changes a script planned, after the user allowed them, and reports what was really done. */

export interface ChangeReport {
  made: PlannedChange[];
  failed: Array<{ change: PlannedChange; reason: string }>;
  notMade: PlannedChange[];
  /** The user pressed Stop. */
  stopped: boolean;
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
 * exception: a failed download says nothing about the next one. All changes
 * that were made are one undo, also after a Stop.
 */
export async function makeChanges(options: MakeChangesOptions): Promise<ChangeReport> {
  const report: ChangeReport = { made: [], failed: [], notMade: [], stopped: false };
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
  options.changeGate.group(options.toolCallId);
  return report;
}

/** Takes each change out of `waiting` when its turn comes. */
async function makeEach(waiting: PlannedChange[], options: MakeChangesOptions, report: ChangeReport): Promise<void> {
  while (waiting.length > 0) {
    if (options.signal.aborted) {
      report.stopped = true;
      return;
    }
    const change = waiting.shift()!;
    const reason = await makeOne(change, options, new Set(report.made.map((made) => noteKey(made, options))));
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

/** Null when the change was made, else why not. */
async function makeOne(change: PlannedChange, options: MakeChangesOptions, ownText: ReadonlySet<string>): Promise<string | null> {
  const { id, tool } = change;
  const instance = options.tools.get(tool);
  if (!instance) return `there is no tool named ${tool}.`;
  // A move of a note whose text this script just changed takes the note as it is now.
  const changed = ownText.has(noteKey(change, options)) ? null : await options.changeGate.changedSince(change);
  if (changed) return changed;
  // A note change runs to its end, so the report and the undo are true. A download can take minutes: Stop ends it.
  const signal = tool === "download_file" ? options.signal : new AbortController().signal;
  const outcome = await runScriptCall(instance, id, change.args, signal, {
    before: (args, hookSignal) => options.gate.gateScriptCall({ toolCall: { id, name: tool }, args, tool: instance }, options.runGrant, hookSignal, true),
    after: (context) => options.gate.afterToolCall({ toolCall: { id, name: tool }, ...context }),
  });
  if (outcome.gate?.block) return outcome.gate.reason;
  return outcome.isError ? outcome.text : null;
}

/** More paths than this are only counted. */
const MAX_LISTED = 50;

/** What the model gets about the changes, in the plugin's own words. */
export function changeReportText(report: ChangeReport): string {
  const total = report.made.length + report.failed.length + report.notMade.length;
  if (report.made.length === total) {
    const subject = total === 1 ? "The change was" : `All ${total} changes were`;
    return `${subject} made: ${countsText(report.made)}. One /undo takes ${total === 1 ? "it" : "them all"} back.`;
  }
  const lines = [`${report.made.length} of ${total} changes made${report.stopped ? ", then the user pressed Stop" : ""}.`];
  for (const { change, reason } of report.failed.slice(0, MAX_LISTED)) lines.push(`Failed: ${change.tool} ${changeTarget(change)}: ${reason}`);
  lines.push(...listLines("Made", report.made), ...listLines("Not made", report.notMade));
  lines.push("The script's own result is left out: it counts on changes that were not made.");
  return lines.join("\n");
}

function listLines(title: string, changes: readonly PlannedChange[]): string[] {
  if (changes.length === 0) return [];
  const more = changes.length > MAX_LISTED ? ` and ${changes.length - MAX_LISTED} more` : "";
  const first = changes.slice(0, MAX_LISTED).map((change) => `${change.tool} ${changeTarget(change)}`);
  return [`${title}: ${first.join("; ")}${more}`];
}
