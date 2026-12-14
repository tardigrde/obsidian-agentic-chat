import { noticeOnce } from "../ui/notifications";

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

  /** Tell the user once when a gateway refusal turns thinking off for a model (sticky until restart). */
  thinkingRefused(model: { provider: string; baseUrl: string; id: string; api: string }): void {
    const key = `${model.provider}|${model.baseUrl}|${model.id}|${model.api}`;
    const text = `Agentic Chat: The gateway refused the thinking setting for ${model.id}; thinking is off for this model until Obsidian restarts.`;
    noticeOnce(this.thinkingRefusedNoticed, key, text);
  }
}
