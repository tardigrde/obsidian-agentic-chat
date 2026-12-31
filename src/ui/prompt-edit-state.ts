import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isSummaryMessage } from "../agent/compaction";
import { messageText } from "../agent/message-content";
import { parseSubagentReport } from "../agent/subagent-reports";

export interface BeginPromptEditResult {
  started: boolean;
  index: number | null;
}

export interface EndPromptEditResult {
  ended: boolean;
  draftToRestore: string | null;
}

/** The status line while a sent message is edited: what sending removes, and what stays (#784). */
export function rewindHint(after: readonly AgentMessage[]): string {
  if (after.length === 0) {
    return "Rewind to here: sending replaces this message. Files stay changed. /commands are sent as text.";
  }
  // Reports and compaction summaries are stored as user messages, but the user did not send them.
  const later = after.filter((message) => message.role === "user" && !isSummaryMessage(message) && !parseSubagentReport(messageText(message))).length;
  const plural = later === 1 ? "" : "s";
  const removed = later === 0 ? "this reply" : `this reply and ${later} later message${plural}`;
  return `Rewind to here: sending removes ${removed}. Files stay changed. /commands are sent as text.`;
}

/**
 * Pure state machine for rewriting a prior user prompt. ChatView owns the DOM
 * effects; this class owns which turn is being edited and what draft Esc restores.
 */
export class PromptEditState {
  /** The turn being edited and the composer text from before the edit; null when none is open. */
  private edit: { index: number; draft: string; sessionToken: number | null } | null = null;

  get index(): number | null {
    return this.edit?.index ?? null;
  }

  get sessionToken(): number | null {
    return this.edit?.sessionToken ?? null;
  }

  /** The composer text from before the edit, which Esc restores. */
  get draft(): string {
    return this.edit?.draft ?? "";
  }

  /** The status line of the open edit; empty when none is open. */
  hint(messages: () => readonly AgentMessage[]): string {
    return this.edit === null ? "" : rewindHint(messages().slice(this.edit.index + 1));
  }

  get isEditing(): boolean {
    return this.edit !== null;
  }

  begin(index: number, currentDraft: string, sessionToken: number | null = null): BeginPromptEditResult {
    if (this.edit?.index === index && this.edit.sessionToken === sessionToken) return { started: false, index };
    // A move to another turn keeps the draft from before the first edit.
    this.edit = { index, draft: this.edit?.draft ?? currentDraft, sessionToken };
    return { started: true, index };
  }

  end(restoreDraft: boolean): EndPromptEditResult {
    const edit = this.edit;
    this.edit = null;
    return { ended: edit !== null, draftToRestore: edit && restoreDraft ? edit.draft : null };
  }
}
