import { describe, expect, it } from "vitest";
import { normalizeContext, type Context, type Model } from "@earendil-works/pi-ai";
import {
  createReplayStreamController,
  replayErrorTurn,
  replayTextTurn,
  replayToolCallTurn,
} from "../../../src/agent/replay-stream";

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

describe("createReplayStreamController", () => {
  it("ends a delayed turn as aborted when the stream signal aborts", async () => {
    const replay = createReplayStreamController([
      replayTextTurn("late answer", { delayMs: 1_000 }),
    ]);
    const controller = new AbortController();
    const stream = replay.streamFn(
      model(),
      normalizeContext({
        systemPrompt: "",
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
        tools: [],
      } as Context),
      { signal: controller.signal },
    );
    controller.abort();

    const events = [];
    for await (const event of await stream) events.push(event);

    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    expect(JSON.stringify(events)).not.toContain("late answer");
  });

  it("a request whose signal is already aborted sends nothing and uses no scripted turn", async () => {
    const replay = createReplayStreamController([replayTextTurn("first answer")]);
    const context = normalizeContext({ systemPrompt: "", messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] } as Context);
    const events = [];
    for await (const event of await replay.streamFn(model(), context, { signal: AbortSignal.abort() })) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    expect(replay.calls).toHaveLength(0);
    // The next, real request still gets the first turn.
    const next = [];
    for await (const event of await replay.streamFn(model(), context, {})) next.push(event);
    expect(JSON.stringify(next)).toContain("first answer");
  });

  it("ends a held turn as aborted when the signal aborts before release (Stop on a held turn)", async () => {
    const replay = createReplayStreamController([replayTextTurn("held answer", { hold: true })], {
      // Never released: only the abort can end this turn.
      waitForRelease: () => new Promise<void>(() => {}),
    });
    const controller = new AbortController();
    const stream = replay.streamFn(
      model(),
      normalizeContext({
        systemPrompt: "",
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
        tools: [],
      } as Context),
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 10);

    const events = [];
    for await (const event of await stream) events.push(event);

    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    expect(JSON.stringify(events)).not.toContain("held answer");
  });

  it("emits deterministic text/tool-call update events and records provider calls", async () => {
    const replay = createReplayStreamController([
      {
        ...replayToolCallTurn("call-1", "read", { path: "Note.md" }),
        label: "parent reads note",
        emitUpdates: true,
      },
    ], { now: () => 123 });

    // pi 1.0.0 hands stream functions a `TranscriptContext`, built from a
    // `Context` by folding the prompt and tools into a leading system message.
    const stream = replay.streamFn(
      model(),
      normalizeContext({
        systemPrompt: "parent prompt",
        messages: [{ role: "user", content: "read it", timestamp: 1 }],
        tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
      } as Context),
    );

    const events = [];
    for await (const event of await stream) events.push(event);

    expect(events.map((event) => event.type)).toEqual([
      "start",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "done",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "toolUse" });
    expect(replay.calls).toEqual([
      {
        index: 0,
        label: "parent reads note",
        model: "test/model",
        provider: "openrouter",
        api: "openai-completions",
        systemPrompt: "parent prompt",
        // 2 = the leading system message (prompt + tools) plus the user turn.
        messageCount: 2,
        toolNames: ["read"],
      },
    ]);
  });

  it("encodes scripted errors and missing turns as final assistant error messages", async () => {
    const replay = createReplayStreamController([replayErrorTurn("scripted failure", { timestamp: 10 })]);
    const first = replay.streamFn(model(), normalizeContext({ messages: [] }));
    const firstEvents = [];
    for await (const event of await first) firstEvents.push(event);
    expect(firstEvents.at(-1)).toMatchObject({
      type: "error",
      reason: "error",
      error: { errorMessage: "scripted failure", timestamp: 10 },
    });

    const missing = replay.streamFn(model(), normalizeContext({ messages: [] }));
    const missingEvents = [];
    for await (const event of await missing) missingEvents.push(event);
    expect(missingEvents.at(-1)).toMatchObject({
      type: "error",
      reason: "error",
      error: { errorMessage: "No scripted replay stream turn at index 1." },
    });
  });

  it("can preserve old terse test behavior by repeating the last turn", async () => {
    const replay = createReplayStreamController([replayTextTurn("same")], { missingTurn: "repeat-last" });

    const first = await (await replay.streamFn(model(), normalizeContext({ messages: [] }))).result();
    const second = await (await replay.streamFn(model(), normalizeContext({ messages: [] }))).result();

    expect(first.content).toEqual([{ type: "text", text: "same" }]);
    expect(second.content).toEqual([{ type: "text", text: "same" }]);
  });

  it("can start from an absolute turn index when a harness rebuilds the stream", async () => {
    const replay = createReplayStreamController(
      [replayTextTurn("first"), replayTextTurn("second")],
      { initialTurnIndex: 1 },
    );

    const result = await (await replay.streamFn(model(), normalizeContext({ messages: [] }))).result();

    expect(result.content).toEqual([{ type: "text", text: "second" }]);
    expect(replay.calls.map((call) => call.index)).toEqual([1]);
    expect(replay.remainingTurns()).toBe(0);
  });
});
