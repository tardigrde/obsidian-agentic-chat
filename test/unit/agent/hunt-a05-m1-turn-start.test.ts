import { describe, expect, it } from "vitest";
import { controlledStreamFn, makeService, waitFor } from "../../support/agent-service-harness";
import { ChatTabs } from "../../../src/ui/chat-tabs";
import { ChatView } from "../../../src/ui/chat-view";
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
  view: { setMode: (mode: "safe" | "yolo") => Promise<boolean> };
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
  }) as unknown as { setMode: (mode: "safe" | "yolo") => Promise<boolean> };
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

    await expect(view.setMode("yolo")).resolves.toBe(false);
    expect(mode()).toBe("safe");

    gate.release();
    await waitFor(() => controlled.runs.length === 1, "first run");
    controlled.runs[0].finish();
    await run;
  });
});
