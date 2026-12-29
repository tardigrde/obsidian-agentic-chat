import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type ObsidianSessionManager } from "../session/session-manager";
import { deriveAutoName } from "../session/session-title";
import { conversationMessages } from "./conversation-messages";

/**
 * Persists agent transcript events into the active JSONL session. The pi Agent
 * emits each message as it ends and then re-emits the whole transcript at
 * `agent_end`, so this owns the WeakSet de-dupe needed to append each message
 * exactly once.
 */
export class AgentSessionEventRecorder {
  private readonly sessionManager: ObsidianSessionManager;
  private persisted = new WeakSet<object>();

  constructor(sessionManager: ObsidianSessionManager) {
    this.sessionManager = sessionManager;
  }

  /**
   * Mark messages already present in the session file, usually after load,
   * truncate, compaction, or any fresh agent replacement around persisted state.
   */
  markPersistedMessages(messages: AgentMessage[]): void {
    this.persisted = new WeakSet<object>();
    for (const message of messages) this.persisted.add(message);
  }

  async recordMessageEnd(message: AgentMessage): Promise<boolean> {
    // pi 1.0.0 announces mid-run tool changes by emitting a system message;
    // that is runtime context, not conversation, so it is never persisted.
    if (message.role === "system") return false;
    return this.persistMessage(message);
  }

  async recordAgentEnd(messages: AgentMessage[]): Promise<AgentMessage[]> {
    // The seeded prompt is never emitted, but pi's tool-change announcements
    // are system messages; persisting them would bloat the JSONL and replay
    // stale tool declarations on reload.
    const newlyPersisted: AgentMessage[] = [];
    for (const message of conversationMessages(messages)) {
      if (await this.persistMessage(message)) newlyPersisted.push(message);
    }
    await this.autoNameSession();
    return newlyPersisted;
  }

  private async persistMessage(message: AgentMessage): Promise<boolean> {
    const key = message as object;
    if (this.persisted.has(key)) return false;
    await this.sessionManager.appendMessage(message);
    this.persisted.add(key);
    return true;
  }

  /** Name an as-yet-unnamed session after its first user prompt, once. */
  private async autoNameSession(): Promise<void> {
    if (!this.sessionManager.hasActiveSession()) return;
    const info = this.sessionManager.getActiveSessionInfo();
    if (info.name || info.messageCount === 0) return;
    const name = deriveAutoName(info.firstMessage);
    if (!name) return;
    await this.sessionManager.appendSessionName(name);
  }
}
