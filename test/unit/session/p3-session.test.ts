import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { ChatActions, type ChatActionsDeps } from "../../../src/ui/chat-actions";
import { SessionActivationCoordinator, type SessionUiResetOptions } from "../../../src/ui/session-activation-coordinator";
import { SessionWorkflowController } from "../../../src/ui/session-workflow-controller";
import type { SessionInfo } from "../../../src/session/session-manager";
import { makeService, scriptedStreamFn, vaultBackedApp } from "../../support/agent-service-harness";
import { FakeAdapter } from "../../support/fake-adapter";

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

describe("A03-M8: a background rewrite keeps another tab's rename", () => {
  it("does not revert a rename written by another tab before the rewind", async () => {
    const adapter = new FakeAdapter();
    const registry = new SessionWriteRegistry();
    const a = adapter.asDataAdapter();
    const tabA = new ObsidianSessionManager(a, "sessions", "vault:test", registry);
    const tabB = new ObsidianSessionManager(a, "sessions", "vault:test", registry);
    const bInfo = await tabB.createSession(DEFAULTS);
    await tabB.appendMessage(userMessage("first"));
    await tabB.appendMessage(userMessage("second"));
    await tabB.renameSession(bInfo.path, "Old name");
    await tabA.createSession(DEFAULTS);
    await tabA.renameSession(bInfo.path, "New name");
    await tabB.rewriteMessages([userMessage("first")]);
    expect(tabB.getActiveSessionInfo().name).toBe("New name");
  });
});

describe("A03-M9: a failed load keeps undo", () => {
  it("keeps the undo stack when the target load fails and the previous session is restored", async () => {
    const { app, vault } = vaultBackedApp();
    const streamFn = scriptedStreamFn([
      { content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "Undo/FailedLoad.md", content: "created" } }], stopReason: "toolUse" },
      { content: [{ type: "text", text: "Wrote it." }], stopReason: "stop" },
    ]);
    const { service, adapter } = makeService(streamFn, async () => ({ approved: true, remember: false }), app);

    await service.sendPrompt("create undoable note");
    const originalPath = service.getSessionInfo()?.path as string;
    expect(vault.contentOf("Undo/FailedLoad.md")).toBe("created");
    expect(service.canUndo()).toBe(true);

    adapter.files.set(
      "sessions/newer.jsonl",
      `${JSON.stringify({ type: "session", version: 99, id: "newer", timestamp: "2026-01-01T00:00:00.000Z", cwd: "vault:test" })}\n`,
    );
    await expect(service.loadSession("sessions/newer.jsonl")).rejects.toThrow("previous session is still open");

    expect(service.getSessionInfo()?.path).toBe(originalPath);
    expect(service.canUndo()).toBe(true);
    const result = await service.undoLastChange();
    expect(result).not.toBe("Nothing to undo.");
    expect(vault.contentOf("Undo/FailedLoad.md")).toBeUndefined();
  });
});

describe("A03-M6: activation tokens ignore late completions", () => {
  function coordinator(events: string[], resets: SessionUiResetOptions[]): SessionActivationCoordinator {
    return new SessionActivationCoordinator({
      setMuteNotifications: (muted) => events.push(`mute:${muted}`),
      resetUsageNotifications: () => events.push("usage"),
      resetUiState: (options) => {
        events.push("reset");
        resets.push(options);
      },
      messages: () => [],
      renderTranscript: () => events.push("render"),
      syncActiveNote: () => events.push("active"),
      syncTabStrip: () => events.push("tabs"),
      syncChrome: () => events.push("chrome"),
      flushQueuedPromptIfReady: () => {
        events.push("flush");
      },
    });
  }

  it("captures, checks, and skips a late operation after invalidation", async () => {
    const events: string[] = [];
    const resets: SessionUiResetOptions[] = [];
    const c = coordinator(events, resets);
    const token = c.capture();
    expect(c.isCurrent(token)).toBe(true);
    expect(await c.runFor(token, () => 1)).toBe(1);
    c.invalidate();
    expect(c.isCurrent(token)).toBe(false);
    expect(await c.runFor(token, () => 2)).toBeUndefined();
  });

  it("does not reset the pane for a session swap that completes after a tab switch", async () => {
    const events: string[] = [];
    const resets: SessionUiResetOptions[] = [];
    const c = coordinator(events, resets);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const swap = c.startNewConversation(async () => {
      await gate;
    });
    await Promise.resolve();
    c.invalidate();
    release();
    await swap;

    expect(events).not.toContain("render");
    expect(events).not.toContain("active");
    expect(events).not.toContain("tabs");
    expect(events).toEqual(["reset", "mute:true", "mute:false"]);
  });
});

describe("A03-M17: loading into a tab whose first load is in flight", () => {
  it("opens the second conversation in its own tab", async () => {
    const service = {
      getSessionInfo: () => ({ path: "sessions/current.jsonl" }),
      getMessages: () => [],
      isStreaming: () => false,
      getSessionSwapState: () => "loading" as const,
      loadSession: vi.fn(async () => {}),
    };
    const tab = { service, state: {} };
    const allTabs = [tab];
    const addTabWith = vi.fn(async (load: () => Promise<void>) => {
      await load();
    });
    const tabs = {
      allTabs: () => allTabs,
      activeIndexValue: 0,
      findIndex: (predicate: (entry: typeof tab, index: number) => boolean) => allTabs.findIndex(predicate),
      addTabWith,
    };
    const actions = new ChatActions({
      service: () => service as never,
      tabs: () => tabs as never,
      switchToTab: vi.fn(async () => {}),
      loadConversation: async (load: () => Promise<void>) => load(),
      clearQueuedPrompt: () => {},
      clearEmptyState: () => {},
      renderErrorMessage: () => {},
      renderInfoMessage: () => {},
      slashCtx: () => {
        throw new Error("unused");
      },
    } as unknown as ChatActionsDeps);

    await actions.loadSession("sessions/b.jsonl");

    expect(addTabWith).toHaveBeenCalledTimes(1);
  });
});

describe("A03-M21: one History open at a time", () => {
  it("does not stack two modals when History is clicked twice while listing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened: SessionInfo[][] = [];
    let listCalls = 0;
    const controller = new SessionWorkflowController({
      listSessions: async () => {
        listCalls += 1;
        await gate;
        return [];
      },
      activeSessionPath: () => null,
      clearSessions: async () => 0,
      loadSession: () => undefined,
      deleteSession: async () => undefined,
      renameSession: async () => undefined,
      openList: (sessions: SessionInfo[]) => opened.push(sessions),
      afterClear: () => undefined,
      renderer: { clear: () => {}, info: () => {}, error: () => {}, actionList: () => {} },
    });

    const first = controller.run("");
    const second = controller.run("");
    await Promise.resolve();
    release();
    await Promise.all([first, second]);

    expect(listCalls).toBe(1);
    expect(opened).toHaveLength(1);
  });
});
