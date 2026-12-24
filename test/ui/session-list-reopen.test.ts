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
