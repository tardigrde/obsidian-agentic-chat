// Adapted from lhr0909/pi-obsidian (Simon Liang), MIT License.
// https://github.com/lhr0909/pi-obsidian
import type { ThinkingChoice } from "../constants";
import { approvalRecordsFromEntries, type ApprovalRecord } from "../agent/approval-outcomes";
import { agentProblemsFromEntries, keepsStoppedChildProblem, transcriptChildRuns, type AgentProblem } from "../agent/agent-problems";
import type { App, DataAdapter, Plugin } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ActionAuditEvent } from "../agent/action-audit-types";
import type { FileCheckpoint } from "../agent/checkpoint-types";
import { normalizeFolderPath } from "../vault/path";
import { getSessionModifiedTime, getSessionName, getTabLabel, normalizeTabLabel, summarizeSession, type SessionFileInfo, type SessionInfo } from "./session-summary";
export { MAX_TAB_LABEL_LENGTH, normalizeTabLabel, type SessionInfo } from "./session-summary";
import { slimCheckpoint } from "./checkpoint-slim";
import { ensureAdapterFolder, removeIfExists, renameOver } from "../vault/storage";
import {
  getPluginSessionDir,
  isSessionBackupPath,
  isSessionFilePath,
  isSessionTempPath,
  sessionFileName,
  SESSION_BACKUP_SUFFIX,
  SESSION_TEMP_MARKER,
} from "./session-paths";
import { SessionEntryLog } from "./session-entry-log";
import { isCurrentPendingEntry, preservedPrefix } from "./session-rewrite";
import { referencedArtifactIdsInSessions } from "./session-references";
import { REBUILT_ENTRY_TYPES } from "./session-entry-kinds";
import {
  type ActionAuditSessionEntry,
  type AgentProblemSessionEntry,
  type CompactionSessionEntry,
  type DiagnosticsSessionEntry,
  type FileCheckpointSessionEntry,
  assertSessionVersion,
  buildSessionContext,
  CURRENT_SESSION_VERSION,
  SessionVersionError,
  createEntryId,
  createSessionHeader,
  createSessionId,
  getContextMessageEntryIds,
  getLastCompactionEntry,
  getLastLeafId,
  getSessionPath,
  hasSessionHeader,
  isCompactionSummary,
  migrateSessionEntries,
  parseSessionEntries,
  serializeSessionEntries,
  sessionHeaderVersion,
  type MessageSessionEntry,
  type ModelChangeSessionEntry,
  type SessionContext,
  type SessionEntry,
  type SessionHeaderEntry,
  type SessionInfoEntry,
  type TabLabelSessionEntry,
  type ThinkingLevelChangeSessionEntry,
} from "./jsonl";

export interface SessionWriteOwnership {
  temps: Set<string>;
  backups: Set<string>;
  deleted: Set<string>; // Session files deleted by any manager over this adapter.
}

/**
 * Shared by every chat tab over one vault. "Is this temp/backup mine?" must be
 * answered across all managers, not per instance. Keyed by adapter so separate
 * vaults (and separate test adapters) never share entries.
 */
type EntryBase = { id: string; parentId: string | null; timestamp: string };

/**
 * One session file's writes. Appends are bound to a file when they are called
 * and queued per file, so each chains after the last entry written to that
 * file, whatever session is active when it runs (#633, swarm review of #642).
 */
interface FileWrites {
  tail: Promise<unknown>;
  /** Queued writes not yet settled; an idle entry for an inactive file is dropped. */
  pending: number;
  /** The last entry id written to the file, or loaded from it. */
  leaf: string | null;
  /** Paths whose first full-body checkpoint this file already has. */
  checkpointPaths: Set<string>;
  /** Whether the file's last byte is a newline, or null when that is unknown. */
  tailEndsWithNewline: boolean | null;
}

export class SessionWriteRegistry {
  private readonly ownershipByAdapter = new WeakMap<DataAdapter, SessionWriteOwnership>();

  ownershipFor(adapter: DataAdapter): SessionWriteOwnership {
    let ownership = this.ownershipByAdapter.get(adapter);
    if (!ownership) {
      ownership = { temps: new Set(), backups: new Set(), deleted: new Set() };
      this.ownershipByAdapter.set(adapter, ownership);
    }
    return ownership;
  }
}

export interface SessionDefaults {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingChoice;
}

export interface RewriteMessagesOptions {
  /** Session file the caller read before its long-running work started. */
  expectedPath?: string | null;
  /** Generation captured with {@link ObsidianSessionManager.getActiveSessionGeneration}. */
  expectedGeneration?: number;
}

export interface LoadSessionOptions {
  /**
   * Session file the caller expects to still be active when the read lands.
   * A load bound to the path it loads is a reload of the same conversation
   * (compaction recovery): the generation advances, the conversation does not.
   */
  expectedPath?: string | null;
  /** Generation captured with {@link ObsidianSessionManager.getActiveSessionGeneration}. */
  expectedGeneration?: number;
}

/**
 * Append-only JSONL conversation store under the plugin folder. Uses the vault
 * `DataAdapter` so it works on desktop and mobile without Node fs.
 */
export class ObsidianSessionManager {
  private readonly adapter: DataAdapter;
  private readonly sessionDir: string;
  private readonly cwd: string;
  private readonly pluginVersion: string | undefined;
  private sessionFile: string | null = null;
  private entries: SessionEntry[] = [];
  private leafId: string | null = null;
  /**
   * The one staleness counter. It advances on every transcript discontinuity:
   * a committed swap, a pointer move, a rewrite, a reload. A caller that
   * captured it and finds it changed must not write.
   */
  private sessionGeneration = 0;
  private readonly fileWrites = new Map<string, FileWrites>();
  /**
   * The generation at which the current conversation began. A swap or a rewind
   * starts a new conversation; an in-place rewrite (compaction) or a reload
   * does not, so a send prepared before a compaction is still deliverable.
   */
  private conversationGeneration = 0;
  /** Temp files owned by an in-flight rewrite in any manager on this adapter; stale cleanup must skip them. */
  private readonly pendingSessionTemps: Set<string>;
  /** Backups owned by an in-flight replace in any manager on this adapter;
   * reads must not restore them. */
  private readonly pendingSessionBackups: Set<string>;
  private readonly deletedPaths: Set<string>; // Deleted by any manager on this adapter; appends after a delete are refused.
  private readonly entryLog: SessionEntryLog;

  constructor(
    adapter: DataAdapter,
    sessionDir: string,
    cwd: string,
    registry: SessionWriteRegistry,
    pluginVersion?: string,
  ) {
    this.pluginVersion = pluginVersion;
    this.adapter = adapter;
    this.sessionDir = normalizeFolderPath(sessionDir, { allowPluginInternals: true });
    this.cwd = cwd;
    const ownership = registry.ownershipFor(adapter);
    this.pendingSessionTemps = ownership.temps;
    this.pendingSessionBackups = ownership.backups;
    this.deletedPaths = ownership.deleted;
    this.entryLog = new SessionEntryLog({
      activeFile: () => this.sessionFile,
      activeEntries: () => this.entries,
      activeLeaf: () => this.leafId,
      exists: (path) => this.adapter.exists(path),
      readEntries: async (path) => parseSessionEntries(await this.readSessionContent(path)),
      serialize: (path, write) => this.serializedFor(path, write),
      appendActive: (path, build) => this.appendTo(path, build),
      appendDetached: async (path, entry) => {
        const writes = this.writesFor(path);
        if (this.deletedPaths.has(path)) return false;
        await this.appendEntryLine(path, entry);
        writes.leaf = entry.id;
        return true;
      },
    });
  }

  static forPlugin(
    app: App,
    plugin: Plugin,
    registry: SessionWriteRegistry,
  ): ObsidianSessionManager {
    return new ObsidianSessionManager(
      app.vault.adapter,
      getPluginSessionDir(app, plugin),
      `obsidian-vault:${app.vault.getName()}`,
      registry,
      plugin.manifest.version,
    );
  }

  async createSession(defaults: SessionDefaults): Promise<SessionInfo> {
    await this.ensureSessionDirectory();
    const sessionId = createSessionId();
    const timestamp = new Date().toISOString();
    const fileTimestamp = timestamp.replace(/[:.]/g, "-");
    const sessionFile = `${this.sessionDir}/${fileTimestamp}_${sessionId}.jsonl`;
    this.sessionFile = sessionFile;
    this.beginConversation();
    this.entries = [createSessionHeader(sessionId, this.cwd, timestamp, this.pluginVersion)];
    this.leafId = null;
    this.dropIdleWrites();
    // Queued, so an append called before the header is on disk lands after it.
    const header = serializeSessionEntries(this.entries);
    await this.serializedFor(sessionFile, () => this.adapter.write(sessionFile, header));
    await this.appendModelChange(defaults.provider, defaults.modelId);
    await this.appendThinkingLevelChange(defaults.thinkingLevel);
    return this.getActiveSessionInfo();
  }

  async continueRecentSession(defaults: SessionDefaults): Promise<SessionInfo> {
    const recent = (await this.listSessions()).filter((session) => !session.unreadable);
    for (const session of recent) {
      try {
        await this.loadSession(session.path);
        return this.getActiveSessionInfo();
      } catch (error) {
        // A newer-format conversation stays listed for a future build; startup
        // continues with the newest session this build can actually read.
        if (!(error instanceof SessionVersionError)) throw error;
      }
    }
    return this.createSession(defaults);
  }

  async loadSession(path: string, options: LoadSessionOptions = {}): Promise<SessionInfo> {
    const sessionPath = normalizeFolderPath(path, { allowPluginInternals: true });
    // After this file's own queued writes, so the read sees them; other files' writes never block a load.
    return this.serializedFor(sessionPath, () => this.loadSessionNow(sessionPath, options));
  }

  private async loadSessionNow(sessionPath: string, options: LoadSessionOptions): Promise<SessionInfo> {
    await this.cleanupStaleSessionTemps();
    const content = await this.readSessionContent(sessionPath);
    const entries = parseSessionEntries(content);
    if (entries[0]?.type !== "session") {
      throw new Error("Session file is missing a session header.");
    }
    assertSessionVersion(entries[0]);
    const migrated = migrateSessionEntries(entries, sessionHeaderVersion(entries[0]));
    if (
      (options.expectedPath !== undefined && this.sessionFile !== options.expectedPath) ||
      (options.expectedGeneration !== undefined && this.sessionGeneration !== options.expectedGeneration)
    ) {
      throw new Error("Session changed before it could be loaded.");
    }
    const reload = options.expectedPath === sessionPath;
    this.sessionFile = sessionPath;
    if (reload) this.sessionGeneration += 1;
    else this.beginConversation();
    this.entries = migrated;
    this.leafId = getLastLeafId(migrated);
    const writes = this.writesFor(sessionPath);
    writes.leaf = this.leafId;
    writes.tailEndsWithNewline = content === "" || content.endsWith("\n");
    writes.checkpointPaths = new Set();
    // A file that is there again (restored from trash, or a delete that failed) can be written.
    this.deletedPaths.delete(sessionPath);
    this.dropIdleWrites();
    return this.getActiveSessionInfo();
  }

  async listSessions(): Promise<SessionInfo[]> {
    await this.ensureSessionDirectory();
    const listing = await this.adapter.list(this.sessionDir);
    const sessionFiles = this.listSessionPaths(listing.files);
    const sessions = await Promise.all(sessionFiles.map((path) => this.readSessionInfo(path)));
    return sessions
      .filter((session): session is SessionFileInfo => session !== null)
      .sort((left, right) => right.modifiedTime - left.modifiedTime)
      .map(({ modifiedTime: _modifiedTime, ...session }) => session);
  }

  async deleteSession(path: string): Promise<void> {
    const sessionPath = normalizeFolderPath(path, { allowPluginInternals: true });
    return this.serializedFor(sessionPath, () => this.deleteSessionNow(sessionPath));
  }

  private async deleteSessionNow(sessionPath: string): Promise<void> {
    // Appends queued after the delete are refused: a deleted file is never recreated without a header.
    this.deletedPaths.add(sessionPath);
    try {
      if (await this.adapter.exists(sessionPath)) await this.trashSessionFile(sessionPath);
    } catch (error) {
      // It can fail after the file reached the trash: then it stays refused.
      if (await this.adapter.exists(sessionPath).catch(() => true)) this.deletedPaths.delete(sessionPath);
      throw error;
    }
    await removeIfExists(this.adapter, `${sessionPath}${SESSION_BACKUP_SUFFIX}`);
    if (this.sessionFile === sessionPath) {
      this.sessionFile = null;
      this.beginConversation();
      this.entries = [];
      this.leafId = null;
    }
  }

  /**
   * A deleted conversation goes to the vault's `.trash` folder, so the user can
   * get it back. When the vault trash fails, the file is removed for good: a
   * delete must not leave the conversation in history.
   */
  private async trashSessionFile(path: string): Promise<void> {
    try {
      await this.adapter.trashLocal(path);
    } catch {
      // Fall through to the check and permanent removal.
    }
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  async listReferencedArtifactIds(): Promise<Set<string>> {
    await this.ensureSessionDirectory();
    return referencedArtifactIdsInSessions(
      this.adapter,
      this.sessionDir,
      (files) => this.listSessionPaths(files),
      (path) => this.readSessionContent(path),
    );
  }

  async appendMessage(message: AgentMessage): Promise<string> {
    return this.appendEntry<MessageSessionEntry>((base) => ({ type: "message", ...base, message }));
  }
  async appendModelChange(provider: string, modelId: string): Promise<string> {
    return this.appendEntry<ModelChangeSessionEntry>((base) => ({ type: "model_change", ...base, provider, modelId }));
  }
  async appendThinkingLevelChange(thinkingLevel: ThinkingChoice): Promise<string> {
    return this.appendEntry<ThinkingLevelChangeSessionEntry>((base) => ({ type: "thinking_level_change", ...base, thinkingLevel }));
  }
  async appendSessionName(name: string | undefined): Promise<string> {
    return this.appendEntry<SessionInfoEntry>((base) => ({ type: "session_info", ...base, name }));
  }
  async appendTabLabel(label: string | undefined): Promise<string> {
    return this.appendEntry<TabLabelSessionEntry>((base) => ({ type: "tab_label", ...base, label: normalizeTabLabel(label) }));
  }
  async appendActionAuditEvent(event: ActionAuditEvent): Promise<string> {
    return this.appendEntry<ActionAuditSessionEntry>((base) => ({ type: "action_audit", ...base, event }), event.timestamp);
  }
  /** A `/doctor` summary (codes and counts) for the miner (U4 #17). */
  async appendDiagnostics(summary: Record<string, unknown>): Promise<string> {
    return this.appendEntry<DiagnosticsSessionEntry>((base) => ({ type: "diagnostics", ...base, summary }));
  }
  /** A problem the agent ran into (`agent-problems.ts`). */
  async appendAgentProblem(problem: Record<string, unknown>): Promise<string> {
    return this.appendEntry<AgentProblemSessionEntry>((base) => ({ type: "agent_problem", ...base, problem }));
  }

  /** Record a stopped child's problem in a file a switch left behind: only while that file still has the run; else "". */
  appendAgentProblemTo(path: string, problem: Record<string, unknown>): Promise<string> {
    return this.entryLog.appendAgentProblemTo(normalizeFolderPath(path, { allowPluginInternals: true }), problem);
  }
  async appendFileCheckpoint(checkpoint: FileCheckpoint): Promise<string> {
    return this.appendEntry<FileCheckpointSessionEntry>((base, paths) => ({ type: "file_checkpoint", ...base, checkpoint: slimCheckpoint(checkpoint, paths) }), checkpoint.createdAt);
  }

  /**
   * Record a waiting subagent report in its session file (D6). Dedupe by run
   * key: a report already in the transcript or already waiting is not added
   * again. Returns the new entry id, or "" when nothing was written.
   */
  appendPendingReportTo(path: string, message: AgentMessage): Promise<string> {
    return this.entryLog.appendPendingReportTo(
      normalizeFolderPath(path, { allowPluginInternals: true }),
      message,
    );
  }

  /** The waiting reports bound to the active session, in settle order. */
  pendingReports(): AgentMessage[] {
    return this.entryLog.pendingReports();
  }

  /** Every message on the active branch, including history the last compaction preserved on disk. */
  branchMessages(): AgentMessage[] {
    return getSessionPath(this.entries, this.leafId).flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  }

  /**
   * The report reached the transcript: append its done marker when it was a
   * waiting report, so a later load never delivers it a second time.
   */
  markPendingReportDelivered(message: AgentMessage, sessionPath?: string | null): Promise<void> {
    return this.entryLog.markDelivered(message, sessionPath);
  }

  private writesFor(file: string): FileWrites {
    let writes = this.fileWrites.get(file);
    if (!writes) {
      writes = { tail: Promise.resolve(), pending: 0, leaf: null, checkpointPaths: new Set(), tailEndsWithNewline: null };
      this.fileWrites.set(file, writes);
    }
    return writes;
  }

  /** Run a write on a file after its previous one settles, failed or not, so each builds on that file's chain (#633). */
  private serializedFor<T>(file: string, write: () => Promise<T>): Promise<T> {
    const writes = this.writesFor(file);
    writes.pending += 1;
    const run = writes.tail.then(write, write);
    writes.tail = run.catch(() => undefined).then(() => {
      writes.pending -= 1;
      if (writes.pending === 0 && file !== this.sessionFile && this.fileWrites.get(file) === writes) this.fileWrites.delete(file);
    });
    return run;
  }

  /** Queue a rewrite or compaction on the active file, bound to it; with no session it runs at once and refuses. */
  private serializedActive<T>(write: (file: string | undefined) => Promise<T>): Promise<T> {
    const file = this.sessionFile;
    return file === null ? write(undefined) : this.serializedFor(file, () => write(file));
  }

  /** Forget the write state of inactive files with nothing queued: nothing can reach them any more. */
  private dropIdleWrites(): void {
    for (const [file, writes] of this.fileWrites) {
      if (writes.pending === 0 && file !== this.sessionFile) this.fileWrites.delete(file);
    }
  }

  /** Wait for every queued write to land. */
  async flushWrites(): Promise<void> {
    await Promise.all([...this.fileWrites.values()].map((writes) => writes.tail));
  }

  /**
   * Rename any session by path — the active one in memory, or another on disk by
   * appending a `session_info` entry to its file.
   */
  async renameSession(path: string, name: string | undefined): Promise<void> {
    const sessionPath = normalizeFolderPath(path, { allowPluginInternals: true });
    const trimmed = name?.trim() || undefined;
    if (this.sessionFile === sessionPath) {
      await this.appendSessionName(trimmed);
      return;
    }
    // On that file's queue, so it reads the file after this manager's own writes and chains after them.
    await this.serializedFor(sessionPath, async () => {
      // A load queued ahead of this rename made the file active: memory must get the entry too.
      if (this.sessionFile === sessionPath) {
        await this.appendTo(sessionPath, (base) => ({ type: "session_info", ...base, name: trimmed }));
        return;
      }
      const writes = this.writesFor(sessionPath);
      if (this.deletedPaths.has(sessionPath)) throw new Error("Session changed before the entry could be saved.");
      const entries = parseSessionEntries(await this.adapter.read(sessionPath));
      if (entries[0]?.type !== "session") throw new Error("Session file is missing a session header.");
      assertSessionVersion(entries[0]);
      const entry: SessionInfoEntry = {
        type: "session_info",
        id: createEntryId(entries),
        parentId: getLastLeafId(entries),
        timestamp: new Date().toISOString(),
        name: trimmed,
      };
      await this.appendEntryLine(sessionPath, entry);
      writes.leaf = entry.id;
    });
  }

  /**
   * Replace the active session's transcript with `messages`, rewriting the file
   * to a fresh linear chain (preserving the header + active model/thinking level).
   * Used by prompt editing to rewind a conversation to an earlier turn.
   *
   * `options` binds the rewrite to the session that was active when a longer
   * operation, such as summarization, started. A swap before or during the
   * write makes the rewrite fail instead of corrupting the new session.
   */
  rewriteMessages(messages: AgentMessage[], options: RewriteMessagesOptions = {}): Promise<void> {
    return this.serializedActive((file) => this.rewriteMessagesNow(messages, { expectedPath: file, ...options }));
  }

  private async rewriteMessagesNow(messages: AgentMessage[], options: RewriteMessagesOptions): Promise<void> {
    const sessionFile = this.sessionFile;
    if (!sessionFile) throw new Error("No active session.");
    const generation = this.sessionGeneration;
    if (options.expectedPath !== undefined && options.expectedPath !== sessionFile) {
      throw new Error("Session changed before the transcript rewrite could start.");
    }
    if (options.expectedGeneration !== undefined && options.expectedGeneration !== generation) {
      throw new Error("Session changed before the transcript rewrite could start.");
    }
    const header = this.entries[0];
    if (!header || header.type !== "session") throw new Error("Session file is missing a session header.");
    assertSessionVersion(header);
    const sessionName = getSessionName(this.entries);
    const tabLabel = getTabLabel(this.entries);
    const context = this.buildSessionContext();
    const lastCompaction = getLastCompactionEntry(this.entries, this.leafId);
    const preserved = lastCompaction ? preservedPrefix(this.entries, this.leafId, lastCompaction) : [];
    const preservedMessages = preserved.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    const pendingToKeep = this.entryLog.pendingToKeep(this.entries, this.leafId, header.id, [...messages, ...preservedMessages]);
    const rebuilt: SessionEntry[] = [header];
    let parentId: string | null = null;
    const push = (entry: Exclude<SessionEntry, SessionHeaderEntry>): void => {
      rebuilt.push(entry);
      parentId = entry.id;
    };

    if (lastCompaction) {
      // Keep every byte before the last compaction, including the messages it
      // already summarized. The new compaction record overrides it for the
      // model, so a rewind cannot delete the user's history from disk.
      for (const entry of preserved) push(entry);
      const summary = isCompactionSummary(messages[0]) ? messages[0] : lastCompaction.summary;
      const kept = isCompactionSummary(messages[0]) ? messages.slice(1) : messages;
      const nextCompaction: CompactionSessionEntry = {
        type: "compaction",
        id: createEntryId(rebuilt),
        parentId: lastCompaction.id,
        timestamp: new Date().toISOString(),
        summary,
        firstKeptEntryId: lastCompaction.id,
      };
      push(nextCompaction);
      let firstKeptEntryId = lastCompaction.id;
      for (const message of kept) {
        const entry: MessageSessionEntry = {
          type: "message",
          id: createEntryId(rebuilt),
          parentId,
          timestamp: new Date().toISOString(),
          message,
        };
        if (firstKeptEntryId === lastCompaction.id) firstKeptEntryId = entry.id;
        push(entry);
      }
      nextCompaction.firstKeptEntryId = firstKeptEntryId;
    } else {
      for (const message of messages) {
        push({
          type: "message",
          id: createEntryId(rebuilt),
          parentId,
          timestamp: new Date().toISOString(),
          message,
        });
      }
    }

    // Carry every entry that is not transcript across the rewrite: the audit
    // trail, file checkpoints (the text before an edit), diagnostics, legacy
    // entries, and types a newer version wrote (1.x keeps data it does not
    // understand). A rewind or compaction must not delete them; they keep
    // their content and timestamps and land after the rewritten messages.
    // Entries inside the preserved prefix are already present.
    const preservedIds = new Set(rebuilt.map((entry) => entry.id));
    for (const entry of this.entries) {
      if (REBUILT_ENTRY_TYPES.has(entry.type) || preservedIds.has(entry.id)) continue;
      // Current-shape pending reports are re-emitted at the end for the kept
      // runs; unknown or future-shape ones stay verbatim like other unknown data.
      if ((entry.type === "pending_report" || entry.type === "pending_report_done") && isCurrentPendingEntry(entry)) continue;
      if (entry.type === "agent_problem" && !keepsStoppedChildProblem(entry.problem as AgentProblem, transcriptChildRuns(messages))) continue;
      push({ ...(entry as Exclude<SessionEntry, SessionHeaderEntry>), id: createEntryId(rebuilt), parentId });
    }
    // Re-append session metadata after the rewritten transcript. Assistant
    // messages also carry provider/model ids, so trailing metadata preserves the
    // active config when a rewind keeps an older assistant message.
    if (context.model) {
      push({
        type: "model_change",
        id: createEntryId(rebuilt),
        parentId,
        timestamp: new Date().toISOString(),
        provider: context.model.provider,
        modelId: context.model.modelId,
      });
    }
    push({
      type: "thinking_level_change",
      id: createEntryId(rebuilt),
      parentId,
      timestamp: new Date().toISOString(),
      thinkingLevel: context.thinkingLevel,
    });
    // Carry over a custom session name so prompt editing doesn't silently lose it.
    if (sessionName) {
      push({
        type: "session_info",
        id: createEntryId(rebuilt),
        parentId,
        timestamp: new Date().toISOString(),
        name: sessionName,
      });
    }
    // The tab label survives a rewind or compaction the same way.
    if (tabLabel) {
      push({
        type: "tab_label",
        id: createEntryId(rebuilt),
        parentId,
        timestamp: new Date().toISOString(),
        label: tabLabel,
      });
    }
    for (const record of pendingToKeep) {
      push({
        type: "pending_report",
        id: createEntryId(rebuilt),
        parentId,
        timestamp: new Date().toISOString(),
        sessionId: header.id,
        message: record.message,
      });
    }
    await this.writeSessionFile(sessionFile, serializeSessionEntries(rebuilt));
    this.writesFor(sessionFile).leaf = parentId;
    this.writesFor(sessionFile).tailEndsWithNewline = true;
    const stale = this.sessionFile !== sessionFile || this.sessionGeneration !== generation;
    // The file is rewritten either way: while it is active, memory must match it.
    if (this.sessionFile === sessionFile) {
      this.entries = rebuilt;
      this.leafId = parentId;
    }
    if (stale) throw new Error("Session changed while rewriting the transcript.");
    // A successful rewrite is a new transcript revision. A compaction that read
    // the old revision must not treat its stale snapshot as current.
    this.sessionGeneration += 1;
  }

  /**
   * Append a compaction record: the summary replaces every message before the
   * first kept entry for the model, and no existing line is rewritten.
   */
  appendCompaction(summary: AgentMessage, firstKeptIndex: number, options: RewriteMessagesOptions = {}): Promise<void> {
    return this.serializedActive((file) => this.appendCompactionNow(summary, firstKeptIndex, { expectedPath: file, ...options }));
  }

  private async appendCompactionNow(summary: AgentMessage, firstKeptIndex: number, options: RewriteMessagesOptions): Promise<void> {
    const sessionFile = this.sessionFile;
    if (!sessionFile) throw new Error("No active session.");
    const generation = this.sessionGeneration;
    if (options.expectedPath !== undefined && options.expectedPath !== sessionFile) {
      throw new Error("Session changed before the compaction could start.");
    }
    if (options.expectedGeneration !== undefined && options.expectedGeneration !== generation) {
      throw new Error("Session changed before the compaction could start.");
    }
    const header = this.entries[0];
    if (!header || header.type !== "session") throw new Error("Session file is missing a session header.");
    assertSessionVersion(header);
    const firstKeptEntryId = getContextMessageEntryIds(this.entries, this.leafId)[firstKeptIndex];
    if (!firstKeptEntryId) {
      throw new Error("Compaction did not name a message entry to keep.");
    }
    const entry: CompactionSessionEntry = {
      type: "compaction",
      id: createEntryId(this.entries),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      summary,
      firstKeptEntryId,
    };
    await this.appendEntryLine(sessionFile, entry);
    this.writesFor(sessionFile).leaf = entry.id;
    // A swap can land while the append is in flight; never splice this record
    // into the new session's in-memory chain.
    if (this.sessionFile !== sessionFile) return;
    this.entries.push(entry);
    this.leafId = entry.id;
  }

  /** One approval record per tool call, from this session's audit events. */
  approvalRecords(): Map<string, ApprovalRecord> {
    return approvalRecordsFromEntries(this.entries);
  }

  /** The problems this session recorded (`agent-problems.ts`). */
  agentProblems(): AgentProblem[] {
    return agentProblemsFromEntries(this.entries);
  }

  buildSessionContext(): SessionContext {
    return buildSessionContext(this.entries, this.leafId);
  }

  hasActiveSession(): boolean {
    return this.sessionFile !== null;
  }

  getActiveSessionInfo(): SessionInfo {
    if (!this.sessionFile) throw new Error("No active session.");
    return summarizeSession(this.sessionFile, this.entries, Date.now());
  }

  getActiveSessionPath(): string | null {
    return this.sessionFile;
  }

  /** The current generation: the token a rewrite or reload must still match. */
  getActiveSessionGeneration(): number {
    return this.sessionGeneration;
  }

  /** The token a send must still match: it survives compaction, not a swap or rewind. */
  getConversationGeneration(): number {
    return this.conversationGeneration;
  }

  /**
   * Start a new conversation at a fresh generation and return it. A swap calls
   * this when it commits, before the old agent detaches and before the pointer
   * moves; a rewind calls it before its rewrite. Every holder of an older token
   * is stale from here on, even while the swap is still loading.
   */
  beginConversation(): number {
    this.sessionGeneration += 1;
    this.conversationGeneration = this.sessionGeneration;
    return this.sessionGeneration;
  }

  /** Append model/thinking-level changes when the active config drifts from the session. */
  async ensureConfiguration(defaults: SessionDefaults): Promise<void> {
    const context = this.buildSessionContext();
    if (context.model?.provider !== defaults.provider || context.model.modelId !== defaults.modelId) {
      await this.appendModelChange(defaults.provider, defaults.modelId);
    }
    if (context.thinkingLevel !== defaults.thinkingLevel) {
      await this.appendThinkingLevelChange(defaults.thinkingLevel);
    }
  }

  /**
   * Replace a session file through a temp file in the same folder, then rename.
   * A same-folder rename replaces the old file atomically on the desktop
   * filesystem, so a crash leaves either the old transcript or the new one.
   *
   * `DataAdapter.rename` does not promise to overwrite an existing file. If the
   * adapter refuses, keep the old bytes in `.bak` until the new file is in
   * place, then remove the backup. `readSessionContent` restores from `.bak`
   * when a crash lands between the remove and the rename.
   */
  private async writeSessionFile(sessionFile: string, content: string): Promise<void> {
    const tempPath = `${sessionFile}${SESSION_TEMP_MARKER}${createSessionId()}`;
    this.pendingSessionTemps.add(tempPath);
    try {
      await this.adapter.write(tempPath, content);
      await this.replaceSessionFile(tempPath, sessionFile);
    } catch (error) {
      await removeIfExists(this.adapter, tempPath);
      throw error;
    } finally {
      this.pendingSessionTemps.delete(tempPath);
    }
  }

  /** Rename the staged file into place, using a backup when overwrite is refused. */
  private async replaceSessionFile(tempPath: string, sessionFile: string): Promise<void> {
    await renameOver(this.adapter, tempPath, sessionFile, async () => {
      const backupPath = `${sessionFile}${SESSION_BACKUP_SUFFIX}`;
      this.pendingSessionBackups.add(backupPath);
      try {
        const previous = await this.adapter.read(sessionFile);
        await this.adapter.write(backupPath, previous);
        try {
          await this.adapter.remove(sessionFile);
          await this.adapter.rename(tempPath, sessionFile);
        } catch (error) {
          await this.restoreSessionFile(sessionFile, backupPath);
          throw error;
        }
        await removeIfExists(this.adapter, backupPath);
      } finally {
        this.pendingSessionBackups.delete(backupPath);
      }
    });
  }

  /** The session file's content when it exists and has a header, else null. */
  private async readIfValid(path: string): Promise<string | null> {
    try {
      const content = await this.adapter.read(path);
      return hasSessionHeader(content) ? content : null;
    } catch {
      return null;
    }
  }

  /** Put the old bytes back after a failed fallback replace. */
  private async restoreSessionFile(sessionFile: string, backupPath: string, force = false): Promise<void> {
    try {
      if (!force && (await this.adapter.exists(sessionFile))) {
        await removeIfExists(this.adapter, backupPath);
        return;
      }
      // Without a backup there is nothing to restore: never delete the file.
      if (!(await this.adapter.exists(backupPath))) return;
      if (await this.adapter.exists(sessionFile)) await this.adapter.remove(sessionFile);
      await this.adapter.rename(backupPath, sessionFile);
    } catch {
      // Keep the backup in place; the next load can try the restore again.
    }
  }

  /** Read a session, restoring `.bak` when the main file is missing or torn. */
  private async readSessionContent(path: string): Promise<string> {
    const backupPath = `${path}${SESSION_BACKUP_SUFFIX}`;
    let content: string | null = null;
    let readError: Error | undefined;
    try {
      content = await this.adapter.read(path);
      if (hasSessionHeader(content)) {
        if (!this.pendingSessionBackups.has(backupPath)) await removeIfExists(this.adapter, backupPath);
        return content;
      }
    } catch (error) {
      readError = error instanceof Error ? error : new Error(String(error));
    }
    if (!(await this.adapter.exists(backupPath))) {
      if (readError) throw readError;
      return content ?? "";
    }
    const backup = await this.adapter.read(backupPath);
    if (!hasSessionHeader(backup)) {
      if (readError) throw readError;
      return content ?? "";
    }
    if (this.pendingSessionBackups.has(backupPath)) {
      // A replace owns this backup until its rename finishes. Reading it is
      // safe, but do not restore it over the file the replace is landing.
      throw new Error("Session file is being replaced.");
    }
    // A replace in another tab can finish while this read awaited: its new
    // file is in place and it removed the backup. Use that file; restoring
    // the stale backup over it would delete the rewrite (#290 harness).
    const landed = await this.readIfValid(path);
    if (landed !== null) return landed;
    await this.restoreSessionFile(path, backupPath, true);
    return backup;
  }

  /** Include backup-only sessions so a crash-interrupted replace stays visible. */
  private listSessionPaths(files: string[]): string[] {
    const paths = new Set(files.filter(isSessionFilePath));
    for (const file of files) {
      if (!isSessionBackupPath(file)) continue;
      const sessionPath = file.slice(0, -SESSION_BACKUP_SUFFIX.length);
      if (!paths.has(sessionPath)) paths.add(sessionPath);
    }
    return [...paths];
  }

  /** Remove abandoned temp files left by an earlier crash. */
  private async cleanupStaleSessionTemps(): Promise<void> {
    let listing;
    try {
      listing = await this.adapter.list(this.sessionDir);
    } catch {
      return;
    }
    const stale = listing.files.filter(
      (path) => isSessionTempPath(path) && !this.pendingSessionTemps.has(path),
    );
    await Promise.all(stale.map((path) => removeIfExists(this.adapter, path)));
  }

  /**
   * Queue an append for the session active now. The entry is built when its
   * turn on that file comes (#633) and chains after the file's last entry; it
   * joins the in-memory transcript only if that session is still the active one.
   */
  private appendEntry<T extends Exclude<SessionEntry, { type: "session" }>>(build: (base: EntryBase, checkpointPaths: Set<string>) => T, timestamp?: string): Promise<string> {
    const file = this.sessionFile;
    if (file === null) return Promise.reject(new Error("No active session."));
    return this.serializedFor(file, () => this.appendTo(file, build, timestamp));
  }

  /** Append one entry line, first terminating a torn tail so the new line survives a reload. */
  private async appendEntryLine(file: string, entry: SessionEntry): Promise<void> {
    const writes = this.writesFor(file);
    if (writes.tailEndsWithNewline === null) {
      const tail = await this.adapter.read(file).catch(() => "?"); // unreadable = torn: a blank line is harmless
      writes.tailEndsWithNewline = tail === "" || tail.endsWith("\n");
    }
    try {
      await this.adapter.append(file, `${writes.tailEndsWithNewline ? "" : "\n"}${JSON.stringify(entry)}\n`);
    } catch (error) {
      // A failed append may have landed a partial line: check the tail again next time.
      writes.tailEndsWithNewline = null;
      throw error;
    }
    writes.tailEndsWithNewline = true;
  }

  private async appendTo(file: string, build: (base: EntryBase, checkpointPaths: Set<string>) => Exclude<SessionEntry, { type: "session" }>, timestamp = new Date().toISOString()): Promise<string> {
    const writes = this.writesFor(file);
    if (this.deletedPaths.has(file)) throw new Error("Session changed before the entry could be saved.");
    const live = file === this.sessionFile;
    // A copy: a failed write must not mark a path as already checkpointed in full.
    const checkpointPaths = new Set(writes.checkpointPaths);
    // The file's tail is the parent: it is right for a file that is not in memory too.
    const entry = build({ id: createEntryId(live ? this.entries : []), parentId: writes.leaf, timestamp }, checkpointPaths);
    // Write to disk first: if the append fails, memory stays consistent with what is persisted.
    await this.appendEntryLine(file, entry);
    writes.leaf = entry.id;
    writes.checkpointPaths = checkpointPaths;
    // A swap can land while the append is in flight: never splice the entry into another transcript.
    // Rewrites and reloads of this file are on its queue, so memory still ends at this entry's parent.
    if (this.sessionFile !== file) return entry.id;
    this.entries.push(entry);
    this.leafId = entry.id;
    return entry.id;
  }

  private async ensureSessionDirectory(): Promise<void> {
    await ensureAdapterFolder(this.adapter, this.sessionDir);
    await this.cleanupStaleSessionTemps();
  }

  private async readSessionInfo(path: string): Promise<SessionFileInfo | null> {
    try {
      const content = await this.readSessionContent(path);
      const stat = await this.adapter.stat(path);
      const entries = parseSessionEntries(content);
      const header = entries[0];
      if (header?.type !== "session") return this.unreadableSessionInfo(path);
      const modifiedTime = getSessionModifiedTime(entries, stat?.mtime ?? Date.now());
      const version = sessionHeaderVersion(header);
      return {
        ...summarizeSession(path, entries, modifiedTime),
        modifiedTime,
        ...(version > CURRENT_SESSION_VERSION ? { newerVersion: version } : {}),
      };
    } catch {
      return this.unreadableSessionInfo(path);
    }
  }

  private async unreadableSessionInfo(path: string): Promise<SessionFileInfo> {
    let modifiedTime = 0;
    try {
      modifiedTime = (await this.adapter.stat(path))?.mtime ?? 0;
    } catch {
      // Keep 0: the row sorts last.
    }
    const when = new Date(modifiedTime).toISOString();
    return {
      id: sessionFileName(path),
      path,
      createdAt: when,
      updatedAt: when,
      messageCount: 0,
      firstMessage: "",
      unreadable: true,
      modifiedTime,
    };
  }
}

export { getPluginSessionDir } from "./session-paths";

