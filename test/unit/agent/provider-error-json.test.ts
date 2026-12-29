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

  it("redacts echoed credentials and custom API keys from provider errors", () => {
    const raw =
      "401 Unauthorized: Bearer my-bearer-secret-9999 failed against https://user:pw-secret@gateway.example/v1 with key custom-gw-secret-key";
    const text = shortProviderError(raw, "custom-gw-secret-key");
    expect(text).not.toContain("my-bearer-secret-9999");
    expect(text).not.toContain("pw-secret");
    expect(text).not.toContain("custom-gw-secret-key");
    expect(text).toContain("[redacted]");
  });

  it("does not treat the placeholder key of a keyless server as a secret", () => {
    const raw = "Connection error: http://ollama:11434/v1/chat/completions, no-key-model";
    expect(shortProviderError(raw, "ollama")).toBe(raw);
    expect(shortProviderError(raw, "no-key")).toBe(raw);
  });

  it("redacts high-entropy opaque tokens in provider errors", () => {
    const opaqueToken = "a9F4kL2mN8pQ1rS6tV3wX7yZ0bC5dE9gH2jK";
    const text = shortProviderError(`502 Bad Gateway: upstream rejected https://proxy.example/cb?sig=${opaqueToken}`);
    expect(text).not.toContain(opaqueToken);
    expect(text).toContain("[redacted]");
  });
});
