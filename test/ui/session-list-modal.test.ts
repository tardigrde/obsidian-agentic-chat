import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { SessionInfo } from "../../src/session/session-manager";
import { SessionListModal, type SessionListCallbacks } from "../../src/ui/session-list-modal";
import { shownNotices } from "./support/obsidian-dom";
import { settle } from "./support/mount-chat-view";

/** The conversation history modal: titles, search, load, rename, delete. */

function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    path: `sessions/${id}.jsonl`,
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-11-01T10:00:00.000Z",
    messageCount: 2,
    firstMessage: `first message of ${id}`,
    ...overrides,
  };
}

function callbacks(overrides: Partial<SessionListCallbacks> = {}): SessionListCallbacks & {
  load: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  rename: ReturnType<typeof vi.fn>;
} {
  return {
    load: vi.fn(),
    delete: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    ...overrides,
  } as never;
}

let modal: SessionListModal | null = null;

function open(sessions: SessionInfo[], cb = callbacks(), activePath: string | null = null): ReturnType<typeof callbacks> {
  modal = new SessionListModal({} as App, sessions, activePath, cb);
  modal.open();
  return cb as ReturnType<typeof callbacks>;
}

const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-session-row"));
/** Answer the delete confirm dialog. */
async function answerDelete(label: "Delete" | "Cancel"): Promise<void> {
  await settle();
  Array.from(document.querySelectorAll<HTMLButtonElement>(".modal button"))
    .find((button) => button.textContent === label)
    ?.click();
  await settle();
}
const titles = () => rows().map((row) => row.querySelector(".agentic-chat-session-title")?.textContent ?? "");

afterEach(() => {
  modal?.close();
  modal = null;
  vi.useRealTimers();
});

describe("SessionListModal", () => {
  it("shows an unreadable session file as a row that can only be deleted", async () => {
    const cb = open([session("broken", { messageCount: 0, firstMessage: "", unreadable: true })]);

    expect(titles()).toEqual(["Unreadable conversation (broken.jsonl)"]);
    expect(rows()[0].classList.contains("is-unreadable")).toBe(true);
    expect(rows()[0].querySelector(".agentic-chat-session-rename")).toBeNull();
    rows()[0].querySelector<HTMLElement>(".agentic-chat-session-main")?.click();
    expect(cb.load).not.toHaveBeenCalled();
    rows()[0].querySelector<HTMLElement>(".agentic-chat-session-delete")?.click();
    await answerDelete("Delete");
    expect(cb.delete).toHaveBeenCalledTimes(1);
  });

  it("shows a session file from a newer format as a row that can only be deleted", async () => {
    const cb = open([session("future", { messageCount: 0, firstMessage: "", newerVersion: 2 })]);

    expect(rows()[0].classList.contains("is-unreadable")).toBe(true);
    expect(rows()[0].querySelector(".agentic-chat-session-rename")).toBeNull();
    rows()[0].querySelector<HTMLElement>(".agentic-chat-session-main")?.click();
    expect(cb.load).not.toHaveBeenCalled();
    rows()[0].querySelector<HTMLElement>(".agentic-chat-session-delete")?.click();
    await answerDelete("Delete");
    expect(cb.delete).toHaveBeenCalledTimes(1);
  });

  it("lists sessions by display name or first prompt, with a count line and the active row marked", () => {
    open([session("a", { name: "Weekly plan", messageCount: 1 }), session("b")], callbacks(), "sessions/b.jsonl");
    expect(document.querySelector(".modal-title")?.textContent).toBe("Conversations");
    expect(titles()).toEqual(["Weekly plan", "first message of b"]);
    expect(rows()[0].querySelector(".agentic-chat-session-meta")?.textContent).toMatch(/^1 message · /);
    expect(rows()[1].querySelector(".agentic-chat-session-meta")?.textContent).toMatch(/^2 messages · /);
    expect(rows().map((row) => row.classList.contains("is-active"))).toEqual([false, true]);
  });

  it("shows the empty message and no search box when there is nothing to search", () => {
    open([]);
    expect(document.querySelector(".agentic-chat-session-search")).toBeNull();
    expect(document.querySelector(".agentic-chat-session-empty")?.textContent).toBe("No saved conversations yet.");
  });

  it("filters on a debounced search and says when nothing matches", () => {
    vi.useFakeTimers();
    open([session("a", { name: "Garden notes" }), session("b", { name: "Tax return" })]);
    const search = document.querySelector<HTMLInputElement>(".agentic-chat-session-search");
    expect(search).not.toBeNull();
    search!.value = "tax";
    search!.dispatchEvent(new Event("input"));
    expect(titles()).toHaveLength(2);
    vi.advanceTimersByTime(150);
    expect(titles()).toEqual(["Tax return"]);

    search!.value = "nothing like this";
    search!.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(150);
    expect(document.querySelector(".agentic-chat-session-empty")?.textContent).toBe("No conversations match your search.");
  });

  it("loads a session on row click and closes", () => {
    const cb = open([session("a"), session("b")]);
    rows()[1].querySelector<HTMLElement>(".agentic-chat-session-main")?.click();
    expect(cb.load).toHaveBeenCalledWith(expect.objectContaining({ path: "sessions/b.jsonl" }));
    expect(document.querySelector(".modal-container")).toBeNull();
  });

  it("deletes optimistically and puts the row back with a notice when the delete fails", async () => {
    const cb = open([session("a"), session("b"), session("c")], callbacks({ delete: vi.fn(async () => { throw new Error("disk"); }) }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    rows()[1].querySelector<HTMLButtonElement>(".agentic-chat-session-delete")?.click();
    await answerDelete("Delete");
    expect(cb.delete).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["first message of a", "first message of b", "first message of c"]);
    expect(shownNotices).toContain("Failed to delete conversation.");
  });

  it("keeps the conversation when the delete confirm is cancelled", async () => {
    const cb = open([session("a"), session("b")]);
    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-delete")?.click();
    await settle();
    expect(cb.delete).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('"first message of a" moves to the vault trash. If the trash fails, it is deleted for good.');
    await answerDelete("Cancel");
    expect(cb.delete).not.toHaveBeenCalled();
    expect(titles()).toHaveLength(2);
  });

  it("opens one delete confirm for a double tap on the trash button", async () => {
    const cb = open([session("a"), session("b")]);
    const trash = rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-delete");
    trash?.click();
    trash?.click();
    await settle();
    const confirms = () => Array.from(document.querySelectorAll(".modal-title")).filter((el) => el.textContent === "Delete conversation?");
    expect(confirms()).toHaveLength(1);
    await answerDelete("Delete");
    expect(cb.delete).toHaveBeenCalledTimes(1);
    expect(confirms()).toHaveLength(0);
  });

  it("removes the row for good when the delete succeeds", async () => {
    const cb = open([session("a"), session("b")]);
    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-delete")?.click();
    await answerDelete("Delete");
    expect(cb.delete).toHaveBeenCalledWith(expect.objectContaining({ path: "sessions/a.jsonl" }));
    expect(titles()).toEqual(["first message of b"]);
    expect(cb.load).not.toHaveBeenCalled();
  });

  it("ignores IME composing Enter and Escape during a rename (A03-M18)", async () => {
    const cb = open([session("a", { name: "Old name" })]);
    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
    const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
    input.value = "New name";
    const composing = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, "isComposing", { value: true });
      return event;
    };
    input.dispatchEvent(composing("Enter"));
    input.dispatchEvent(composing("Escape"));
    await settle();
    expect(cb.rename).not.toHaveBeenCalled();
    expect(document.querySelector(".agentic-chat-session-rename-input")).not.toBeNull();
  });

  it("renames inline on Enter, keeps the modal open, and does not load the row", async () => {
    const cb = open([session("a", { name: "Old name" }), session("b")]);
    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
    const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input");
    expect(input?.value).toBe("Old name");
    // Real keys bubble to the row, which loads on Enter or Space (A2): a space
    // typed in the name and the Enter that commits must stay in the input.
    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    input!.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    input!.value = "New name";
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(cb.rename).toHaveBeenCalledWith(expect.objectContaining({ path: "sessions/a.jsonl" }), "New name");
    expect(titles()[0]).toBe("New name");
    expect(cb.load).not.toHaveBeenCalled();
    expect(document.querySelector(".modal-container")).not.toBeNull();
    // A18: the inline input is gone once the rename is committed.
    expect(document.querySelector(".agentic-chat-session-rename-input")).toBeNull();
  });

  // #426 item 9: the rename commits on an explicit act, never on a timer's guess.
  function startRename(): { cb: ReturnType<typeof callbacks>; input: HTMLInputElement } {
    const cb = open([session("a", { name: "Old name" }), session("b")]);
    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
    const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
    input.value = "Blurred name";
    return { cb, input };
  }
  /** What a browser fires when the input loses focus: blur, then focusout. */
  function loseFocus(input: HTMLInputElement, relatedTarget: HTMLElement | null): void {
    input.dispatchEvent(new FocusEvent("blur", { relatedTarget }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget }));
  }

  it("a blur that moves focus nowhere keeps the rename open, even on a slow frame", async () => {
    vi.useFakeTimers();
    const { cb, input } = startRename();
    await vi.advanceTimersByTimeAsync(500);
    loseFocus(input, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(cb.rename).not.toHaveBeenCalled();
    expect(input.isConnected).toBe(true);
  });

  it("focus moving to another element commits once, however soon", async () => {
    const { cb, input } = startRename();
    const search = document.querySelector<HTMLInputElement>(".agentic-chat-session-search")!;
    loseFocus(input, search);
    await settle();
    expect(cb.rename).toHaveBeenCalledTimes(1);
    expect(cb.rename).toHaveBeenCalledWith(expect.objectContaining({ path: "sessions/a.jsonl" }), "Blurred name");
  });

  it("a click elsewhere in the modal commits; a click in the input does not", async () => {
    const { cb, input } = startRename();
    input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(cb.rename).not.toHaveBeenCalled();
    document.querySelector(".agentic-chat-session-rows")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(cb.rename).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".agentic-chat-session-rename-input")).toBeNull();
  });

  it("Escape cancels a rename and a failed rename keeps the old title with a notice", async () => {
    const failing = callbacks({ rename: vi.fn(async () => { throw new Error("disk"); }) });
    open([session("a", { name: "Keep me" }), session("b")], failing);
    vi.spyOn(console, "error").mockImplementation(() => {});

    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
    let input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
    input.value = "ignored";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(failing.rename).not.toHaveBeenCalled();
    expect(titles()[0]).toBe("Keep me");

    rows()[0].querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
    input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
    input.value = "Will fail";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle();
    expect(titles()[0]).toBe("Keep me");
    expect(shownNotices).toContain("Failed to rename conversation.");
  });
});

describe("SessionListModal keyboard (chaos A2)", () => {
  const mains = () => rows().map((row) => row.querySelector<HTMLElement>(".agentic-chat-session-main") as HTMLElement);
  const key = (el: HTMLElement, name: string) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));

  it("rows are focusable buttons; Enter and Space load; arrows move between rows", () => {
    const cb = open([session("a"), session("b"), session("c")]);
    const [first, second] = mains();
    expect(first?.getAttribute("role")).toBe("button");
    expect(first?.tabIndex).toBe(0);

    first?.focus();
    key(first as HTMLElement, "ArrowDown");
    expect(document.activeElement).toBe(second);
    key(second as HTMLElement, "ArrowUp");
    expect(document.activeElement).toBe(first);

    key(second as HTMLElement, "Enter");
    expect(cb.load).toHaveBeenCalledTimes(1);
    expect(cb.load.mock.calls[0]?.[0]).toMatchObject({ id: "b" });
  });

  it("Space loads too", () => {
    const cb = open([session("a")]);
    key(mains()[0] as HTMLElement, " ");
    expect(cb.load).toHaveBeenCalledTimes(1);
  });
});
