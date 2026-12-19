import { describe, expect, it } from "vitest";
import { classifyError } from "../../../src/agent/error-classifier";
import { shouldRetryStreamError } from "../../../src/agent/stream-runtime";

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
