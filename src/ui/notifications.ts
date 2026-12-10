import { Notice } from "obsidian";

/**
 * Thin notification layer over Obsidian's `Notice`. Toasts are reserved for
 * background signals (agent finished, context-window filling, cost crossing a
 * cap); foreground slash output renders in-pane instead. Errors always show.
 */
export type NotifyCategory = "agentFinished" | "contextWindow" | "cost" | "error" | "info" | "approval";

/** Sink is injectable so tests can capture notifications without Obsidian. */
export type NoticeSink = (message: string, timeoutMs?: number) => void;

/**
 * How long a toast stays when the caller gives no duration. Obsidian's own default
 * is short for a long message; one value here keeps every toast readable. Pass 0
 * for a toast that stays until it is hidden (OAuth steps, compaction).
 */
export const DEFAULT_NOTICE_MS = 6000;

/** How long an error or problem toast stays: the user needs time to read what went wrong. */
export const ERROR_NOTICE_MS = 10_000;

/** The one place that builds an Obsidian `Notice`; every toast in the plugin goes through it. */
export function showNotice(message: string, timeoutMs: number = DEFAULT_NOTICE_MS): Notice {
  return new Notice(message, timeoutMs);
}

/** A toast that never throws: headless tests have no DOM, and the caller already shows the text elsewhere or can do without it. */
export function tryShowNotice(message: string): void {
  try {
    showNotice(message);
  } catch {
    // Headless tests / no DOM.
  }
}

/** A toast shown once per key: `seen` holds the keys already shown (one set per caller). */
export function noticeOnce(seen: Set<string>, key: string, message: string): void {
  if (seen.has(key)) return;
  seen.add(key);
  tryShowNotice(message);
}

/** A toast for an error or a problem the user must act on; it stays longer than an info toast. */
export function showErrorNotice(message: string, timeoutMs: number = ERROR_NOTICE_MS): Notice {
  return showNotice(message, timeoutMs);
}

const defaultSink: NoticeSink = (message, timeoutMs) => {
  showNotice(message, timeoutMs);
};

export class Notifier {
  constructor(
    private readonly isEnabled: () => boolean,
    private readonly sink: NoticeSink = defaultSink,
  ) {}

  /** Emit a notification. Errors bypass the enabled toggle; others honor it. Returns whether it fired. */
  notify(category: NotifyCategory, message: string, timeoutMs?: number): boolean {
    if (category !== "error" && category !== "approval" && !this.isEnabled()) return false;
    this.sink(message, timeoutMs ?? (category === "error" ? ERROR_NOTICE_MS : DEFAULT_NOTICE_MS));
    return true;
  }
}

/**
 * Return the single threshold to notify for: the highest one `value` has reached,
 * or null if nothing new. Only the highest reached threshold is ever surfaced — if
 * it (or a higher one) was already notified, we stay quiet. This avoids a stale
 * lower-threshold toast firing after the value jumped past several thresholds at once.
 */
export function highestUnnotifiedThreshold(
  value: number,
  thresholds: readonly number[],
  notified: ReadonlySet<number>,
): number | null {
  let highestReached: number | null = null;
  for (const threshold of thresholds) {
    if (value >= threshold && (highestReached === null || threshold > highestReached)) {
      highestReached = threshold;
    }
  }
  if (highestReached === null) return null;
  for (const threshold of thresholds) {
    if (threshold >= highestReached && notified.has(threshold)) return null;
  }
  return highestReached;
}
