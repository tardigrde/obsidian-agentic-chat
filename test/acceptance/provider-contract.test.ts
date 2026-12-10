import { describe, expect, it } from "vitest";
import { fail, hang, recorded, text, tool } from "../support/fake-gateway";
import { withFakeClock } from "../support/fake-clock";
import { runWireTurn } from "../helpers/wire-turn";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";

/**
 * Provider contract (plan B2): one user turn through the production provider
 * path against a fake gateway at the wire. Each case is a real gateway shape;
 * the assertion is what the user gets (the answer, the error, the tokens) and
 * what was sent.
 */
describe("provider contract: OpenAI-compatible gateway", () => {
  it("answers, sends the key, and records the tokens (one JSON answer: usage always arrives)", async () => {
    const run = await runWireTurn({ turns: [text("Hello from the wire.", { usage: { prompt_tokens: 1200, completion_tokens: 80 } })] });
    expect(run.answer).toEqual({ text: "Hello from the wire.", stopReason: "stop" });
    expect(run.usage.input).toBe(1200);
    expect(run.usage.output).toBe(80);
    const [request] = run.gateway.chatRequests;
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.headers.authorization).toBe("Bearer test-key");
    expect(request?.body?.stream).toBe(false);
    expect(request?.body).not.toHaveProperty("stream_options");
  });
});

describe("provider contract: gateway quirks (1.2.0 review L1-L9)", () => {
  it("L1: a base URL that is the bare /chat/completions endpoint keeps working after the upgrade", async () => {
    const run = await runWireTurn({
      turns: [text("ok")],
      settings: { openaiCompatibleBaseUrl: "http://127.0.0.1:4010/chat/completions" },
    });
    expect(run.gateway.chatRequests.map((request) => request.path)).toEqual(["/chat/completions"]);
    expect(run.answer.text).toBe("ok");
  });

  it("L2: a gateway that rejects stream_options still reports the tokens, so the spend cap sees the turn", async () => {
    const run = await runWireTurn({
      turns: [text("ok", { usage: { prompt_tokens: 500, completion_tokens: 50 } })],
      gateway: { rejectField: "stream_options" },
    });
    expect(run.answer.text).toBe("ok");
    expect(run.usage.input).toBe(500);
    expect(run.usage.output).toBe(50);
  });

  it("L2: a gateway that streams anyway (ignores stream: false) is still read", async () => {
    // No usage arrives here; what an unknown cost does to the spend cap is SC-1 (track A).
    const run = await runWireTurn({ turns: [text("ok", { quirks: { alwaysStream: true } })] });
    expect(run.gateway.chatRequests[0]?.body?.stream).toBe(false);
    expect(run.answer.text).toBe("ok");
    expect(run.answer.errorMessage).toBeUndefined();
  });

  it("L4: a stream without finish_reason is a normal answer, not an error", async () => {
    const run = await runWireTurn({ turns: [text("ok", { quirks: { noFinishReason: true } })] });
    expect(run.answer.errorMessage).toBeUndefined();
    expect(run.answer.text).toBe("ok");
  });

  it("L4: a gateway that streams anyway, without finish_reason, gives a normal answer", async () => {
    const run = await runWireTurn({ turns: [text("streamed ok", { quirks: { alwaysStream: true, noFinishReason: true } })] });
    expect(run.answer.errorMessage).toBeUndefined();
    expect(run.answer.text).toBe("streamed ok");
  });

  it("L4: Ollama streams over fetch; a stream without finish_reason gives a normal answer", async () => {
    const run = await runWireTurn({
      turns: [text("local ok", { quirks: { noFinishReason: true } })],
      settings: { provider: "ollama", ollamaBaseUrl: "http://127.0.0.1:11434", ollamaModel: "llama3.1" },
    });
    expect(run.gateway.chatRequests[0]?.body?.stream).toBe(true);
    expect(run.answer.errorMessage).toBeUndefined();
    expect(run.answer.text).toBe("local ok");
  });

  it("L5: a JSON answer whose content is an array of parts shows the text, not [object Object]", async () => {
    const run = await runWireTurn({ turns: [text("Parts are text.", { quirks: { jsonOnly: true, contentArray: true } })] });
    expect(run.answer.text).toBe("Parts are text.");
  });

  it("L5: a JSON tool call whose arguments are an object runs with those arguments", async () => {
    const run = await runWireTurn({
      turns: [tool("current_time", { timezone: "UTC" }, { quirks: { jsonOnly: true, objectArguments: true } }), text("done")],
    });
    const call = run.messages
      .flatMap((message) => (message.role === "assistant" ? (message.content as Array<{ type: string; arguments?: unknown }>) : []))
      .find((block) => block.type === "toolCall");
    expect(call?.arguments).toEqual({ timezone: "UTC" });
    expect(run.answer.text).toBe("done");
  });

  it("L6: a 200 answer whose choice has no message is an error the user sees, not a silent empty answer", async () => {
    const run = await runWireTurn({ turns: [text("never shown", { quirks: { jsonOnly: true, noMessage: true } })] });
    expect(run.answer.text).toBe("");
    expect(run.answer.errorMessage).toMatch(/message/i);
  });

  it("L9: a model id that is an Object.prototype key has a finite cost", async () => {
    const run = await runWireTurn({ turns: [text("ok")], settings: { openaiCompatibleModel: "constructor" } });
    expect(run.answer.text).toBe("ok");
    expect(Number.isFinite(run.usage.cost.total)).toBe(true);
  });

  it("a 401 is shown to the user and not retried", async () => {
    const run = await runWireTurn({ turns: [fail(401, JSON.stringify({ error: { message: "Invalid API key" } }))] });
    expect(run.gateway.chatRequests).toHaveLength(1);
    expect(run.answer.errorMessage).toMatch(/Invalid API key|401/);
  });

  it("a 429 with Retry-After is retried and the second answer is shown", async () => {
    const run = await runWireTurn({ turns: [fail(429, JSON.stringify({ error: { message: "rate limited" } }), { "retry-after": "0" }), text("after the limit")] });
    expect(run.gateway.chatRequests).toHaveLength(2);
    expect(run.answer.text).toBe("after the limit");
  });

  it("L6: a 200 answer with an empty choices list is an error the user sees, not a blank answer", async () => {
    const run = await runWireTurn({ turns: [{ kind: "raw", status: 200, contentType: "application/json", body: JSON.stringify({ id: "x", object: "chat.completion", choices: [] }) }] });
    expect(run.answer.text).toBe("");
    expect(run.answer.errorMessage).toMatch(/no choices|without a completion|no message/i);
  });

  it("a 200 error body (no choices) is shown, not an empty answer, and not retried", async () => {
    const run = await runWireTurn({ turns: [{ kind: "raw", status: 200, contentType: "application/json", body: JSON.stringify({ error: { message: "quota exceeded" } }) }] });
    expect(run.gateway.chatRequests).toHaveLength(1);
    expect(run.answer.errorMessage).toMatch(/quota exceeded/);
  });

  it("a 503 before any content is retried once and the second answer is shown", async () => {
    const run = await runWireTurn({ turns: [fail(503, JSON.stringify({ error: { message: "busy" } })), text("second try")] });
    expect(run.gateway.chatRequests).toHaveLength(2);
    expect(run.answer.text).toBe("second try");
  });
});

describe("provider contract: other providers", () => {
  it("Ollama: the base URL gets /v1 and the turn works without a key", async () => {
    const run = await runWireTurn({
      turns: [text("local answer")],
      settings: { provider: "ollama", ollamaBaseUrl: "http://127.0.0.1:11434", ollamaModel: "llama3.1" },
    });
    expect(run.gateway.chatRequests.map((request) => request.path)).toEqual(["/v1/chat/completions"]);
    expect(run.answer.text).toBe("local answer");
  });

  it("OpenRouter: sends the app headers and the privacy routing on the real request", async () => {
    const run = await runWireTurn({ turns: [text("routed")], settings: { provider: "openrouter", openrouterApiKey: "or-key" } });
    const [request] = run.gateway.chatRequests;
    expect(request?.url).toMatch(/^https:\/\/openrouter\.ai\/api\/v1\/chat\/completions/);
    expect(request?.headers.authorization).toBe("Bearer or-key");
    expect(request?.headers["x-title"]).toBeTruthy();
    expect(request?.body?.provider).toMatchObject({ data_collection: "deny" });
    expect(run.answer.text).toBe("routed");
  });
});

describe("provider contract: OpenRouter with a network proxy set", () => {
  it("goes through the request-url path, asks for one JSON answer, and keeps the routing and the tokens", async () => {
    // openrouter.ai in noProxy: the request takes the requestUrl fallback (the CONNECT tunnel is test/unit/mcp/mcp-fetcher.test.ts).
    const run = await runWireTurn({
      turns: [text("via the proxy path", { usage: { prompt_tokens: 700, completion_tokens: 70 } })],
      settings: {
        provider: "openrouter",
        openrouterApiKey: "or-key",
        network: { ...DEFAULT_SETTINGS.network, proxyUrl: "http://127.0.0.1:3128", noProxy: "openrouter.ai" },
      },
    });
    const [request] = run.gateway.chatRequests;
    expect(request?.url).toMatch(/^https:\/\/openrouter\.ai\/api\/v1\/chat\/completions/);
    expect(request?.body?.stream).toBe(false);
    expect(request?.body?.provider).toMatchObject({ data_collection: "deny" });
    expect(run.answer.text).toBe("via the proxy path");
    expect(run.usage.input).toBe(700);
  });
});

describe("provider contract: recorded OpenRouter answers (scripts/record-gateway.mjs)", () => {
  it("a real JSON answer (leading whitespace, reasoning fields) gives the text and the tokens", async () => {
    const run = await runWireTurn({ turns: [recorded("openrouter-json-text")] });
    expect(run.answer.text).toBe("Hello from the wire.");
    expect(run.usage.input).toBe(39);
    expect(run.usage.output).toBe(23);
  });

  it("a real JSON tool call runs the tool with its arguments, and the follow-up answer is shown", async () => {
    const run = await runWireTurn({ turns: [recorded("openrouter-json-tool-call"), text("It is noon in UTC.")] });
    const call = run.messages
      .flatMap((message) => (message.role === "assistant" ? (message.content as Array<{ type: string; name?: string; arguments?: unknown }>) : []))
      .find((block) => block.type === "toolCall");
    expect(call).toMatchObject({ name: "current_time", arguments: { timezone: "UTC" } });
    expect(run.answer.text).toBe("It is noon in UTC.");
  });

  it("OpenRouter: a real stream (reasoning chunks, usage in the last chunk) gives the text and the tokens", async () => {
    const run = await runWireTurn({ turns: [recorded("openrouter-stream-text")], settings: { provider: "openrouter", openrouterApiKey: "or-key" } });
    expect(run.gateway.chatRequests[0]?.body?.stream).toBe(true);
    expect(run.answer.text).toBe("Hello from the wire.");
    expect(run.usage.input).toBe(13);
    expect(run.usage.output).toBe(43);
  });
});

/** The transports: Obsidian's requestUrl (OpenAI-compatible, both wire formats) and fetch (OpenRouter). */
const TRANSPORTS = [
  ["openai-compatible (requestUrl)", {}],
  ["openai-compatible Responses (requestUrl)", { openaiCompatibleApiFormat: "responses" as const }],
  ["openrouter (fetch)", { provider: "openrouter" as const }],
] as const;

describe.each(TRANSPORTS)("provider contract: a gateway that never answers, %s", (_name, settings) => {
  it("Stop ends the turn as stopped after one request, with no retry", async () => {
    const run = await runWireTurn({
      turns: [hang(), text("must not be asked for")],
      settings,
      during: async (service) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        service.abort();
      },
    });
    expect(run.answer.stopReason).toBe("aborted");
    expect(run.gateway.chatRequests).toHaveLength(1);
    expect(run.messages.at(-1)?.role).toBe("assistant");
  });

  it("the request timeout ends the turn as an error, not as the user's Stop", async () => {
    const { value: run, waitedMs } = await withFakeClock(() => runWireTurn({ turns: [hang(), hang(), hang(), hang()], settings }));
    // Not a Stop: nobody pressed it. The row must not say "stopped".
    expect(run.answer.stopReason).toBe("error");
    expect(run.answer.errorMessage).toBeTruthy();
    // Each attempt times out at 90 s and is retried (L3): the default two
    // retries give three requests and about 270 s of waiting, never forever.
    expect(run.gateway.chatRequests).toHaveLength(3);
    expect(waitedMs).toBeGreaterThanOrEqual(270_000);
  });
});

describe.each(TRANSPORTS)("provider contract: retry timing, %s", (_name, settings) => {
  it("SC-2: a 429 with Retry-After: 5 waits at least 5 s before the retry", async () => {
    const { value: run, waitedMs } = await withFakeClock(() =>
      runWireTurn({
        turns: [fail(429, JSON.stringify({ error: { message: "rate limited" } }), { "retry-after": "5" }), text("after the limit")],
        settings,
      }),
    );
    expect(run.gateway.chatRequests).toHaveLength(2);
    expect(run.answer.text).toBe("after the limit");
    expect(waitedMs).toBeGreaterThanOrEqual(5000);
  });

  it("L3: a request timeout is retried, not treated as the user's Stop", async () => {
    const { value: run } = await withFakeClock(() => runWireTurn({ turns: [hang(), text("after timeout")], settings }));
    expect(run.gateway.chatRequests).toHaveLength(2);
    expect(run.answer.text).toBe("after timeout");
    expect(run.answer.stopReason).toBe("stop");
  });
});

/** A Responses gateway on the loopback wire (#587): API format Responses, base `…/v1`. */
const RESPONSES_SETTINGS = {
  openaiCompatibleApiFormat: "responses" as const,
  openaiCompatibleBaseUrl: "http://127.0.0.1:4010/v1",
  openaiCompatibleModel: "fake-model",
};

describe("provider contract: Responses gateway (#587)", () => {
  it("answers a text turn over /responses with stream kept, and records the usage", async () => {
    const run = await runWireTurn({
      turns: [text("Hello from Responses.", { usage: { prompt_tokens: 1200, completion_tokens: 80 } })],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer).toEqual({ text: "Hello from Responses.", stopReason: "stop" });
    expect(run.usage.input).toBe(1200);
    expect(run.usage.output).toBe(80);
    const [request] = run.gateway.chatRequests;
    expect(request?.path).toBe("/v1/responses");
    expect(request?.headers.authorization).toBe("Bearer test-key");
    expect(request?.body?.stream).toBe(false);
    expect(request?.body).not.toHaveProperty("max_output_tokens");
    // The headline Meta case: the Default choice sends no reasoning field at all.
    expect(request?.body).not.toHaveProperty("reasoning");
    expect(request?.body).not.toHaveProperty("include");
    expect(run.sessionText).toContain('"api":"openai-responses"');
  });

  it("runs a tool call, then replays function_call_output and the reasoning item on turn two", async () => {
    const run = await runWireTurn({
      turns: [tool("current_time", { timezone: "UTC" }, { reasoning: "checking the time", quirks: { alwaysStream: true } }), text("It is noon in UTC.")],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer.text).toBe("It is noon in UTC.");
    expect(run.gateway.chatRequests[0]?.body?.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "function", name: "current_time" })]),
    );
    expect(run.gateway.chatRequests).toHaveLength(2);
    const input = run.gateway.chatRequests[1]?.body?.input as Array<Record<string, unknown>>;
    expect(input.some((item) => item.type === "function_call_output" && item.call_id === "call_1")).toBe(true);
    expect(input.some((item) => item.type === "reasoning" && item.id === "rs_1")).toBe(true);
  });

  it("replays encrypted reasoning backfilled from the terminal response when the done item omits it", async () => {
    const run = await runWireTurn({
      turns: [
        tool("current_time", { timezone: "UTC" }, { reasoning: "checking the time", quirks: { reasoningDoneWithoutEncrypted: true, alwaysStream: true } }),
        text("It is noon in UTC."),
      ],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer.text).toBe("It is noon in UTC.");
    const input = run.gateway.chatRequests[1]?.body?.input as Array<Record<string, unknown>>;
    const reasoning = input.find((item) => item.type === "reasoning");
    expect(reasoning?.encrypted_content).toBe("enc-1");
  });

  it("reads one JSON response from a gateway that ignores stream: true", async () => {
    const run = await runWireTurn({
      turns: [text("json only", { quirks: { jsonOnly: true }, usage: { prompt_tokens: 300, completion_tokens: 30 } })],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.gateway.chatRequests[0]?.body?.stream).toBe(false);
    expect(run.answer.text).toBe("json only");
    expect(run.usage.input).toBe(300);
    expect(run.usage.output).toBe(30);
  });

  it("response.incomplete keeps the partial text and stops for length", async () => {
    const run = await runWireTurn({
      turns: [text("truncated answer", { quirks: { incomplete: true, alwaysStream: true } })],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer.text).toBe("truncated answer");
    expect(run.answer.stopReason).toBe("length");
  });

  it("response.failed shows the gateway's error message", async () => {
    const run = await runWireTurn({
      turns: [text("never shown", { quirks: { failed: true, alwaysStream: true } })],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer.errorMessage).toMatch(/failed the response/);
  });

  it("an SSE error event shows its message, not an empty answer", async () => {
    const run = await runWireTurn({
      turns: [
        {
          kind: "raw",
          status: 200,
          contentType: "text/event-stream",
          body: 'event: error\ndata: {"type":"error","code":"server_error","message":"stream exploded"}\n\n',
        },
      ],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer.errorMessage).toMatch(/stream exploded/);
  });

  it("a stream with no terminal event fails with a visible error, never an empty answer", async () => {
    const run = await runWireTurn({
      turns: [
        text("partial", { quirks: { noCompleted: true, alwaysStream: true } }),
        text("partial", { quirks: { noCompleted: true, alwaysStream: true } }),
        text("partial", { quirks: { noCompleted: true, alwaysStream: true } }),
      ],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.answer.errorMessage).toMatch(/terminal response event/);
  });

  it("a 400 naming reasoning retries once without reasoning and include, and the next turn sends neither", async () => {
    const run = await runWireTurn({
      turns: [tool("current_time", { timezone: "UTC" }), text("done")],
      gateway: { rejectField: "reasoning" },
      settings: { ...RESPONSES_SETTINGS, thinkingLevel: "high" },
    });
    expect(run.answer.text).toBe("done");
    const [first, second, third] = run.gateway.chatRequests;
    expect(run.gateway.chatRequests).toHaveLength(3);
    expect(first?.body).toHaveProperty("reasoning");
    expect(second?.body).not.toHaveProperty("reasoning");
    expect(second?.body).not.toHaveProperty("include");
    expect(third?.body).not.toHaveProperty("reasoning");
    expect(third?.body).not.toHaveProperty("include");
  });

  it("a 401 is shown and not retried", async () => {
    const run = await runWireTurn({
      turns: [fail(401, JSON.stringify({ error: { message: "Invalid API key" } }))],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.gateway.chatRequests).toHaveLength(1);
    expect(run.gateway.chatRequests[0]?.path).toBe("/v1/responses");
    expect(run.answer.errorMessage).toMatch(/Invalid API key|401/);
  });

  it("a 429 with Retry-After is retried and the second answer is shown", async () => {
    const run = await runWireTurn({
      turns: [fail(429, JSON.stringify({ error: { message: "rate limited" } }), { "retry-after": "0" }), text("after the limit")],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.gateway.chatRequests).toHaveLength(2);
    expect(run.gateway.chatRequests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/responses"]);
    expect(run.answer.text).toBe("after the limit");
  });

  it("a 500 before any content is retried, then the error is shown", async () => {
    const busy = () => fail(500, JSON.stringify({ error: { message: "busy" } }));
    const run = await runWireTurn({ turns: [busy(), busy(), busy()], settings: RESPONSES_SETTINGS });
    expect(run.gateway.chatRequests).toHaveLength(3);
    expect(run.gateway.chatRequests.every((request) => request.path === "/v1/responses")).toBe(true);
    expect(run.answer.errorMessage).toMatch(/busy|500/);
  });

  it("a network failure (status 0) is retried, then the error is shown", async () => {
    const down = () => fail(0, "");
    const run = await runWireTurn({ turns: [down(), down(), down()], settings: RESPONSES_SETTINGS });
    expect(run.gateway.chatRequests).toHaveLength(3);
    expect(run.gateway.chatRequests.every((request) => request.path === "/v1/responses")).toBe(true);
    expect(run.answer.errorMessage).toBeTruthy();
  });

  it("on an OpenRouter host the recorded cost is the billed cost, not the catalog estimate (#587 S8)", async () => {
    const run = await runWireTurn({
      turns: [text("billed", { usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.00123, isByok: false } })],
      settings: {
        openaiCompatibleApiFormat: "responses",
        openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1",
        openaiCompatibleModel: "deepseek/deepseek-v4.1-flash-1017",
      },
    });
    expect(run.gateway.chatRequests[0]?.path).toBe("/api/v1/responses");
    expect(run.answer.text).toBe("billed");
    expect(run.usage.cost.total).toBeCloseTo(0.00123, 12);
  });

  it("never retries a billed failed attempt: its cost lands in the session, once (#625 review)", async () => {
    const run = await runWireTurn({
      turns: [
        text("never shown", {
          usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.002, isByok: false },
          quirks: { failed: true, alwaysStream: true, failedMessage: "upstream connect error or disconnect/reset before headers" },
        }),
        text("must not be asked for"),
      ],
      settings: {
        openaiCompatibleApiFormat: "responses",
        openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1",
        openaiCompatibleModel: "deepseek/deepseek-v4.1-flash-1017",
      },
    });
    expect(run.gateway.chatRequests).toHaveLength(1);
    expect(run.answer.errorMessage).toMatch(/upstream connect error/);
    expect(run.usage.cost.total).toBeCloseTo(0.002, 12);
  });

  it("retries an in-band streamed error before any content, as the same failure over HTTP would be (#625 review)", async () => {
    const run = await runWireTurn({
      turns: [
        {
          kind: "raw",
          status: 200,
          contentType: "text/event-stream",
          body: 'event: error\ndata: {"type":"error","code":"server_error","message":"The engine is currently overloaded"}\n\n',
        },
        text("after the overload"),
      ],
      settings: RESPONSES_SETTINGS,
    });
    expect(run.gateway.chatRequests).toHaveLength(2);
    expect(run.answer.text).toBe("after the overload");
  });
});

describe("provider contract: billed cost regression guard (completions)", () => {
  it("an OpenRouter completions answer records the billed cost, not the catalog estimate (#587 case 11)", async () => {
    const run = await runWireTurn({
      turns: [text("billed", { usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.00123, isByok: false } })],
      settings: {
        openaiCompatibleBaseUrl: "https://openrouter.ai/api/v1",
        openaiCompatibleModel: "deepseek/deepseek-v4.1-flash-1017",
      },
    });
    expect(run.answer.text).toBe("billed");
    expect(run.usage.cost.total).toBeCloseTo(0.00123, 12);
  });
});
