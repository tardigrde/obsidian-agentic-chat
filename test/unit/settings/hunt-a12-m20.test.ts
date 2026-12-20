import { describe, expect, it } from "vitest";
import { mergeSettings } from "../../../src/settings-schema";
import { MemorySecretStore, settingsForStorage } from "../../../src/secrets/secret-store";

const PW = "s3cr3t-pw-value";

describe("M20 a password typed into a non-proxy URL is not stored as plain text", () => {
  it("keeps the password out of the stored data.json shape for all URL fields", () => {
    const settings = mergeSettings({});
    settings.ollamaBaseUrl = `https://user:${PW}@ollama.example`;
    settings.openaiCompatibleBaseUrl = `https://user:${PW}@gateway.example/v1`;
    settings.observability.endpoint = `https://user:${PW}@otel.example/v1`;
    settings.web.searxngUrl = `https://user:${PW}@search.example`;
    const stored = settingsForStorage(settings, new MemorySecretStore());
    // docs/guide/privacy.md:24 "data.json stores secret ids and non-secret
    // settings, not secret values"; proxy userinfo already moves to secret
    // storage (secrets/secret-store.ts:170-179).
    expect(JSON.stringify(stored)).not.toContain(PW);
  });
});
