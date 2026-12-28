import { Platform } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatViewHarness } from "../../helpers/chat-view-harness";

/** OPEN-8: Ctrl+W in the composer deletes a word on every system, macOS included. */
describe("composer Ctrl+W", () => {
  afterEach(() => {
    Platform.isMacOS = false;
  });

  it.each([false, true])("is bound while the composer has focus (macOS: %s)", (mac) => {
    Platform.isMacOS = mac;
    const handlers = new Map<EventTarget, Map<string, () => void>>();
    const pushScope = vi.fn();
    const input = { ownerDocument: { defaultView: null } } as unknown as HTMLTextAreaElement;
    const view = chatViewHarness({
      app: { scope: {}, keymap: { pushScope, popScope: vi.fn() } },
      registerDomEvent: (el: EventTarget, type: string, handler: () => void) => {
        handlers.set(el, (handlers.get(el) ?? new Map<string, () => void>()).set(type, handler));
      },
      register: vi.fn(),
    }) as unknown as { wireComposerKeyScope(input: HTMLTextAreaElement): void };

    view.wireComposerKeyScope(input);
    handlers.get(input)?.get("focus")?.();

    expect(pushScope).toHaveBeenCalledTimes(1);
    expect(pushScope.mock.calls[0][0].keys).toEqual([{ modifiers: ["Ctrl"], key: "w" }]);
  });
});
