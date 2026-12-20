import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError } from "../../../src/agent/error-classifier";
import { shouldRetryStreamError } from "../../../src/agent/stream-runtime";
import { createAttemptTimer } from "../../../src/agent/stream-attempt";

/** M15: pi-ai reports these pre-content upstream failures as in-band error
 * messages with no HTTP status. They are transient (network_error is a network
 * failure; a stream that ends with no finish_reason was dropped; pi-ai builds
 * the malformed-empty-stop message expressly as a retryable error), so the
 * shared retry decision must retry them before any content, per D2. */
const PRE_CONTENT_FAILURES = [
  "Provider finish_reason: network_error",
  "Stream ended without finish_reason",
  "OpenRouter returned an empty response (native_finish_reason: MALFORMED_RESPONSE)",
];

describe("M15 pre-content broken-stream errors", () => {
  it.each(PRE_CONTENT_FAILURES)("retries before content: %s", (message) => {
    const classified = classifyError(new Error(message));
    expect(classified.class).toBe("transient");
    expect(shouldRetryStreamError(classified, false, 0, 2)).toBe(true);
  });
});

describe("createAttemptTimer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts its signal on timeout even when the caller passes a signal", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const timer = createAttemptTimer(1_000, caller.signal);
    const pending = timer.bounded(new Promise<never>(() => undefined));
    const assertion = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(timer.signal.aborted).toBe(true);
    timer.clear();
  });

  it("aborts its signal when the caller aborts", () => {
    const caller = new AbortController();
    const timer = createAttemptTimer(undefined, caller.signal);
    caller.abort();
    expect(timer.signal.aborted).toBe(true);
    timer.clear();
  });

  it("SON-1: resets the idle timeout on each event, so a 300 s answer with an event every 30 s passes", async () => {
    vi.useFakeTimers();
    const timer = createAttemptTimer(90_000);
    for (let index = 0; index < 10; index += 1) {
      let resolveEvent!: (value: number) => void;
      const event = new Promise<number>((resolve) => {
        resolveEvent = resolve;
      });
      const waiting = timer.bounded(event);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(timer.signal.aborted).toBe(false);
      resolveEvent(index);
      await expect(waiting).resolves.toBe(index);
    }
    expect(timer.signal.aborted).toBe(false);
    timer.clear();
  });

  it("SON-1: still times out a silent stream after 90 s", async () => {
    vi.useFakeTimers();
    const timer = createAttemptTimer(90_000);
    const waiting = timer.bounded(new Promise<never>(() => undefined));
    const assertion = expect(waiting).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(90_000);
    await assertion;
    expect(timer.signal.aborted).toBe(true);
    timer.clear();
  });
});
