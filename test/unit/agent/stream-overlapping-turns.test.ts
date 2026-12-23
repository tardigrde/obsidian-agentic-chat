import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { buildModel } from "../../../src/llm/models";
import { AgentStreamRuntime, type StreamSimpleFn } from "../../../src/agent/stream-runtime";

/**
 * A field refused while two turns are in flight: both retry without it.
 */

function overlapModel() {
  return buildModel({
    provider: "openrouter",
    modelId: "tear-trial/overlap-model",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: DEFAULT_SETTINGS.openaiCompatibleApiFormat,
  });
}

const errorResult = (errorMessage: string) =>
  ({ role: "assistant", content: [], stopReason: "error", errorMessage }) as never;
const okResult = () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) as never;

function heldStreams() {
  const streams: AssistantMessageEventStream[] = [];
  let calls = 0;
  const streamSimpleFn: StreamSimpleFn = () => {
    calls += 1;
    const inner = createAssistantMessageEventStream();
    streams.push(inner);
    return inner;
  };
  return {
    streamSimpleFn,
    streams,
    get calls() {
      return calls;
    },
  };
}

async function flushMicrotasks(rounds = 60): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe("rejected-field learning across overlapping turns", () => {
  it("turn B retries without the field after turn A learned the drop", async () => {
    const held = heldStreams();
    const runtime = new AgentStreamRuntime({
      getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "k" }),
      streamSimpleFn: held.streamSimpleFn,
    });
    const model = overlapModel();
    const build = runtime.buildStreamFn();
    const outerA = await build(model, normalizeContext({ messages: [] }), { apiKey: "k", maxRetries: 2 });
    const outerB = await build(model, normalizeContext({ messages: [] }), { apiKey: "k", maxRetries: 2 });
    const resultA = outerA.result();
    const resultB = outerB.result();

    const rejected = "400: reasoning_effort is not supported by this provider";
    held.streams[0]?.end(errorResult(rejected));
    await flushMicrotasks();
    // Turn A retried without the field; let that attempt succeed.
    held.streams[2]?.end(okResult());
    await flushMicrotasks();
    // Turn B's in-flight attempt now gets the same 400, after A's drop.
    held.streams[1]?.end(errorResult(rejected));
    await flushMicrotasks();
    // If B retries (correct), a fourth attempt exists; let it succeed.
    held.streams[3]?.end(okResult());

    await expect(resultA).resolves.toMatchObject({ stopReason: "stop" });
    await expect(resultB).resolves.toMatchObject({ stopReason: "stop" });
  });
});
