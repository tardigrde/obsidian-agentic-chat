import { afterEach, expect, it } from "vitest";
import type { App } from "obsidian";
import type { SessionInfo } from "../../src/session/session-manager";
import { SessionListModal } from "../../src/ui/session-list-modal";
import { settle } from "./support/mount-chat-view";

let modal: SessionListModal | null = null;
afterEach(() => modal?.close());

const session = (id: string): SessionInfo => ({
  id,
  path: `sessions/${id}.jsonl`,
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:00.000Z",
  messageCount: 2,
  firstMessage: `first message of ${id}`,
});

it("a rename that finishes saving does not close the rename field of another row", async () => {
  let saved = (): void => {};
  modal = new SessionListModal({} as App, [session("a"), session("b")], null, {
    load: () => {},
    delete: async () => {},
    rename: () => new Promise<void>((resolve) => (saved = resolve)),
  });
  modal.open();
  const startRename = (row: number, text: string): HTMLInputElement => {
    document.querySelectorAll<HTMLButtonElement>(".agentic-chat-session-rename")[row]?.click();
    const input = document.querySelectorAll<HTMLElement>(".agentic-chat-session-row")[row]?.querySelector("input") as HTMLInputElement;
    input.value = text;
    return input;
  };

  startRename(0, "New A").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  const second = startRename(1, "Typing B");
  saved();
  await settle();

  expect(document.querySelector(".agentic-chat-session-title")?.textContent).toBe("New A");
  expect(second.isConnected).toBe(true);
  expect(second.value).toBe("Typing B");
});
