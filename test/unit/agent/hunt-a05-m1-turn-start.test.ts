import { describe, expect, it, vi } from "vitest";
import { controlledStreamFn, makeService, waitFor } from "../../support/agent-service-harness";
import { ChatTabs } from "../../../src/ui/chat-tabs";
import { ChatView } from "../../../src/ui/chat-view";
import { chooseEffort } from "../../../src/ui/slash/model";
import type { SlashContext } from "../../../src/ui/slash/context";
import type { AgentService } from "../../../src/agent/agent-service";

/** Hold the next turn in its pre-stream window (in flight, not streaming) until `release`. */
function holdTurnStart(service: AgentService): { release: () => void } {
  const options = (service as unknown as {
    promptTurns: { options: { maybeCompact: () => Promise<string | undefined> } };
  }).promptTurns.options;
  const original = options.maybeCompact;
  let release: () => void = () => {};
  options.maybeCompact = () =>
    new Promise<string | undefined>((resolve) => {
      release = () => {
        options.maybeCompact = original;
        resolve(undefined);
      };
    });
  return { release: () => release() };
}

function viewWith(service: AgentService): {
  view: {
    setMode: (mode: "safe" | "yolo") => Promise<boolean>;
    isTurnInFlight: () => boolean;
  };
  mode: () => "safe" | "yolo";
} {
  const chatTabs = Object.assign(Object.create(ChatTabs.prototype), { tabs: [{ service }] }) as {
    tabs: Array<{ service: AgentService }>;
  };
  let mode: "safe" | "yolo" = "safe";
  const plugin = {
    get mode() {
      return mode;
    },
    isAnyViewStreaming: () => false,
    isAnyViewInFlight: () => false,
    setMode: (target: "safe" | "yolo") => {
      mode = target;
      return true;
    },
  };
  const view = Object.assign(Object.create(ChatView.prototype), {
    chatTabsOwner: chatTabs,
    plugin,
    syncChrome: () => {},
  }) as unknown as {
    setMode: (mode: "safe" | "yolo") => Promise<boolean>;
    isTurnInFlight: () => boolean;
  };
  return { view, mode: () => mode };
}

describe("A05-M1: mode is locked during the turn-start window", () => {
  it("refuses a Safe -> YOLO flip while a turn is in flight but not yet streaming", async () => {
    const controlled = controlledStreamFn(["answer"]);
    const { service } = makeService(controlled.streamFn);
    const gate = holdTurnStart(service);
    const run = service.sendPrompt("initial request");
    await waitFor(() => service.isTurnInFlight() && !service.isStreaming(), "turn starting");
    const { view, mode } = viewWith(service);

    expect(typeof view.isTurnInFlight === "function" && view.isTurnInFlight()).toBe(true);
    await expect(view.setMode("yolo")).resolves.toBe(false);
    expect(mode()).toBe("safe");

    gate.release();
    await waitFor(() => controlled.runs.length === 1, "first run");
    controlled.runs[0].finish();
    await run;
  });

  it("counts a running background subagent as in flight for the mode gate", () => {
    const chatTabs = Object.assign(Object.create(ChatTabs.prototype), {
      tabs: [{ service: { isTurnInFlight: () => false, hasRunningSubagents: () => true } }],
    }) as unknown as { isAnyTabInFlight: () => boolean };

    expect(typeof chatTabs.isAnyTabInFlight === "function" && chatTabs.isAnyTabInFlight()).toBe(true);
  });

  it("refuses /effort while a turn is preparing before streaming", async () => {
    const update = vi.fn();
    const renderErrorMessage = vi.fn();
    const ctx = {
      service: { isStreaming: () => false, isTurnInFlight: () => true },
      plugin: { settings: { thinkingLevel: "default" }, settingsStore: { update } },
      syncChrome: vi.fn(),
      renderErrorMessage,
      renderInfoMessage: vi.fn(),
    } as unknown as SlashContext;

    await chooseEffort(ctx, "high");

    expect(renderErrorMessage).toHaveBeenCalledWith("Can't change effort while the agent is responding.");
    expect(update).not.toHaveBeenCalled();
  });
});
