import { describe, expect, it } from "vitest";
import { buildModel } from "../../../src/llm/models";

function config(ollamaBaseUrl: string) {
  return {
    provider: "ollama" as const,
    modelId: "llama3.1",
    privacy: { denyDataCollection: true, requireZDR: true, allowFallbacks: true },
    ollamaBaseUrl,
    openaiCompatibleBaseUrl: "http://localhost:3000/api",
    openaiCompatibleApiFormat: "chat-completions" as const,
  };
}

describe("A10-M19 Ollama URL ending /v1", () => {
  it("does not double the /v1 suffix", () => {
    expect(buildModel(config("http://localhost:11434/v1")).baseUrl).toBe("http://localhost:11434/v1");
    expect(buildModel(config("http://localhost:11434/v1/")).baseUrl).toBe("http://localhost:11434/v1");
  });
});
