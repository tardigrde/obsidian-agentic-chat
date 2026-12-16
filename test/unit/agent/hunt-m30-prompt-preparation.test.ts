import { describe, expect, it } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { AgentPromptTurnRuntime } from "../../../src/agent/prompt-turn-runtime";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

/** M30: a failure while preparing a turn (refreshConfiguration: resource
 * reload or the session configuration write) must surface like every other
 * blocked/failed start in this runtime (blockReason, in-flight guard, run
 * errors all set an error) instead of escaping silently to the fire-and-forget
 * submit caller. */
describe("M30 preparation failure", () => {
  it("A04-M30: reports the error and does not run, instead of rejecting silently", async () => {
    const events: string[] = [];
    const agent = { state: { isStreaming: false } } as Agent;
    const runtime = new AgentPromptTurnRuntime({
      conversation: {
        requireAgent: () => agent,
        refreshConfiguration: async () => {
          throw new Error("storage full");
        },
      },
      errors: {
        clearError: () => events.push("clear"),
        setError: (error) => events.push(`set-error:${error instanceof Error ? error.message : String(error)}`),
        setErrorMessage: (message) => events.push(`set-error-message:${message}`),
      },
      getSettings: () => DEFAULT_SETTINGS,
      hasApiKey: () => true,
      getSessionCostUsd: () => 0,
      maybeCompact: async () => undefined,
      consumeOverrides: () => undefined,
      notifyChange: () => undefined,
    });

    let ran = false;
    await runtime.run(async () => {
      ran = true;
    });

    expect(ran).toBe(false);
    expect(events.some((event) => event.includes("storage full"))).toBe(true);
  });
});
