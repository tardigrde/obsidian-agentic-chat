/**
 * Entry types a transcript rewrite builds again: the header, messages, the
 * compaction record, and the session metadata it re-appends. Every other
 * entry is carried over as it is.
 */
export const REBUILT_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "session",
  "message",
  "compaction",
  "model_change",
  "thinking_level_change",
  "session_info",
  "tab_label",
]);
