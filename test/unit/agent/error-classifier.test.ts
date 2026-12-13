import { describe, expect, it, vi } from "vitest";
import {
  backoffDelayMs,
  classifyError,
  classifyHttpResponse,
  getRetryAfterMsFromHeaders,
  parseRetryAfterMs,
  retryTransientStatus,
  sleepWithAbort,
} from "../../../src/agent/error-classifier";

describe("error-classifier", () => {
  it("parses Retry-After seconds", () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("  5  ")).toBe(5000);
  });

  it("parses Retry-After http-date", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const future = "Thu, 01 Jan 2026 00:00:02 GMT";
    expect(parseRetryAfterMs(future, now)).toBe(2000);
    const past = "Thu, 01 Jan 2026 00:00:00 GMT";
    expect(parseRetryAfterMs(past, now)).toBe(0);
  });

  it("returns undefined for invalid Retry-After", () => {
    expect(parseRetryAfterMs("")).toBeUndefined();
    expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
  });

  it("extracts Retry-After from headers case-insensitively", () => {
    expect(getRetryAfterMsFromHeaders({ "retry-after": "2" })).toBe(2000);
    expect(getRetryAfterMsFromHeaders({ "Retry-After": "2" })).toBe(2000);
    expect(getRetryAfterMsFromHeaders({ "RETRY-AFTER": "2" })).toBe(2000);
    expect(getRetryAfterMsFromHeaders({})).toBeUndefined();
  });

  it("honors Retry-After-Ms (milliseconds) before Retry-After", () => {
    expect(getRetryAfterMsFromHeaders({ "retry-after-ms": "5000" })).toBe(5000);
    expect(getRetryAfterMsFromHeaders({ "Retry-After-Ms": "2500" })).toBe(2500);
    expect(getRetryAfterMsFromHeaders({ "retry-after-ms": "5000", "retry-after": "2" })).toBe(5000);
    expect(classifyHttpResponse(429, { "retry-after-ms": "5000" }, "").retryAfterMs).toBe(5000);
  });

  it("classifies 429 and 503 as transient retryable", () => {
    expect(classifyHttpResponse(429, {}, "Too Many Requests").retryable).toBe(true);
    expect(classifyHttpResponse(429, {}, "Too Many Requests").class).toBe("transient");
    expect(classifyHttpResponse(503, {}, "Service Unavailable").retryable).toBe(true);
    expect(classifyHttpResponse(500, {}, "Internal Server Error").retryable).toBe(true);
    expect(classifyHttpResponse(408, {}, "").retryable).toBe(true);
  });

  it("classifies 400 with server connection error as transient", () => {
    expect(classifyHttpResponse(400, {}, "Open WebUI: Server Connection Error").retryable).toBe(true);
    expect(classifyHttpResponse(400, {}, "Bad Request").retryable).toBe(false);
  });

  it("classifies 401 and 404 as permanent not retryable", () => {
    expect(classifyHttpResponse(401, {}, "Unauthorized").retryable).toBe(false);
    expect(classifyHttpResponse(401, {}, "Unauthorized").class).toBe("permanent");
    expect(classifyHttpResponse(404, {}, "Not Found").retryable).toBe(false);
  });

  it("a refused or failed connection is transient, so a gateway that is briefly down is retried", () => {
    for (const message of [
      "Connection error.: Network request failed: ECONNREFUSED",
      "Network request failed: no response",
      "connect ECONNREFUSED 127.0.0.1:1234",
    ]) {
      expect(classifyError(message), message).toMatchObject({ class: "transient", retryable: true });
    }
  });

  it("classifies status 0 network error as transient", () => {
    expect(classifyHttpResponse(0, {}, "network error").retryable).toBe(true);
    expect(classifyHttpResponse(0, {}, "network error").class).toBe("transient");
  });

  it("classifies cost cap as resource not retryable", () => {
    const err = new Error("Spend cap of $5.00 reached for this conversation.");
    const classified = classifyError(err);
    expect(classified.class).toBe("resource");
    expect(classified.retryable).toBe(false);
  });

  it("classifies aborted as not retryable", () => {
    const err = new Error("Aborted.");
    expect(classifyError(err).class).toBe("aborted");
    expect(classifyError(err).retryable).toBe(false);
    const abortErr = new Error("Request was aborted");
    expect(classifyError(abortErr).class).toBe("aborted");
  });

  it("classifies timeout and network errors as transient", () => {
    expect(classifyError(new Error("Request timed out.")).retryable).toBe(true);
    expect(classifyError(new Error("network error")).retryable).toBe(true);
    expect(classifyError(new Error("MCP request timed out after 30000 ms")).retryable).toBe(true);
  });

  it("classifies 429 from error message as transient", () => {
    const err = new Error("MCP test request failed (HTTP 429).");
    const classified = classifyError(err);
    expect(classified.class).toBe("transient");
    expect(classified.retryable).toBe(true);
    expect(classified.status).toBe(429);
  });

  it("classifies a parenthesized provider status (`provider API error (429): …`, the Responses format #587) as transient", () => {
    const classified = classifyError(new Error('openai-compatible API error (429): {"error":{"message":"rate limited"}}'));
    expect(classified).toMatchObject({ class: "transient", retryable: true, status: 429 });
    const badRequest = classifyError(new Error("openai-compatible API error (400): Unrecognized request argument supplied: reasoning"));
    expect(badRequest).toMatchObject({ class: "permanent", retryable: false, status: 400 });
  });

  it("does not read a parenthesized number in prose as an HTTP status (#587 review m4)", () => {
    const classified = classifyError(new Error("token budget (429) exceeded for this response"));
    expect(classified.status).toBeUndefined();
    expect(classified.retryable).toBe(false);
  });

  it("classifies 401 from error message as permanent", () => {
    const err = new Error("OpenAI-compatible request failed (status 401): Unauthorized");
    const classified = classifyError(err);
    expect(classified.class).toBe("permanent");
    expect(classified.retryable).toBe(false);
  });

  it("computes backoff with jitter in range 500→8000 and honors Retry-After", () => {
    const delay0 = backoffDelayMs(0);
    expect(delay0).toBeGreaterThanOrEqual(375);
    expect(delay0).toBeLessThanOrEqual(625);
    const delay1 = backoffDelayMs(1);
    expect(delay1).toBeGreaterThanOrEqual(750);
    expect(delay1).toBeLessThanOrEqual(1250);
    const delayLarge = backoffDelayMs(10);
    expect(delayLarge).toBeGreaterThanOrEqual(6000);
    expect(delayLarge).toBeLessThanOrEqual(8000);
    const withRetryAfter = backoffDelayMs(0, 2000);
    expect(withRetryAfter).toBeGreaterThanOrEqual(2000);
    const withLargeRetryAfter = backoffDelayMs(0, 5000);
    expect(withLargeRetryAfter).toBeGreaterThanOrEqual(5000);
  });

  it("sleep resolves after delay and respects abort", async () => {
    const start = Date.now();
    await sleepWithAbort(10);
    expect(Date.now() - start).toBeGreaterThanOrEqual(5);
    const controller = new AbortController();
    const promise = sleepWithAbort(100, controller.signal);
    controller.abort();
    await expect(promise).rejects.toThrow(/Aborted/);
  });

  it("honors Retry-After even when larger than exponential cap", () => {
    // Retry-After 10s should be honored even though max backoff is 8s
    const delay = backoffDelayMs(0, 10000);
    expect(delay).toBeGreaterThanOrEqual(10000);
  });
});

describe("retryTransientStatus", () => {
  it("honors abort on a zero Retry-After wait and during a long wait", async () => {
    // Zero wait: abort lands before the wait (the send itself aborts), so the loop must not send again.
    const zero = new AbortController();
    let zeroSends = 0;
    const zeroSend = async () => {
      zeroSends += 1;
      zero.abort();
      return zeroSends === 1 ? { status: 429, headers: { "Retry-After": "0" } } : { status: 200 };
    };
    await expect(retryTransientStatus(zeroSend, { delaysMs: [1_000], signal: zero.signal })).rejects.toThrow(/Aborted/);
    expect(zeroSends).toBe(1);

    // Long wait: abort during a 30 s Retry-After wait stops the loop before the next send.
    const long = new AbortController();
    let longSends = 0;
    const longSend = async () => {
      longSends += 1;
      long.abort();
      return longSends === 1 ? { status: 429, headers: { "Retry-After": "30" } } : { status: 200 };
    };
    await expect(
      retryTransientStatus(longSend, { delaysMs: [1_000], maxRetryAfterMs: 30_000, signal: long.signal }),
    ).rejects.toThrow(/Aborted/);
    expect(longSends).toBe(1);
  });

  it("waits the caller's delay, lets Retry-After replace it up to the caller's cap, and stops on success", async () => {
    vi.useFakeTimers();
    try {
      const answers = [
        { status: 503 },
        { status: 429, headers: { "Retry-After": "120" } },
        { status: 200, text: "ok" },
      ];
      const sentAt: number[] = [];
      const done = retryTransientStatus(
        async () => {
          sentAt.push(Date.now());
          return answers[sentAt.length - 1] ?? { status: 200 };
        },
        { delaysMs: [1_000, 3_000, 8_000], maxRetryAfterMs: 30_000 },
      );
      await vi.runAllTimersAsync();
      expect((await done).status).toBe(200);
      expect(sentAt.slice(1).map((at, index) => at - (sentAt[index] ?? 0))).toEqual([1_000, 30_000]);
    } finally {
      vi.useRealTimers();
    }
  });
});
