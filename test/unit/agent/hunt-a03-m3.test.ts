import { describe, expect, it } from "vitest";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AgentSessionActions,
  type AgentSessionActionsRuntime,
  type AgentSessionActivationRuntime,
} from "../../../src/agent/session-actions";
import type { ActiveSessionSnapshot } from "../../../src/agent/conversation";
import type { SessionInfo } from "../../../src/session/session-manager";

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function sessionInfo(path: string, messageCount = 0): SessionInfo {
  return {
    id: path,
    path,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    messageCount,
    firstMessage: "",
  };
}

class FakeRuntime implements AgentSessionActionsRuntime {
  activePath: string | null = null;
  recentPath: string | null = null;
  continued = 0;
  created = 0;
  failCreates = 0;
  private revision = 0;
  private readonly messagesByPath = new Map<string, AgentMessage[]>();

  get generation(): number {
    return this.revision;
  }
  get conversationGeneration(): number {
    return this.revision;
  }
  beginConversation(): number {
    this.revision += 1;
    return this.revision;
  }
  seed(path: string, messages: AgentMessage[]): void {
    this.messagesByPath.set(path, messages);
  }
  private snapshot(path: string): ActiveSessionSnapshot {
    const messages = this.messagesByPath.get(path) ?? [];
    return { info: sessionInfo(path, messages.length), messages };
  }
  async continueRecent(): Promise<ActiveSessionSnapshot> {
    this.continued += 1;
    if (this.recentPath) {
      this.activePath = this.recentPath;
      return this.snapshot(this.recentPath);
    }
    return this.create();
  }
  async create(): Promise<ActiveSessionSnapshot> {
    if (this.failCreates > 0) {
      this.failCreates -= 1;
      throw new Error("create failed");
    }
    this.created += 1;
    const path = `sessions/new-${this.created}.jsonl`;
    this.activePath = path;
    this.seed(path, []);
    return this.snapshot(path);
  }
  async load(path: string): Promise<ActiveSessionSnapshot> {
    if (!this.messagesByPath.has(path)) throw new Error(`Session ${path} does not exist.`);
    this.activePath = path;
    return this.snapshot(path);
  }
  async list(): Promise<SessionInfo[]> {
    return [...this.messagesByPath.keys()].map((path) => sessionInfo(path, this.messagesByPath.get(path)?.length ?? 0));
  }
  async delete(): Promise<void> {}
  async rename(): Promise<void> {}
  async setTabLabel(): Promise<void> {}
  async rewindMessages(): Promise<ActiveSessionSnapshot> {
    return this.snapshot(this.activePath ?? "sessions/current.jsonl");
  }
  async appendCompaction(): Promise<void> {}
  async appendCompactionUsages(): Promise<void> {}
  refreshInfoIfActive(): SessionInfo | undefined {
    return this.activePath ? sessionInfo(this.activePath) : undefined;
  }
}

class FakeActivation implements AgentSessionActivationRuntime {
  currentAgent: Agent | null = null;
  async prepareResources(): Promise<void> {}
  detachAgent(): void {
    this.currentAgent = null;
  }
  async leaveAgent(): Promise<void> {
    this.detachAgent();
  }
  async activate(messages: AgentMessage[]): Promise<void> {
    this.currentAgent = { state: { messages, isStreaming: false } } as Agent;
  }
  installTranscript(messages: AgentMessage[]): void {
    this.currentAgent = { state: { messages, isStreaming: false } } as Agent;
  }
}

describe("A03-M3: failed new-tab creation", () => {
  it("recovers onto a fresh session, never the most recent (another tab's) session", async () => {
    const sessions = new FakeRuntime();
    sessions.seed("sessions/tab-one.jsonl", [userMessage("tab one")]);
    sessions.recentPath = "sessions/tab-one.jsonl";
    sessions.failCreates = 1;
    const activation = new FakeActivation();
    const actions = new AgentSessionActions({
      sessions,
      activation,
      notifyChange: () => {},
    });

    // Clicking "+" in a new tab calls newSession(); its write fails.
    await expect(actions.newSession()).rejects.toThrow("create failed");
    expect(activation.currentAgent).toBeNull();

    // The next send initializes the tab's service, which recovers the session.
    await actions.ensureSessionAgent();

    // A new tab is always a fresh session (chat-view initializeFreshTab);
    // continuing recent would put two tab services on tab one's file.
    expect(sessions.continued).toBe(0);
    expect(sessions.activePath).toMatch(/^sessions\/new-/);
    expect(sessions.activePath).not.toBe("sessions/tab-one.jsonl");
  });
});
