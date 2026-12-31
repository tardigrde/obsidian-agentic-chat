import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { SessionInfo } from "../../src/session/session-manager";
import { SessionListModal } from "../../src/ui/session-list-modal";
import type { Scope } from "./support/obsidian-dom";
import { settle } from "./support/mount-chat-view";

/**
 * Obsidian's keymap: one listener in front of the page gives a key to the top
 * scope only, and a handled key never reaches the focused element. The modal's
 * own scope closes it on Escape.
 */
const scopes: Scope[] = [];
const keymap = {
  pushScope: (scope: Scope) => void scopes.push(scope),
  popScope: (scope: Scope) => void (scopes.includes(scope) && scopes.splice(scopes.indexOf(scope), 1)),
};
const onKey = (event: KeyboardEvent): void => {
  if (!scopes.at(-1)?.handle(event)) return;
  event.preventDefault();
  event.stopPropagation();
};

let modal: SessionListModal;
const rename = vi.fn(async () => {});

beforeEach(() => {
  const session: SessionInfo = {
    id: "a",
    path: "sessions/a.jsonl",
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-11-01T10:00:00.000Z",
    messageCount: 2,
    firstMessage: "Old name",
  };
  modal = new SessionListModal({ keymap } as unknown as App, [session], null, { load: () => {}, delete: async () => {}, rename });
  modal.scope.register([], "Escape", () => {
    modal.close();
    return false;
  });
  keymap.pushScope(modal.scope as unknown as Scope);
  window.addEventListener("keydown", onKey, true);
  modal.open();
  document.querySelector<HTMLButtonElement>(".agentic-chat-session-rename")?.click();
  field()!.value = "Typed name";
});

afterEach(() => {
  modal.close();
  window.removeEventListener("keydown", onKey, true);
  scopes.splice(0);
  rename.mockClear();
});

const field = () => document.querySelector<HTMLInputElement>(".agentic-chat-session-rename-input");
const windowOpen = () => document.querySelector(".agentic-chat-session-list") !== null;
const pressEscape = (init: KeyboardEventInit = {}) =>
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }));

it("Escape in the rename field cancels the rename and keeps the window open; the next Escape closes it", async () => {
  pressEscape();
  await settle();
  expect(windowOpen()).toBe(true);
  expect(field()).toBeNull();
  expect(document.querySelector(".agentic-chat-session-title")?.textContent).toBe("Old name");
  expect(rename).not.toHaveBeenCalled();

  pressEscape();
  expect(windowOpen()).toBe(false);
});

it("Escape that cancels an IME candidate keeps the rename field and the window", () => {
  pressEscape({ isComposing: true });
  expect(windowOpen()).toBe(true);
  expect(field()?.value).toBe("Typed name");

  // IME boundary events with keyCode 229 must not commit Enter or cancel Escape.
  const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(imeEsc, "keyCode", { value: 229 });
  (document.activeElement ?? document.body).dispatchEvent(imeEsc);
  expect(windowOpen()).toBe(true);
  expect(field()?.value).toBe("Typed name");

  const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  Object.defineProperty(imeEnter, "keyCode", { value: 229 });
  field()!.dispatchEvent(imeEnter);
  expect(field()?.value).toBe("Typed name");
  expect(rename).not.toHaveBeenCalled();
});

it("pops the rename keymap scope only once when committing a rename and closing the modal", async () => {
  const popSpy = vi.spyOn(keymap, "popScope");
  field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  modal.close();
  expect(rename).toHaveBeenCalledTimes(1);
  expect(popSpy).toHaveBeenCalledTimes(1);
  popSpy.mockRestore();
});

it("closing the window during a rename gives Escape back to Obsidian", () => {
  modal.close();
  expect(scopes).toEqual([modal.scope]);
});
