import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ChatTabStateReset } from "./chat-tab-state";

/** Tab-state resets plus the view-only pieces (edit mode, live bubble, queue). */
export interface SessionUiResetOptions extends ChatTabStateReset {
  editing?: boolean;
  bubble?: boolean;
  /** Give the queued messages back so none is sent into the new session. */
  queuedPrompt?: boolean;
}

export interface SessionActivationCoordinatorOptions {
  setMuteNotifications: (muted: boolean) => void;
  resetUsageNotifications: (muteExisting?: boolean) => void;
  resetUiState: (options: SessionUiResetOptions) => void;
  messages: () => AgentMessage[];
  renderTranscript: (messages: AgentMessage[]) => void;
  syncActiveNote: () => void;
  syncTabStrip: () => void;
  syncChrome: () => void;
  flushQueuedPromptIfReady: () => void | Promise<void>;
  seedHistory?: () => void;
}

const CLEAN_CONVERSATION_RESET: SessionUiResetOptions = {
  attachments: true,
  lastSent: true,
  history: true,
  editing: true,
  bubble: true,
  queuedPrompt: true,
};

export class SessionActivationCoordinator {
  /** Bumped when a newer activation starts or the active tab changes. */
  private generation = 0;
  private closed = false;

  constructor(private readonly options: SessionActivationCoordinatorOptions) {}

  /** Start a new activation and return its token; older tokens become stale. */
  capture(): number {
    this.generation += 1;
    return this.generation;
  }

  isCurrent(token: number): boolean {
    return !this.closed && token === this.generation;
  }

  /** Run `fn` only while `token` is still the current activation. */
  async runFor<T>(token: number, fn: () => T | Promise<T>): Promise<T | undefined> {
    if (!this.isCurrent(token)) return undefined;
    return await fn();
  }

  /** The view is gone: no activation, late or new, draws into it. */
  close(): void {
    this.closed = true;
  }

  /** A tab switch or close makes every late completion of the old tab stale. */
  invalidate(): void {
    this.generation += 1;
  }

  renderActiveTab(): void {
    this.invalidate();
    this.options.resetUiState({ editing: true, bubble: true });
    this.options.setMuteNotifications(true);
    try {
      this.options.syncActiveNote();
      this.options.renderTranscript(this.options.messages());
      this.options.seedHistory?.();
      this.options.syncChrome();
      void this.options.flushQueuedPromptIfReady();
    } finally {
      this.options.setMuteNotifications(false);
    }
    this.options.syncTabStrip();
  }

  async initializeFreshTab(startSession: () => Promise<void>, onError: (error: unknown) => void): Promise<void> {
    const token = this.capture();
    this.options.setMuteNotifications(true);
    try {
      await startSession();
      if (this.isCurrent(token)) this.options.resetUsageNotifications(false);
    } catch (error) {
      onError(error);
    } finally {
      this.options.setMuteNotifications(false);
    }
    if (!this.isCurrent(token)) return;
    this.renderActiveTab();
  }

  async initializeActiveSession(initialize: () => Promise<void>, onError: (error: unknown) => void): Promise<void> {
    const token = this.capture();
    this.options.setMuteNotifications(true);
    try {
      await initialize();
      if (this.isCurrent(token)) this.options.resetUsageNotifications(true);
    } catch (error) {
      onError(error);
    } finally {
      this.options.setMuteNotifications(false);
    }
    if (!this.isCurrent(token)) return;
    this.options.syncActiveNote();
    this.options.renderTranscript(this.options.messages());
    this.options.seedHistory?.();
    this.options.syncChrome();
    this.options.syncTabStrip();
  }

  async startNewConversation(startSession: () => Promise<void>): Promise<void> {
    const token = this.capture();
    // Empty the queue before the swap starts so a swap-time change notification
    // cannot send a queued message into the new session.
    this.options.resetUiState({ queuedPrompt: true });
    this.options.setMuteNotifications(true);
    let started = false;
    try {
      await startSession();
      if (this.isCurrent(token)) this.options.resetUsageNotifications(false);
      started = true;
    } finally {
      this.options.setMuteNotifications(false);
      // A failed start keeps the old transcript on screen for the caller to
      // report; only a successful, still-current swap clears it.
      if (started && this.isCurrent(token)) {
        this.options.resetUiState(CLEAN_CONVERSATION_RESET);
        this.options.syncActiveNote();
        this.options.renderTranscript([]);
        this.options.syncChrome();
        this.options.syncTabStrip();
      }
    }
  }

  async loadConversation(loadSession: () => Promise<void>): Promise<void> {
    const token = this.capture();
    this.options.resetUiState({ queuedPrompt: true });
    await this.runMuted(loadSession, true, token);
    if (!this.isCurrent(token)) return;
    this.options.resetUiState({
      lastSent: true,
      editing: true,
      bubble: true,
      queuedPrompt: true,
    });
    this.options.renderTranscript(this.options.messages());
    this.options.seedHistory?.();
    this.options.syncChrome();
    this.options.syncTabStrip();
  }

  afterSessionsCleared(): void {
    if (this.closed) return;
    this.options.resetUiState(CLEAN_CONVERSATION_RESET);
    this.options.resetUsageNotifications(false);
    this.options.renderTranscript(this.options.messages());
    this.options.syncActiveNote();
    this.options.syncTabStrip();
    this.options.syncChrome();
  }

  private async runMuted(operation: () => Promise<void>, muteExisting: boolean, token: number): Promise<void> {
    this.options.setMuteNotifications(true);
    try {
      await operation();
      if (this.isCurrent(token)) this.options.resetUsageNotifications(muteExisting);
    } finally {
      this.options.setMuteNotifications(false);
    }
  }
}
