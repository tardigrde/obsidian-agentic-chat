import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { tryShowNotice } from "../ui/notifications";
import type { LoadSessionOptions, SessionInfo } from "../session/session-manager";
import type { ActivateSessionOptions, ActiveSessionSnapshot } from "./conversation";
import { AgentSessionSwapQueue, type AgentSessionSwapState } from "./session-swap-queue";
import { errorMessage } from "../utils/errors";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";

/** A deleted session leaves saved tool output behind. A failed cleanup must not fail the delete. */
export async function cleanupArtifactsAfterDelete(store: ToolArtifactStoreLike | undefined): Promise<void> {
  try {
    await store?.cleanupArtifacts?.();
  } catch (error) {
    console.warn(`Agentic Chat: artifact cleanup after session deletion failed: ${errorMessage(error)}`);
  }
}

export interface AgentSessionActionsRuntime {
  readonly activePath: string | null;
  /** Advances on every transcript discontinuity; a rewrite must still match it. */
  readonly generation: number;
  /** The generation the current conversation began at; a send must still match it. */
  readonly conversationGeneration: number;
  /** Commit a swap or rewind: every older token is stale from here on. */
  beginConversation(): number;
  continueRecent(): Promise<ActiveSessionSnapshot>;
  create(): Promise<ActiveSessionSnapshot>;
  load(path: string, options?: LoadSessionOptions): Promise<ActiveSessionSnapshot>;
  list(): Promise<SessionInfo[]>;
  delete(path: string): Promise<void>;
  rename(path: string, name: string): Promise<void>;
  setTabLabel(label: string | undefined): Promise<void>;
  /** Cut the branch before history message `index`. */
  rewindMessages(
    index: number,
    options?: { expectedPath?: string | null; expectedGeneration?: number },
  ): Promise<ActiveSessionSnapshot>;
  appendCompaction(
    summary: AgentMessage,
    firstKeptIndex: number,
    options?: { expectedPath?: string | null; expectedGeneration?: number },
  ): Promise<void>;
  appendCompactionUsages(usages: readonly Usage[], options?: { expectedPath?: string | null }): Promise<void>;
  refreshInfoIfActive(): SessionInfo | undefined;
}

export interface AgentSessionActivationRuntime {
  readonly currentAgent: Agent | null;
  prepareResources(): Promise<void>;
  detachAgent(): void;
  leaveAgent(): Promise<void>;
  activate(messages: AgentMessage[], options?: ActivateSessionOptions): Promise<void>;
  /** Put a transcript the session file already holds on a fresh agent. */
  installTranscript(messages: AgentMessage[]): unknown;
}

/** The session and generation a caller captured together with its transcript. */
export interface SessionBinding {
  expectedPath: string | null;
  expectedGeneration: number;
  /** A Stop before the compaction record is written cancels the commit. */
  signal?: AbortSignal;
}

/**
 * The session file holds the compacted transcript, but neither the install nor
 * a reload could put it on the live agent.
 */
export class CompactionNotLiveError extends Error {
  constructor(cause: unknown) {
    super("The compacted transcript is saved, but the live conversation could not be replaced.", { cause });
    this.name = "CompactionNotLiveError";
  }
}

export interface AgentSessionActionsOptions {
  sessions: AgentSessionActionsRuntime;
  activation: AgentSessionActivationRuntime;
  isTurnInFlight?: () => boolean;
  notifyChange: () => void;
  afterDelete?: () => void | Promise<void>;
}

/**
 * The only sequencer for the live session. Every operation that moves the
 * session pointer, rewrites the transcript, or replaces the live agent runs as
 * one step of this queue, so no two of them interleave.
 */
export class AgentSessionActions {
  private readonly sessionSwaps = new AgentSessionSwapQueue();
  /**
   * Set when this tab lost its session to a delete in another tab and could
   * not start a fresh one. The next recovery then creates a session instead of
   * continuing the most recent one, which can be open in another tab.
   */
  private freshOnRecovery = false;

  constructor(private readonly options: AgentSessionActionsOptions) {}

  getSwapState(): AgentSessionSwapState {
    const state = this.sessionSwaps.state;
    // A failed swap that left a live agent is not a blocked UI: sends and the
    // queued-prompt flush can still use that agent. Only report failure when no
    // agent survived; the next swap retries and clears it.
    return state === "failed" && this.options.activation.currentAgent ? "live" : state;
  }

  /**
   * The conversation a send binds to. It changes when a swap or rewind commits
   * and survives compaction.
   */
  getSessionToken(): number {
    return this.options.sessions.conversationGeneration;
  }

  /** The session and generation a rewrite must still match when it lands. */
  getBinding(): SessionBinding {
    return {
      expectedPath: this.options.sessions.activePath,
      expectedGeneration: this.options.sessions.generation,
    };
  }

  /**
   * Advance the token only when a swap is committed to changing the session.
   * A failure before this point leaves the old session live, so a prompt
   * prepared against it must still be accepted.
   */
  private commitSessionChange(): number {
    return this.options.sessions.beginConversation();
  }

  /**
   * Wait for any in-flight swap. A failed swap is not sticky: when no agent
   * survived, the caller falls through to {@link ensureSessionAgent}, which
   * retries the recent session on the next send or session action.
   */
  async waitForLive(): Promise<void> {
    await this.sessionSwaps.waitForSettled();
  }

  /** Startup path: continue the recent session only when no agent is live. */
  async ensureSessionAgent(): Promise<void> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      if (this.options.activation.currentAgent) return;
      const fresh = this.freshOnRecovery;
      const loaded = await this.loadIntoNewAgent(setPhase, () =>
        fresh ? this.options.sessions.create() : this.options.sessions.continueRecent(),
      );
      this.noticeSkippedLines(loaded);
      this.freshOnRecovery = false;
    });
  }

  async continueRecentSession(): Promise<void> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      const loaded = await this.loadIntoNewAgent(setPhase, () => this.options.sessions.continueRecent());
      this.noticeSkippedLines(loaded);
    });
  }

  async newSession(): Promise<void> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      const previousPath = this.options.sessions.activePath;
      await this.options.activation.prepareResources();
      // Commit only after the resource reload succeeds. A failed reload leaves
      // the old session live, so its token must stay valid for queued prompts.
      // Leave the old agent before the session pointer moves: its message_end/agent_end belong in the old file.
      await this.options.activation.leaveAgent();
      this.commitSessionChange();
      setPhase("loading");
      let messages: AgentMessage[];
      try {
        ({ messages } = await this.options.sessions.create());
      } catch (error) {
        if (await this.restorePreviousSession(previousPath, setPhase)) {
          throw new Error("Could not create a new session; the previous session is still open.", { cause: error });
        }
        // A failed fresh-tab creation must retry a fresh session on recovery,
        // never continue the most recent one (that can be open in another tab).
        this.freshOnRecovery = true;
        throw error;
      }
      setPhase("activating");
      await this.activateSession(messages);
    });
  }

  listSessions(): Promise<SessionInfo[]> {
    return this.options.sessions.list();
  }

  async loadSession(path: string): Promise<void> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      const previousPath = this.options.sessions.activePath;
      // Reload before detaching: a failed reload must leave the previous agent
      // and its session-local state intact.
      await this.options.activation.prepareResources();
      await this.options.activation.leaveAgent();
      setPhase("loading");
      let messages: AgentMessage[];
      let skippedLines: number | undefined;
      try {
        const loaded = await this.options.sessions.load(path);
        messages = loaded.messages;
        skippedLines = loaded.skippedLines;
      } catch (error) {
        if (await this.restorePreviousSession(previousPath, setPhase)) {
          throw new Error(`Could not load ${path}: ${errorMessage(error)}; the previous session is still open.`, { cause: error });
        }
        throw error;
      }
      // Commit only after the target really loaded: a failed load is not a switch.
      this.commitSessionChange();
      setPhase("activating");
      await this.activateSession(messages);
      this.noticeSkippedLines({ skippedLines });
    });
  }

  private noticeSkippedLines(snapshot: { skippedLines?: number }): void {
    const count = snapshot.skippedLines ?? 0;
    if (count <= 0) return;
    tryShowNotice(`Agentic chat: ${count} damaged line${count === 1 ? "" : "s"} skipped while loading this conversation.`);
  }

  async deleteSession(path: string): Promise<void> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      const active = this.options.sessions.activePath;
      if (active !== path) {
        await this.options.sessions.delete(path);
        await this.options.afterDelete?.();
        this.options.notifyChange();
        return;
      }
      await this.options.activation.prepareResources();
      this.commitSessionChange();
      this.options.activation.detachAgent();
      setPhase("loading");
      try {
        await this.options.sessions.delete(path);
        await this.options.afterDelete?.();
        const { messages } = await this.options.sessions.create();
        setPhase("activating");
        await this.activateSession(messages);
      } catch (error) {
        if (await this.recoverLiveSession(path, setPhase)) {
          throw new Error(`Could not delete ${path}; a session is still open.`, { cause: error });
        }
        throw error;
      }
    });
  }

  /** Delete every session file. Resolves with the deleted paths and the visible ones. */
  async clearSessions(): Promise<{ deleted: string[]; visible: string[] }> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      const sessions = await this.options.sessions.list();
      if (sessions.length === 0) {
        this.options.notifyChange();
        return { deleted: [], visible: [] };
      }
      const previousPath = this.options.sessions.activePath;
      await this.options.activation.prepareResources();
      this.commitSessionChange();
      this.options.activation.detachAgent();
      setPhase("loading");
      try {
        for (const session of sessions) await this.options.sessions.delete(session.path);
        await this.options.afterDelete?.();
        const { messages } = await this.options.sessions.create();
        setPhase("activating");
        await this.activateSession(messages);
        // The history list hides empty files; the count names only visible conversations (A03-M33).
        // Background tabs still release every deleted file, empty ones included.
        return {
          deleted: sessions.map((session) => session.path),
          visible: sessions
            .filter((session) => session.messageCount > 0 || session.unreadable || session.newerVersion !== undefined)
            .map((session) => session.path),
        };
      } catch (error) {
        if (await this.recoverLiveSession(previousPath, setPhase)) {
          throw new Error("Could not clear sessions; a session is still open.", { cause: error });
        }
        throw error;
      }
    });
  }

  /**
   * Another tab deletes `paths`. When this tab's session is one of them, drop
   * it and start a fresh session. It runs in this tab's queue, so a load that
   * was in flight when the delete started lands first and is checked too. The
   * delete here also removes the file again if a late append from the old
   * agent recreated it without a header. A failure never falls back to the
   * most recent session: that one can be open in another tab.
   */
  async releaseDeletedSession(paths: ReadonlySet<string>): Promise<void> {
    return this.sessionSwaps.enqueue(async (setPhase) => {
      const active = this.options.sessions.activePath;
      if (!active || !paths.has(active)) return;
      // The file is gone or going: stop the old agent before anything else,
      // so it cannot append to the deleted path.
      this.commitSessionChange();
      this.options.activation.detachAgent();
      setPhase("loading");
      try {
        await this.options.sessions.delete(active);
        await this.options.activation.prepareResources();
        const { messages } = await this.options.sessions.create();
        setPhase("activating");
        await this.activateSession(messages);
      } catch (error) {
        this.freshOnRecovery = true;
        throw error;
      }
    });
  }

  async renameSession(path: string, name: string): Promise<void> {
    await this.options.sessions.rename(path, name);
    this.options.sessions.refreshInfoIfActive();
    this.options.notifyChange();
  }

  async setTabLabel(label: string | undefined): Promise<void> {
    await this.options.sessions.setTabLabel(label);
    this.options.sessions.refreshInfoIfActive();
    this.options.notifyChange();
  }

  /**
   * Rewind the transcript to just before history message `index`. Resolves with
   * the session token of the rewound conversation, so the caller can bind its
   * resend to it.
   */
  async truncateMessages(index: number, expectedToken?: number): Promise<number> {
    // Captured at click time: a queued swap or a concurrent rewrite must fail
    // this rewind instead of applying it to a different transcript.
    if (expectedToken !== undefined && expectedToken !== this.getSessionToken()) throw new Error("The session changed before the transcript could be rewound.");
    const { expectedPath, expectedGeneration } = this.getBinding();
    const stale = (): boolean => this.options.sessions.activePath !== expectedPath || this.options.sessions.generation !== expectedGeneration;
    const busy = (): boolean => (this.options.isTurnInFlight?.() ?? false) || (this.options.activation.currentAgent?.state.isStreaming ?? false);
    return this.sessionSwaps.enqueue(async (setPhase) => {
      if (stale()) throw new Error("The session changed before the transcript could be rewound.");
      if (!this.options.activation.currentAgent) return this.getSessionToken();
      if (busy()) throw new Error("Wait for the current turn to finish before editing a message.");
      await this.options.activation.prepareResources();
      if (stale()) throw new Error("The session changed before the transcript could be rewound.");
      if (busy()) throw new Error("Wait for the current turn to finish before editing a message.");
      const committed = this.commitSessionChange();
      setPhase("loading");
      const snapshot = await this.options.sessions.rewindMessages(index, { expectedPath, expectedGeneration: committed });
      setPhase("activating");
      this.options.activation.detachAgent();
      await this.options.activation.activate(snapshot.messages, {
        reloadResources: false,
        mode: "rewind",
        retainedMessages: snapshot.retainedMessages,
      });
      this.options.notifyChange();
      return committed;
    });
  }

  /**
   * Land a compacted transcript: persist it, then put it on the live agent.
   * Both steps are one queue operation, so a swap cannot slip between the
   * rewrite and the install. `binding` is the session the transcript was read
   * from; a swap, rewind, or other rewrite since then fails the commit before
   * it writes.
   *
   * When the install fails after the rewrite landed, the persisted transcript
   * is reloaded so the next turn does not continue from the stale one. If that
   * fails too, the commit rejects with {@link CompactionNotLiveError}.
   */
  async commitCompaction(
    messages: AgentMessage[],
    firstKeptIndex: number,
    binding: SessionBinding,
  ): Promise<void> {
    const summary = messages[0];
    if (!summary) throw new Error("A compaction must carry a summary message.");
    await this.sessionSwaps.enqueue(async () => {
      await this.options.sessions.appendCompaction(summary, firstKeptIndex, binding);
      // The record landed: no failure from here on may look like "not committed",
      // or the caller would count the summary calls a second time (#669).
      // Only a live transcript that could not be replaced is CompactionNotLiveError.
      try {
        this.options.activation.installTranscript(messages);
      } catch (error) {
        const reloaded = await this.reloadPersistedTranscript().catch(() => false);
        if (!reloaded) throw new CompactionNotLiveError(error);
      }
      try { this.options.sessions.refreshInfoIfActive(); } catch (error) { console.warn("Agentic Chat: session info refresh failed after compaction.", error); }
    });
    // Notify once the queue reports live again: a listener that reads the swap
    // state during the operation would see it as still loading. A listener
    // failure does not undo a compaction that is saved and live.
    try { this.options.notifyChange(); } catch (error) { console.warn("Agentic Chat: a listener failed after compaction.", error); }
  }

  /** Persist all billed calls of one discarded compaction pass on the session it belonged to, in one write. */
  async appendCompactionUsages(usages: readonly Usage[], binding: SessionBinding): Promise<void> {
    await this.options.sessions.appendCompactionUsages(usages, { expectedPath: binding.expectedPath });
  }

  /** Re-read the active session file onto a fresh agent. Runs inside a queue operation. */
  private async reloadPersistedTranscript(): Promise<boolean> {
    const { expectedPath, expectedGeneration } = this.getBinding();
    if (!expectedPath) return false;
    try {
      const snapshot = await this.options.sessions.load(expectedPath, { expectedPath, expectedGeneration });
      this.options.activation.installTranscript(snapshot.messages);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Recover from an active delete/clear that failed after detaching. Prefer the
   * session the user was in when it still exists (the delete itself failed),
   * then the most recent survivor, then a fresh session. Returns false when no
   * candidate could be activated, leaving recovery to {@link ensureSessionAgent}.
   */
  private async recoverLiveSession(
    previousPath: string | null,
    setPhase: (phase: "loading" | "activating") => void,
  ): Promise<boolean> {
    if (previousPath) {
      try {
        const { messages } = await this.options.sessions.load(previousPath);
        setPhase("activating");
        await this.activateSession(messages);
        return true;
      } catch {
        // The delete removed the previous file; fall through to a survivor.
      }
    }
    try {
      const { messages } = await this.options.sessions.continueRecent();
      setPhase("activating");
      await this.activateSession(messages);
      return true;
    } catch {
      // The recent session failed too; try a fresh one.
    }
    try {
      const { messages } = await this.options.sessions.create();
      setPhase("activating");
      await this.activateSession(messages);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reload the session that was active before a failed swap. Returns false
   * when there was no previous session or reloading it also fails; the caller
   * then leaves recovery to {@link ensureSessionAgent}.
   */
  private async restorePreviousSession(
    previousPath: string | null,
    setPhase: (phase: "loading" | "activating") => void,
  ): Promise<boolean> {
    if (!previousPath) return false;
    try {
      const { messages } = await this.options.sessions.load(previousPath, { expectedPath: previousPath });
      setPhase("activating");
      await this.options.activation.activate(messages, { reloadResources: false, preserveSessionState: true });
      this.options.notifyChange();
      return true;
    } catch {
      return false;
    }
  }

  private async loadIntoNewAgent(
    setPhase: (phase: "loading" | "activating") => void,
    load: () => Promise<ActiveSessionSnapshot>,
  ): Promise<ActiveSessionSnapshot> {
    await this.options.activation.prepareResources();
    this.options.activation.detachAgent();
    setPhase("loading");
    const snapshot = await load();
    setPhase("activating");
    await this.activateSession(snapshot.messages);
    return snapshot;
  }

  private async activateSession(messages: AgentMessage[]): Promise<void> {
    // Resources were reloaded before detaching on the swap path.
    await this.options.activation.activate(messages, { reloadResources: false });
    this.options.notifyChange();
  }
}
