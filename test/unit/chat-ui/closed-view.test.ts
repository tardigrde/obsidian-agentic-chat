import { describe, expect, it, vi } from "vitest";
import { SessionActivationCoordinator, type SessionActivationCoordinatorOptions } from "../../../src/ui/session-activation-coordinator";
import { chatViewHarness } from "../../helpers/chat-view-harness";

type ClosedView = { showServiceError: () => void; renderChips: () => void; syncChrome: () => void; renderActiveTab: () => void };

describe("a chat view that has closed", () => {
  // A command or a queued send that was still running when the plugin reloaded ends here.
  const closed = (): ClosedView => {
    const view = chatViewHarness<ClosedView & { tabs: unknown[] }>({ closed: true });
    view.tabs = [];
    return view;
  };

  it.each(["showServiceError", "renderChips", "syncChrome", "renderActiveTab"] as const)("ignores a late %s", (name) => {
    expect(() => closed()[name]()).not.toThrow();
  });

  it.each(["initializeFreshTab", "initializeActiveSession", "loadConversation", "startNewConversation"] as const)(
    "draws nothing when %s ends after the view closed",
    async (activation) => {
      const options = { resetUiState: vi.fn(), setMuteNotifications: vi.fn(), resetUsageNotifications: vi.fn(), renderTranscript: vi.fn(), syncChrome: vi.fn(), syncTabStrip: vi.fn() };
      const coordinator = new SessionActivationCoordinator(options as unknown as SessionActivationCoordinatorOptions);
      let finish = () => {};
      const done = coordinator[activation](() => new Promise<void>((resolve) => (finish = resolve)), () => {});
      coordinator.close();
      finish();
      await done;
      expect(options.renderTranscript).not.toHaveBeenCalled();
      expect(options.syncChrome).not.toHaveBeenCalled();
    },
  );

  it("draws again after the same view is opened again", async () => {
    const view = chatViewHarness<{ sessionActivation: SessionActivationCoordinator; activationOwner?: SessionActivationCoordinator; buildLayout: () => void; onOpen: () => Promise<void> }>({ closed: true });
    const before = view.sessionActivation;
    before.close();
    // Stop right after the reset: the rest of onOpen needs a real pane.
    view.buildLayout = () => {
      throw new Error("stop here");
    };
    await expect(view.onOpen()).rejects.toThrow("stop here");
    expect(view.sessionActivation).not.toBe(before);
  });

  it("draws nothing for sessions cleared after the view closed", () => {
    const resetUiState = vi.fn();
    const coordinator = new SessionActivationCoordinator({ resetUiState } as unknown as SessionActivationCoordinatorOptions);
    coordinator.close();
    coordinator.afterSessionsCleared();
    expect(resetUiState).not.toHaveBeenCalled();
  });
});
