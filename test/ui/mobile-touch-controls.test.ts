import { afterEach, describe, expect, it } from "vitest";
import { Platform } from "obsidian";
import { replayTextTurn, replayToolCallTurn } from "../../src/agent/replay-stream";
import { mountChatView, seedFile, settle, type MountedChatView } from "./support/mount-chat-view";

/** Touch and phone findings from batch 4 P6. */

let ui: MountedChatView | undefined;
const platform = Platform as unknown as { isMobile?: boolean };

afterEach(async () => {
  platform.isMobile = false;
  await ui?.close();
  ui = undefined;
  document.body.replaceChildren();
});

describe("phone Return and edit Cancel (A01-M7, A01-M18)", () => {
  it("keeps Enter as a newline on a phone; only Send sends", async () => {
    platform.isMobile = true;
    ui = await mountChatView({ turns: [replayTextTurn("phone answer")] });
    const input = ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!;
    input.value = "line one";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    await settle();

    expect(enter.defaultPrevented).toBe(false);
    expect(ui.calls()).toBe(0);
    expect(ui.$('[data-ac="user-message"]')).toBeNull();

    ui.$<HTMLButtonElement>('[data-ac="send"]')?.click();
    await ui.idle();
    expect(ui.calls()).toBe(1);
    expect(ui.$('[data-ac="assistant-text"]')?.textContent).toContain("phone answer");
  });

  it("still sends on Enter on desktop", async () => {
    platform.isMobile = false;
    ui = await mountChatView({ turns: [replayTextTurn("desktop answer")] });
    const input = ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!;
    input.value = "desktop prompt";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    await ui.idle();
    expect(enter.defaultPrevented).toBe(true);
    expect(ui.calls()).toBe(1);
  });

  it("RW-7: on a phone the edit hint does not name Enter or Esc", async () => {
    platform.isMobile = true;
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    const bubble = document.createElement("div");
    (ui.view as unknown as { beginEdit: (index: number, text: string, el: HTMLElement) => void }).beginEdit(0, "old prompt", bubble);
    await settle();
    expect(ui.$('[data-ac="status"]')?.textContent).toBe("Rewind to here: sending replaces this message. Files stay changed. /commands are sent as text.");
  });

  it("shows a Cancel button while editing; tapping it restores the draft", async () => {
    ui = await mountChatView({ turns: [replayTextTurn("answer")] });
    await seedFile(ui.app, "Notes/Edit.md", "draft before edit");
    const input = ui.$<HTMLTextAreaElement>('[data-ac="composer-input"]')!;
    input.value = "draft before edit";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const bubble = document.createElement("div");
    (ui.view as unknown as { beginEdit: (index: number, text: string, el: HTMLElement) => void }).beginEdit(0, "old prompt", bubble);
    await settle();

    const cancel = ui.$<HTMLButtonElement>('[data-ac="edit-cancel"]');
    expect(cancel?.style.display).not.toBe("none");
    cancel?.click();
    await settle();

    expect((ui.view as unknown as { composer: { isEditing: boolean } }).composer.isEditing).toBe(false);
    expect(input.value).toBe("draft before edit");
    expect(ui.$('[data-ac="status"]')?.textContent).toBe("");
    expect(cancel?.style.display).toBe("none");
  });
});

describe("phone approval settle focus (A02-M24)", () => {
  it("does not focus the composer and open the keyboard after Allow on a phone", async () => {
    platform.isMobile = true;
    ui = await mountChatView({
      turns: [replayToolCallTurn("call-1", "write", { path: "Notes/new.md", content: "hello" }), replayTextTurn("written")],
    });
    // Phone Return does not send: use the Send button.
    await ui.queue("create a note");
    await settle();
    const allow = ui.$<HTMLButtonElement>('[data-ac="approval-allow"]');
    expect(allow).not.toBeNull();
    // A real click focuses the button inside the card; the card then settles.
    allow?.focus();
    allow?.click();
    await settle();
    expect(ui.root.ownerDocument.activeElement).not.toBe(ui.$('[data-ac="composer-input"]'));
    await ui.idle();
  });
});

describe("full path on touch (A02-M22, A08-M34)", () => {
  it("shows the full path on a tap or long-press of an activity step path", async () => {
    ui = await mountChatView();
    const path = "Work/Very/Long/Path/Plan.md";
    await seedFile(ui.app, path, "body");
    ui.emit({ type: "agent_start" });
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    ui.emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path } });
    ui.emit({ type: "tool_execution_end", toolCallId: "read-1", result: { output: "body" }, isError: false });
    ui.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
    ui.emit({ type: "agent_end" });
    await settle();

    const arg = ui.$<HTMLElement>(".agentic-chat-step-arg")!;
    const full = arg.getAttribute("title") ?? "";
    expect(full).toBe("Work/Very/Long/Path/Plan");
    const reveal = () => ui!.$<HTMLElement>('[data-ac="path-reveal"]');
    expect(reveal()).toBeNull();
    const longPress = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    Object.defineProperty(longPress, "pointerType", { value: "touch" });
    arg.dispatchEvent(longPress);
    expect(reveal()?.style.display).not.toBe("none");
    expect(reveal()?.textContent).toBe(full);

    (reveal() as HTMLElement).style.display = "none";
    arg.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    arg.click();
    expect(reveal()?.style.display).not.toBe("none");
    expect(reveal()?.textContent).toBe(full);
  });

  it("distinguishes two same-name source chips on a touch long-press", async () => {
    ui = await mountChatView();
    await seedFile(ui.app, "Work/Plan.md", "one");
    await seedFile(ui.app, "Personal/Plan.md", "two");
    ui.emit({ type: "agent_start" });
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    for (const [id, path] of [["r1", "Work/Plan.md"], ["r2", "Personal/Plan.md"]]) {
      ui.emit({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: { path } });
      ui.emit({ type: "tool_execution_end", toolCallId: id, result: { output: "body" }, isError: false });
    }
    ui.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "read both" }] } });
    ui.emit({ type: "agent_end" });
    await settle();

    const chips = ui.$$<HTMLButtonElement>(".agentic-chat-source-chip");
    expect(chips.map((chip) => chip.querySelector(".agentic-chat-source-chip-name")?.textContent)).toEqual(["Plan", "Plan"]);
    const longPress = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    Object.defineProperty(longPress, "pointerType", { value: "touch" });
    chips[1]?.dispatchEvent(longPress);
    const reveal = ui.$<HTMLElement>('[data-ac="path-reveal"]');
    expect(reveal?.style.display).not.toBe("none");
    expect(reveal?.textContent).toBe("Personal/Plan.md");

    chips[1]?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    chips[1]?.click();
    await settle();
    expect(ui.app.workspace.opened.at(-1)).toBe("Personal/Plan.md");
  });
});

describe("IME rename guard (A03-M18)", () => {
  it("does not commit or cancel a tab rename on a composing Enter or Escape", async () => {
    ui = await mountChatView();
    ui.$('[data-ac="tab"]')?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    const input = ui.$<HTMLInputElement>('[data-ac="tab-input"]')!;
    input.value = "Plan";
    const composing = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, "isComposing", { value: true });
      return event;
    };
    input.dispatchEvent(composing("Enter"));
    input.dispatchEvent(composing("Escape"));
    await settle();
    expect(ui.$('[data-ac="tab-input"]')).not.toBeNull();
    // A real Escape then cancels the rename and the number comes back.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(ui.$$('[data-ac="tab-label"]').map((el) => el.textContent)).toEqual(["1"]);
  });
});
