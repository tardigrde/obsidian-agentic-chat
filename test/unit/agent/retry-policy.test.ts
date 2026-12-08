import { describe, expect, it } from "vitest";
import {
  backoffDelayMs,
  classifyError,
  getRetryAfterMsFromHeaders,
} from "../../../src/agent/error-classifier";
import { shouldRetryStreamError } from "../../../src/agent/stream-runtime";

interface StatusRow {
  name: string;
  status: number;
  body: string;
  retry: boolean;
}

const statusRows: StatusRow[] = [
  { name: "408", status: 408, body: "Request Timeout", retry: true },
  { name: "409", status: 409, body: "Conflict", retry: true },
  { name: "425", status: 425, body: "Too Early", retry: true },
  { name: "429", status: 429, body: "Too Many Requests", retry: true },
  { name: "500", status: 500, body: "Internal Server Error", retry: true },
  { name: "502", status: 502, body: "Bad Gateway", retry: true },
  { name: "503", status: 503, body: "Service Unavailable", retry: true },
  { name: "400", status: 400, body: "Bad Request", retry: false },
  { name: "401", status: 401, body: "Unauthorized", retry: false },
];

function streamRetry(error: unknown): boolean {
  return shouldRetryStreamError(classifyError(error), false, 0, 1);
}

// Messages in the shapes the model library reports a failed request
// (`<status>: <json error>`, `<status> <text>`, `Connection error.: ...`).
describe("retry policy table", () => {
  it.each(statusRows)("$name with a JSON error body", (row) => {
    expect(streamRetry(new Error(`${row.status}: {"message":"${row.body}"}`))).toBe(row.retry);
  });

  it.each(statusRows)("$name with a text body", (row) => {
    expect(streamRetry(new Error(`${row.status} ${row.body}`))).toBe(row.retry);
  });

  it("Retry-After delays the retry by at least its value", () => {
    const retryAfterMs = getRetryAfterMsFromHeaders({ "retry-after": "2" });
    expect(retryAfterMs).toBe(2000);
    expect(backoffDelayMs(0, retryAfterMs)).toBeGreaterThanOrEqual(2000);
  });

  it("a network error retries", () => {
    expect(streamRetry(new Error("Connection error.: Network request failed: getaddrinfo ENOTFOUND llm.example"))).toBe(true);
    expect(streamRetry(new Error("fetch failed"))).toBe(true);
  });

  it("an error that carries its status only as statusCode (some SDKs) is classified by that status", () => {
    const sdkError = (statusCode: number) => Object.assign(new Error("request failed"), { statusCode });
    expect(streamRetry(sdkError(429))).toBe(true);
    expect(streamRetry(sdkError(503))).toBe(true);
    expect(streamRetry(sdkError(401))).toBe(false);
  });

  it("OpenAI SDK 429 message retries", () => {
    expect(streamRetry(new Error("429 status code (no body)"))).toBe(true);
  });
});

describe("classifyError edge cases", () => {
  it("keeps a content-filter refusal as a model error even with an HTTP status", () => {
    const error = Object.assign(new Error("finish_reason: content_filter"), { status: 400 });
    expect(classifyError(error).class).toBe("model");
  });

  it("does not read a leading count as an HTTP status", () => {
    expect(classifyError(new Error("200 files were skipped")).retryable).toBe(false);
    expect(classifyError(new Error("503 Service Unavailable")).retryable).toBe(true);
  });
});
