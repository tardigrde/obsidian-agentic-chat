import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getSessionPath, type SessionEntry } from "../session/jsonl";
import type { AutoStep } from "./auto-mode";
import { isSummaryMessage } from "./compaction";
import { DENIED_OR_STOPPED_RESULTS, DENIED_WITH_REASON_PREFIX } from "./denied-results";
import { messageImages, messageText, resultsOfReply, toolCalls, type ToolCallLite, type ToolResultLite } from "./message-content";
import { attachedPaths, CONTEXT_CLOSING, CONTEXT_OPENING, stripContextPreamble } from "./prompt-context";
import { isSubagentReportMessage } from "./subagent-reports";
import { parseSkillRun } from "../skills/skill-prompt";

const ASK_USER_TOOL = "ask_user";
const SKILL_CLOSE = "</skill>";
const ACTIVE_NOTE = /^Active note "([^"\n]+)"/;

type ReasonsByCall = ReadonlyMap<string, ReadonlySet<string>>;

/** What the user answered on the cards they denied, by call id. */
export interface Denials {
  all: ReasonsByCall;
  /** Only since the last reply: a gateway can use a call id again. */
  sinceReply: ReasonsByCall;
}

export interface AutoHistoryInput {
  /** Every message on this branch, also from before a compaction. */
  messages: readonly AgentMessage[];
  /** The call that waits. It and the calls after it in the same reply are not history. */
  pendingCallId: string;
  denials: Denials;
  /** What the user sent into the running turn and is not in `messages` yet, oldest first. */
  queued?: readonly string[];
}

/**
 * The chat as steps. A `user` step holds only what the user wrote: an attached
 * note, a skill's text, a summary, or a subagent report never counts as the
 * user asking.
 */
export function autoHistory(input: AutoHistoryInput): AutoStep[] {
  // A gateway can use a call id again: a result belongs to the reply before it, and only the last reply can hold the waiting call.
  const lastReply = input.messages.map((message) => message.role).lastIndexOf("assistant");
  const steps = input.messages.flatMap((message, index): AutoStep[] => {
    if (message.role === "user") {
      return isSummaryMessage(message) || isSubagentReportMessage(message) ? [] : [userStep(messageText(message), messageImages(message).length, isMidTurn(input.messages, index))];
    }
    if (message.role !== "assistant") return [];
    const text = messageText(message).trim();
    const results = resultsOfReply(input.messages, index);
    const calls = callsBefore(toolCalls(message), index === lastReply ? input.pendingCallId : undefined);
    return [...(text ? [{ assistant: text }] : []), ...calls.flatMap((call) => callSteps(call, results.get(call.id), input.denials))];
  });
  return [...steps, ...(input.queued ?? []).map((text) => userStep(text, 0, true))];
}

/** Sent while the agent worked, so it does not answer the reply before it. Chats from before the mark: that reply made calls, so the turn went on. */
function isMidTurn(messages: readonly AgentMessage[], index: number): boolean {
  if ("midTurn" in messages[index]) return true;
  const reply = messages.slice(0, index).reverse().find((message) => message.role === "assistant");
  return reply?.role === "assistant" && reply.stopReason === "toolUse";
}

function callsBefore(calls: ToolCallLite[], pendingId: string | undefined): ToolCallLite[] {
  const pending = calls.findIndex((call) => call.id === pendingId);
  return pending < 0 ? calls : calls.slice(0, pending);
}

function userStep(text: string, images: number, midTurn: boolean): AutoStep {
  const attached = [...attachedPaths(text).map(({ path }) => path), ...Array.from({ length: images }, () => "an image")];
  const active = activeNote(text);
  return {
    user: withoutSkillText(stripContextPreamble(text)),
    ...(attached.length > 0 ? { attached } : {}),
    ...(active ? { active_note: active } : {}),
    ...(midTurn ? { midTurn } : {}),
  };
}

/** A skill run: its name and the user's own words. The block ends at the last closing tag, so a tag inside the skill cannot end it early. */
function withoutSkillText(text: string): string {
  const run = parseSkillRun(text);
  if (!run) return text;
  const end = text.lastIndexOf(SKILL_CLOSE);
  return `/skill ${run.name} ${run.args ?? (end < 0 ? "" : text.slice(end + SKILL_CLOSE.length).trim())}`.trim();
}

/** The note the user had open: what "this note" means. */
function activeNote(text: string): string | undefined {
  if (!text.startsWith(CONTEXT_OPENING) || !text.includes(CONTEXT_CLOSING)) return undefined;
  return ACTIVE_NOTE.exec(text.slice(CONTEXT_OPENING.length).trimStart())?.[1];
}

function callSteps(call: ToolCallLite, result: ToolResultLite | undefined, denialsMap: Denials): AutoStep[] {
  if (call.name === ASK_USER_TOOL) return questionSteps(call, result, denialsMap);
  const step = { tool: call.name, args: call.arguments };
  if (result === undefined) return pendingSteps(step, denialsMap.sinceReply.get(call.id));
  const denials = denialsMap.all.get(call.id);
  const text = result.text.trim();
  if (!result.isError || !denials) return [{ ...step, result: text }];
  if (DENIED_OR_STOPPED_RESULTS.has(text)) return [{ ...step, denied: true }];
  const reason = typedDenyReason(text, denials);
  if (reason === undefined) return [{ ...step, result: text }];
  return [{ ...step, denied: true }, { user: reason, denyReason: true }];
}

/** Only a reason the user typed on this call's card counts as their words: a tool can write the same prefix. */
function typedDenyReason(text: string, denials: ReadonlySet<string> | undefined): string | undefined {
  if (!denials || !text.startsWith(DENIED_WITH_REASON_PREFIX)) return undefined;
  const reason = text.slice(DENIED_WITH_REASON_PREFIX.length);
  return [...denials].some((typed) => typed.trim() === reason.trim()) ? reason : undefined;
}

/** Calls that run together get their results together: a denied one is known from its card first. */
function pendingSteps(step: { tool: string; args: unknown }, denials: ReadonlySet<string> | undefined): AutoStep[] {
  if (!denials) return [step];
  const typed = [...denials].filter((reason) => !DENIED_OR_STOPPED_RESULTS.has(reason));
  return [{ ...step, denied: true }, ...typed.map((reason): AutoStep => ({ user: reason, denyReason: true }))];
}

/** The agent's question and the user's answer read as two chat messages. */
function questionSteps(call: ToolCallLite, result: ToolResultLite | undefined, { all, sinceReply }: Denials): AutoStep[] {
  const question = typeof call.arguments.question === "string" ? call.arguments.question : "";
  const details = result?.details as { kind?: unknown; answer?: unknown } | undefined;
  const asked: AutoStep[] = question ? [{ assistant: question }] : [];
  if (details?.kind === "ask_user" && typeof details.answer === "string") return [...asked, { user: details.answer }];
  if (result === undefined) {
    const typed = [...(sinceReply.get(call.id) ?? [])].filter((reason) => !DENIED_OR_STOPPED_RESULTS.has(reason));
    return [...asked, ...typed.map((reason): AutoStep => ({ user: reason, denyReason: true }))];
  }
  const reason = result.isError ? typedDenyReason(result.text.trim(), all.get(call.id)) : undefined;
  return reason !== undefined ? [...asked, { user: reason, denyReason: true }] : asked;
}

/** The reasons of the calls the user denied on a card, from the audit records of this branch. */
export function deniedReasons(entries: SessionEntry[], leafId: string | null): Denials {
  const asked = new Set<string>();
  const all = new Map<string, Set<string>>();
  const sinceReply = new Map<string, Set<string>>();
  for (const entry of getSessionPath(entries, leafId)) {
    if (entry.type === "message" && entry.message.role === "assistant") sinceReply.clear();
    if (entry.type !== "action_audit" || entry.event.category !== "approval" || entry.rewound) continue;
    const { decision, toolCallId, reason } = entry.event;
    if (decision === "requested") asked.add(toolCallId);
    else if (asked.delete(toolCallId) && decision === "denied" && reason) {
      for (const reasons of [all, sinceReply]) reasons.set(toolCallId, (reasons.get(toolCallId) ?? new Set()).add(reason));
    }
  }
  return { all, sinceReply };
}
