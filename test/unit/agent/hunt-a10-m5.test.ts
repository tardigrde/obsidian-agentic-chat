import { describe, expect, it } from "vitest";
import { normalizeContext, type Context } from "@earendil-works/pi-ai";
import { buildModel } from "../../../src/llm/models";
import { createModelFetch, obsidianOpenAICompletionsApi } from "../../../src/llm/openai-compatible-request";

const privacy = { denyDataCollection: true, requireZDR: true, allowFallbacks: false };
const ping: Context = { messages: [{ role: "user", content: "ping", timestamp: 1 }] };

function model() {
  return buildModel({
    provider: "openai-compatible",
    modelId: "m",
    privacy,
    ollamaBaseUrl: "http://localhost:11434",
    openaiCompatibleBaseUrl: "https://llm.example/api",
    openaiCompatibleApiFormat: "chat-completions",
  });
}

async function run(text: string) {
  const fetcher = async () => ({ status: 200, text, headers: { "content-type": "text/plain" } });
  const stream = obsidianOpenAICompletionsApi().streamSimple(model(), normalizeContext(ping), {
    apiKey: "k",
    fetch: createModelFetch(fetcher),
  });
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

describe("hunt M5: 200 body with no completion events", () => {
  it.each([
    ["empty", ""],
    ["html", "<html><body>Bad Gateway</body></html>"],
    ["heartbeat only", ": ping\n\n"],
    ["truncated non-json", "data: {\"id\":\"c1\""],
  ])("%s should not end as silent empty success", async (_name, text) => {
    const { result } = await run(text);
    expect(result.errorMessage).toBeTruthy();
    expect(result.stopReason).toBe("error");
  });
});
