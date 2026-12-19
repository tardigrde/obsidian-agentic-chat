import { describe, expect, it } from "vitest";
import { MemorySecretStore, settingsForStorage } from "../../../src/secrets/secret-store";
import { mergeSettings } from "../../../src/settings-schema";
import { observabilityTraceEndpoint } from "../../../src/observability/otlp";
import { buildModel } from "../../../src/llm/models";

const PW = "url-secret-pw";

describe("A09-M7 URL credentials move to secret storage", () => {
  it("strips user:pass from stored URLs and keeps it for requests", () => {
    const settings = mergeSettings({});
    settings.ollamaBaseUrl = `http://u:${PW}@ollama.example:11434`;
    settings.openaiCompatibleBaseUrl = `https://u:${PW}@gateway.example/v1`;
    settings.web.searxngUrl = `https://u:${PW}@search.example`;
    settings.observability.endpoint = `https://u:${PW}@otel.example/v1/traces`;
    const store = new MemorySecretStore();
    const stored = settingsForStorage(settings, store);
    expect(JSON.stringify(stored)).not.toContain(PW);
    expect(settings.ollamaBaseUrl).toBe("http://ollama.example:11434");
    expect(settings.openaiCompatibleBaseUrl).toBe("https://gateway.example/v1");
    expect(settings.web.searxngUrl).toBe("https://search.example");
    expect(settings.observability.endpoint).toBe("https://otel.example/v1/traces");
    expect(store.getSecret(settings.ollamaBaseUrlCredentialsSecretId)).toBe(`u:${PW}`);
    expect(observabilityTraceEndpoint(settings.observability)).toContain(`u:${PW}@otel.example`);
    const model = buildModel({
      provider: "openai-compatible",
      modelId: "m",
      privacy: { denyDataCollection: false, requireZDR: false, allowFallbacks: true },
      ollamaBaseUrl: settings.ollamaBaseUrl,
      ollamaBaseUrlCredentials: settings.ollamaBaseUrlCredentials,
      openaiCompatibleBaseUrl: settings.openaiCompatibleBaseUrl,
      openaiCompatibleBaseUrlCredentials: settings.openaiCompatibleBaseUrlCredentials,
      openaiCompatibleApiFormat: "chat-completions",
    });
    expect(model.baseUrl).toContain(PW);
  });
});
