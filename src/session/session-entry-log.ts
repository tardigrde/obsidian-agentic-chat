import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  keepsStoppedChildProblem,
  transcriptChildRuns,
  type AgentProblem,
} from "../agent/agent-problems";
import {
  pendingReportFromMessage,
  pendingReportsOnBranch,
  pendingReportsToKeep,
  reportedRunKeysOnBranch,
  type PendingReportRecord,
} from "./pending-reports";
import { normalizeFolderPath } from "../vault/path";
import {
  assertSessionVersion,
  createEntryId,
  getLastLeafId,
  getSessionPath,
  type AgentProblemSessionEntry,
  type CompactionUsageSessionEntry,
  type PendingReportDoneSessionEntry,
  type PendingReportSessionEntry,
  type SessionEntry,
  type SessionHeaderEntry,
  type SubagentUsageSessionEntry,
} from "./jsonl";

type EntryBase = { id: string; parentId: string | null; timestamp: string };
type NonHeaderEntry = Exclude<SessionEntry, SessionHeaderEntry>;

/** The session-manager primitives the detached-entry log needs to append safely. */
export interface SessionEntryLogHost {
  activeFile(): string | null;
  activeEntries(): SessionEntry[];
  activeLeaf(): string | null;
  exists(path: string): Promise<boolean>;
  readEntries(path: string): Promise<SessionEntry[]>;
  serialize<T>(path: string, write: () => Promise<T>): Promise<T>;
  appendActive(path: string, build: (base: EntryBase) => NonHeaderEntry): Promise<string>;
  /** Append to a file that is not active now; false when the file changed or went away. */
  appendDetached(path: string, entry: NonHeaderEntry): Promise<boolean>;
}

/**
 * The durable waiting-report queue and detached entry log in session files
 * (G7, D6). It owns the append-only pending_report / done entries, stopped
 * child problems, and the queue collapse on a transcript rewrite; the session
 * manager owns the file's serialized writes.
 */
export class SessionEntryLog {
  constructor(private readonly host: SessionEntryLogHost) {}

  /**
   * Persist one billed summary call a discarded compaction pass will not carry
   * in a summary (#669). Bound to the pass's session path, never the active one
   * after a swap; a gone file is skipped (the spend ledger still has the cost).
   */
  appendCompactionUsage(
    usage: CompactionUsageSessionEntry["usage"],
    options: { expectedPath?: string | null } = {},
  ): Promise<string> {
    return this.appendCompactionUsages([usage], options).then((ids) => ids[0] ?? "");
  }

  /** Persist all billed calls of one discarded pass in one serialized operation (#669). */
  appendCompactionUsages(
    usages: readonly CompactionUsageSessionEntry["usage"][],
    options: { expectedPath?: string | null } = {},
  ): Promise<string[]> {
    if (usages.length === 0) return Promise.resolve([]);
    if (options.expectedPath === null) return Promise.resolve([]);
    const file =
      options.expectedPath === undefined
        ? this.host.activeFile()
        : normalizeFolderPath(options.expectedPath, { allowPluginInternals: true });
    if (file === null) return Promise.resolve([]);
    return this.host.serialize(file, async () => {
      const active = this.host.activeFile() === file;
      if (!active && !(await this.host.exists(file))) return [];
      const entries = active ? this.host.activeEntries() : await this.host.readEntries(file);
      const header = entries[0];
      if (header?.type !== "session") return [];
      assertSessionVersion(header);
      const ids: string[] = [];
      if (active) {
        for (const usage of usages) {
          ids.push(await this.host.appendActive(file, (base) => ({ type: "compaction_usage", ...base, usage })));
        }
        return ids;
      }
      for (const usage of usages) {
        const entry: CompactionUsageSessionEntry = {
          type: "compaction_usage",
          id: createEntryId(entries),
          parentId: getLastLeafId(entries),
          timestamp: new Date().toISOString(),
          usage,
        };
        entries.push(entry);
        if (!(await this.host.appendDetached(file, entry))) break;
        ids.push(entry.id);
      }
      return ids;
    });
  }

  /** Record a stopped child's problem in a file a switch left behind: only while that file still has the run. */
  appendAgentProblemTo(path: string, problem: Record<string, unknown>): Promise<string> {
    return this.host.serialize(path, async () => {
      if (!(await this.host.exists(path))) return "";
      const entries = await this.host.readEntries(path);
      if (entries[0]?.type !== "session") return "";
      assertSessionVersion(entries[0]);
      const messages = entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
      if (!keepsStoppedChildProblem(problem as AgentProblem, transcriptChildRuns(messages))) return "";
      if (this.host.activeFile() === path) {
        return this.host.appendActive(path, (base) => ({ type: "agent_problem", ...base, problem }));
      }
      const entry: AgentProblemSessionEntry = {
        type: "agent_problem",
        id: createEntryId(entries),
        parentId: getLastLeafId(entries),
        timestamp: new Date().toISOString(),
        problem,
      };
      return (await this.host.appendDetached(path, entry)) ? entry.id : "";
    });
  }

  /** Waiting reports bound to the active session, in settle order. */
  pendingReports(): AgentMessage[] {
    const file = this.host.activeFile();
    if (file === null) return [];
    const entries = this.host.activeEntries();
    const header = entries[0];
    if (header?.type !== "session") return [];
    const leaf = this.host.activeLeaf();
    const reported = reportedRunKeysOnBranch(entries, leaf);
    return pendingReportsOnBranch(entries, leaf, header.id)
      .filter((record) => !reported.has(record.key))
      .map((record) => record.message);
  }

  /** Save a waiting report once per run key, bound to the session id of its file; "" when skipped. */
  appendPendingReportTo(path: string, message: AgentMessage): Promise<string> {
    const identity = pendingReportFromMessage(message);
    if (!identity) return Promise.resolve("");
    return this.host.serialize(path, async () => {
      const active = this.host.activeFile() === path;
      if (!active && !(await this.host.exists(path))) return "";
      const entries = active ? this.host.activeEntries() : await this.host.readEntries(path);
      const header = entries[0];
      if (header?.type !== "session") return "";
      assertSessionVersion(header);
      const leaf = active ? this.host.activeLeaf() : getLastLeafId(entries);
      if (reportedRunKeysOnBranch(entries, leaf).has(identity.key)) return "";
      if (pendingReportsOnBranch(entries, leaf, header.id).some((record) => record.key === identity.key)) return "";
      if (active) {
        return this.host.appendActive(path, (base) => ({
          type: "pending_report",
          ...base,
          sessionId: header.id,
          message,
        }));
      }
      const entry: PendingReportSessionEntry = {
        type: "pending_report",
        id: createEntryId(entries),
        parentId: getLastLeafId(entries),
        timestamp: new Date().toISOString(),
        sessionId: header.id,
        message,
      };
      return (await this.host.appendDetached(path, entry)) ? entry.id : "";
    });
  }

  /**
   * Close the waiting entry once the report is in the transcript, so a reload
   * never delivers it twice. A path closes the entry in that file even when it
   * is no longer active (a swap landed during the turn).
   */
  markDelivered(message: AgentMessage, sessionPath?: string | null): Promise<void> {
    const identity = pendingReportFromMessage(message);
    if (!identity) return Promise.resolve();
    const file =
      sessionPath === undefined
        ? this.host.activeFile()
        : sessionPath === null
          ? null
          : normalizeFolderPath(sessionPath, { allowPluginInternals: true });
    if (file === null) return Promise.resolve();
    return this.host.serialize(file, async () => {
      const active = this.host.activeFile() === file;
      if (!active && !(await this.host.exists(file))) return;
      const entries = active ? this.host.activeEntries() : await this.host.readEntries(file);
      const header = entries[0];
      if (header?.type !== "session") return;
      const leaf = active ? this.host.activeLeaf() : getLastLeafId(entries);
      if (!pendingReportsOnBranch(entries, leaf, header.id).some((record) => record.key === identity.key)) {
        return;
      }
      if (active) {
        await this.host.appendActive(file, (base) => ({
          type: "pending_report_done",
          ...base,
          sessionId: header.id,
          toolCallId: identity.toolCallId,
          childId: identity.childId,
        }));
        return;
      }
      const entry: PendingReportDoneSessionEntry = {
        type: "pending_report_done",
        id: createEntryId(entries),
        parentId: getLastLeafId(entries),
        timestamp: new Date().toISOString(),
        sessionId: header.id,
        toolCallId: identity.toolCallId,
        childId: identity.childId,
      };
      await this.host.appendDetached(file, entry);
    });
  }

  /** The waiting reports a rewind keeps, for re-emitting the queue in its rewritten file. */
  pendingToKeep(
    entries: readonly SessionEntry[],
    leafId: string | null,
    sessionId: string,
    messages: readonly AgentMessage[],
  ): PendingReportRecord[] {
    return pendingReportsToKeep(entries, leafId, sessionId, messages);
  }
}

/** Billed subagent calls recorded on the active branch. */
export function subagentUsageEntriesOnBranch(
  entries: SessionEntry[],
  leafId: string | null,
): Array<{ toolCallId: string; childId: string; usage: SubagentUsageSessionEntry["usage"] }> {
  const records: Array<{ toolCallId: string; childId: string; usage: SubagentUsageSessionEntry["usage"] }> = [];
  for (const entry of getSessionPath(entries, leafId)) {
    if (entry.type !== "subagent_usage") continue;
    if (typeof entry.toolCallId !== "string" || typeof entry.childId !== "string") continue;
    if (!entry.usage || typeof entry.usage !== "object") continue;
    records.push({ toolCallId: entry.toolCallId, childId: entry.childId, usage: entry.usage });
  }
  return records;
}

/** Billed summary calls kept after discarded compaction passes on the active branch. */
export function compactionUsageEntriesOnBranch(
  entries: SessionEntry[],
  leafId: string | null,
): CompactionUsageSessionEntry["usage"][] {
  const usages: CompactionUsageSessionEntry["usage"][] = [];
  for (const entry of getSessionPath(entries, leafId)) {
    if (entry.type !== "compaction_usage") continue;
    if (!entry.usage || typeof entry.usage !== "object") continue;
    usages.push(entry.usage);
  }
  return usages;
}
