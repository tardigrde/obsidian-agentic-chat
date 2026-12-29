import { afterEach, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { SessionInfo } from "../../src/session/session-manager";
import { SessionListModal } from "../../src/ui/session-list-modal";
import { settle } from "./support/mount-chat-view";

vi.mock("../../src/ui/confirm-modal", () => ({ confirmWithModal: async () => true }));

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
const titles = (): (string | null)[] => Array.from(document.querySelectorAll(".agentic-chat-session-title"), (el) => el.textContent);

it("does not bring a deleted conversation back when the same window opens again", async () => {
  const given = [session("a"), session("b")];
  modal = new SessionListModal({} as App, given, null, { load: () => {}, delete: async () => {}, rename: async () => {} });
  modal.open();
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-delete")?.click();
  await settle();
  expect(titles()).toEqual(["first message of b"]);

  modal.close();
  modal.open();

  expect(titles()).toEqual(["first message of b"]);
  expect(given).toHaveLength(2);
});

it("pushes live updates to the reopened window when an in-flight delete fails or rename finishes", async () => {
  let failDelete = (_err: Error): void => {};
  let finishRename = (): void => {};
  modal = new SessionListModal({} as App, [session("a"), session("b")], null, {
    load: () => {},
    delete: () => new Promise<void>((_res, rej) => (failDelete = rej)),
    rename: () => new Promise<void>((res) => (finishRename = res)),
  });
  modal.open();
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-delete")?.click();
  await settle();
  expect(titles()).toEqual(["first message of b"]);

  // Close and reopen while delete is still in flight; when it rejects, the reopened mount restores the row.
  modal.close();
  modal.open();
  expect(titles()).toEqual(["first message of b"]);
  failDelete(new Error("disk error"));
  await settle();
  expect(titles()).toEqual(["first message of a", "first message of b"]);

  // Start a rename, close & reopen while saving, then resolve: reopened mount shows the renamed title.
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  input.value = "Renamed A";
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  modal.close();
  modal.open();
  finishRename();
  await settle();
  expect(titles()).toEqual(["Renamed A", "first message of b"]);
});

it("cancels rename on clicking the same row's Delete and serializes click-away Open behind rename", async () => {
  let finishRename = (): void => {};
  const loaded: SessionInfo[] = [];
  const renamed: string[] = [];
  modal = new SessionListModal({} as App, [session("a"), session("b")], null, {
    load: (s) => void loaded.push(s),
    delete: async () => {},
    rename: async (_s, name) => {
      renamed.push(name);
      await new Promise<void>((res) => (finishRename = res));
    },
  });
  modal.open();

  // Clicking the same row's Delete while renaming cancels rename without calling rename().
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  const input1 = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  input1.value = "Should Cancel";
  const delBtn = document.querySelector<HTMLButtonElement>(".agentic-chat-session-delete")!;
  delBtn.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  await settle();
  expect(renamed).toEqual([]);

  // Clicking another row's body while renaming commits the rename first, then opens the row.
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  const input2 = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  input2.value = "Committed First";
  const secondMain = document.querySelectorAll<HTMLElement>(".agentic-chat-session-main")[1]!;
  secondMain.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  secondMain.click();
  await settle();
  expect(renamed).toEqual(["Committed First"]);
  expect(loaded).toHaveLength(0);
  finishRename();
  await settle();
  expect(loaded.map((s) => s.id)).toEqual(["b"]);
});

it("cancels stale pending Open on close/reopen and ignores duplicate clicks while a rename settles", async () => {
  let finishRename = (): void => {};
  const loaded: SessionInfo[] = [];
  modal = new SessionListModal({} as App, [session("a"), session("b")], null, {
    load: (s) => void loaded.push(s),
    delete: async () => {},
    rename: async () => {
      await new Promise<void>((res) => (finishRename = res));
    },
  });
  modal.open();
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  input.value = "Updated";
  const mains = document.querySelectorAll<HTMLElement>(".agentic-chat-session-main");
  mains[1]!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  mains[1]!.click();
  mains[0]!.click();

  // Closing and reopening before rename settles must cancel the queued Open and not close the reopened modal.
  modal.close();
  modal.open();
  finishRename();
  await settle();
  expect(loaded).toHaveLength(0);
  expect(document.querySelector(".agentic-chat-session-list")).not.toBeNull();
});
