import { describe, expect, it } from "vitest";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import {
  createWindowE2EStreamFn,
  e2eAgentWiring,
  type E2EStreamTarget,
} from "../../../src/agent/e2e-stream";
import { replayTextTurn } from "../../../src/agent/replay-stream";

function model(): Model<"openai-completions"> {
  return {
    id: "test/model",
    name: "Test model",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4_000,
  };
}

describe("createWindowE2EStreamFn", () => {
  it("does not activate scripted model turns unless the e2e stream flag is enabled", () => {
    const target: E2EStreamTarget = {
      __AGENTIC_CHAT_E2E_TURNS__: [replayTextTurn("production should ignore this")],
    };

    expect(createWindowE2EStreamFn({ enabled: false, target })).toBeUndefined();
    expect(target.__AGENTIC_CHAT_E2E_CALLS__).toBeUndefined();
    expect(target.__AGENTIC_CHAT_E2E_CALL_LOG__).toBeUndefined();
  });

  it("uses scripted model turns when an e2e build opts into the hook", async () => {
    const target: E2EStreamTarget = {
      __AGENTIC_CHAT_E2E_TURNS__: [replayTextTurn("scripted response")],
    };

    const streamFn = createWindowE2EStreamFn({ enabled: true, target });
    expect(streamFn).toBeTypeOf("function");

    const result = await (await streamFn!(model(), normalizeContext({ messages: [] }))).result();

    expect(result.content).toEqual([{ type: "text", text: "scripted response" }]);
    expect(target.__AGENTIC_CHAT_E2E_CALLS__).toBe(1);
    expect(target.__AGENTIC_CHAT_E2E_CALL_LOG__).toEqual([
      {
        index: 0,
        label: undefined,
        model: "test/model",
        provider: "openrouter",
        api: "openai-completions",
        systemPrompt: "",
        messageCount: 0,
        toolNames: [],
      },
    ]);
  });

  it("preserves scripted turn progress when the stream function is rebuilt", async () => {
    const target: E2EStreamTarget = {
      __AGENTIC_CHAT_E2E_TURNS__: [replayTextTurn("first"), replayTextTurn("second")],
    };

    const firstStreamFn = createWindowE2EStreamFn({ enabled: true, target });
    expect((await (await firstStreamFn!(model(), normalizeContext({ messages: [] }))).result()).content).toEqual([
      { type: "text", text: "first" },
    ]);

    const rebuiltStreamFn = createWindowE2EStreamFn({ enabled: true, target });
    expect((await (await rebuiltStreamFn!(model(), normalizeContext({ messages: [] }))).result()).content).toEqual([
      { type: "text", text: "second" },
    ]);

    expect(target.__AGENTIC_CHAT_E2E_CALLS__).toBe(2);
    expect(target.__AGENTIC_CHAT_E2E_CALL_LOG__?.map((call) => call.index)).toEqual([0, 1]);
  });

  it("reads the window queue on every call, so a spec can install a fresh queue per test", async () => {
    const target: E2EStreamTarget = {
      __AGENTIC_CHAT_E2E_TURNS__: [replayTextTurn("old queue first"), replayTextTurn("old queue second")],
    };
    const streamFn = createWindowE2EStreamFn({ enabled: true, target });
    expect((await (await streamFn!(model(), normalizeContext({ messages: [] }))).result()).content).toEqual([
      { type: "text", text: "old queue first" },
    ]);

    // What installScriptedTurns does between tests: a new array, counter at 0.
    target.__AGENTIC_CHAT_E2E_TURNS__ = [replayTextTurn("new queue first")];
    target.__AGENTIC_CHAT_E2E_CALLS__ = 0;
    target.__AGENTIC_CHAT_E2E_CALL_LOG__ = [];

    expect((await (await streamFn!(model(), normalizeContext({ messages: [] }))).result()).content).toEqual([
      { type: "text", text: "new queue first" },
    ]);
    expect(target.__AGENTIC_CHAT_E2E_CALL_LOG__?.map((call) => call.index)).toEqual([0]);
  });

  it("shares one call counter between two stream functions (two chat tabs)", async () => {
    const target: E2EStreamTarget = {
      __AGENTIC_CHAT_E2E_TURNS__: [replayTextTurn("tab one"), replayTextTurn("tab two"), replayTextTurn("tab one again")],
    };
    const tabOne = createWindowE2EStreamFn({ enabled: true, target });
    const tabTwo = createWindowE2EStreamFn({ enabled: true, target });
    const text = async (fn: typeof tabOne) => (await (await fn!(model(), normalizeContext({ messages: [] }))).result()).content;
    expect(await text(tabOne)).toEqual([{ type: "text", text: "tab one" }]);
    expect(await text(tabTwo)).toEqual([{ type: "text", text: "tab two" }]);
    expect(await text(tabOne)).toEqual([{ type: "text", text: "tab one again" }]);
  });
});

describe("e2eAgentWiring", () => {
  it("keeps the loop guard on in an e2e build with no scripted turns (live evals)", () => {
    // A live eval ran 141 identical searches because the whole e2e build had the guard off (#541).
    expect(e2eAgentWiring({ enabled: true, target: {} })).toEqual({ streamFn: undefined, loopGuardDisabled: false });
  });

  it("turns the loop guard off only for a scripted run", () => {
    const wiring = e2eAgentWiring({ enabled: true, target: { __AGENTIC_CHAT_E2E_TURNS__: [replayTextTurn("x")] } });
    expect(wiring.streamFn).toBeTypeOf("function");
    expect(wiring.loopGuardDisabled).toBe(true);
  });
});
