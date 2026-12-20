export interface ScrollMetrics {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
}

const DEFAULT_BOTTOM_THRESHOLD_PX = 32;

export function isPinnedToBottom(metrics: ScrollMetrics, thresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX): boolean {
  if (metrics.scrollHeight <= metrics.clientHeight) return true;
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= thresholdPx;
}

type ScheduledScroll = "none" | "follow" | "force";

/** Keeps a message pane at the bottom until the reader scrolls away from it. */
export class ScrollPin {
  private pinned = true;
  private userIntent = false;
  private userIntentTimer: number | null = null;
  /**
   * The scroll queued for the next frame: `none`, `follow` (only if still
   * pinned to the bottom when the frame runs), or `force` (always). Calls in
   * the same frame coalesce, and `force` wins over `follow`.
   */
  private scheduled: ScheduledScroll = "none";

  constructor(private readonly el: HTMLElement) {}

  markUserScrollIntent(): void {
    this.userIntent = true;
    this.dispose();
    this.userIntentTimer = window.setTimeout(() => {
      this.userIntent = false;
      this.userIntentTimer = null;
    }, 250);
  }

  /** A fresh transcript opens pinned to the latest message (A02-M15). */
  reset(): void {
    this.pinned = true;
    this.userIntent = false;
    this.dispose();
  }

  update(): void {
    if (isPinnedToBottom(this.el)) {
      this.pinned = true;
      return;
    }
    if (this.userIntent) this.pinned = false;
  }

  scrollToBottom(options: { force?: boolean } = {}): void {
    if (!options.force && !this.pinned) return;
    const alreadyScheduled = this.scheduled !== "none";
    if (options.force) this.scheduled = "force";
    else if (!alreadyScheduled) this.scheduled = "follow";
    if (alreadyScheduled) return;
    window.requestAnimationFrame(() => {
      const force = this.scheduled === "force";
      this.scheduled = "none";
      if (!force && !this.pinned) return;
      this.el.scrollTop = this.el.scrollHeight;
      this.pinned = isPinnedToBottom(this.el);
    });
  }

  dispose(): void {
    if (this.userIntentTimer !== null) window.clearTimeout(this.userIntentTimer);
    this.userIntentTimer = null;
  }
}
