import { noticeOnce, tryShowNotice } from "../ui/notifications";

/** What one chat's model requests tell the user. */
export class StreamNotices {
  /** The request being retried right now, else undefined. */
  retry: string | undefined;
  private readonly thinkingRefusedNoticed = new Set<string>();

  constructor(private readonly changed: () => void) {}

  setRetry(notice: string | undefined): void {
    if (notice === this.retry) return;
    this.retry = notice;
    this.changed();
  }

  /** Tell the user once that approvals are not being recorded. */
  journalNotSaved(): void {
    noticeOnce(this.thinkingRefusedNoticed, "journal-not-saved", "Agentic Chat: the session journal cannot be written, so approvals are not recorded. Your changes still run.");
  }

  /** Auto mode could not reach its model several times in a row. */
  autoUnreachable(): void {
    tryShowNotice("Agentic Chat: Auto cannot reach its model on OpenRouter, so it shows cards. It tries again on the next change.");
  }

  /** Tell the user once when a gateway refusal turns thinking off for a model (sticky until restart). */
  thinkingRefused(model: { provider: string; baseUrl: string; id: string; api: string }): void {
    const key = `${model.provider}|${model.baseUrl}|${model.id}|${model.api}`;
    const text = `Agentic Chat: The gateway refused the thinking setting for ${model.id}; thinking is off for this model until Obsidian restarts.`;
    noticeOnce(this.thinkingRefusedNoticed, key, text);
  }
}
