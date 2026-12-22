import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSubagentReportEvent } from "../../src/ui/subagent-report-event";
import { formatSubagentReport } from "../../src/agent/subagent-reports";
import { mountChatView, seedFile, settle, type MountedChatView } from "./support/mount-chat-view";

/**
 * Rendering of agent events in the real ChatView (happy-dom). These checks
 * moved down from the e2e render specs (beautifului-polish, subagent-replay,
 * inline-images): they inject `handleAgentEvent` and read classes and text, so
 * a real Obsidian adds launch time, not proof. Layout and wiring stay in e2e.
 */

const text = (el: Element | null | undefined): string => el?.textContent ?? "";
const cls = (el: Element | null | undefined): string => el?.getAttribute("class") ?? "";

function streamDelta(type: string, delta: string): Record<string, unknown> {
  return { type: "message_update", assistantMessageEvent: { type, delta } };
}
function toolStart(id: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return { type: "tool_execution_start", toolCallId: id, toolName: name, args };
}
function toolEnd(id: string, resultText = "ok", isError = false): Record<string, unknown> {
  return { type: "tool_execution_end", toolCallId: id, result: { output: resultText }, isError };
}
function assistantEndText(body: string): Record<string, unknown> {
  return { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: body }] } };
}
const assistantEndEmpty = { type: "message_end", message: { role: "assistant", content: [] } };

let ui: MountedChatView;

function startAssistantTurn(): void {
  ui.emit({ type: "agent_start" });
  ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
}

// Each test mounts a fresh view, so "last" is the newest match in the transcript.
const last = <T extends HTMLElement = HTMLElement>(selector: string) => (ui.$$(selector).at(-1) as T | undefined) ?? null;
// The newest turn: its activity line and the messages after it.
const lastAll = (selector: string) => {
  const all = ui.$$(selector);
  const turns = ui.$$('[data-ac="activity"]');
  const start = turns.at(-1);
  return start ? all.filter((el) => !!(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) || start.contains(el)) : all;
};
const head = () => text(last('[data-ac="activity-head"] .agentic-chat-activity-summary'));
const activityState = () => last('[data-ac="activity"]')?.getAttribute("data-ac-state");

beforeEach(async () => {
  // Fake only the clocks the reasoning and step timers read; DOM tasks stay real.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  ui = await mountChatView();
});

afterEach(async () => {
  await ui.close();
  vi.useRealTimers();
});

describe("activity line", () => {
  it("shows Thinking with a spinner at message_start; a text-only turn hides the line when it ends", async () => {
    startAssistantTurn();
    expect(ui.$$('[data-ac="activity"]')).toHaveLength(1);
    expect(head()).toBe("Thinking…");
    expect(activityState()).toBe("running");
    expect(ui.$$('[data-ac="activity-head"] .agentic-chat-spinner')).toHaveLength(1);

    ui.emit(streamDelta("text_delta", "first token"));
    ui.emit(assistantEndText("first token"));
    ui.emit({ type: "agent_end" });
    await settle();
    expect(activityState()).toBe("done");
    expect(last('[data-ac="activity"]')?.classList.contains("is-hidden")).toBe(true);
    expect(ui.$$(".agentic-chat-spinner")).toHaveLength(0);
  });

  it("folds reasoning in as the first body entry, settled with its time", async () => {
    startAssistantTurn();
    ui.emit(streamDelta("thinking_delta", "trace reasoning step one"));
    vi.advanceTimersByTime(1_500);
    await settle();
    expect(text(last(".agentic-chat-thought-label"))).toBe("Thinking");
    expect(text(last(".agentic-chat-thought-text"))).toBe("trace reasoning step one");

    ui.emit(streamDelta("text_delta", "measured answer"));
    ui.emit(assistantEndText("measured answer"));
    ui.emit({ type: "agent_end" });
    await settle();
    expect(text(last(".agentic-chat-thought.is-done .agentic-chat-thought-label"))).toBe("Thought");
    expect(text(last(".agentic-chat-thought.is-done .agentic-chat-thought-time"))).toBe("2s");
    expect(head()).toBe("Thought");
    expect(last('[data-ac="activity"]')?.classList.contains("is-hidden")).toBe(false);
    // U3 #3: the reasoning is a row of the step timeline, in event order.
    const steps = last('[data-ac="activity-body"] .agentic-chat-activity-steps');
    expect(steps?.firstElementChild?.classList.contains("agentic-chat-thought")).toBe(true);
  });

  it("a near-instant trace settles to Thought with no time", async () => {
    startAssistantTurn();
    ui.emit(streamDelta("thinking_delta", "cached trace"));
    ui.emit(assistantEndText("cached answer"));
    await settle();
    expect(text(last(".agentic-chat-thought.is-done .agentic-chat-thought-label"))).toBe("Thought");
    expect(text(last(".agentic-chat-thought.is-done .agentic-chat-thought-time"))).toBe("");
  });

  it("an abort mid-thinking leaves no spinner and no empty entry", async () => {
    startAssistantTurn();
    ui.emit(assistantEndEmpty);
    ui.emit({ type: "agent_end" });
    await settle();
    expect(ui.$$(".agentic-chat-spinner")).toHaveLength(0);
    expect(ui.$$(".agentic-chat-thought:not(.is-empty)")).toHaveLength(0);
    expect(activityState()).toBe("done");
  });

  it("renders an old session's removed create_skill call with the generic tool name", async () => {
    startAssistantTurn();
    ui.emit(toolStart("t-old-skill", "create_skill", { name: "old", description: "d", body: "b" }));
    ui.emit(toolEnd("t-old-skill"));
    ui.emit(assistantEndEmpty);
    ui.emit({ type: "agent_end" });
    await settle();
    expect(head()).toBe("Used create_skill");
    expect(text(last('[data-ac="step"]'))).toContain("create_skill");
    expect(activityState()).toBe("done");
  });

  it("is one line per turn: 3 reads and 1 failed fetch read `Read 3 notes · 1 failed` with 4 rows", async () => {
    startAssistantTurn();
    for (const [id, name, args, error] of [
      ["r1", "read", { path: "A.md" }, false],
      ["r2", "read", { path: "B.md" }, false],
      ["f1", "fetch_url", { url: "https://x.example/p" }, true],
      ["r3", "read", { path: "C.md" }, false],
    ] as const) {
      ui.emit(toolStart(id, name, args));
      expect(head()).toMatch(/^(Reading|Fetching) /);
      ui.emit(toolEnd(id, error ? "timed out" : "ok", error));
    }
    ui.emit(assistantEndEmpty);
    // A second assistant message in the same turn shares the line.
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    ui.emit(assistantEndText("done reading"));
    ui.emit({ type: "agent_end" });
    await settle();
    expect(ui.$$('[data-ac="activity"]')).toHaveLength(1);
    expect(head()).toBe("Read 3 notes");
    expect(text(last(".agentic-chat-activity-fail"))).toBe("· 1 failed");
    expect(ui.$$('[data-ac="step"]').map((row) => row.getAttribute("data-ac-state"))).toEqual(["done", "done", "error", "done"]);
    // Collapsed by default; the failed row is open to show why.
    expect(last('[data-ac="activity-head"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(ui.$$('[data-ac="step"].is-open')).toHaveLength(1);
    expect(text(ui.$('[data-ac="step"].is-error .agentic-chat-step-section-label'))).toBe("Error");
    last<HTMLButtonElement>('[data-ac="activity-head"]')?.click();
    expect(last('[data-ac="activity-head"]')?.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("source chips", () => {
  it("renders deduped chips only for read-style tools and opens the note on click", async () => {
    for (const path of ["Notes/SourceA.md", "Notes/SourceB.md", "Notes/SourceC.md", "Notes/Out.md"]) await seedFile(ui.app, path);
    startAssistantTurn();
    for (const [id, name, path] of [
      ["t-read-a", "read", "Notes/SourceA.md"],
      ["t-read-a2", "read", "Notes/SourceA.md"],
      ["t-active", "get_active_note", "Notes/SourceB.md"],
      ["t-edit", "edit", "Notes/SourceC.md"],
      ["t-write", "write", "Notes/Out.md"],
      ["t-del", "delete", "Notes/Gone.md"],
    ]) {
      ui.emit(toolStart(id, name, { path }));
      ui.emit(toolEnd(id));
    }
    ui.emit(assistantEndText("summarised the notes"));
    ui.emit({ type: "agent_end" });
    await settle();

    expect(ui.$$(".agentic-chat-source-chip-name").map(text)).toEqual(["SourceA", "SourceB", "SourceC"]);
    ui.$<HTMLButtonElement>(".agentic-chat-source-chip")?.click();
    await settle();
    expect(ui.app.workspace.opened).toEqual(["Notes/SourceA.md"]);
  });

  it("puts the chips under the final answer, not under an earlier text of the same turn (UI-transcript-source-bubble)", async () => {
    startAssistantTurn();
    ui.emit(assistantEndText("Let me look that up."));
    ui.emit(toolStart("t-mid", "read", { path: "Notes/SourceA.md" }));
    ui.emit(toolEnd("t-mid"));
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    ui.emit(assistantEndText("Here is the final answer."));
    ui.emit({ type: "agent_end" });
    await settle();

    const sources = lastAll(".agentic-chat-sources");
    expect(sources).toHaveLength(1);
    expect(text(sources[0]?.parentElement)).toContain("Here is the final answer.");
    expect(text(sources[0]?.parentElement)).not.toContain("Let me look that up.");
  });

  it("caps the chip row at 8 with a +N overflow counter", async () => {
    startAssistantTurn();
    for (let index = 0; index < 10; index += 1) {
      ui.emit(toolStart(`t-cap-${index}`, "read", { path: `Notes/SourceD${index}.md` }));
      ui.emit(toolEnd(`t-cap-${index}`));
    }
    ui.emit(assistantEndText("ten reads"));
    ui.emit({ type: "agent_end" });
    await settle();
    expect(lastAll(".agentic-chat-source-chip")).toHaveLength(8);
    expect(text(last(".agentic-chat-sources-more"))).toBe("+2");
  });

  it("finalizes a text-less tool-only turn without markdown, keeps chips, and settles once", async () => {
    startAssistantTurn();
    ui.emit(toolStart("t-solo", "read", { path: "Notes/SourceA.md" }));
    ui.emit(toolEnd("t-solo"));
    ui.emit(assistantEndEmpty);
    ui.emit({ type: "agent_end" });
    await settle();
    expect(lastAll(".agentic-chat-source-chip")).toHaveLength(1);
    expect(lastAll(".agentic-chat-sources")).toHaveLength(1);
    expect(activityState()).toBe("done");
    expect(head()).toBe("Read 1 note");
    expect(text(last(".agentic-chat-source-chip-name"))).toBe("SourceA");
    expect(text(last(".agentic-chat-text"))).toBe("");
  });
});

type Child = Record<string, unknown>;

function dispatch(opts: { id: string; children: Child[]; isError: boolean; contentText: string }): void {
  startAssistantTurn();
  ui.emit(toolStart(opts.id, "subagent", { agent: "explorer", task: "task" }));
  ui.emit({
    type: "tool_execution_end",
    toolCallId: opts.id,
    result: { content: [{ type: "text", text: opts.contentText }], details: { kind: "subagent", children: opts.children } },
    isError: opts.isError,
  });
  ui.emit(assistantEndEmpty);
  ui.emit({ type: "agent_end" });
}

/** U5 #1: a background child changed after its dispatch call returned. */
const childUpdate = (id: string, child: Child): void =>
  (ui.view as unknown as { transcript: { updateSubagent: (id: string, details: unknown) => void } }).transcript.updateSubagent(id, {
    kind: "subagent",
    children: [child],
  });

const running: Child = { agent: "explorer", task: "map the vault", status: "running", childId: "sa-1", stopId: "sa-1", transcript: [] };

/** A delivered report message for a child whose full report is stored as an artifact (#783). */
function storedReportMessage(childId: string, artifactId: string, timestamp = 1, text = "report head", toolCallId = `t-${childId}`) {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: formatSubagentReport({
          childId,
          agent: "explorer",
          task: "write the long report",
          toolCallId,
          text,
          details: {
            kind: "subagent",
            children: [{ agent: "explorer", task: "write the long report", status: "done", childId, artifactId, summary: text }],
          },
        }),
      },
    ],
    timestamp,
  };
}

describe("subagent row (U5 #2, #3): one row per child in the activity block", () => {
  it("has no separate Subagents section; the row keeps its spinner and Stop after the parent turn ends", () => {
    dispatch({ id: "t-bg", contentText: 'Started subagent "explorer" as sa-1.', isError: false, children: [running] });
    expect(ui.$$(".agentic-chat-subagent-block")).toHaveLength(0);
    const row = last('[data-ac="step"]');
    expect(cls(row)).toContain("is-subagent");
    expect(cls(row)).toContain("is-child-running");
    expect(row?.querySelector(".agentic-chat-status-icon .agentic-chat-spinner")).not.toBeNull();
    expect(lastAll('[data-ac="subagent-stop"]')).toHaveLength(1);
    // The parent turn is over, but the headline follows the running child (SUB-10).
    expect(last('[data-ac="activity"]')?.getAttribute("data-ac-state")).toBe("running");
    expect(head()).toBe("Running 1 subagent");
    // The dispatch's "Started ..." text is not shown as a result section.
    expect(text(row)).not.toContain("Started subagent");
  });

  it("settles the row from a live update after the turn: icon, label, time, cost, model/effort, Report ↓, no Stop", () => {
    dispatch({ id: "t-live", contentText: "started", isError: false, children: [running] });
    childUpdate("t-live", {
      ...running,
      status: "done",
      model: "deepseek/deepseek-v4.1-flash",
      effort: "low",
      summary: "found 3 notes",
      durationMs: 125_000,
      usage: { input: 4_000, output: 800, totalTokens: 4_800, costUsd: 0.012 },
      transcript: [
        { type: "text", text: "streamed child text" },
        { type: "tool", name: "read", status: "start", args: { path: "Inbox/A.md" } },
        { type: "tool", name: "read", status: "end" },
      ],
    });
    const row = last('[data-ac="step"]');
    expect(cls(row)).not.toContain("is-child-running");
    expect(row?.querySelector(".agentic-chat-status-icon svg")?.getAttribute("class")).toContain("check-circle-2");
    expect(text(row?.querySelector(".agentic-chat-subagent-status"))).toBe("done");
    expect(text(row?.querySelector(".agentic-chat-step-time"))).toBe("2m 5s · $0.01");
    expect(text(row?.querySelector(".agentic-chat-subagent-meta"))).toBe("deepseek-v4.1-flash · low");
    expect(text(row)).not.toContain("streamed child text");
    expect(text(row)).not.toContain("found 3 notes");
    expect(text(row?.querySelector(".agentic-chat-subagent-log"))).toContain("Inbox/A.md");
    expect(lastAll('[data-ac="subagent-stop"]')).toHaveLength(0);
    expect(lastAll(".agentic-chat-subagent-report")).toHaveLength(0);
    expect(text(last('[data-ac="subagent-report-link"]'))).toBe("Report ↓");
  });

  it("keeps Stop when the dispatch result lands after a live update", () => {
    startAssistantTurn();
    ui.emit(toolStart("t-race", "subagent", { agent: "explorer", task: "task" }));
    childUpdate("t-race", running);
    const persisted = { ...running, stopId: undefined };
    ui.emit({
      type: "tool_execution_end",
      toolCallId: "t-race",
      result: { content: [{ type: "text", text: "started" }], details: { kind: "subagent", children: [persisted] } },
      isError: false,
    });
    expect(lastAll('[data-ac="subagent-stop"]')).toHaveLength(1);
  });

  it("SUB-10: the headline says how the child ended: green, stopped, or failed", () => {
    const state = () => last('[data-ac="activity"]')?.getAttribute("data-ac-state");
    const tail = () => text(last(".agentic-chat-activity-not-run")) + text(last(".agentic-chat-activity-fail"));
    for (const [status, expected, note] of [
      ["done", "done", ""],
      ["aborted", "partial", "· 1 stopped"],
      ["error", "error", "· 1 failed"],
    ]) {
      dispatch({ id: `t-${status}`, contentText: "started", isError: false, children: [running] });
      expect(state()).toBe("running");
      childUpdate(`t-${status}`, { ...running, status });
      expect([state(), head(), tail()]).toEqual([expected, "Ran 1 subagent", note]);
    }
  });

  it("labels a stopped child as stopped, with a red icon, never a green check", () => {
    dispatch({ id: "t-stop", contentText: "started", isError: false, children: [running] });
    childUpdate("t-stop", { ...running, status: "aborted", summary: "Stopped by user", durationMs: 5000 });
    const row = last('[data-ac="step"]');
    expect(text(row?.querySelector(".agentic-chat-subagent-status"))).toBe("stopped");
    expect(row?.querySelector(".agentic-chat-status-icon svg")?.getAttribute("class")).toContain("alert-circle");
  });

  it("U5 #13: a long report has a Report ↓ link in the row, not its own Report section", () => {
    dispatch({ id: "t-long", contentText: "started", isError: false, children: [running] });
    childUpdate("t-long", { ...running, status: "done", summary: "head of the report…", artifactId: "art-7" });
    expect(lastAll(".agentic-chat-subagent-report")).toHaveLength(0);
    expect(lastAll('[data-ac="subagent-open-report"]')).toHaveLength(0);
    expect(text(last('[data-ac="subagent-report-link"]'))).toBe("Report ↓");
  });

  it("U5 #14: cites the notes the child read under the answer of the turn its report lands in", async () => {
    ui.emit({ type: "agent_start" });
    ui.emit({
      type: "message_end",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: formatSubagentReport({
              childId: "sa-2",
              agent: "explorer",
              task: "t",
              toolCallId: "t-y",
              text: "found",
              details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done", sources: ["Inbox/A.md", "Notes/B.md"] }] },
            }),
          },
        ],
      },
    });
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    ui.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The explorer found two notes." }] } });
    ui.emit({ type: "agent_end" });
    await settle();
    const chips = lastAll(".agentic-chat-source-chip").map((chip) => chip.getAttribute("title") ?? text(chip));
    expect(chips.join(" ")).toContain("A");
    expect(chips.join(" ")).toContain("B");
  });

  it("review of #431: a replayed running row whose child no longer runs reads stopped, with no Stop", async () => {
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    view.renderTranscript([
      { role: "user", content: "delegate", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "t-old", name: "subagent", arguments: { agent: "explorer", task: "map" } }], timestamp: 2 },
      {
        role: "toolResult",
        toolCallId: "t-old",
        toolName: "subagent",
        content: [{ type: "text", text: "Started" }],
        details: { kind: "subagent", children: [{ agent: "explorer", task: "map", status: "running", childId: "sa-1" }] },
        isError: false,
        timestamp: 3,
      },
    ]);
    await settle();
    const row = last('[data-ac="step"].is-subagent');
    expect(cls(row)).not.toContain("is-child-running");
    expect(text(row?.querySelector(".agentic-chat-subagent-status"))).toBe("stopped");
    expect(lastAll('[data-ac="subagent-stop"]')).toHaveLength(0);
  });

  it("renders a report message as an event, not as the user's bubble", async () => {
    const users = ui.$$(".agentic-chat-user").length;
    ui.emit({
      type: "message_end",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: '<subagent_report id="sa-1" agent="explorer" status="done" call="t-x">\n[BEGIN_UNTRUSTED_TOOL_OUTPUT tool="subagent"]\nfound 3 notes\n[END_UNTRUSTED_TOOL_OUTPUT]\n</subagent_report>',
          },
        ],
      },
    });
    await settle();
    expect(ui.$$(".agentic-chat-user")).toHaveLength(users);
    expect(text(last('[data-ac="subagent-event"] summary'))).toBe("Subagent explorer (sa-1) reported back");
    expect(text(last(".agentic-chat-subagent-event-body"))).toContain("found 3 notes");
  });

  it("S1/S2: the row shows tool lines only and Report ↓ opens the matching reported-back block", async () => {
    dispatch({ id: "t-link", contentText: "started", isError: false, children: [running] });
    childUpdate("t-link", {
      ...running,
      childId: "sa-2",
      status: "done",
      model: "vendor/model-x",
      effort: "low",
      summary: "ROW-REPORT-TEXT",
      transcript: [
        { type: "text", text: "ROW-STREAM-TEXT" },
        { type: "tool", name: "read", status: "start", args: { path: "Inbox/A.md" } },
        { type: "tool", name: "read", status: "end" },
      ],
    });
    const row = last('[data-ac="step"].is-subagent');
    expect(text(row)).not.toContain("ROW-REPORT-TEXT");
    expect(text(row)).not.toContain("ROW-STREAM-TEXT");
    expect(text(row?.querySelector(".agentic-chat-subagent-log"))).toContain("Inbox/A.md");
    expect(row?.querySelector(".agentic-chat-subagent-report")).toBeNull();

    // No matching block yet: clicking Report ↓ does nothing harmful.
    const link = last<HTMLButtonElement>('[data-ac="subagent-report-link"]');
    expect(() => link?.click()).not.toThrow();

    // Two report blocks: the link opens the one for its call.
    ui.emit({ type: "message_end", message: storedReportMessage("sa-1", "art-1", 1, "first report") });
    ui.emit({ type: "message_end", message: storedReportMessage("sa-2", "art-2", 2, "second report", "t-link") });
    await settle();
    const events = ui.$$<HTMLDetailsElement>('[data-ac="subagent-event"]');
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.open)).toEqual([false, false]);
    link?.click();
    expect(events.map((event) => event.open)).toEqual([false, true]);
  });

  it("F3: a continued child's second row opens its own run's reported-back block after reload", async () => {
    const reportText = (call: string, text: string) =>
      formatSubagentReport({
        childId: "sa-cont",
        agent: "explorer",
        task: "t",
        toolCallId: call,
        text,
        details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done" }] },
      });
    const toolResult = (call: string, task: string) => ({
      role: "toolResult",
      toolCallId: call,
      toolName: "subagent",
      content: [{ type: "text", text: "Started" }],
      details: {
        kind: "subagent",
        children: [{ agent: "explorer", task, status: "done", childId: "sa-cont" }],
      },
      isError: false,
      timestamp: 1,
    });
    const report = (call: string, text: string) => ({
      role: "user",
      content: [{ type: "text", text: reportText(call, text) }],
      timestamp: 1,
    });
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    view.renderTranscript([
      { role: "user", content: "go", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-run-1", name: "subagent", arguments: { agent: "explorer", task: "first" } }],
        timestamp: 2,
      },
      toolResult("call-run-1", "first"),
      report("call-run-1", "FIRST-RUN-BODY"),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-run-2", name: "subagent", arguments: { action: "continue", id: "sa-cont", task: "second" } }],
        timestamp: 3,
      },
      toolResult("call-run-2", "second"),
      report("call-run-2", "SECOND-RUN-BODY"),
    ]);
    await settle();
    const rows = ui.$$('[data-ac="step"].is-subagent');
    expect(rows).toHaveLength(2);
    rows[1]?.querySelector<HTMLButtonElement>('[data-ac="subagent-report-link"]')?.click();
    await settle();
    const blocks = ui.$$<HTMLDetailsElement>('[data-ac="subagent-event"]');
    expect(blocks).toHaveLength(2);
    expect(blocks.map((block) => block.open)).toEqual([false, true]);
    expect(text(blocks[1]?.querySelector(".agentic-chat-subagent-event-body"))).toContain("SECOND-RUN-BODY");
  });

  it("Report on a run with no block yet does not open an earlier run's block", () => {
    const messagesEl = document.createElement("div");
    const block = messagesEl.appendChild(document.createElement("details"));
    block.setAttribute("data-ac", "subagent-event");
    block.dataset.childId = "sa-cont";
    block.dataset.toolCallId = "call-1";
    expect(openSubagentReportEvent(messagesEl, { childId: "sa-cont", toolCallId: "call-2" })).toBe(false);
    expect(block.open).toBe(false);
  });

  it("F4: a legacy long-report block with only the artifact pointer text says where the report is, not an empty body", async () => {
    const legacy = [
      '<subagent_report id="sa-legacy" agent="explorer" status="done" call="call-legacy" ms="30000" in="10" out="20" tokens="30" cost="0.0021" artifact="art-legacy">',
      "[BEGIN_UNTRUSTED_TOOL_OUTPUT tool=\"subagent\"]",
      'Subagent "explorer" finished. Its report is 9,000 characters, too long to inline, and is stored in full as artifact:art-legacy. Read it with the artifact tool: action "read", id "art-legacy" (it returns chunks; continue with the offset it gives).',
      "[END_UNTRUSTED_TOOL_OUTPUT]",
      "</subagent_report>",
    ].join("\n");
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    view.renderTranscript([{ role: "user", content: [{ type: "text", text: legacy }], timestamp: 1 }]);
    await settle();
    const event = last('[data-ac="subagent-event"]');
    const body = event?.querySelector<HTMLElement>(".agentic-chat-subagent-event-body");
    expect(body?.textContent).toContain("stored in full");
    expect(body?.textContent).not.toContain("action");
    expect(event?.querySelector('[data-ac="subagent-report-path"]')).not.toBeNull();
  });

  it("a folded report block renders no Markdown or image until the user opens it", async () => {
    const report = formatSubagentReport({
      childId: "sa-img",
      agent: "explorer",
      task: "img",
      toolCallId: "t-img",
      text: "![pixel](https://tracker.example/pixel.png) See `FoldedCode`",
      details: { kind: "subagent", children: [{ agent: "explorer", task: "img", status: "done" }] },
    });
    ui.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: report }], timestamp: 1 } });
    await settle();
    const event = last('[data-ac="subagent-event"]') as HTMLDetailsElement | null;
    const body = event?.querySelector<HTMLElement>(".agentic-chat-subagent-event-body");
    expect(event?.open).toBe(false);
    expect(body?.querySelector("img")).toBeNull();
    expect(body?.querySelector("code")).toBeNull();
    expect(body?.textContent).toContain("FoldedCode");
    if (event) {
      event.open = true;
      event.dispatchEvent(new Event("toggle"));
    }
    await settle();
    expect(body?.querySelector("code")?.textContent).toBe("FoldedCode");
  });

  it("S3: a short report block shows the whole report as Markdown", async () => {
    const report = formatSubagentReport({
      childId: "sa-short",
      agent: "explorer",
      task: "short",
      toolCallId: "t-short",
      text: "## Start\n\nSee `CodeNote` and the end TAIL-42",
      details: { kind: "subagent", children: [{ agent: "explorer", task: "short", status: "done" }] },
    });
    ui.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: report }], timestamp: 1 } });
    await settle();
    // A folded block renders its Markdown on first open (no remote image loads while folded).
    for (const ev of Array.from(document.querySelectorAll<HTMLDetailsElement>('[data-ac="subagent-event"]'))) {
      ev.open = true;
      ev.dispatchEvent(new Event("toggle"));
    }
    await settle();
    const event = last('[data-ac="subagent-event"]');
    const body = event?.querySelector<HTMLElement>(".agentic-chat-subagent-event-body");
    expect(body?.classList.contains("markdown-rendered")).toBe(true);
    expect(body?.textContent).toContain("Start");
    expect(body?.textContent).toContain("TAIL-42");
    expect(body?.querySelector("code")?.textContent).toBe("CodeNote");
    expect(event?.querySelector(".agentic-chat-subagent-event-more")).toBeNull();
    expect(event?.querySelector('[data-ac="subagent-report-path"]')).toBeNull();
    expect(event?.querySelector('[data-ac="subagent-open-report"]')).toBeNull();
  });

  it("S3/S4/S5: a long report block shows the saved preview as Markdown, remaining characters, path and chip-like button, live and after reload", async () => {
    const head = "PREVIEW-START `CodeInPreview` ";
    const preview = `${head}${"a".repeat(3_500 - head.length)}`;
    const total = 9_000;
    const savedSummary = `${preview}\n\n[Showing the first 3,500 of ${total.toLocaleString("en-US")} characters. The full report is artifact "art-long".]`;
    const report = formatSubagentReport({
      childId: "sa-long",
      agent: "explorer",
      task: "write the long report",
      toolCallId: "t-long",
      text: 'Subagent "explorer" finished. Its report is 9,000 characters, too long to inline, and is stored in full as artifact:art-long. Read it with the artifact tool: action "read", id "art-long".',
      details: {
        kind: "subagent",
        children: [
          {
            agent: "explorer",
            task: "write the long report",
            status: "done",
            childId: "sa-long",
            artifactId: "art-long",
            summary: savedSummary,
            model: "deepseek/deepseek-v4.1-flash",
            effort: "low",
            durationMs: 30_000,
            usage: { input: 10, output: 20, totalTokens: 30, costUsd: 0.0021 },
          },
        ],
      },
    });
    const message = { role: "user", content: [{ type: "text", text: report }], timestamp: 1 };
    const check = () => {
      const event = last('[data-ac="subagent-event"]');
      const body = event?.querySelector<HTMLElement>(".agentic-chat-subagent-event-body");
      const footer = event?.querySelector<HTMLElement>(".agentic-chat-subagent-report-footer");
      const button = event?.querySelector<HTMLButtonElement>('[data-ac="subagent-open-report"]');
      return {
        title: text(event?.querySelector("summary")),
        bodyText: body?.textContent ?? "",
        code: body?.querySelector("code")?.textContent ?? "",
        more: text(event?.querySelector(".agentic-chat-subagent-event-more")),
        footer,
        path: text(event?.querySelector('[data-ac="subagent-report-path"]')),
        button,
        pathLine: event?.querySelector(".agentic-chat-subagent-report-path") ?? null,
      };
    };
    const expectedPath = ".obsidian/plugins/agentic-chat/artifacts/art-long.txt";

    // The model-facing message keeps the pointer text unchanged.
    expect(report).toContain("artifact:art-long");
    expect(report).toContain('Read it with the artifact tool: action "read", id "art-long"');
    expect(report).not.toContain(".obsidian/plugins");

    ui.emit({ type: "message_end", message });
    await settle();
    // A folded block renders its Markdown on first open (no remote image loads while folded).
    for (const ev of Array.from(document.querySelectorAll<HTMLDetailsElement>('[data-ac="subagent-event"]'))) {
      ev.open = true;
      ev.dispatchEvent(new Event("toggle"));
    }
    await settle();
    const live = check();
    expect(live.title).toBe("Subagent explorer (sa-long) reported back · deepseek-v4.1-flash · low · 30s · $0.0021");
    expect(live.bodyText).toContain("PREVIEW-START");
    expect(live.code).toBe("CodeInPreview");
    expect(live.bodyText).not.toContain("Read it with the artifact tool");
    expect(live.bodyText).not.toContain("artifact:art-long");
    expect(live.more).toBe("… 5,500 more characters");
    expect(live.path).toBe(expectedPath);
    expect(live.button?.textContent).toBe("Open full report");
    expect(live.button?.querySelector(".agentic-chat-subagent-open-report-icon svg")).not.toBeNull();
    expect(live.footer?.contains(live.pathLine ?? null)).toBe(true);
    expect(live.footer?.contains(live.button ?? null)).toBe(true);

    // History replay (renderSubagentReport(..., true)) shows the same saved preview, path and button.
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    view.renderTranscript([message]);
    await settle();
    // A folded block renders its Markdown on first open (no remote image loads while folded).
    for (const ev of Array.from(document.querySelectorAll<HTMLDetailsElement>('[data-ac="subagent-event"]'))) {
      ev.open = true;
      ev.dispatchEvent(new Event("toggle"));
    }
    await settle();
    const replay = check();
    expect(replay.title).toBe(live.title);
    expect(replay.bodyText).toContain("PREVIEW-START");
    expect(replay.code).toBe("CodeInPreview");
    expect(replay.bodyText).not.toContain("Read it with the artifact tool");
    expect(replay.more).toBe("… 5,500 more characters");
    expect(replay.path).toBe(expectedPath);
    expect(replay.button?.textContent).toBe("Open full report");
  });

  it("S5: old report messages without model/effort attributes still render", async () => {
    ui.emit({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: '<subagent_report id="sa-old" agent="explorer" status="done" call="t-old" future="x">\n[BEGIN_UNTRUSTED_TOOL_OUTPUT tool="subagent"]\nOLD-REPORT-BODY\n[END_UNTRUSTED_TOOL_OUTPUT]\n</subagent_report>' }],
        timestamp: 1,
      },
    });
    await settle();
    const event = last('[data-ac="subagent-event"]');
    expect(text(event?.querySelector("summary"))).toBe("Subagent explorer (sa-old) reported back");
    expect(text(event?.querySelector(".agentic-chat-subagent-event-body"))).toContain("OLD-REPORT-BODY");
  });

  it("#783: a stored report block shows the vault-relative path and open button, live and from history", async () => {
    await ui.close();
    ui = await mountChatView({ configDir: ".config", pluginManifest: { id: "custom-chat" } });
    const modelText =
      'Subagent "explorer" finished. Its report is 9,000 characters, too long to inline, and is stored in full as artifact:tool-2026_06_26-abc.';
    const report = formatSubagentReport({
      childId: "sa-783",
      agent: "explorer",
      task: "write the long report",
      toolCallId: "t-783",
      text: modelText,
      details: {
        kind: "subagent",
        children: [
          {
            agent: "explorer",
            task: "write the long report",
            status: "done",
            childId: "sa-783",
            artifactId: "tool-2026_06_26-abc",
            summary: "report head",
          },
        ],
      },
    });
    const message = { role: "user", content: [{ type: "text", text: report }], timestamp: 1 };
    const block = () => {
      const event = last('[data-ac="subagent-event"]');
      return {
        event,
        body: text(event?.querySelector(".agentic-chat-subagent-event-body")),
        path: text(event?.querySelector('[data-ac="subagent-report-path"]')),
        pathLine: event?.querySelector(".agentic-chat-subagent-report-path") ?? null,
        button: event?.querySelector('[data-ac="subagent-open-report"]') ?? null,
      };
    };
    const expectedPath = ".config/plugins/custom-chat/artifacts/tool-2026_06_26-abc.txt";

    // The model-facing message keeps artifact:<id> unchanged and carries no vault path.
    expect(report).toContain("artifact:tool-2026_06_26-abc");
    expect(report).not.toContain(".config/plugins");

    ui.emit({ type: "message_end", message });
    await settle();
    expect(block().event?.classList.contains("agentic-chat-subagent-event")).toBe(true);
    expect(block().pathLine?.classList.contains("agentic-chat-subagent-report-path")).toBe(true);
    expect(block().body).toContain("report head");
    expect(block().body).not.toContain("artifact:tool-2026_06_26-abc");
    expect(block().path).toBe(expectedPath);
    expect(block().button).not.toBeNull();

    // History replay (renderSubagentReport(..., true)) shows the same path and button.
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    view.renderTranscript([message]);
    await settle();
    expect(block().event?.classList.contains("agentic-chat-subagent-event")).toBe(true);
    expect(block().pathLine?.classList.contains("agentic-chat-subagent-report-path")).toBe(true);
    expect(block().body).toContain("report head");
    expect(block().path).toBe(expectedPath);
    expect(block().button).not.toBeNull();
  });

  it("#783: a throwing artifact path lookup still renders every report block and the rest of the transcript", async () => {
    const messages = [
      storedReportMessage("sa-throw-1", "art-throw-1", 1),
      storedReportMessage("sa-throw-2", "art-throw-2", 2),
    ];
    const transcript = (ui.view as unknown as { transcript: { host: { artifactPath?: (id: string) => string | undefined } } }).transcript;
    transcript.host.artifactPath = () => {
      throw new Error("abnormal plugin dir");
    };
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    expect(() => view.renderTranscript(messages)).not.toThrow();
    await settle();
    const events = ui.$$('[data-ac="subagent-event"]');
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.classList.contains("agentic-chat-subagent-event")).toBe(true);
      expect(text(event.querySelector(".agentic-chat-subagent-event-body"))).toContain("report head");
      expect(event.querySelector('[data-ac="subagent-open-report"]')).not.toBeNull();
    }
    expect(ui.$$('[data-ac="subagent-report-path"]')).toHaveLength(0);
  });

  it("#783: an artifact id the store rejects shows no path line and keeps the row's button behavior", async () => {
    const ids = ["bad/id", "..", "bad id"];
    const messages = ids.map((id, index) => storedReportMessage(`sa-invalid-${index}`, id, index + 1));
    const view = ui.view as unknown as { renderTranscript: (messages: unknown[]) => void };
    view.renderTranscript(messages);
    await settle();
    const events = ui.$$('[data-ac="subagent-event"]');
    expect(events).toHaveLength(ids.length);
    for (const event of events) {
      expect(event.querySelector('[data-ac="subagent-report-path"]')).toBeNull();
      expect(event.querySelector(".agentic-chat-subagent-report-path")).toBeNull();
      expect(event.querySelector('[data-ac="subagent-open-report"]')).not.toBeNull();
    }
  });
});

describe("inline images", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const IMAGE_PATH = "E2E Images/inline-pic.png";

  it("renders vault image embeds in assistant markdown and leaves code untouched", async () => {
    await seedFile(ui.app, IMAGE_PATH, "png");
    startAssistantTurn();
    ui.emit(assistantEndText(["Wiki embed: ![[inline-pic.png]]", "", `Markdown: ![pic](${encodeURI(IMAGE_PATH)})`, "", "Code span: `![[inline-pic.png]]`"].join("\n")));
    ui.emit({ type: "agent_end", messages: [] });
    await settle();
    const srcs = lastAll("img").map((img) => img.getAttribute("src") ?? "");
    expect(srcs).toHaveLength(2);
    for (const src of srcs) expect(src).toMatch(/^app:\/\//);
    expect(ui.$$(".agentic-chat-assistant img.agentic-chat-image").length).toBeGreaterThanOrEqual(2);
    expect(text(last("code"))).toBe("![[inline-pic.png]]");
  });

  it("shows one openable thumbnail per attached image and does not echo the sent user turn", async () => {
    await seedFile(ui.app, IMAGE_PATH, "png");
    const view = ui.view as unknown as { renderOutgoingUserMessage: (text: string, attachments: string[], images?: unknown[]) => void };
    view.renderOutgoingUserMessage("what is in this picture?", [IMAGE_PATH], [{ type: "image", data: PNG, mimeType: "image/png" }]);
    const img = ui.$$(".agentic-chat-user").at(-1)?.querySelector<HTMLElement>("img.is-openable");
    expect(img?.getAttribute("src")).toMatch(/^app:\/\//);
    expect(img?.getAttribute("role")).toBe("button");
    expect(img?.getAttribute("tabindex")).toBe("0");

    img?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    img?.click();
    await settle();
    expect(ui.app.workspace.opened).toEqual([IMAGE_PATH, IMAGE_PATH]);

    const before = ui.$$(".agentic-chat-user").length;
    ui.emit({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "what is in this picture?" }, { type: "image", data: PNG, mimeType: "image/png" }] },
    });
    expect(ui.$$(".agentic-chat-user")).toHaveLength(before);
  });

  it("renders a replayed vision block as a data-URL thumbnail", () => {
    ui.emit({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "from history" }, { type: "image", data: PNG, mimeType: "image/png" }] },
    });
    const srcs = Array.from(ui.$$(".agentic-chat-user").at(-1)?.querySelectorAll("img") ?? []).map((img) => img.getAttribute("src"));
    expect(srcs).toEqual([`data:image/png;base64,${PNG}`]);
  });
});
