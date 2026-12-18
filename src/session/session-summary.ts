import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { MessageSessionEntry, SessionEntry } from "./jsonl";

/** What the history list and the tab show for one session, read from its entries. */

export interface SessionInfo {
  id: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  name?: string;
  /** The user's short tab label, if any. Separate from `name`. */
  tabLabel?: string;
  messageCount: number;
  firstMessage: string;
  /**
   * The file is in the session folder but cannot be read as a session (no
   * header, bad JSON, read error). History still lists it, so the user can
   * see and delete it instead of losing it without a notice.
   */
  unreadable?: true;
  /** The file uses a newer session format. History lists it; loading refuses. */
  newerVersion?: number;
}

/** A session file row with its mtime, for history sorting and cleanup. */
export interface SessionFileInfo extends SessionInfo {
  modifiedTime: number;
}

export function summarizeSession(path: string, entries: SessionEntry[], modifiedTime: number): SessionInfo {
  const header = entries[0];
  if (!header || header.type !== "session") {
    throw new Error("Session entries must start with a session header.");
  }
  const messageEntries = entries.filter((entry): entry is MessageSessionEntry => entry.type === "message");
  return {
    id: header.id,
    path,
    createdAt: header.timestamp,
    updatedAt: new Date(getSessionModifiedTime(entries, modifiedTime)).toISOString(),
    name: getSessionName(entries),
    tabLabel: getTabLabel(entries),
    messageCount: messageEntries.length,
    firstMessage: getFirstUserMessage(messageEntries) || "(no messages)",
  };
}

export function getSessionName(entries: SessionEntry[]): string | undefined {
  let name: string | undefined;
  for (const entry of entries) {
    if (entry.type === "session_info") name = entry.name?.trim() || undefined;
  }
  return name;
}

export function getTabLabel(entries: SessionEntry[]): string | undefined {
  let label: string | undefined;
  for (const entry of entries) {
    if (entry.type === "tab_label") label = normalizeTabLabel(entry.label);
  }
  return label;
}

/** Longest tab label kept; the tab itself ellipsises long labels. */
export const MAX_TAB_LABEL_LENGTH = 32;

/** Trim and cap a tab label; an empty label is no label. */
export function normalizeTabLabel(label: string | undefined): string | undefined {
  const trimmed = label?.replace(/\s+/g, " ").trim() ?? "";
  return trimmed ? trimmed.slice(0, MAX_TAB_LABEL_LENGTH) : undefined;
}

function getFirstUserMessage(entries: MessageSessionEntry[]): string | undefined {
  for (const entry of entries) {
    if (entry.message.role === "user") return extractMessageText(entry.message);
  }
  return undefined;
}

export function getSessionModifiedTime(entries: SessionEntry[], fallback: number): number {
  let modifiedTime = fallback;
  for (const entry of entries) {
    if (entry.type === "message") {
      const ts = entry.message.timestamp;
      if (typeof ts === "number" && Number.isFinite(ts)) modifiedTime = Math.max(modifiedTime, ts);
      continue;
    }
    if (entry.type !== "session" && entry.timestamp) {
      const parsed = new Date(entry.timestamp).getTime();
      if (!Number.isNaN(parsed)) modifiedTime = Math.max(modifiedTime, parsed);
    }
  }
  return modifiedTime;
}

function extractMessageText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text",
    )
    .map((block) => block.text)
    .join("\n");
}
