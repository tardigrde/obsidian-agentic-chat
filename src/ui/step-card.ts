/** The detail of one activity-line step row: per-tool extras and ask-user state. */
import { formatCallBody, formatElapsed, truncateText } from "./format";
import { type EditPair, isStringEditPair, readRangeText, renderStepEditDiff } from "./assistant-markdown";
import { acHook } from "./test-hooks";
import type { AskUserDetails } from "../tools/ask-user-tool";

/**
 * Render the step body extras. The title (label + clickable path) lives in the
 * row head, so the detail only holds per-tool extras: a read's line range, an
 * edit's mini oldText→newText diff, or readable key:value lines for other
 * tools. The Result/Error section is appended on endStep. The edit diff shows
 * the change itself (no file context at render time, unlike the approval card).
 */
export function renderCallSection(body: HTMLElement, name: string, rawArgs: string): void {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArgs) as Record<string, unknown>;
  } catch {
    args = {};
  }

  if (name === "read" || name === "get_active_note") {
    const range = readRangeText(args);
    if (range) body.createDiv({ cls: "agentic-chat-step-call-args", text: range });
    return;
  }
  if (name === "edit") {
    const edits = Array.isArray(args.edits) ? args.edits.filter(isStringEditPair) : [];
    if (edits.length) {
      body.createDiv({ cls: "agentic-chat-step-call-args", text: `${edits.length} edit${edits.length === 1 ? "" : "s"}` });
      renderEditDiff(body, edits);
    }
    return;
  }
  if (name === "write") return; // title carries the path; success result is hidden
  if (name === "run_script") {
    renderScriptCall(body, args);
    return;
  }
  const text = formatCallBody(name, rawArgs);
  if (text) body.createDiv({ cls: "agentic-chat-step-call-args", text });
}

/** Render a compact oldText(−)/newText(+) diff, capped so it can't dominate the step. */
export function renderEditDiff(call: HTMLElement, edits: EditPair[]): void {
  renderStepEditDiff(call, edits);
}

/** A script call: the tools it declared, and its source folded. The row head holds the summary. */
function renderScriptCall(body: HTMLElement, args: Record<string, unknown>): void {
  const tools = Array.isArray(args.tools) ? args.tools.filter((name): name is string => typeof name === "string") : [];
  if (tools.length) body.createDiv({ cls: "agentic-chat-step-call-args", text: `tools: ${tools.join(", ")}` });
  if (typeof args.source !== "string" || !args.source) return;
  const source = body.createEl("details", { cls: "agentic-chat-step-script" });
  source.createEl("summary", { text: "Script" });
  source.createEl("pre", { text: truncateText(args.source, 20_000) });
}

/**
 * The end of a script run, from its step record: the call counts, the time,
 * and each call with its error kind. A record from another version adds nothing.
 */
export function renderScriptRunStep(detail: HTMLElement, details: unknown): void {
  const run = details as { v?: unknown; calls?: unknown; failedCalls?: unknown; durationMs?: unknown; callLog?: unknown } | undefined;
  if (run?.v !== 1 || typeof run.calls !== "number") return;
  const section = detail.createDiv({ cls: "agentic-chat-step-script-run" });
  section.createDiv({ cls: "agentic-chat-step-call-args", text: scriptRunSummary(run.calls, run.failedCalls, run.durationMs) });
  renderChangesMade(section, (details as { changes?: unknown }).changes);
  const log = Array.isArray(run.callLog) ? (run.callLog as Array<{ tool?: unknown; ok?: unknown; kind?: unknown } | null>) : [];
  if (log.length === 0) return;
  const list = section.createEl("ol", { cls: "agentic-chat-step-script-calls" });
  for (const call of log) list.createEl("li", { text: scriptCallText(call) });
  if (run.calls > log.length) section.createDiv({ cls: "agentic-chat-step-call-args", text: `and ${run.calls - log.length} more` });
}

/** What the script really changed: "14 of 30 changes made", then each one. */
function renderChangesMade(section: HTMLElement, changes: unknown): void {
  const { planned, made, list } = (changes ?? {}) as { planned?: unknown; made?: unknown; list?: unknown };
  if (typeof planned !== "number" || typeof made !== "number") return;
  const all = made === 1 ? "1 change made" : `${made} changes made`;
  const text = made === planned ? all : `${made} of ${planned} changes made`;
  acHook(section.createDiv({ cls: "agentic-chat-step-call-args", text }), "script-changes-made");
  const rows = (Array.isArray(list) ? list : []).filter((row): row is { tool: string; target: string } => typeof (row as { target?: unknown } | null)?.target === "string");
  if (rows.length === 0) return;
  const items = section.createEl("ol", { cls: "agentic-chat-step-script-calls" });
  for (const row of rows) items.createEl("li", { text: `${row.tool} ${row.target}` });
  if (made > rows.length) section.createDiv({ cls: "agentic-chat-step-call-args", text: `and ${made - rows.length} more` });
}

function scriptRunSummary(calls: number, failedCalls: unknown, durationMs: unknown): string {
  const parts = [`${calls} ${calls === 1 ? "call" : "calls"}`];
  if (typeof failedCalls === "number" && failedCalls > 0) parts.push(`${failedCalls} failed`);
  if (typeof durationMs === "number" && durationMs > 0) parts.push(formatElapsed(durationMs));
  return parts.join(" · ");
}

function scriptCallText(call: { tool?: unknown; ok?: unknown; kind?: unknown } | null): string {
  const tool = typeof call?.tool === "string" ? call.tool : "?";
  if (call?.ok === true) return tool;
  return `${tool}: ${typeof call?.kind === "string" ? call.kind : "failed"}`;
}

export function renderAskUserStep(card: HTMLElement, details: AskUserDetails): void {
  let row = card.querySelector<HTMLElement>(".agentic-chat-step-ask-user");
  row ??= card.createDiv({ cls: "agentic-chat-step-ask-user" });
  row.empty();
  row.createDiv({
    cls: "agentic-chat-step-ask-user-status",
    text: details.status === "answered" ? "answered" : "waiting for user",
  });
  row.createDiv({ cls: "agentic-chat-step-ask-user-question", text: truncateText(details.question, 400) });
  if (details.answer) row.createDiv({ cls: "agentic-chat-step-ask-user-answer", text: truncateText(details.answer, 400) });
}
