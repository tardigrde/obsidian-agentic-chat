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
      expectedToken: "run-token-123",
      upstreamUrl: "https://upstream.example/v1/responses",
      fetchImpl: upstream as unknown as typeof fetch,
    });

    const headers = (init: RequestInit | undefined) => new Headers(init?.headers);
    const noAuth = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "expensive-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(noAuth.status).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(0);
    const wrongAuth = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ model: "expensive-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(wrongAuth.status).toBe(401);
    const answer = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer run-token-123" },
      body: JSON.stringify({ model: "expensive-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(answer.status).toBe(200);
    const doc = (await answer.json()) as Record<string, unknown>;
    const choices = doc["choices"] as Array<Record<string, unknown>>;
    expect((choices[0]["message"] as Record<string, unknown>)["content"]).toBe("ok");

    expect(upstream).toHaveBeenCalledTimes(1);
    const [, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    expect(headers(init).get("authorization")).toBe("Bearer real-secret-key");

    const models = await fetch(`${proxy.url}/models`, {
      headers: { authorization: "Bearer run-token-123" },
    });
    expect(models.status).toBe(200);
    const list = (await models.json()) as { data: Array<{ id: string; context_length?: number }> };
    expect(list.data.map((entry) => entry.id)).toContain("muse-ember-1.1");
    expect(list.data[0].context_length).toBeGreaterThan(0);

    const missing = await fetch(`${proxy.url}/nope`, { headers: { authorization: "Bearer run-token-123" } });
    expect(missing.status).toBe(404);
    expect(proxy.url).toContain("127.0.0.1");
  });
});

describe("responsesToCompletions failure and id handling", () => {
  it("throws on a failed upstream status instead of an empty stop", () => {
    expect(() =>
      responsesToCompletions(
        { id: "r1", status: "failed", error: { message: "boom" }, output: [] },
        "muse-ember-1.1",
      ),
    ).toThrow(/failed/);
  });

  it("gives distinct ids to id-less and duplicate-id parallel calls", () => {
    const out = responsesToCompletions(
      {
        id: "r2",
        status: "completed",
        output: [
          { type: "function_call", name: "a", arguments: "{}" },
          { type: "function_call", name: "b", arguments: "{}" },
          { type: "function_call", call_id: "c1", id: "fc1", name: "c", arguments: "{}" },
          { type: "function_call", call_id: "c1", id: "fc2", name: "d", arguments: "{}" },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      "muse-ember-1.1",
    );
    const choices = out["choices"] as Array<Record<string, unknown>>;
    const calls = (choices[0]["message"] as Record<string, unknown>)["tool_calls"] as Array<{ id: string }>;
    expect(new Set(calls.map((call) => call.id)).size).toBe(4);
  });
});

describe("startResponsesProxy negative paths", () => {
  async function startWith(fetchImpl: unknown): Promise<void> {
    proxy = await startResponsesProxy({
      apiKey: "real-secret-key",
      model: "muse-ember-1.1",
      expectedToken: "tok",
      // (negative-path helper below passes its own token)
      upstreamUrl: "https://upstream.example/v1/responses",
      fetchImpl: fetchImpl as typeof fetch,
    });
  }

  function post(): Promise<Response> {
    return fetch(`${proxy?.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({ model: "muse-ember-1.1", messages: [{ role: "user", content: "hi" }] }),
    });
  }

  it("sanitizes upstream errors and forwards Retry-After", async () => {
    await startWith(async () =>
      new Response(JSON.stringify({ error: { message: "SENTINEL-SECRET-DETAIL" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "30" },
      }),
    );
    const answer = await post();
    expect(answer.status).toBe(429);
    expect(answer.headers.get("retry-after")).toBe("30");
    expect(await answer.text()).not.toContain("SENTINEL-SECRET-DETAIL");
  });

  it("answers 502 when upstream fetch throws or returns non-JSON", async () => {
    await startWith(async () => {
      throw new Error("network down");
    });
    expect((await post()).status).toBe(502);
    await proxy?.close();
    proxy = undefined;
    await startWith(async () => new Response("not json", { status: 200 }));
    expect((await post()).status).toBe(502);
  });

  it("retries once without sampling fields after a sampling 400", async () => {
    let calls = 0;
    await startWith(async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (calls === 1) {
        expect(body["temperature"]).toBe(0);
        return new Response(JSON.stringify({ error: { message: "temperature unsupported" } }), { status: 400 });
      }
      expect(body["temperature"]).toBeUndefined();
      return new Response(
        JSON.stringify({
          id: "r3",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const answer = await fetch(`${proxy?.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({
        model: "muse-ember-1.1",
        temperature: 0,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(answer.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("cancels the upstream call when the client aborts", async () => {
    let upstreamSignal: AbortSignal | undefined;
    await startWith(async (_url: unknown, init?: RequestInit) => {
      upstreamSignal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 800));
      return new Response("{}", { status: 200 });
    });
    const controller = new AbortController();
    const pending = fetch(`${proxy?.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({ model: "muse-ember-1.1", messages: [{ role: "user", content: "hi" }] }),
      signal: controller.signal,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(upstreamSignal?.aborted).toBe(false);
    controller.abort();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(upstreamSignal?.aborted).toBe(true);
  });
});

describe("proxy hardening (adversarial review)", () => {
  it("refuses to start without a token", () => {
    expect(() =>
      startResponsesProxy({
        apiKey: "k",
        expectedToken: "",
        model: "muse-ember-1.1",
        upstreamUrl: "https://upstream.example/v1/responses",
      }),
    ).toThrow(/expectedToken/);
  });

  it("rejects incomplete function calls, non-final statuses, and refusals", () => {
    expect(() =>
      responsesToCompletions(
        {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "function_call", name: "edit", arguments: "{\"path\":" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        "muse-ember-1.1",
      ),
    ).toThrow(/partial function call/);
    expect(() =>
      responsesToCompletions({ status: "cancelled", output: [], usage: {} }, "muse-ember-1.1"),
    ).toThrow(/not final/);
    expect(() =>
      responsesToCompletions(
        {
          status: "completed",
          output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        "muse-ember-1.1",
      ),
    ).toThrow(/refused/);
  });

  it("validates numeric fields and prefers max_completion_tokens", () => {
    const out = completionsToResponses({
      model: "m",
      max_tokens: 111,
      max_completion_tokens: 999,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out["max_output_tokens"]).toBe(999);
    expect(() =>
      completionsToResponses({ model: "m", temperature: Number.POSITIVE_INFINITY, messages: [] }),
    ).toThrow(/temperature/);
    expect(() =>
      completionsToResponses({ model: "m", max_tokens: 1.5, messages: [] }),
    ).toThrow(/positive integer/);
  });

  it("enforces request budget and content type before upstream", async () => {
    const upstream = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "r",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    proxy = await startResponsesProxy({
      apiKey: "real-secret-key",
      model: "muse-ember-1.1",
      expectedToken: "tok",
      maxRequests: 1,
      upstreamUrl: "https://upstream.example/v1/responses",
      fetchImpl: upstream as unknown as typeof fetch,
    });
    const good = () =>
      fetch(`${proxy?.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok" },
        body: JSON.stringify({ model: "muse-ember-1.1", messages: [{ role: "user", content: "hi" }] }),
      });
    expect((await good()).status).toBe(200);
    expect((await good()).status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(1);
    const plain = await fetch(`${proxy?.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain", authorization: "Bearer tok" },
      body: "hi",
    });
    expect(plain.status).toBe(415);
  });
});

describe("effortOverride", () => {
  it("forces the requested reasoning effort upstream", async () => {
    const upstream = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(body["reasoning"]).toEqual({ effort: "xhigh" });
      return new Response(
        JSON.stringify({
          id: "r",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    proxy = await startResponsesProxy({
      apiKey: "real-secret-key",
      model: "muse-ember-1.1",
      expectedToken: "tok",
      effortOverride: "xhigh",
      upstreamUrl: "https://upstream.example/v1/responses",
      fetchImpl: upstream as unknown as typeof fetch,
    });
    const answer = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({
        model: "muse-ember-1.1",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("x-proxy-effort")).toBe("xhigh");
  });
});
