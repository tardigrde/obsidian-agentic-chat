import { describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { buildModel } from "../../../src/llm/models";
import { AgentStreamRuntime, type StreamSimpleFn } from "../../../src/agent/stream-runtime";

/**
 * Tear trial, phase 2 (2026-12-11): stream-runtime witnesses from the
 * wire slice report, scoped by the stress-test verdicts.
 */

function overlapModel() {
  return buildModel({
    provider: "openrouter",
    modelId: "tear-trial/overlap-model",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
  });
}

const errorResult = (errorMessage: string) =>
  ({ role: "assistant", content: [], stopReason: "error", errorMessage }) as never;
const okResult = () => ({ role: "assistant", content: [], stopReason: "stop" }) as never;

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

describe("rejected-field learning across overlapping turns (tear trial witness)", () => {
  // Live bug verified by reading planRetry (stream-runtime.ts:317-324):
  // turn A learns reasoning_effort is rejected and marks it dropped; turn
  // B, already in flight with the field, then gets the same 400 — but
  // planRetry excludes already-dropped fields, so B fails permanently
  // instead of retrying without the field. Next user turn works.
  it.fails("turn B retries without the field after turn A learned the drop", async () => {
    const held = heldStreams();
    const runtime = new AgentStreamRuntime({
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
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

describe("stop during retry backoff (tear trial)", () => {
  it("sends no further request after Stop pressed during the backoff sleep", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const streamSimpleFn: StreamSimpleFn = () => {
        calls += 1;
        const inner = createAssistantMessageEventStream();
        queueMicrotask(() =>
          inner.end({ role: "assistant", content: [], stopReason: "error", errorMessage: "503: Service Unavailable" } as never),
        );
        return inner;
      };
      const runtime = new AgentStreamRuntime({
        getSettings: () => ({ ...DEFAULT_SETTINGS }),
        streamSimpleFn,
      });
      const controller = new AbortController();
      const model = buildModel({
        provider: "openrouter",
        modelId: "tear-trial/backoff-model",
        privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: false },
        ollamaBaseUrl: "http://localhost:11434",
        openaiCompatibleBaseUrl: "http://localhost:3000/api",
      });
      const outer = await runtime.buildStreamFn()(model, normalizeContext({ messages: [] }), {
        apiKey: "k",
        maxRetries: 3,
        signal: controller.signal,
      });
      const collecting = (async () => {
        for await (const _event of outer) {
          // drain
        }
        return outer.result();
      })();
      await flushMicrotasks();
      expect(calls).toBe(1);
      controller.abort();
      const result = await collecting;
      expect(calls).toBe(1);
      expect(result.stopReason).toBe("aborted");
    } finally {
      vi.useRealTimers();
    }
  });
});
