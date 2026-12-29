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

it("blocks re-entering rename on a row while its previous rename write is still in flight", async () => {
  let saved = (): void => {};
  const calls: string[] = [];
  modal = new SessionListModal({} as App, [session("a")], null, {
    load: () => {},
    delete: async () => {},
    rename: async (_s, name) => {
      calls.push(name);
      await new Promise<void>((resolve) => (saved = resolve));
    },
  });
  modal.open();
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  input.value = "First Save";
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();

  // Clicking rename again before the first write settles must not open a stale-draft input.
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  expect(document.querySelector(".agentic-chat-session-rename-input")).toBeNull();
  saved();
  await settle();
  expect(calls).toEqual(["First Save"]);
  expect(document.querySelector(".agentic-chat-session-title")?.textContent).toBe("First Save");
});

it("reconciles rows by path without tearing down surviving rows or active renames and flushes deferred search filters", async () => {
  let savedA = (): void => {};
  const alpha = { ...session("alpha"), name: "Shared Alpha", firstMessage: "note" };
  const beta = { ...session("beta"), name: "Shared Beta", firstMessage: "note" };
  modal = new SessionListModal({} as App, [alpha, beta], null, {
    load: () => {},
    delete: async () => {},
    rename: () => new Promise<void>((resolve) => (savedA = resolve)),
  });
  modal.open();
  const search = document.querySelector<HTMLInputElement>(".agentic-chat-session-search")!;
  search.value = "Shared";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 200));

  const betaRowBefore = document.querySelectorAll<HTMLElement>(".agentic-chat-session-row")[1]!;
  // Start rename on alpha -> "Renamed" (no longer matches "first message"), and open rename on beta.
  document.querySelectorAll<HTMLButtonElement>(".agentic-chat-session-rename")[0]?.click();
  const inputA = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  inputA.value = "Renamed";
  inputA.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  document.querySelectorAll<HTMLButtonElement>(".agentic-chat-session-rename")[1]?.click();
  const inputB = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  inputB.value = "Typing beta";

  // Alpha finishes while beta is still renaming: beta's DOM row & input stay intact.
  savedA();
  await settle();
  expect(inputB.isConnected).toBe(true);
  expect(document.querySelectorAll<HTMLElement>(".agentic-chat-session-row")[1]).toBe(betaRowBefore);

  // Cancelling beta's rename flushes the deferred search filter, removing alpha while keeping beta's DOM node.
  inputB.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  const survivingRows = Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-session-row"));
  expect(survivingRows).toHaveLength(1);
  expect(survivingRows[0]).toBe(betaRowBefore);
});
