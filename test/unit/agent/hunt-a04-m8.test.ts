import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { AgentStreamRuntime, type StreamSimpleFn } from "../../../src/agent/stream-runtime";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

describe("M8: a stream that stalls after headers still ends at the request timeout", () => {
  it("ends a post-header stall instead of waiting forever", async () => {
    vi.useFakeTimers();
    let releaseInner!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseInner = resolve;
    });
    const runtime = new AgentStreamRuntime({
      getSettings: () => ({ ...DEFAULT_SETTINGS, openrouterApiKey: "test-key" }),
      streamSimpleFn: ((_model, _ctx, _opts) => {
        const inner = createAssistantMessageEventStream();
        void (async () => {
          inner.push({ type: "start", partial: {} } as never);
          await gate; // headers arrived; no chunk ever follows (SDK timeout already spent)
        })();
        return inner;
      }) as StreamSimpleFn,
    });
    const model = { id: "m", provider: "openrouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" } as unknown as Model<"openai-completions">;
    const streamFn = runtime.buildStreamFn();
    const outer = await streamFn(model, { systemPrompt: "", messages: [] } as never, {});
    let settled = false;
    void outer.result().then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    try {
      // Still waiting before the limit: a request refused at once (no key) would prove nothing here.
      await vi.advanceTimersByTimeAsync(80_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(11_000);
      await Promise.resolve();
      // DEFAULT_REQUEST_TIMEOUT_MS (90s) is passed to the SDK, whose timeout
      // race ends once headers parse; the wrapper must end the attempt itself.
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
      releaseInner();
    }
  });
});
