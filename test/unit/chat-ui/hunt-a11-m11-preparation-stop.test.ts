import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { AgentService } from "../../../src/agent/agent-service";
import { ChatChrome, type ChatChromeElements } from "../../../src/ui/chat-chrome";
import { freshChatTabState } from "../../../src/ui/chat-tab-state";
import { Notifier } from "../../../src/ui/notifications";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

type FakeEl = Record<string, unknown> & {
  textContent: string;
  style: { setProperty: ReturnType<typeof vi.fn> };
  show: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  empty: ReturnType<typeof vi.fn>;
  toggleClass: ReturnType<typeof vi.fn>;
  setAttr: ReturnType<typeof vi.fn>;
  setText: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  getAttribute: (name: string) => string | null;
  removeClasses: ReturnType<typeof vi.fn>;
  addClass: ReturnType<typeof vi.fn>;
  createSpan: ReturnType<typeof vi.fn>;
};

function fakeEl(): FakeEl {
  const attrs = new Map<string, string>();
  const el: FakeEl = {
    textContent: "",
    disabled: false,
    style: { setProperty: vi.fn() },
    show: vi.fn(),
    hide: vi.fn(),
    empty: vi.fn(),
    toggleClass: vi.fn(),
    setAttr: vi.fn((name: string, value: unknown) => attrs.set(name, String(value))),
    setAttribute: vi.fn((name: string, value: unknown) => attrs.set(name, String(value))),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setText: vi.fn((text: string) => {
      el.textContent = text;
    }),
    removeClasses: vi.fn(),
    addClass: vi.fn(),
    createSpan: vi.fn(() => fakeEl()),
  };
  el.parentElement = {
    toggleClass: vi.fn(),
    querySelector: () => fakeEl(),
  };
  return el;
}

function chromeHarness(overrides: { isStreaming?: boolean; isTurnInFlight?: boolean } = {}) {
  const sendButton = fakeEl();
  const stopButton = fakeEl();
  const statusEl = fakeEl();
  const composerInput = { value: "" };
  const elements: ChatChromeElements = {
    effortKnobEl: () => undefined,
    modelPillEl: () => fakeEl() as unknown as HTMLElement,
    contextEl: () => fakeEl() as unknown as HTMLElement,
    contextRingEl: () => fakeEl() as unknown as SVGCircleElement,
    contextPercentEl: () => fakeEl() as unknown as HTMLElement,
    sessionCostEl: () => fakeEl() as unknown as HTMLElement,
    sendButton: () => sendButton as unknown as HTMLButtonElement,
    composerInput: () => composerInput as unknown as HTMLTextAreaElement,
    stopButton: () => stopButton as unknown as HTMLButtonElement,
    statusEl: () => statusEl as unknown as HTMLElement,
  };
  const service = {
    isStreaming: () => overrides.isStreaming ?? false,
    isTurnInFlight: () => overrides.isTurnInFlight ?? false,
    getError: () => undefined,
    getContextReadout: () => undefined,
    getSessionUsage: () => ({ cost: { total: 0 }, totalTokens: 0 }),
    isSessionPriceUnknown: () => false,
    getCompactionCount: () => 0,
    getContextFraction: () => undefined,
    getActiveThinkingLevel: () => "default",
    getActiveThinkingLevels: () => ["default"],
    getActiveThinkingLabel: () => "Default",
    getActiveProvider: () => settings.provider,
    getActiveProfileName: () => undefined,
    lostProfileReason: () => undefined,
    getActiveModelId: () => settings.openrouterModel,
  };
  const settings = { ...structuredClone(DEFAULT_SETTINGS), provider: "openrouter" as const, openrouterModel: "test/model" };
  const chrome = new ChatChrome(
    {
      app: {} as App,
      plugin: { settings } as never,
      service: () => service as unknown as AgentService,
      state: () => freshChatTabState(),
      transcript: () => ({}) as never,
      elements,
      isAnyTabStreaming: () => overrides.isStreaming ?? false,
      isViewFocused: () => true,
      syncControls: vi.fn(),
    },
    new Notifier(() => true, vi.fn()),
  );
  return { chrome, sendButton, stopButton, statusEl };
}

describe("A11-M11 composer Stop while a turn is preparing", () => {
  it("shows Stop and hides Send while isTurnInFlight is true before streaming starts", () => {
    const { chrome, sendButton, stopButton } = chromeHarness({ isStreaming: false, isTurnInFlight: true });

    chrome.syncChrome();

    expect(sendButton.getAttribute("data-ac-state")).toBe("stop");
    expect(stopButton.show).toHaveBeenCalled();
    expect(sendButton.hide).toHaveBeenCalled();
  });

  it("shows Send again once preparation ended without streaming", () => {
    const { chrome, sendButton, stopButton } = chromeHarness({ isStreaming: false, isTurnInFlight: false });

    chrome.syncChrome();

    expect(sendButton.getAttribute("data-ac-state")).toBe("send");
    expect(stopButton.hide).toHaveBeenCalled();
  });
});
