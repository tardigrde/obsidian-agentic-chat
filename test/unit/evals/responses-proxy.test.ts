import { afterEach, describe, expect, it, vi } from "vitest";
import {
  completionsToResponses,
  responsesToCompletions,
  startResponsesProxy,
  type ResponsesProxy,
} from "../../../scripts/eval/responses-proxy";

let proxy: ResponsesProxy | undefined;

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
});

describe("completionsToResponses", () => {
  it("maps messages, tool calls, tools, and sampling to the Responses shape", () => {
    const out = completionsToResponses({
      model: "muse-ember-1.1",
      stream: true,
      stream_options: { include_usage: true },
      presence_penalty: 0.5,
      temperature: 0,
      reasoning_effort: "low",
      max_tokens: 4096,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Weather in Budapest?" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "get_weather", arguments: { city: "Budapest" } } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "Sunny, 24C" },
        { role: "user", content: [{ type: "text", text: "And tomorrow?" }] },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
      tool_choice: "auto",
    });

    expect(out["model"]).toBe("muse-ember-1.1");
    expect(out["stream"]).toBe(false);
    expect(out["temperature"]).toBe(0);
    expect(out["reasoning"]).toEqual({ effort: "low" });
    expect(out["max_output_tokens"]).toBe(4096);
    expect(out["presence_penalty"]).toBeUndefined();
    expect(out["stream_options"]).toBeUndefined();
    expect(out["tools"]).toEqual([
      {
        type: "function",
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    ]);
    const input = out["input"] as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({ role: "system", content: [{ type: "input_text", text: "Be brief." }] });
    expect(input[1]).toEqual({ role: "user", content: [{ type: "input_text", text: "Weather in Budapest?" }] });
    expect(input[2]).toEqual({
      type: "function_call",
      call_id: "call_1",
      name: "get_weather",
      arguments: JSON.stringify({ city: "Budapest" }),
    });
    expect(input[3]).toEqual({ type: "function_call_output", call_id: "call_1", output: "Sunny, 24C" });
    expect(input[4]).toEqual({ role: "user", content: [{ type: "input_text", text: "And tomorrow?" }] });
  });

  it("drops a reasoning effort the Responses API does not accept", () => {
    const out = completionsToResponses({
      model: "muse-ember-1.1",
      reasoning_effort: "none",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out["reasoning"]).toBeUndefined();
  });
});

describe("responsesToCompletions", () => {
  it("maps text, a function call, and usage", () => {
    const out = responsesToCompletions(
      {
        id: "resp_1",
        model: "muse-ember-1.1",
        status: "completed",
        output: [
          { type: "reasoning", id: "rs_1", summary: [] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking now." }] },
          { type: "function_call", call_id: "call_9", name: "get_weather", arguments: "{\"city\":\"Budapest\"}" },
        ],
        usage: { input_tokens: 481, output_tokens: 148, total_tokens: 629 },
      },
      "muse-ember-1.1",
    );
    const choices = out["choices"] as Array<Record<string, unknown>>;
    const message = choices[0]["message"] as Record<string, unknown>;
    expect(choices[0]["finish_reason"]).toBe("tool_calls");
    expect(message["content"]).toBe("Checking now.");
    expect(message["tool_calls"]).toEqual([
      { id: "call_9", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Budapest\"}" } },
    ]);
    expect(out["usage"]).toEqual({ prompt_tokens: 481, completion_tokens: 148, total_tokens: 629 });
  });

  it("maps an incomplete response with no text to finish_reason length", () => {
    const out = responsesToCompletions(
      { id: "resp_2", model: "muse-ember-1.1", status: "incomplete", output: [{ type: "reasoning", id: "rs_2", summary: [] }], usage: { input_tokens: 14, output_tokens: 32 } },
      "muse-ember-1.1",
    );
    const choices = out["choices"] as Array<Record<string, unknown>>;
    expect(choices[0]["finish_reason"]).toBe("length");
  });
});

describe("startResponsesProxy", () => {
  it("injects the real key upstream and answers models locally", async () => {
    const upstream = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(body["model"]).toBe("muse-ember-1.1");
      expect(body["stream"]).toBe(false);
      return new Response(
        JSON.stringify({
          id: "resp_3",
          model: "muse-ember-1.1",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    proxy = await startResponsesProxy({
      apiKey: "real-secret-key",
      model: "muse-ember-1.1",
      upstreamUrl: "https://upstream.example/v1/responses",
      fetchImpl: upstream as unknown as typeof fetch,
    });

    const headers = (init: RequestInit | undefined) => new Headers(init?.headers);
    const answer = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer local-placeholder" },
      body: JSON.stringify({ model: "muse-ember-1.1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(answer.status).toBe(200);
    const doc = (await answer.json()) as Record<string, unknown>;
    const choices = doc["choices"] as Array<Record<string, unknown>>;
    expect((choices[0]["message"] as Record<string, unknown>)["content"]).toBe("ok");

    expect(upstream).toHaveBeenCalledTimes(1);
    const [, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    expect(headers(init).get("authorization")).toBe("Bearer real-secret-key");

    const models = await fetch(`${proxy.url}/models`);
    expect(models.status).toBe(200);
    const list = (await models.json()) as { data: Array<{ id: string }> };
    expect(list.data.map((entry) => entry.id)).toContain("muse-ember-1.1");

    const missing = await fetch(`${proxy.url}/nope`);
    expect(missing.status).toBe(404);
  });
});
