import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildChatTranscript, type ChatTranscript } from "./chat-transcript";
import type { SessionEntry } from "./jsonl";

/** Revision and builder for the chat window's full branch transcript. */
export class SessionTranscriptView {
  private revision = 0;

  constructor(
    private readonly entries: () => SessionEntry[],
    private readonly leafId: () => string | null,
  ) {}

  chatTranscript(extraMessages: readonly AgentMessage[] = []): ChatTranscript {
    return buildChatTranscript(this.entries(), this.leafId(), extraMessages);
  }

  get revisionValue(): number {
    return this.revision;
  }

  markRewrite(): void {
    this.revision += 1;
  }

  note(entry: Exclude<SessionEntry, { type: "session" }>): void {
    if (entry.type === "compaction") {
      this.revision += 1;
      return;
    }
    if (entry.type !== "action_audit" || entry.event.category !== "compaction" || entry.event.action !== "end") return;
    const event = entry.event;
    if (event.status === "compacted") {
      this.revision += 1;
      return;
    }
    const reason = event.reason;
    const cardReason =
      reason === "no_gain" ||
      reason === "summary_failed" ||
      reason === "summary_empty" ||
      (reason === "aborted" && event.trigger === "manual");
    if (cardReason) this.revision += 1;
  }
}
