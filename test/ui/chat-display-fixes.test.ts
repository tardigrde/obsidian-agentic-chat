import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, Component } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { composeContext } from "../../src/agent/prompt-context";
import { replayErrorTurn, replayMixedTurn, replayTextTurn, replayToolCallTurn } from "../../src/agent/replay-stream";
import { SubagentRegistry } from "../../src/tools/subagent-tool";
import { stepRowParts } from "../../src/ui/activity-summary";
import { formatCallBody } from "../../src/ui/format";
import { TranscriptView, type TranscriptViewHost } from "../../src/ui/transcript-view";
import { formatTextSlice, sliceTextByLines } from "../../src/vault/truncate";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/** Chat display findings after 1.3.0. */

let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  vi.unstubAllGlobals();
  document.body.empty();
});

const user = (text: string, timestamp = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp }) as unknown as AgentMessage;
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 2 }) as unknown as AgentMessage;

function view(streaming = false): { el: HTMLElement; transcript: TranscriptView } {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const el = document.body.createDiv();
  const host: TranscriptViewHost = {
    app: { workspace: {}, vault: { getAbstractFileByPath: () => null } } as unknown as App,
    component: {} as Component,
    renderEmptyState: vi.fn(),
    beginEdit: vi.fn(),
    retryLast: vi.fn(),
    abortSubagentChild: vi.fn(),
    isStreaming: () => streaming,
  };
  return { el, transcript: new TranscriptView(el, host) };
}

describe("a live error's Retry", () => {
  it("CH-140-1: Retry on an old live error does not resend the last prompt", async () => {
    ui = await mountChatView({
      turns: [replayErrorTurn("first failed"), replayTextTurn("second answer"), replayTextTurn("must not run")],
    });
    await ui.send("first prompt");
    await ui.idle();
    expect(ui.$$(".agentic-chat-error-retry")).toHaveLength(1);

    await ui.send("second prompt");
    await ui.idle();
    expect(ui.calls()).toBe(2);

    ui.$<HTMLButtonElement>(".agentic-chat-error-retry")?.click();
    await settle(30);
    expect(ui.calls()).toBe(2);
  });
});

describe("Ask again on a text-after-tool bubble", () => {
  it("keeps an older split answer inert instead of re-sending the latest prompt", async () => {
    ui = await mountChatView({
      turns: [
        replayMixedTurn([
          { text: "Reading:" },
          { id: "r1", name: "read", args: { path: "Notes/a.md" } },
          { text: "Split after call" },
        ]),
        replayTextTurn("Later answer"),
        replayTextTurn("Second answer"),
        replayTextTurn("must not be asked for"),
      ],
    });
    await ui.send("first prompt");
    await ui.idle();
    await ui.send("second prompt");
    await ui.idle();
    await settle(30);
    expect(ui.calls()).toBe(3);
    const bubble = [...ui.root.querySelectorAll(".agentic-chat-assistant")].find((el) =>
      (el.textContent ?? "").includes("Split after call"),
    );
    const button = bubble?.querySelector<HTMLButtonElement>('[aria-label="Ask again"]');
    expect(button).not.toBeNull();
    button?.click();
    await settle(30);
    expect(ui.calls()).toBe(3);
  });
});

describe("Ask again on a successful live turn", () => {
  it("re-runs the last prompt instead of silently doing nothing", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("first answer"), replayTextTurn("second answer")] });
    await ui.send("hello");
    await ui.idle();
    expect(ui.calls()).toBe(1);

    ui.$<HTMLButtonElement>('[aria-label="Ask again"]')?.click();
    await settle(30);
    expect(ui.calls()).toBe(2);
  });
});

describe("opening the conversation that is already on screen", () => {
  it("keeps the running turn and its waiting approval", async () => {
    ui = await mountChatView({ turns: [replayToolCallTurn("c1", "write", { path: "Notes/a.md", content: "x" }), replayTextTurn("ok")], approve: undefined });
    await ui.send("create a note");
    await settle();
    const card = () => ui!.$('[data-ac="approval"]');
    expect(card()).not.toBeNull();
    const internals = ui.view as unknown as {
      service: { getSessionInfo(): { path: string } };
      actions: { loadSession(path: string): Promise<void> };
    };

    await internals.actions.loadSession(internals.service.getSessionInfo().path);
    await settle();

    expect(card()).not.toBeNull();
    expect(ui.root.textContent).not.toContain("not run");
  });
});

describe("a sent message that carries attachments, drawn again", () => {
  it("keeps its Attached label, and the attached notes are sources of the answer", () => {
    const context = composeContext(
      ['Contents of note "Notes/a.md":\n\nalpha', 'Folder listing for "Projects":\n\n- b.md'],
      'Active note "Notes/open.md" is open.',
    );
    const { el, transcript } = view();

    transcript.renderTranscript([user(`${context}\n\nsummarize`), assistant("done")]);

    expect(el.querySelector(".agentic-chat-user-attachments")?.textContent).toBe("Attached: Notes/a.md, Projects/");
    expect([...el.querySelectorAll(".agentic-chat-source-chip")].map((chip) => chip.getAttribute("title"))).toEqual(["Notes/a.md"]);
  });
});

describe("a redrawn message with an attached note whose name looks like a folder mark", () => {
  it("still counts the note as a source", () => {
    const context = composeContext(['Contents of note "folder:Weird.md":\n\nalpha'], "");
    const { el, transcript } = view();

    transcript.renderTranscript([user(`${context}\n\nsummarize`), assistant("done")]);

    expect([...el.querySelectorAll(".agentic-chat-source-chip")].map((chip) => chip.getAttribute("title"))).toEqual(["folder:Weird.md"]);
  });
});

describe("a redraw while the model is thinking", () => {
  it("keeps counting from the prompt, not from zero", () => {
    const { el, transcript } = view(true);

    transcript.renderTranscript([user("tell me a story", Date.now() - 20_000)]);

    expect(el.querySelector(".agentic-chat-activity-time")?.textContent).toBe("20s");
    transcript.dispose();
  });
});

describe("small display and text faults", () => {
  it("never shows the password of a fetched URL", () => {
    const args = JSON.stringify({ url: "https://ann:hunter2@example.com/page" });
    expect(stepRowParts("fetch_url", args).arg).toBe("https://[redacted]@example.com/page");
    expect(formatCallBody("fetch_url", args)).not.toContain("hunter2");
  });

  it("says an empty note is empty, not lines 1-0", () => {
    expect(formatTextSlice("Notes/empty.md", sliceTextByLines("", {}))).toBe("Notes/empty.md is empty");
  });

  it("does not reuse a subagent id the chat already names", () => {
    expect(new SubagentRegistry().nextChildId('Started subagent "explorer" as sa-2.')).toBe("sa-3");
  });
});
