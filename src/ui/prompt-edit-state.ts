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
  private activeIndex: number | null = null;
  private draftBeforeEdit: string | null = null;

  get index(): number | null {
    return this.activeIndex;
  }

  /** The composer text from before the edit, which Esc restores. */
  get draft(): string {
    return this.draftBeforeEdit ?? "";
  }

  get isEditing(): boolean {
    return this.activeIndex !== null;
  }

  begin(index: number, currentDraft: string): BeginPromptEditResult {
    if (this.activeIndex === index) return { started: false, index: this.activeIndex };
    if (this.activeIndex === null) this.draftBeforeEdit = currentDraft;
    this.activeIndex = index;
    return { started: true, index: this.activeIndex };
  }

  end(restoreDraft: boolean): EndPromptEditResult {
    const wasEditing = this.activeIndex !== null;
    const draft = this.draftBeforeEdit;
    this.activeIndex = null;
    this.draftBeforeEdit = null;
    return {
      ended: wasEditing,
      draftToRestore: wasEditing && restoreDraft ? draft : null,
    };
  }
}
