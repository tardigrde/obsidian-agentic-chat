import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getSessionPath, type SessionEntry } from "../session/jsonl";
import type { AutoStep } from "./auto-mode";
import { isSummaryMessage } from "./compaction";
import { DECLINED_MCP_REASON, DECLINED_REASON, DENIED_WITH_REASON_PREFIX } from "./denied-results";
import { collectToolResults, messageImages, messageText, toolCalls, type ToolCallLite, type ToolResultLite } from "./message-content";
import { attachedPaths, CONTEXT_CLOSING, CONTEXT_OPENING, stripContextPreamble } from "./prompt-context";
import { isSubagentReportMessage } from "./subagent-reports";

const ASK_USER_TOOL = "ask_user";
const SKILL_CLOSE = "</skill>";
const ACTIVE_NOTE = /^Active note "([^"\n]+)"/;

export interface AutoHistoryInput {
  /** Every message on this branch, also from before a compaction. */
  messages: readonly AgentMessage[];
  /** The call that waits. It and the calls after it in the same reply are not history. */
  pendingCallId: string;
  /** What the user answered on cards, by call id (`deniedReasons`). */
  denials: ReadonlyMap<string, ReadonlySet<string>>;
  /** What the user sent into the running turn, oldest first. Some of it can be in `messages` already. */
  queued?: readonly string[];
}

/**
 * The chat as steps. A `user` step holds only what the user wrote: an attached
 * note, a skill's text, a summary, or a subagent report never counts as the
 * user asking.
 */
export function autoHistory(input: AutoHistoryInput): AutoStep[] {
  const results = collectToolResults([...input.messages]);
  // A gateway can use a call id again, so only the last reply can hold the waiting call.
  const lastReply = input.messages.map((message) => message.role).lastIndexOf("assistant");
  const steps = input.messages.flatMap((message, index): AutoStep[] => {
    if (message.role === "user") {
      return isSummaryMessage(message) || isSubagentReportMessage(message) ? [] : [userStep(messageText(message), messageImages(message).length)];
    }
    if (message.role !== "assistant") return [];
    const text = messageText(message).trim();
    const calls = callsBefore(toolCalls(message), index === lastReply ? input.pendingCallId : undefined);
    return [...(text ? [{ assistant: text }] : []), ...calls.flatMap((call) => callSteps(call, results.get(call.id), input.denials.get(call.id)))];
  });
  return [...steps, ...undelivered(input.messages, input.queued ?? []).map((text) => userStep(text, 0))];
}

function callsBefore(calls: ToolCallLite[], pendingId: string | undefined): ToolCallLite[] {
  const pending = calls.findIndex((call) => call.id === pendingId);
  return pending < 0 ? calls : calls.slice(0, pending);
}

/** The queued texts that did not land: the last user messages are the first queued ones, in order. */
function undelivered(messages: readonly AgentMessage[], queued: readonly string[]): readonly string[] {
  const sent = messages.filter((message) => message.role === "user" && !isSubagentReportMessage(message)).map(messageText);
  for (let landed = Math.min(queued.length, sent.length); landed > 0; landed--) {
    if (sent.slice(-landed).every((text, index) => text === queued[index])) return queued.slice(landed);
  }
  return queued;
}

function userStep(text: string, images: number): AutoStep {
  const attached = [...attachedPaths(text).map(({ path }) => path), ...Array.from({ length: images }, () => "an image")];
  const active = activeNote(text);
  return {
    user: withoutSkillText(stripContextPreamble(text)),
    ...(attached.length > 0 ? { attached } : {}),
    ...(active ? { active_note: active } : {}),
  };
}

/** A skill run: its name and the user's own words. The block ends at the last closing tag, so a tag inside the skill cannot end it early. */
function withoutSkillText(text: string): string {
  const name = /^<skill name="([^"\n]+)"/.exec(text)?.[1];
  if (!name) return text;
  const end = text.lastIndexOf(SKILL_CLOSE);
  return `/skill ${name} ${end < 0 ? "" : text.slice(end + SKILL_CLOSE.length).trim()}`.trim();
}

/** The note the user had open: what "this note" means. */
function activeNote(text: string): string | undefined {
  if (!text.startsWith(CONTEXT_OPENING) || !text.includes(CONTEXT_CLOSING)) return undefined;
  return ACTIVE_NOTE.exec(text.slice(CONTEXT_OPENING.length).trimStart())?.[1];
}

function callSteps(call: ToolCallLite, result: ToolResultLite | undefined, denials: ReadonlySet<string> | undefined): AutoStep[] {
  if (call.name === ASK_USER_TOOL) return questionSteps(call, result);
  const step = { tool: call.name, args: call.arguments };
  const text = result?.text.trim();
  if (result === undefined || text === undefined) return [step];
  if (!result.isError || !denials) return [{ ...step, result: text }];
  if (text === DECLINED_REASON || text === DECLINED_MCP_REASON) return [{ ...step, denied: true }];
  // Only a reason the user typed on this call's card counts as their words: a tool can write the same prefix.
  const reason = text.startsWith(DENIED_WITH_REASON_PREFIX) ? text.slice(DENIED_WITH_REASON_PREFIX.length) : undefined;
  if (reason === undefined || ![...denials].some((typed) => typed.trim() === reason.trim())) return [{ ...step, result: text }];
  return [{ ...step, denied: true }, { user: reason, denyReason: true }];
}

/** The agent's question and the user's answer read as two chat messages. */
function questionSteps(call: ToolCallLite, result: ToolResultLite | undefined): AutoStep[] {
  const question = typeof call.arguments.question === "string" ? call.arguments.question : "";
  const details = result?.details as { kind?: unknown; answer?: unknown } | undefined;
  const asked: AutoStep[] = question ? [{ assistant: question }] : [];
  return details?.kind === "ask_user" && typeof details.answer === "string" ? [...asked, { user: details.answer }] : asked;
}

/** The reasons of the calls the user denied on a card, from the audit records of this branch. */
export function deniedReasons(entries: SessionEntry[], leafId: string | null): Map<string, Set<string>> {
  const asked = new Set<string>();
  const reasons = new Map<string, Set<string>>();
  for (const entry of getSessionPath(entries, leafId)) {
    if (entry.type !== "action_audit" || entry.event.category !== "approval") continue;
    const { decision, toolCallId, reason } = entry.event;
    if (decision === "requested") asked.add(toolCallId);
    else if (asked.delete(toolCallId) && decision === "denied" && reason) reasons.set(toolCallId, (reasons.get(toolCallId) ?? new Set()).add(reason));
  }
  return reasons;
}
