import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu, Platform, type App } from "obsidian";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import { SessionListModal } from "../../src/ui/session-list-modal";
import { seedOpenRouterWindow } from "../support/agent-service-harness";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

/**
 * Obsidian 1.16 on a phone ("Native interface"): the sidebar is a page of its own.
 * An in-page menu closes it, and a window opens in the page Obsidian marks as active.
 */

const platform = Platform as unknown as { isMobile?: boolean };
let ui: MountedChatView | undefined;

afterEach(async () => {
  await ui?.close();
  ui = undefined;
  platform.isMobile = false;
  document.body.classList.remove("is-sidebar-web-view");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("phone sidebar, Obsidian 1.16", () => {
  it.each([
    { isMobile: true, calls: 0 },
    { isMobile: false, calls: 1 },
  ])("forces the in-page mode menu only on desktop (phone: $isMobile)", async ({ isMobile, calls }) => {
    platform.isMobile = isMobile;
    seedOpenRouterWindow(DEFAULT_SETTINGS.openrouterModel);
    ui = await mountChatView({ turns: [], settings: { experiments: { "auto-mode": true } } });
    const inPage = vi.spyOn(Menu.prototype, "setUseNativeMenu");
    ui.$('[data-ac="mode-toggle"]')?.click();
    await settle();
    expect(inPage).toHaveBeenCalledTimes(calls);
  });

  it("marks the sidebar page as active when the chat there is touched", async () => {
    ui = await mountChatView();
    const other = { activeElement: null } as unknown as Document;
    const touch = () => ui?.root.dispatchEvent(new Event("pointerdown", { bubbles: true }));

    vi.stubGlobal("activeDocument", other);
    vi.stubGlobal("activeWindow", {});
    touch();
    expect(activeDocument === other).toBe(true);

    document.body.classList.add("is-sidebar-web-view");
    touch();
    expect(activeDocument === document).toBe(true);
    expect(activeWindow === window).toBe(true);
  });

  it.each([
    { isMobile: true, focused: false },
    { isMobile: false, focused: true },
  ])("focuses the history search only where no screen keyboard opens (phone: $isMobile)", ({ isMobile, focused }) => {
    platform.isMobile = isMobile;
    const entry = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z", messageCount: 2, firstMessage: "hi" };
    const sessions = [
      { ...entry, id: "a", path: "sessions/a.jsonl" },
      { ...entry, id: "b", path: "sessions/b.jsonl" },
    ];
    const modal = new SessionListModal({} as App, sessions, null, { load: vi.fn(), delete: vi.fn(), rename: vi.fn() });
    modal.open();
    const search = document.querySelector(".agentic-chat-session-search");
    expect(search).not.toBeNull();
    expect(search?.ownerDocument.activeElement === search).toBe(focused);
    modal.close();
  });
});
