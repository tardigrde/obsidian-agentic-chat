import { type SessionInfo } from "../session/session-manager";
import { readableSkillPrompt, stripPromptPreamble } from "../session/session-title";

export interface SessionRowState {
  session: SessionInfo;
  title: string;
  meta: string;
  active: boolean;
}

/** Substring filter over a session's visible title text: display name and stripped first message (case-insensitive). */
export function filterSessions(sessions: SessionInfo[], query: string): SessionInfo[] {
  // Match the title as the row draws it: one line and one Unicode form.
  const needle = oneLine(query).normalize("NFC").toLowerCase();
  if (!needle) return sessions;
  return sessions.filter((session) => {
    const name = oneLine(readableSkillPrompt(session.name?.trim() ?? "")).normalize("NFC");
    // Search only what the row shows, so hidden attachment context never
    // matches. Guard against a nullish firstMessage so it never coerces to
    // "undefined" (which would otherwise match a search for "undef").
    const firstMessage = oneLine(readableSkillPrompt(stripPromptPreamble(session.firstMessage ?? ""))).normalize("NFC");
    return `${name}\n${firstMessage}`.toLowerCase().includes(needle);
  });
}

export function sessionRows(sessions: SessionInfo[], query: string, activePath: string | null): SessionRowState[] {
  return filterSessions(sessions, query).map((session) => {
    let title = sessionTitle(session);
    let meta = `${session.messageCount} ${plural(session.messageCount, "message")} · ${formatWhen(session.updatedAt)}`;
    if (session.unreadable) {
      title = `Unreadable conversation (${fileName(session.path)})`;
      meta = `This file cannot be opened. Delete it, or repair it by hand. · ${formatWhen(session.updatedAt)}`;
    }
    if (session.newerVersion !== undefined) {
      title = `Newer-format conversation (${fileName(session.path)})`;
      meta = `Saved by a newer version (format ${session.newerVersion}). Update Agentic Chat to open it. · ${formatWhen(session.updatedAt)}`;
    }
    return { session, title, meta, active: session.path === activePath };
  });
}

export function emptySessionMessage(totalSessions: number): string {
  return totalSessions === 0 ? "No saved conversations yet." : "No conversations match your search.";
}

export function removeSessionByPath(sessions: SessionInfo[], path: string): SessionInfo[] {
  return sessions.filter((session) => session.path !== path);
}

/**
 * Re-insert a session at its original index. Used to undo an optimistic removal
 * when the underlying delete fails, so the list keeps matching reality. A
 * no-op when the session is already present (e.g. a retry) to avoid duplicates.
 */
export function restoreSessionAt(sessions: SessionInfo[], session: SessionInfo, index: number): SessionInfo[] {
  if (sessions.some((entry) => entry.path === session.path)) return sessions;
  const next = [...sessions];
  const position = index < 0 || index > next.length ? next.length : index;
  next.splice(position, 0, session);
  return next;
}

/** The text prefilled when a row enters inline rename mode. */
export function sessionRenameDraft(session: SessionInfo): string {
  // One line: an <input type=text> drops newlines, which would make an
  // unchanged draft look edited and save it on blur.
  return oneLine(readableSkillPrompt(session.name?.trim() || stripPromptPreamble(session.firstMessage ?? "")));
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Return the name to persist for a rename, or null when Enter/blur/Escape should
 * only leave edit mode. Empty string is meaningful: it clears an existing custom
 * name and falls back to the first prompt.
 */
export function resolveSessionRename(session: SessionInfo, rawName: string, save: boolean): string | null {
  if (!save) return null;
  const hadCustomName = !!session.name?.trim();
  const current = sessionRenameDraft(session);
  const next = rawName.trim();
  const changed = next !== current;
  const clearsCustomName = next.length === 0 && hadCustomName;
  return changed && (next.length > 0 || clearsCustomName) ? next : null;
}

export function applySessionRename(session: SessionInfo, name: string): SessionInfo {
  return { ...session, name: name.trim() || undefined };
}

export function sessionTitle(session: SessionInfo): string {
  const single = sessionRenameDraft(session);
  return single.length > 80 ? `${single.slice(0, 80)}…` : single || "(no messages)";
}

export function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}
