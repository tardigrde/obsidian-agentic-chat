export type HistoryDirection = -1 | 1;

export interface ComposerSelectionState {
  value: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

export interface HistoryRecallResult {
  handled: boolean;
  value?: string;
}

export const DEFAULT_MAX_COMPOSER_HISTORY = 200;

/** Shell-style composer history for Up/Down recall, independent from DOM state. */
export class ComposerHistory {
  private history: string[];
  /** The entry on show and the text it replaced; null while the user types. */
  private recalled: { index: number; draft: string } | null = null;

  constructor(
    initialHistory: string[] = [],
    private readonly maxEntries = DEFAULT_MAX_COMPOSER_HISTORY,
  ) {
    this.history = trimHistory(initialHistory, maxEntries);
  }

  entries(): string[] {
    return [...this.history];
  }

  load(history: string[]): void {
    this.history = trimHistory(history, this.maxEntries);
    this.resetNavigation();
  }

  /** Add entries from a restored transcript without dropping live entries. */
  seed(seeded: string[]): void {
    if (this.history.length === 0) {
      if (seeded.length > 0) this.load(seeded);
      return;
    }
    const current = this.history;
    const merged: string[] = [];
    let si = 0;
    for (const entry of current) {
      let match = si;
      while (match < seeded.length && seeded[match] !== entry) match += 1;
      if (match === seeded.length) {
        merged.push(entry);
        continue;
      }
      while (si < match) {
        merged.push(seeded[si] ?? "");
        si += 1;
      }
      merged.push(entry);
      si = match + 1;
    }
    while (si < seeded.length) {
      merged.push(seeded[si] ?? "");
      si += 1;
    }
    const trimmed = trimHistory(merged, this.maxEntries);
    if (trimmed.length !== current.length || trimmed.some((entry, index) => entry !== current[index])) this.load(trimmed);
  }

  /** Record a submitted message, skipping consecutive duplicates. */
  record(text: string): void {
    if (this.history[this.history.length - 1] !== text) {
      this.history.push(text);
      if (this.history.length > this.maxEntries) this.history.shift();
    }
    this.resetNavigation();
  }

  resetNavigation(): void {
    this.recalled = null;
  }

  /**
   * Recall older/newer history. Returns `handled: true` when the key should be
   * swallowed, even when the visible value does not change at the oldest entry.
   */
  recall(direction: HistoryDirection, state: ComposerSelectionState): HistoryRecallResult {
    if (this.history.length === 0) return { handled: false };
    if (!caretOnEdgeLine(state, direction)) return { handled: false };

    if (direction === -1) {
      if (!this.recalled) {
        this.recalled = { index: this.history.length - 1, draft: state.value };
      } else if (this.recalled.index > 0) {
        this.recalled.index -= 1;
      } else {
        return { handled: true };
      }
      return { handled: true, value: this.history[this.recalled.index] };
    }

    if (!this.recalled) return { handled: false };
    if (this.recalled.index < this.history.length - 1) {
      this.recalled.index += 1;
      return { handled: true, value: this.history[this.recalled.index] };
    }

    const { draft } = this.recalled;
    this.resetNavigation();
    return { handled: true, value: draft };
  }
}

/** True when the caret sits on the first line (up) or last line (down). */
export function caretOnEdgeLine(state: ComposerSelectionState, direction: HistoryDirection): boolean {
  const value = state.value;
  const start = state.selectionStart ?? 0;
  const end = state.selectionEnd ?? start;
  if (start !== end) return false;
  if (direction === -1) {
    const firstNewline = value.indexOf("\n");
    return start <= (firstNewline === -1 ? value.length : firstNewline);
  }
  return start > value.lastIndexOf("\n");
}

function trimHistory(history: string[], maxEntries: number): string[] {
  return history.slice(Math.max(0, history.length - maxEntries));
}
