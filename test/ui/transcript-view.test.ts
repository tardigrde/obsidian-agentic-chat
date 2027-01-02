import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ApprovalCard } from "../../src/ui/approval-card";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";

class NoopResizeObserver {
  constructor(_callback: ResizeObserverCallback) {}
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(role: "user" | "assistant", text: string, extra: Record<string, unknown> = {}): AgentMessage {
  return { role, content: [{ type: "text", text }], timestamp: 1, ...extra } as unknown as AgentMessage;
}

function host(): TranscriptViewHost {
  return {
    app: { workspace: {}, vault: { getAbstractFileByPath: () => null } } as unknown as App,
    component: {} as Component,
    renderEmptyState: vi.fn(),
    beginEdit: vi.fn(),
    retryLast: vi.fn(),
    abortSubagentChild: vi.fn(),
  };
}

function snapshotLastAssistant(container: HTMLElement): string {
  const assistant = container.lastElementChild;
  if (!assistant) throw new Error("assistant bubble missing");
  return assistant.outerHTML;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("TranscriptView renderer agreement", () => {
  it("renders one message list identically through the live path and history replay", () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.spyOn(performance, "now").mockReturnValue(1_000);

    const answer = message("assistant", "The answer.", {
      errorMessage: "Weather warning.",
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const messages = [message("user", "Hello"), answer];

    const liveEl = document.createElement("div");
    const live = new TranscriptView(liveEl, host());
    live.renderOutgoingUserMessage("Hello", []);
    live.beginAssistantMessage();
    live.finalizeBubble(answer);

    const historyEl = document.createElement("div");
    const history = new TranscriptView(historyEl, host());
    history.renderTranscript(messages);

    expect(snapshotLastAssistant(historyEl)).toBe(snapshotLastAssistant(liveEl));
  });
});

describe("TranscriptView approval records", () => {
  it("keeps the newest 200 settled approvals, not every one of a long session", () => {
    const view = new TranscriptView(document.createElement("div"), host());
    for (let index = 0; index < 250; index += 1) {
      view.recordApproval({ outcome: "allowed", toolCallId: `call-${index}`, el: document.createElement("div") } as unknown as ApprovalCard);
    }
    const outcomes = (view as unknown as { approvalOutcomes: Map<string, string> }).approvalOutcomes;
    expect(outcomes.size).toBe(200);
    expect(outcomes.has("call-0")).toBe(false);
    expect(outcomes.has("call-249")).toBe(true);
  });

  it("a session's records replace the previous session's, so an old id cannot label a new call", () => {
    const view = new TranscriptView(document.createElement("div"), host());
    view.recordApprovalOutcome("old-session-call", "denied");
    view.renderTranscript([], new Map([["new-call", "blocked"]]));
    const outcomes = (view as unknown as { approvalOutcomes: Map<string, string> }).approvalOutcomes;
    expect([...outcomes]).toEqual([["new-call", "blocked"]]);
  });

  it("endUserMessage binds editIndex and reconcileToolResult settles a running step after redraw", () => {
    const el = document.createElement("div");
    const view = new TranscriptView(el, host());
    view.endUserMessage(message("user", "steered prompt"), 4);
    const bubble = el.querySelector<HTMLElement>(".agentic-chat-user");
    expect(bubble?.dataset.editIndex).toBe("4");

    view.beginRun();
    view.startStep("call-1", "read", '{"path":"a.md"}');
    const result = { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as unknown as AgentMessage;
    view.reconcileToolResult(result);
    const stepRow = el.querySelector<HTMLElement>(".agentic-chat-step");
    expect(stepRow?.getAttribute("data-ac-state")).toBe("done");
  });

  it("updateSubagent updates the newest segment when a toolCallId is reused across turns", () => {
    const el = document.createElement("div");
    const view = new TranscriptView(el, host());
    const details = (status: string, task: string) => ({ kind: "subagent", children: [{ childId: "c1", agent: "explorer", task, status }] });
    view.beginRun();
    view.startStep("dup-call", "subagent", '{"agent":"explorer","task":"old"}');
    view.ensureBubble().updateStep("dup-call", { details: details("running", "old") });
    view.endRun();

    view.beginRun();
    view.startStep("dup-call", "subagent", '{"agent":"explorer","task":"new"}');
    view.ensureBubble().updateStep("dup-call", { details: details("running", "new") });
    view.updateSubagent("dup-call", details("done", "new"));

    const rows = el.querySelectorAll(".agentic-chat-step");
    expect(rows[0]?.textContent).not.toContain("done");
    expect(rows[1]?.textContent).toContain("done");
  });
});

describe("TranscriptView pending text-after", () => {
  it("stale text after a call does not land in the next transcript on finishTurn", async () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const el = document.createElement("div");
    const view = new TranscriptView(el, host());
    const stale = {
      role: "assistant",
      content: [
        { type: "text", text: "lead text" },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.md" } },
        { type: "text", text: "STALE-AFTER-TEXT" },
      ],
      timestamp: 1,
    } as unknown as AgentMessage;
    view.beginAssistantMessage();
    view.finalizeBubble(stale);

    // Switch to another (empty) session: the pane is rebuilt.
    view.renderTranscript([]);
    // A turn in the new session finishes before any assistant message_end
    // re-derives textAfter (beginRun/endRun drive finishTurn).
    view.beginRun();
    view.endRun();
    await Promise.resolve();

    expect(el.textContent).not.toContain("STALE-AFTER-TEXT");
  });
});

import { subagentReportMessage } from "../../src/agent/subagent-reports";

function subagentUsage(totalTokens: number): Record<string, unknown> {
  return {
    input: totalTokens / 2,
    output: totalTokens / 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

describe("TranscriptView replay parity", () => {
  const raw = (role: string, content: unknown, extra: Record<string, unknown> = {}): AgentMessage =>
    ({ role, content, timestamp: 1, ...extra }) as unknown as AgentMessage;

  it("A02-M20: replay does not add the dispatch turn's usage to the report turn", async () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const dispatch = raw("assistant", [
      { type: "text", text: "dispatching" },
      { type: "toolCall", id: "call-1", name: "subagent", arguments: { agent: "explorer", task: "map" } },
    ], { usage: subagentUsage(20), timestamp: 2 });
    const toolResult = raw("toolResult", [{ type: "text", text: "Started" }], {
      toolCallId: "call-1",
      toolName: "subagent",
      isError: false,
      details: { kind: "subagent", children: [{ agent: "explorer", task: "map", status: "running", childId: "sa-1" }] },
      timestamp: 3,
    });
    const report = subagentReportMessage({
      childId: "sa-1",
      agent: "explorer",
      task: "map",
      toolCallId: "call-1",
      text: "child findings",
      details: { kind: "subagent", children: [{ agent: "explorer", task: "map", status: "done", childId: "sa-1", summary: "child findings" }] },
    }) as unknown as AgentMessage;
    const answer = raw("assistant", [{ type: "text", text: "done" }], { usage: subagentUsage(100), timestamp: 5 });
    const el = document.createElement("div");
    const view = new TranscriptView(el, host());
    view.renderTranscript([raw("user", [{ type: "text", text: "delegate" }], { timestamp: 1 }), dispatch, toolResult, report, answer]);
    await Promise.resolve();
    const meta = [...el.querySelectorAll(".agentic-chat-turn-meta")].map((node) => node.textContent ?? "").at(-1) ?? "";
    expect(meta).toContain("100 tokens");
    expect(meta).not.toContain("120 tokens");
    view.dispose();
  });

  it("A02-M25: slash and # turns replay as the short command line", () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const show = (text: string): string => {
      const el = document.createElement("div");
      const view = new TranscriptView(el, host());
      view.renderTranscript([raw("user", [{ type: "text", text }])]);
      const shown = el.querySelector(".agentic-chat-user")?.textContent ?? el.textContent ?? "";
      view.dispose();
      return shown;
    };
    const skill = show('<skill name="demo" location="skills/demo/SKILL.md">\nReferences are relative to demo.\n\nBODY\n</skill>\n\nextra words');
    expect(skill).not.toContain("BODY");
    expect(skill).toContain("/skill demo extra words");
    const agent = show('Use the subagent tool to delegate this task to the "explorer" subagent: scout the vault');
    expect(agent).not.toContain("Use the subagent tool");
    expect(agent).toContain("/agent explorer scout the vault");
    const init = show("Curate this vault's standing-instructions file for the agentic-chat agent. Target the first of AGENTS.md. Additional user instructions for this initialization: <instructions>\nbe brief\n</instructions>");
    expect(init).toContain("/init be brief");
    const instruction = show("Persist this user-provided standing instruction for future agentic-chat turns. Instruction to persist:\n<instruction>\nalways cite sources\n</instruction>");
    expect(instruction).not.toContain("Persist this user-provided");
    expect(instruction).toContain("# always cite sources");
  });

  it("editing a replayed slash turn loads the stored expanded prompt, not the short display", () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const el = document.createElement("div");
    const h = host();
    const view = new TranscriptView(el, h);
    const stored = '<skill name="demo" location="skills/demo/SKILL.md">\nReferences are relative to demo.\n\nSKILLBODY\n</skill>\n\nextra words';
    view.renderTranscript([raw("user", [{ type: "text", text: stored }]), raw("assistant", [{ type: "text", text: "ok" }])]);
    const bubble = el.querySelector<HTMLElement>(".agentic-chat-user");
    expect(bubble?.textContent).toContain("/skill demo extra words");
    expect(bubble?.textContent).not.toContain("SKILLBODY");
    bubble?.click();
    expect(h.beginEdit).toHaveBeenCalledWith(0, expect.stringContaining("SKILLBODY"), bubble);
    view.dispose();
  });
});

describe("a slash message that is edited and sent again", () => {
  it("shows the short command at once, as the redraw does, and a next edit opens the full prompt", () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const el = document.createElement("div");
    const h = host();
    const view = new TranscriptView(el, h);
    const full = 'Use the subagent tool to delegate this task to the "explorer" subagent: List the notes';
    view.renderOutgoingUserMessage(full, [], undefined, true, 0);
    const bubble = el.querySelector<HTMLElement>(".agentic-chat-user");
    expect(bubble?.textContent).toBe("/agent explorer List the notes");
    bubble?.click();
    expect(h.beginEdit).toHaveBeenCalledWith(0, full, bubble);
    view.dispose();
  });
});

describe("TranscriptView user-bubble counter", () => {
  it("a render failure leaves no pending slot to swallow the next user message", () => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const el = document.createElement("div");
    const view = new TranscriptView(el, host());
    const slot = view as unknown as { scrollToBottom?: () => void };
    // Simulate renderUserMessage failing (it ends by scheduling the scroll).
    slot.scrollToBottom = () => {
      throw new Error("render boom");
    };
    expect(() => view.renderOutgoingUserMessage("first prompt", [])).toThrow("render boom");
    delete slot.scrollToBottom;

    view.endUserMessage(message("user", "NEXT-MESSAGE"));
    expect(el.textContent).toContain("NEXT-MESSAGE");
  });
});

describe("TranscriptView scroll scheduling", () => {
  function scrollable(): { view: TranscriptView; el: HTMLElement; frames: FrameRequestCallback[] } {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const el = document.createElement("div");
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 1_000 });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
    return { view: new TranscriptView(el, host()), el, frames };
  }

  it("coalesces calls in one frame into a single scroll, and a forced call wins", () => {
    const { view, el, frames } = scrollable();
    view.scrollToBottom();
    view.scrollToBottom();
    view.scrollToBottom({ force: true });
    expect(frames).toHaveLength(1);

    // The user scrolled up before the frame ran: only the forced request still scrolls.
    el.scrollTop = 0;
    view.markUserScrollIntent();
    view.updateScrollPinning();
    frames.shift()!(0);
    expect(el.scrollTop).toBe(1_000);

    // After the frame, a new request schedules a new frame.
    view.scrollToBottom({ force: true });
    expect(frames).toHaveLength(1);
    view.dispose();
  });

  it("a follow request does not scroll once the user unpinned before the frame", () => {
    const { view, el, frames } = scrollable();
    view.scrollToBottom();
    el.scrollTop = 0;
    view.markUserScrollIntent();
    view.updateScrollPinning();
    frames.shift()!(0);
    expect(el.scrollTop).toBe(0);
    view.dispose();
  });
});
