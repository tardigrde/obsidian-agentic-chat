import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { SessionInfo } from "../../src/session/session-manager";
import { SessionListModal } from "../../src/ui/session-list-modal";
import { settle } from "./support/mount-chat-view";

const confirmDelete = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../src/ui/confirm-modal", () => ({ confirmWithModal: confirmDelete }));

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

describe("the last click wins while a rename is still saving", () => {
  const setup = () => {
    let saved = (): void => {};
    const loaded: string[] = [];
    const deleted: string[] = [];
    modal = new SessionListModal({} as App, [session("a"), session("b"), session("c")], null, {
      load: (s) => void loaded.push(s.id),
      delete: async (s) => void deleted.push(s.id),
      rename: () => new Promise<void>((resolve) => (saved = resolve)),
    });
    modal.open();
    const click = (selector: string, row: number) => document.querySelectorAll<HTMLElement>(selector)[row]?.click();
    click(".agentic-chat-session-rename", 0);
    const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
    input.value = "New A";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return { click, loaded, deleted, save: async () => (saved(), settle()) };
  };

  it("shows the new title at once, not the old one", async () => {
    const list = setup();
    expect(document.querySelector(".agentic-chat-session-title")?.textContent).toBe("New A");
    await list.save();
    expect(document.querySelector(".agentic-chat-session-title")?.textContent).toBe("New A");
  });

  it("a new rename cancels the waiting Open, so its text is not lost", async () => {
    const list = setup();
    list.click(".agentic-chat-session-main", 1);
    list.click(".agentic-chat-session-rename", 1);
    await list.save();
    expect(list.loaded).toEqual([]);
    expect(document.querySelector(".agentic-chat-session-rename-input")).not.toBeNull();
  });

  it("opens the row that was clicked last", async () => {
    const list = setup();
    list.click(".agentic-chat-session-main", 1);
    list.click(".agentic-chat-session-main", 2);
    await list.save();
    expect(list.loaded).toEqual(["c"]);
  });

  it("a Delete is not lost to an Open before or after it", async () => {
    for (const order of [["main", "delete"], ["delete", "main"]]) {
      const list = setup();
      for (const target of order) list.click(`.agentic-chat-session-${target}`, 1);
      await list.save();
      expect(list.loaded, order.join(" then ")).toEqual([]);
      expect(list.deleted, order.join(" then ")).toEqual(["b"]);
      modal?.close();
    }
  });
});

it("puts the old title back when the rename cannot be saved", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  modal = new SessionListModal({} as App, [session("a")], null, {
    load: () => {},
    delete: async () => {},
    rename: async () => {
      throw new Error("disk full");
    },
  });
  modal.open();
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  const input = document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input")!;
  input.value = "Never saved";
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
  expect(document.querySelector(".agentic-chat-session-title")?.textContent).toBe("first message of a");
});
