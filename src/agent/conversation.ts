import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type {
  LoadSessionOptions,
  ObsidianSessionManager,
  SessionDefaults,
  SessionInfo,
} from "../session/session-manager";
import { conversationMessages } from "./conversation-messages";
import { createParentAgent, type ParentAgentHandle, type ParentAgentOptions } from "./parent-agent";

/** Everything the parent agent needs except the transcript it starts from. */
export type ParentAgentConfiguration = Omit<ParentAgentOptions, "messages">;

export interface ActiveSessionSnapshot {
  info: SessionInfo;
  messages: AgentMessage[];
  /** Every message kept on the branch for rewind retention (includes compaction-preserved history). */
  retainedMessages?: AgentMessage[];
  /** Damaged JSONL lines skipped while loading the active session. */
  skippedLines?: number;
}

export interface ActivateSessionOptions {
  reloadResources?: boolean;
  /**
   * "rewind" replaces the transcript of the same session: running children,
   * their live spend and waiting reports stay (A07-M1). "swap" (default)
   * clears every session-local side state for a newly active session.
   */
  mode?: "swap" | "rewind";
  /** The kept branch messages a rewind checks for surviving children and waiting reports. */
  retainedMessages?: AgentMessage[];
  /** Restore the previous agent after a failed swap without clearing session-local state (A03-M09). */
  preserveSessionState?: boolean;
}

/**
 * Session-local state that belongs to one transcript. The conversation resets
 * all of it whenever a different transcript goes live, so nothing from the
 * previous session (memoized reads, approvals, persisted-message markers) can
 * leak into the next one.
 */
export interface ConversationSessionState {
  sessionEvents: { markPersistedMessages(messages: AgentMessage[]): void };
  sessionState: { reset(): void; resetTranscriptState?(): void };
  toolCalls: { clearSessionState(options: { rewind: boolean; messages: AgentMessage[] }): void };
  runtimeResources: { clearSessionState(messages?: readonly AgentMessage[]): void; reload(signal?: AbortSignal): Promise<unknown> };
}

export interface AgentConversationOptions extends ConversationSessionState {
  sessionManager: ObsidianSessionManager;
  /** Provider/model/thinking the session file should record. */
  getDefaults: () => SessionDefaults;
  /** The parent agent's current configuration (model, prompt, tools, hooks). */
  buildConfiguration: () => ParentAgentConfiguration;
  /** The chat closes while a turn runs: called before the turn is stopped. */
  onChatClosing?: () => void;
  /** The turn of a chat that the user left did not end after the stop: the next chat must not wait for it. */
  onTurnStuck?: () => void;
  /** Injected for tests; production creates a pi parent agent. */
  createAgent?: (options: ParentAgentOptions) => ParentAgentHandle;
}

/**
 * The live conversation: which session file is active and which parent agent
 * holds its transcript. Every path that swaps, rewinds, compacts, or recovers
 * the transcript goes through here, so the session file, the agent, and the
 * session-local state cannot drift apart.
 */
export class AgentConversation {
  /** The live agent and its event subscription; null while detached. */
  private live: ParentAgentHandle | null = null;
  private disposed = false;
  private sessionInfo: SessionInfo | undefined;
  private readonly createAgent: (options: ParentAgentOptions) => ParentAgentHandle;

  constructor(private readonly options: AgentConversationOptions) {
    this.createAgent = options.createAgent ?? createParentAgent;
  }

  get currentAgent(): Agent | null {
    return this.live?.agent ?? null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  requireAgent(): Agent {
    if (!this.live) throw new Error("Agent is not initialized.");
    return this.live.agent;
  }

  /**
   * Install `messages` on a fresh agent and mark them as already persisted.
   * Use it when the session file already holds exactly this transcript
   * (compaction, recovery). For a session swap use {@link activate}, which
   * also resets session-local state.
   */
  installTranscript(messages: AgentMessage[]): Agent | null {
    this.options.sessionEvents.markPersistedMessages(messages);
    // Compaction folds the old transcript: a read memo must not point at text
    // that is no longer in context (A08-M17).
    this.options.sessionState.resetTranscriptState?.();
    return this.replaceAgent(messages);
  }

  /**
   * Stop the agent and drop it. Unsubscribe first so a late
   * message_end/agent_end cannot land in the next session's file.
   */
  detachAgent(): void {
    this.live?.unsubscribe();
    this.live?.agent.abort();
    this.live = null;
  }

  /**
   * Abort a running turn and resolve once the agent is idle, so the listeners
   * still record its aborted reply and `agent_end`. Bounded: a stream that
   * ignores the abort cannot hold a close open.
   */
  async stopRunningTurn(timeoutMs = 3000): Promise<void> {
    const agent = this.currentAgent;
    if (!agent?.state.isStreaming) return;
    this.options.onChatClosing?.();
    agent.abort();
    let timer: number | undefined;
    try {
      await Promise.race([
        agent.waitForIdle(),
        new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
    }
  }

  /** The user leaves this chat: its running turn ends in its own file, with the reason, before another chat takes its place. */
  async leaveAgent(): Promise<void> {
    const agent = this.currentAgent;
    try {
      await this.stopRunningTurn();
    } finally {
      this.detachAgent();
      if (agent?.state.isStreaming) this.options.onTurnStuck?.();
    }
  }

  /** Detach for good; a disposed conversation never creates another agent. */
  dispose(): boolean {
    if (this.disposed) return false;
    this.disposed = true;
    this.detachAgent();
    return true;
  }

  /**
   * Reload vault-backed resources, then push the current configuration onto
   * the live agent. The session's stored model and effort stay as saved; the
   * defaults only seed new sessions and sessions without one.
   */
  async refreshConfiguration(signal?: AbortSignal): Promise<void> {
    this.requireAgent();
    await this.options.runtimeResources.reload(signal);
    this.applyConfiguration();
  }

  /** Push the current configuration onto the live agent without reloading resources. */
  applyConfiguration(): Agent {
    const agent = this.requireAgent();
    const configuration = this.options.buildConfiguration();
    agent.state.model = configuration.model;
    agent.state.thinkingLevel = configuration.thinkingLevel;
    agent.state.tools = configuration.tools;
    replaceSystemPrompt(agent, configuration.systemPrompt);
    return agent;
  }

  /**
   * Reload vault-backed resources without touching the live agent or any
   * session-local state. A failed reload therefore leaves the previous session
   * fully usable instead of half-reset.
   */
  async prepareResources(): Promise<void> {
    await this.options.runtimeResources.reload();
  }

  /** Make `messages` the live transcript of a newly active session. */
  async activate(messages: AgentMessage[], options: ActivateSessionOptions = {}): Promise<void> {
    if (options.reloadResources !== false) await this.prepareResources();
    const rewind = options.mode === "rewind";
    this.options.sessionEvents.markPersistedMessages(messages);
    if (!options.preserveSessionState) {
      if (rewind) this.options.sessionState.resetTranscriptState?.();
      else this.options.sessionState.reset();
      this.options.toolCalls.clearSessionState({ rewind, messages: options.retainedMessages ?? messages });
      this.options.runtimeResources.clearSessionState(messages);
    }
    this.replaceAgent(messages);
  }

  get info(): SessionInfo | undefined {
    return this.sessionInfo;
  }

  get activePath(): string | null {
    return this.options.sessionManager.getActiveSessionPath();
  }

  /** The token a rewrite or reload must still match. */
  get generation(): number {
    return this.options.sessionManager.getActiveSessionGeneration();
  }

  /** The token a send must still match; see {@link ObsidianSessionManager.beginConversation}. */
  get conversationGeneration(): number {
    return this.options.sessionManager.getConversationGeneration();
  }

  beginConversation(): number {
    return this.options.sessionManager.beginConversation();
  }

  async continueRecent(): Promise<ActiveSessionSnapshot> {
    const snapshot = this.snapshot(await this.options.sessionManager.continueRecentSession(this.options.getDefaults()));
    return { ...snapshot, skippedLines: this.options.sessionManager.getLastLoadSkippedLines() };
  }

  async create(): Promise<ActiveSessionSnapshot> {
    return this.snapshot(await this.options.sessionManager.createSession(this.options.getDefaults()));
  }

  async load(path: string, options?: LoadSessionOptions): Promise<ActiveSessionSnapshot> {
    const snapshot = this.snapshot(await this.options.sessionManager.loadSession(path, options));
    return { ...snapshot, skippedLines: this.options.sessionManager.getLastLoadSkippedLines() };
  }

  /** Cut the branch before history message `index` (edit and resend, retry). */
  async rewindMessages(
    index: number,
    options: { expectedPath?: string | null; expectedGeneration?: number } = {},
  ): Promise<ActiveSessionSnapshot> {
    await this.options.sessionManager.rewriteMessages([], { ...options, rewindTo: index });
    return {
      ...this.snapshot(this.options.sessionManager.getActiveSessionInfo()),
      retainedMessages: this.options.sessionManager.branchMessages(),
    };
  }

  async appendCompaction(
    summary: AgentMessage,
    firstKeptIndex: number,
    options: { expectedPath?: string | null; expectedGeneration?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    await this.options.sessionManager.appendCompaction(summary, firstKeptIndex, options);
  }

  async appendCompactionUsages(usages: readonly Usage[], options: { expectedPath?: string | null } = {}): Promise<void> {
    await this.options.sessionManager.appendCompactionUsages(usages, options);
  }

  list(): Promise<SessionInfo[]> {
    return this.options.sessionManager.listSessions();
  }

  async delete(path: string): Promise<void> {
    const activePath = this.activePath;
    await this.options.sessionManager.deleteSession(path);
    if (activePath === path) this.sessionInfo = undefined;
  }

  rename(path: string, name: string): Promise<void> {
    return this.options.sessionManager.renameSession(path, name);
  }

  /** Set or clear the active session's tab label (not its name). */
  async setTabLabel(label: string | undefined): Promise<void> {
    await this.options.sessionManager.appendTabLabel(label);
  }

  refreshInfoIfActive(): SessionInfo | undefined {
    if (!this.options.sessionManager.hasActiveSession()) {
      this.sessionInfo = undefined;
      return undefined;
    }
    return this.refreshInfo();
  }

  private refreshInfo(): SessionInfo {
    this.sessionInfo = this.options.sessionManager.getActiveSessionInfo();
    return this.sessionInfo;
  }

  private snapshot(info: SessionInfo): ActiveSessionSnapshot {
    this.sessionInfo = info;
    return {
      info,
      messages: this.options.sessionManager.buildSessionContext().messages,
    };
  }

  /**
   * Install a conversation transcript on a fresh agent.
   *
   * Any system message in `messages` is dropped: pi 1.0.0 seeds its own leading
   * system message from `initialState.systemPrompt`, and it only does so when
   * the transcript does not already start with one. Passing a persisted system
   * message through would therefore keep a stale prompt in force for the whole
   * session instead of the freshly composed one.
   *
   * The previous agent is unsubscribed but not aborted: a replacement swaps
   * the transcript of an idle conversation, and {@link detachAgent} is the
   * stop path.
   */
  private replaceAgent(messages: AgentMessage[]): Agent | null {
    if (this.disposed) return null;
    const conversation = conversationMessages(messages);
    this.live?.unsubscribe();
    this.live = this.createAgent({ ...this.options.buildConfiguration(), messages: conversation });
    return this.live.agent;
  }
}

/**
 * Swap the agent's system prompt.
 *
 * pi 1.0.0 makes `state.systemPrompt` read-only: the prompt is replayed from the
 * transcript's system messages, and mid-conversation changes are made by
 * appending a system message rather than mutating state. Refreshing config on a
 * live agent must replace the prompt outright, not append a delta, so rewrite
 * the leading system message's `content`. Its `toolsAdded` is left alone because
 * tool changes are declared separately by assigning `state.tools`, which the
 * agent loop diffs and announces itself.
 *
 * The parent always gets a non-empty prompt (`buildSystemPrompt` falls back to
 * `DEFAULT_SYSTEM_PROMPT`), so pi always seeds a leading system message.
 */
export function replaceSystemPrompt(agent: Agent, systemPrompt: string): void {
  const messages = agent.state.messages;
  const first = messages[0];
  if (!first || first.role !== "system" || first.content === systemPrompt) return;
  agent.state.messages = [{ ...first, content: systemPrompt }, ...messages.slice(1)];
}
