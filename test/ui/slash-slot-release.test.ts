import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";
import { runAgent, runInit, runSkill } from "../../src/ui/slash/agents";
import type { SlashContext } from "../../src/ui/slash/context";

class NoopResizeObserver {
  constructor(_callback: ResizeObserverCallback) {}
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const userMessage = (text: string): AgentMessage =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as unknown as AgentMessage;

function setup(service: Record<string, unknown>) {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const el = document.createElement("div");
  const host: TranscriptViewHost = {
    app: { workspace: {}, vault: {} } as unknown as App,
    component: {} as Component,
    renderEmptyState: vi.fn(),
    beginEdit: vi.fn(),
    retryLast: vi.fn(),
    abortSubagentChild: vi.fn(),
  };
  const view = new TranscriptView(el, host);
  const ctx = {
    clearEmptyState: vi.fn(),
    renderOutgoingUserMessage: (text: string, attachments: never[], images?: unknown, pending?: boolean) =>
      view.renderOutgoingUserMessage(text, attachments, images as never, pending),
    renderInfoMessage: vi.fn(),
    showServiceError: vi.fn(),
    service: { getSkills: () => [], initialize: async () => {}, ...service },
  } as unknown as SlashContext;
  const count = (text: string): number => (el.textContent ?? "").split(text).length - 1;
  return { view, ctx, el, count };
}

describe("a command that sends no prompt gives its bubble slot back", () => {
  it("A01-M13: /agent with an unknown name", async () => {
    const { view, ctx, el } = setup({ invokeAgent: vi.fn(async () => {}) });
    await runAgent(ctx, "nope", "task");
    view.endUserMessage(userMessage("STEERED-TEXT"));
    expect(el.textContent).toContain("STEERED-TEXT");
  });

  it("A01-M13: /init that sends nothing", async () => {
    const { view, ctx, el } = setup({ invokeInit: vi.fn(async () => {}) });
    await runInit(ctx, "");
    view.endUserMessage(userMessage("STEERED-TEXT"));
    expect(el.textContent).toContain("STEERED-TEXT");
  });

  it("A01-M13: /skill whose call throws, the error still reaches the caller", async () => {
    const { view, ctx, el } = setup({ invokeSkill: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(runSkill(ctx, "x", "")).rejects.toThrow("boom");
    view.endUserMessage(userMessage("STEERED-TEXT"));
    expect(el.textContent).toContain("STEERED-TEXT");
  });

  it("A01-M13: /skill whose skill lookup throws", async () => {
    const { view, ctx, el } = setup({ getSkills: () => { throw new Error("no skills"); }, invokeSkill: vi.fn() });
    await expect(runSkill(ctx, "x", "")).rejects.toThrow("no skills");
    view.endUserMessage(userMessage("STEERED-TEXT"));
    expect(el.textContent).toContain("STEERED-TEXT");
  });
});

describe("a command whose call throws gives its slot back", () => {
  it("A01-M13: /agent whose call throws", async () => {
    const { view, ctx, el } = setup({ invokeAgent: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(runAgent(ctx, "scout", "look")).rejects.toThrow("boom");
    view.endUserMessage(userMessage("STEERED-TEXT"));
    expect(el.textContent).toContain("STEERED-TEXT");
  });

  it("A01-M13: /init whose call throws", async () => {
    const { view, ctx, el } = setup({ invokeInit: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(runInit(ctx, "")).rejects.toThrow("boom");
    view.endUserMessage(userMessage("STEERED-TEXT"));
    expect(el.textContent).toContain("STEERED-TEXT");
  });
});

describe("a command that does send a prompt keeps its one bubble", () => {
  it("/skill: the message_end during the call claims the slot, no second bubble", async () => {
    const holder: { view?: TranscriptView } = {};
    const made = setup({ invokeSkill: vi.fn(async () => { holder.view?.endUserMessage(userMessage("SKILL-BODY")); }) });
    holder.view = made.view;
    await runSkill(made.ctx, "x", "");
    expect(made.count("/skill x")).toBe(1);
    expect(made.count("SKILL-BODY")).toBe(0);
  });

  it("/agent: the message_end during the call claims the slot", async () => {
    const holder: { view?: TranscriptView } = {};
    const made = setup({ invokeAgent: vi.fn(async () => { holder.view?.endUserMessage(userMessage("AGENT-BODY")); }) });
    holder.view = made.view;
    await runAgent(made.ctx, "scout", "look");
    expect(made.count("/agent scout look")).toBe(1);
    expect(made.count("AGENT-BODY")).toBe(0);
  });

  it("/init: the message_end during the call claims the slot", async () => {
    const holder: { view?: TranscriptView } = {};
    const made = setup({ invokeInit: vi.fn(async () => { holder.view?.endUserMessage(userMessage("INIT-BODY")); }) });
    holder.view = made.view;
    await runInit(made.ctx, "");
    expect(made.count("/init")).toBe(1);
    expect(made.count("INIT-BODY")).toBe(0);
  });

  it("a session command that is not pending leaves no slot", () => {
    const { view, el } = setup({});
    view.renderOutgoingUserMessage("/compact", [], undefined, false);
    view.endUserMessage(userMessage("NEXT-MESSAGE"));
    expect(el.textContent).toContain("NEXT-MESSAGE");
  });

  it("a redraw of the transcript drops every pending slot", () => {
    const { view, el } = setup({});
    view.renderOutgoingUserMessage("/skill y", []);
    view.renderOutgoingUserMessage("/skill z", []);
    view.renderTranscript([], new Map(), []);
    view.endUserMessage(userMessage("AFTER-REDRAW"));
    view.endUserMessage(userMessage("AFTER-REDRAW-2"));
    expect(el.textContent).toContain("AFTER-REDRAW");
    expect(el.textContent).toContain("AFTER-REDRAW-2");
  });
});

describe("pending bubble slots, through the view", () => {
  const count = (el: HTMLElement, text: string): number => (el.textContent ?? "").split(text).length - 1;

  it("each message_end claims one local bubble, the third message draws", () => {
    const { view, el } = setup({});
    view.renderOutgoingUserMessage("LOCAL-ONE", []);
    view.renderOutgoingUserMessage("LOCAL-TWO", []);
    view.endUserMessage(userMessage("BODY-ONE"));
    view.endUserMessage(userMessage("BODY-TWO"));
    expect(count(el, "BODY-ONE") + count(el, "BODY-TWO")).toBe(0);
    view.endUserMessage(userMessage("BODY-THREE"));
    expect(count(el, "BODY-THREE")).toBe(1);
  });

  it("giving one slot back leaves the other slot for its message_end", () => {
    const { view, el } = setup({});
    const releaseFirst = view.renderOutgoingUserMessage("LOCAL-ONE", []);
    view.renderOutgoingUserMessage("LOCAL-TWO", []);
    releaseFirst();
    view.endUserMessage(userMessage("BODY-ONE"));
    expect(count(el, "BODY-ONE")).toBe(0);
    view.endUserMessage(userMessage("BODY-TWO"));
    expect(count(el, "BODY-TWO")).toBe(1);
  });

  it("giving a slot back after its message_end took it does not take another", () => {
    const { view, el } = setup({});
    const release = view.renderOutgoingUserMessage("LOCAL-ONE", []);
    view.renderOutgoingUserMessage("LOCAL-TWO", []);
    view.endUserMessage(userMessage("BODY-ONE"));
    release();
    release();
    view.endUserMessage(userMessage("BODY-TWO"));
    expect(count(el, "BODY-ONE") + count(el, "BODY-TWO")).toBe(0);
    view.endUserMessage(userMessage("BODY-THREE"));
    expect(count(el, "BODY-THREE")).toBe(1);
  });
});

describe("a command typed while its tab still opens", () => {
  /** The first `initialize` creates the session, which gives the chat a new token. */
  const openingService = (calls: unknown[][]) => {
    let token = 1;
    return {
      getSessionToken: () => token,
      initialize: async () => {
        token = 2;
      },
      getSkills: () => [{ name: "Review", description: "Review code" }],
      invokeSkill: async (...args: unknown[]) => void calls.push(["skill", ...args]),
      invokeAgent: async (...args: unknown[]) => void calls.push(["agent", ...args]),
      invokeInit: async (...args: unknown[]) => void calls.push(["init", ...args]),
    };
  };

  it("runs in the session that the tab gets, not against a stale token", async () => {
    const calls: unknown[][] = [];
    const { ctx, count } = setup(openingService(calls));
    await runSkill(ctx, "Review", "");
    await runAgent(ctx, "explorer", "look");
    await runInit(ctx, "");
    expect(calls).toEqual([["skill", "Review", undefined, 2], ["agent", "explorer", "look", 2], ["init", "", 2]]);
    expect(count("/init")).toBe(1);
    expect(ctx.showServiceError).toHaveBeenCalledTimes(3);
  });

  it("still runs in its own tab after a tab switch, and draws nothing in the other one", async () => {
    const calls: unknown[][] = [];
    const { ctx, el } = setup(openingService(calls));
    const other = { getSessionToken: () => 9 };
    const run = runSkill(ctx, "Review", "");
    (ctx as { service: unknown }).service = other;
    await run;
    expect(calls).toEqual([["skill", "Review", undefined, 2]]);
    expect(el.textContent).toBe("");
    expect(ctx.renderInfoMessage).not.toHaveBeenCalled();
    expect(ctx.showServiceError).not.toHaveBeenCalled();
  });
});
