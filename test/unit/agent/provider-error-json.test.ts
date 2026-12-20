import { describe, expect, it } from "vitest";
import { shortProviderError } from "../../../src/agent/provider-error-text";

describe("C-failure-paths-7 provider JSON errors", () => {
  it("turns a raw JSON provider body into its plain message and keeps the status", () => {
    const text = shortProviderError(
      'openai-compatible API error (429): {"error":{"message":"Rate limit exceeded. Try again shortly."}}',
    );
    expect(text).not.toContain('{"');
    expect(text).toContain("Rate limit exceeded");
    expect(text).toContain("429");
    const auth = shortProviderError('openai-compatible API error (401): {"message":"Invalid API key"}');
    expect(auth).toBe("openai-compatible API error (401): Invalid API key");
  });
});
