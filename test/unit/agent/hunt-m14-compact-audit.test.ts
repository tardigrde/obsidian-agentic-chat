import { describe, expect, it } from "vitest";
import { AgentConversationCompaction } from "../../../src/agent/conversation-compaction";
import { attemptAsync } from "../support/attempt";
import { buildSummaryMessage } from "../../../src/agent/compaction";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

const messages = [
  { role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 },
  { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
  { role: "user", content: [{ type: "text", text: "second" }], timestamp: 3 },
] as never[];

function makeCompaction(record: (event: { action: string }) => Promise<void>, onRuntime?: () => void) {
  return new AgentConversationCompaction({
    getAgent: () => ({ state: { messages, model: { contextWindow: 128_000 } } }) as never,
    getSettings: () => DEFAULT_SETTINGS,
    session: { getSessionToken: () => 7, getBinding: () => ({}) as never },
    runtime: {
      compact: async () => null,
      compactWithResult: async () => {
        onRuntime?.();
        return {
          status: "compacted",
          messages: [buildSummaryMessage("summary", 4)],
        };
      },
    } as never,
    audit: { record },
    getOverheadTokens: () => 0,
    setError: () => {},
  });
}

describe("M14 /compact audit failures", () => {
  it("A06-M14: still returns the compacted result when the end audit write fails", async () => {
    let calls = 0;
    const compaction = makeCompaction(async (event) => {
      calls += 1;
      if (event.action === "end") throw new Error("session file unwritable");
    });
    const outcome = await attemptAsync(() => compaction.runManual());
    expect(outcome.error).toBeUndefined();
    expect(calls).toBe(2);
    expect(outcome.value?.compacted).toBe(true);
  });

  it("A06-M14: returns a result instead of rejecting when the start audit write fails", async () => {
    const compaction = makeCompaction(async () => {
      throw new Error("session file unwritable");
    });
    const outcome = await attemptAsync(() => compaction.runManual());
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toBeDefined();
  });

  it("A06-M14 follow-up: a failed start audit stops /compact before any summary call", async () => {
    let runtimeCalls = 0;
    const compaction = makeCompaction(
      async () => {
        throw new Error("session file unwritable");
      },
      () => {
        runtimeCalls += 1;
      },
    );
    const outcome = await attemptAsync(() => compaction.runManual());
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({
      compacted: false,
      message: expect.stringContaining("audit could not be saved"),
    });
    expect(runtimeCalls).toBe(0);
  });
});
