import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isSummaryMessage } from "../agent/compaction";
import { messageText } from "../agent/message-content";
import { stripContextPreamble } from "../agent/prompt-context";
import { parseSubagentReport } from "../agent/subagent-reports";
import { ComposerHistory } from "./composer-history";
import type { ContextAttachment } from "./context-attachments";

/** A message that waits for the running turn to end, with the chips it was queued with. */
export interface QueuedMessage {
  text: string;
  attachments: ContextAttachment[];
  /** The active note when it was queued: the user may have opened another one before it is sent. */
  activeNote?: string | null;
}

/**
 * Per-conversation working state, owned by one chat tab. ChatView reads and
 * writes the active tab's object directly; there is no live copy to save or
 * restore on a tab switch. Only `draft` is parked here while the tab is in the
 * background, because the textarea holds it while the tab is active.
 */
export interface ChatTabWorkingState {
  attachments: ContextAttachment[];
  /** Chips that left with a steer, to give back if the text comes back unsent. */
  steeredAttachments: Array<{ prompt: string; attachments: ContextAttachment[] }>;
  /** Composer text while the tab is in the background. */
  draft: string;
  /** Messages that wait for the turn to end, oldest first; each one is a turn of its own. */
  queued: QueuedMessage[];
  /** Shell-style Up/Down recall of this tab's sent messages. */
  history: ComposerHistory;
  notifiedContext: Set<number>;
  notifiedCost: boolean;
  /** Compaction count last surfaced to the user, so each compaction toasts once. */
  lastCompactionCount: number;
  /** Last prompt sent (with its context preamble), so Retry re-runs it exactly. */
  lastSentPrompt: string | null;
  /** What the user typed for that prompt, shown in the retried bubble. */
  lastSentDisplay: string | null;
}

/** Typed prompts to seed ArrowUp history from a restored session. */
const SKILL_OPENING = /^<skill\s+name="[^"]+"/;
const SKILL_CLOSE = "</skill>";
const SYNTHETIC_PROMPT = /^(?:<skill\b|Curate this vault's standing-instructions file\b|Persist this user-provided standing instruction\b)/;

/** User words after a synthetic `<skill>` invocation block; "" when the block has no tail. */
function skillInvocationTail(text: string): string | undefined {
  if (!SKILL_OPENING.test(text)) return undefined;
  const end = text.lastIndexOf(SKILL_CLOSE);
  return end < 0 ? "" : text.slice(end + SKILL_CLOSE.length).trim();
}

export function sentHistoryFromMessages(messages: readonly AgentMessage[]): string[] {
  const history: string[] = [];
  for (const message of messages) {
    if (message.role !== "user" || isSummaryMessage(message)) continue;
    const text = messageText(message);
    if (!text.trim() || parseSubagentReport(text)) continue;
    const stripped = stripContextPreamble(text).trim();
    const skill = skillInvocationTail(stripped);
    const display = (skill ?? stripped).trim();
    if (!display || SYNTHETIC_PROMPT.test(display)) continue;
    history.push(display);
  }
  return history;
}

/** A clean per-tab working state for a fresh conversation. */
export function freshChatTabState(): ChatTabWorkingState {
  return {
    attachments: [],
    steeredAttachments: [],
    draft: "",
    queued: [],
    history: new ComposerHistory(),
    notifiedContext: new Set<number>(),
    notifiedCost: false,
    lastCompactionCount: 0,
    lastSentPrompt: null,
    lastSentDisplay: null,
  };
}

/** Which parts of a tab's conversation state a session change discards. */
export interface ChatTabStateReset {
  attachments?: boolean;
  lastSent?: boolean;
  history?: boolean;
}

/** Reset the selected parts of a tab's state in place. */
export function resetChatTabState(state: ChatTabWorkingState, reset: ChatTabStateReset): void {
  if (reset.attachments) {
    state.attachments = [];
    state.steeredAttachments = [];
  }
  if (reset.lastSent) {
    state.lastSentPrompt = null;
    state.lastSentDisplay = null;
  }
  if (reset.history) state.history.resetNavigation();
}

/** The context one send reads from its tab, captured when the send starts. */
export interface StagedPromptContext {
  attachments: ContextAttachment[];
  autoPath: string | null;
}

export function stagePromptContext(state: ChatTabWorkingState, autoPath: string | null): StagedPromptContext {
  return { attachments: [...state.attachments], autoPath };
}
