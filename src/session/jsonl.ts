// Adapted from lhr0909/pi-obsidian (Simon Liang), MIT License.
// https://github.com/lhr0909/pi-obsidian
import type { ThinkingChoice } from "../constants";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ActionAuditEvent } from "../agent/action-audit-types";
import type { FileCheckpoint } from "../agent/checkpoint-types";
import type { ChildUsage } from "../agent/usage";
import { healDanglingToolCalls } from "./dangling-tool-calls";
import { isSummaryMessage } from "../agent/compaction";

export const CURRENT_SESSION_VERSION = 1;

/** A session written by a newer build cannot be read safely; never rewrite it. */
export class SessionVersionError extends Error {
  constructor(readonly version: number) {
    super(
      `This conversation uses session format ${version} from a newer version of Agentic Chat, but this build supports ${CURRENT_SESSION_VERSION}. ` +
        "Update the plugin to open it. The file was left unchanged.",
    );
    this.name = "SessionVersionError";
  }
}

/**
 * Version of a parsed header. Files from before versioning are version 1: their
 * shape is the current one, and the migration hook below starts from there.
 */
export function sessionHeaderVersion(header: SessionHeaderEntry | undefined): number {
  if (!header || typeof header.version !== "number" || !Number.isFinite(header.version)) {
    // Pre-versioning files are format 1, not whatever the current build uses:
    // when the format advances, their migration must still run from step 1.
    return 1;
  }
  return Math.trunc(header.version);
}

/** Throw before any read that could lead to a rewrite when the file is newer. */
export function assertSessionVersion(header: SessionHeaderEntry | undefined): void {
  const version = sessionHeaderVersion(header);
  if (version > CURRENT_SESSION_VERSION) throw new SessionVersionError(version);
}

type SessionMigration = (entries: SessionEntry[]) => SessionEntry[];

/**
 * Older formats migrate here, one step per version. Empty today: version 1 is
 * the first format, and the list is the hook for the next change.
 */
const SESSION_MIGRATIONS: Readonly<Record<number, SessionMigration>> = {};

/** Apply every migration between `fromVersion` and the current format. */
export function migrateSessionEntries(entries: SessionEntry[], fromVersion: number): SessionEntry[] {
  let migrated = entries;
  for (let version = fromVersion; version < CURRENT_SESSION_VERSION; version += 1) {
    const migration = SESSION_MIGRATIONS[version];
    if (migration) migrated = migration(migrated);
  }
  return migrated;
}

export interface SessionHeaderEntry {
  type: "session";
  version: typeof CURRENT_SESSION_VERSION;
  id: string;
  timestamp: string;
  cwd: string;
  /** Plugin release that created the file. Absent in older files. For bug reports only. */
  pluginVersion?: string;
  /** Usage a rewind to zero messages kept on the header (SON-2). */
  rewoundUsage?: import("@earendil-works/pi-ai").Usage;
}

export interface MessageSessionEntry {
  type: "message";
  id: string;
  parentId: string | null;
  timestamp: string;
  message: AgentMessage;
}

export interface ModelChangeSessionEntry {
  type: "model_change";
  id: string;
  parentId: string | null;
  timestamp: string;
  provider: string;
  modelId: string;
  /** The model profile (#673), when it is not the starting profile of `provider`. */
  profile?: string;
}

export interface ThinkingLevelChangeSessionEntry {
  type: "thinking_level_change";
  id: string;
  parentId: string | null;
  timestamp: string;
  thinkingLevel: ThinkingChoice;
}

export interface SessionInfoEntry {
  type: "session_info";
  id: string;
  parentId: string | null;
  timestamp: string;
  name?: string;
}

/**
 * The tab label: a short word the user gives the chat tab (double-click,
 * long-press, or the tab menu). It is not the session name, which stays the
 * auto name from the first prompt or a rename in history. The last entry wins;
 * no `label` clears it, and the tab shows its number again.
 */
export interface TabLabelSessionEntry {
  type: "tab_label";
  id: string;
  parentId: string | null;
  timestamp: string;
  label?: string;
}

export interface ActionAuditSessionEntry {
  type: "action_audit";
  id: string;
  parentId: string | null;
  timestamp: string;
  event: ActionAuditEvent;
  rewound?: boolean; // a rewind cut its turn: kept for the log, not drawn
}

export interface FileCheckpointSessionEntry {
  type: "file_checkpoint";
  id: string;
  parentId: string | null;
  timestamp: string;
  checkpoint: FileCheckpoint;
}

/**
 * One billed subagent model call, saved as it ends so a hard kill cannot drop
 * the conversation spend (A07-M7). The sum is ignored once a report or stopped
 * child record for the run covers it.
 */
export interface SubagentUsageSessionEntry {
  type: "subagent_usage";
  id: string;
  parentId: string | null;
  timestamp: string;
  toolCallId: string;
  childId: string;
  usage: ChildUsage;
}
export type CompactionUsageSessionEntry = { type: "compaction_usage"; id: string; parentId: string | null; timestamp: string; usage: import("@earendil-works/pi-ai").Usage };

/**
 * Append-only compaction record. The summary replaces every message before
 * `firstKeptEntryId` for the model; those messages stay in the file untouched.
 * The latest compaction on the active branch wins.
 */
export interface CompactionSessionEntry {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: AgentMessage;
  firstKeptEntryId: string;
}

/**
 * What `/doctor` saw (U4 #17): codes and counts only, redacted by
 * construction. The chaos miner reads it; the transcript ignores it.
 */
export interface DiagnosticsSessionEntry {
  type: "diagnostics";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: Record<string, unknown>;
}

/**
 * A problem the agent ran into (`src/agent/agent-problems.ts`, #578): one per
 * entry, with a `category`. Like every non-transcript entry, a rewrite keeps it.
 */
export interface AgentProblemSessionEntry {
  type: "agent_problem";
  id: string;
  parentId: string | null;
  timestamp: string;
  problem: Record<string, unknown>;
}

/**
 * A settled child report waiting for the session's next prompt (D6, G7).
 * It is an entry of its own, not a transcript message, so a pending report
 * does not shift transcript indices or look like a delivered turn. Loading
 * restores it to the session's pending queue; the next prompt delivers it.
 */
export interface PendingReportSessionEntry {
  type: "pending_report";
  id: string;
  parentId: string | null;
  timestamp: string;
  /** The session id this report belongs to (the file header id). */
  sessionId: string;
  message: AgentMessage;
}

/**
 * The pending report reached the transcript or was otherwise delivered: a
 * later load must not enqueue it again (also after compaction folded the
 * report message out of the visible transcript).
 */
export interface PendingReportDoneSessionEntry {
  type: "pending_report_done";
  id: string;
  parentId: string | null;
  timestamp: string;
  sessionId: string;
  toolCallId: string;
  childId: string;
}

/**
 * Legacy entry written by the removed plan tracker. Kept in the union so old
 * session files still parse and typecheck; the state is ignored on load.
 */
export interface LegacyPlanTrackerSessionEntry {
  type: "plan_tracker";
  id: string;
  parentId: string | null;
  timestamp: string;
  state?: unknown;
}

export type SessionEntry =
  | SessionHeaderEntry
  | MessageSessionEntry
  | ModelChangeSessionEntry
  | ThinkingLevelChangeSessionEntry
  | SessionInfoEntry
  | TabLabelSessionEntry
  | ActionAuditSessionEntry
  | FileCheckpointSessionEntry
  | SubagentUsageSessionEntry | CompactionUsageSessionEntry
  | CompactionSessionEntry
  | DiagnosticsSessionEntry
  | AgentProblemSessionEntry
  | PendingReportSessionEntry
  | PendingReportDoneSessionEntry
  | LegacyPlanTrackerSessionEntry;

export interface SessionContext {
  messages: AgentMessage[];
  model: { provider: string; modelId: string; profile?: string } | null;
  thinkingLevel: ThinkingChoice;
  /** Usage a rewind to zero kept on the session header (SON-2). */
  carriedUsage?: import("@earendil-works/pi-ai").Usage;
}

export function createSessionHeader(
  id: string,
  cwd: string,
  timestamp = new Date().toISOString(),
  pluginVersion?: string,
): SessionHeaderEntry {
  return {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id,
    timestamp,
    cwd,
    ...(pluginVersion ? { pluginVersion } : {}),
  };
}

export interface ParsedSessionEntries {
  entries: SessionEntry[];
  /** Lines that were not valid entries and were skipped on load. */
  skipped: number;
}

export function parseSessionEntriesWithStats(content: string): ParsedSessionEntries {
  const entries: SessionEntry[] = [];
  let skippedCount = 0;
  // Skipped entry id → its parent, so the children stay on the chain.
  const skipped = new Map<string, string | null>();
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skippedCount += 1;
      // Skip a corrupt line; log it so silent data loss stays visible.
      console.warn("Agentic chat: skipping unparseable session entry.");
      continue;
    }
    if (!isSessionEntry(parsed)) {
      skippedCount += 1;
      const bad = parsed as { id?: unknown; parentId?: string | null } | null;
      if (typeof bad?.id === "string") skipped.set(bad.id, bad.parentId ?? null);
      console.warn("Agentic chat: skipping malformed session entry.");
      continue;
    }
    const entry = parsed as SessionEntry & { parentId?: string | null };
    // Bounded: skipped lines that point at each other must not loop.
    for (let hops = skipped.size; hops > 0 && entry.parentId && skipped.has(entry.parentId); hops--) entry.parentId = skipped.get(entry.parentId) ?? null;
    entries.push(entry);
  }
  return { entries, skipped: skippedCount };
}

export function parseSessionEntries(content: string): SessionEntry[] {
  return parseSessionEntriesWithStats(content).entries;
}

/**
 * A parsed line worth keeping: a plain record with a string `type`. A message
 * entry also needs a message object with a string `role`; unknown types stay,
 * because 1.x keeps data it does not understand.
 */
function isSessionEntry(value: unknown): value is SessionEntry {
  // An array or a bare value has no string `type`.
  const entry = value as { type?: unknown; message?: { role?: unknown } | null } | null;
  if (typeof entry?.type !== "string") return false;
  return entry.type !== "message" || typeof entry.message?.role === "string";
}

export function serializeSessionEntries(entries: SessionEntry[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

/** True when the first entry in `content` is a session header. */
export function hasSessionHeader(content: string): boolean {
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const raw = line.startsWith("\uFEFF") ? line.slice(1) : line;
      return (JSON.parse(raw) as { type?: unknown }).type === "session";
    } catch {
      return false;
    }
  }
  return false;
}

/** True for the synthetic user message a compaction record stores as its summary. */
export function isCompactionSummary(message: AgentMessage | undefined): boolean {
  return message !== undefined && isSummaryMessage(message);
}

/**
 * One entry id per message the model sees. `null` is the synthetic summary
 * message that lives on the latest compaction record rather than in a message
 * entry. The latest compaction on the branch replaces everything before its
 * `firstKeptEntryId`, while the older bytes stay in the file.
 */
export function getContextMessageEntryIds(
  entries: SessionEntry[],
  leafId?: string | null,
): Array<string | null> {
  const path = getEntryPath(entries, indexEntries(entries), leafId);
  let latestCompaction = -1;
  for (let index = 0; index < path.length; index += 1) {
    if (path[index]?.type === "compaction") latestCompaction = index;
  }
  if (latestCompaction < 0) {
    return path.flatMap((entry) => (entry.type === "message" ? [entry.id] : []));
  }
  const compaction = path[latestCompaction] as CompactionSessionEntry;
  const keptIndex = path.findIndex(
    (entry, index) => index < latestCompaction && entry.id === compaction.firstKeptEntryId,
  );
  const start = keptIndex >= 0 ? keptIndex : latestCompaction;
  const ids: Array<string | null> = [null];
  for (let index = start; index < path.length; index += 1) {
    if (index === latestCompaction) continue;
    const entry = path[index];
    if (entry?.type === "message") ids.push(entry.id);
  }
  return ids;
}

/** The entries on the active branch, oldest first (header excluded). */
export function getSessionPath(
  entries: SessionEntry[],
  leafId?: string | null,
): Array<Exclude<SessionEntry, SessionHeaderEntry>> {
  return getEntryPath(entries, indexEntries(entries), leafId);
}

/** The latest compaction record on the active branch, if any. */
export function getLastCompactionEntry(
  entries: SessionEntry[],
  leafId?: string | null,
): CompactionSessionEntry | undefined {
  const path = getEntryPath(entries, indexEntries(entries), leafId);
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index];
    if (entry?.type === "compaction") return entry;
  }
  return undefined;
}

/** Rebuild the resumable transcript by walking the parent chain to `leafId`. */
export function buildSessionContext(entries: SessionEntry[], leafId?: string | null): SessionContext {
  const byId = indexEntries(entries);
  const path = getEntryPath(entries, byId, leafId);
  let assistantModel: SessionContext["model"] = null;
  let modelChange: SessionContext["model"] = null;
  let thinkingLevel: ThinkingChoice = "off";
  let summary: AgentMessage | undefined;
  for (const entry of path) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      assistantModel = { provider: entry.message.provider, modelId: entry.message.model };
    }
    if (entry.type === "model_change") modelChange = { provider: entry.provider, modelId: entry.modelId, ...(entry.profile ? { profile: entry.profile } : {}) };
    if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
  }
  const messages: AgentMessage[] = [];
  for (const id of getContextMessageEntryIds(entries, leafId)) {
    if (id === null) {
      if (!summary) {
        const compaction = getLastCompactionEntry(entries, leafId);
        summary = compaction?.summary;
      }
      if (summary) messages.push(summary);
      continue;
    }
    const entry = byId.get(id);
    if (entry?.type === "message") messages.push(entry.message);
  }
  const header = entries[0];
  return {
    messages: healDanglingToolCalls(messages),
    model: modelChange ?? assistantModel,
    thinkingLevel,
    ...(header?.type === "session" && header.rewoundUsage ? { carriedUsage: header.rewoundUsage } : {}),
  };
}

export function getLastLeafId(entries: SessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry && entry.type !== "session") return entry.id;
  }
  return null;
}

export function createEntryId(existingEntries: SessionEntry[]): string {
  const existingIds = new Set(existingEntries.filter((entry) => entry.type !== "session").map((entry) => entry.id));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = createRandomId().slice(0, 8);
    if (!existingIds.has(id)) return id;
  }
  return createRandomId();
}

export function createSessionId(): string {
  return createRandomId();
}

type NonHeaderEntry = Exclude<SessionEntry, SessionHeaderEntry>;

function indexEntries(entries: SessionEntry[]): Map<string, NonHeaderEntry> {
  const byId = new Map<string, NonHeaderEntry>();
  for (const entry of entries) {
    if (entry.type !== "session") byId.set(entry.id, entry);
  }
  return byId;
}

function getEntryPath(entries: SessionEntry[], byId: Map<string, NonHeaderEntry>, leafId?: string | null): NonHeaderEntry[] {
  if (leafId === null) return [];
  let leaf = leafId ? byId.get(leafId) : undefined;
  if (!leaf) leaf = getLastNonHeaderEntry(entries);
  if (!leaf) return [];
  const path: NonHeaderEntry[] = [];
  let current: NonHeaderEntry | undefined = leaf;
  // A damaged file can link parents in a circle: each entry counts once.
  while (current && !path.includes(current)) {
    path.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path;
}

function getLastNonHeaderEntry(entries: SessionEntry[]): NonHeaderEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry && entry.type !== "session") return entry;
  }
  return undefined;
}

function createRandomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
