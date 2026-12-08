import { describe, expect, it } from "vitest";
import * as obsidianMock from "obsidian";
import { FakeGateway, breakAfter, fail, held, installGateway, listenGateway, mixed, onlyWhen, text, tools, type GatewayResponse, type RequestUrlHook } from "../support/fake-gateway";
import { runWireTurn } from "../helpers/wire-turn";
import { costOf, makeGatewayService } from "../support/agent-service-harness";

/** The fake gateway is test infrastructure: a wrong answer here makes every scenario lie. */

function ask(gateway: FakeGateway, message: string, extra: Record<string, unknown> = {}): Promise<GatewayResponse> {
  return gateway.handle({
    url: "http://127.0.0.1/v1/chat/completions",
    method: "POST",
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: message }], ...extra }),
  });
}
const STREAM = { stream: true, stream_options: { include_usage: true } };
const answer = (response: { text: string }): string => (JSON.parse(response.text) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content ?? "";

describe("FakeGateway turn order", () => {
  it("serves plain turns in order, one per request", async () => {
    const gateway = new FakeGateway([text("first"), text("second")]);
    expect(answer(await ask(gateway, "a"))).toBe("first");
    expect(answer(await ask(gateway, "b"))).toBe("second");
    expect((await ask(gateway, "c")).status).toBe(500);
  });

  it("gives an onlyWhen turn to the matching request, whatever the arrival order", async () => {
    const turns = () => [
      onlyWhen((body) => JSON.stringify(body).includes("parent"), text("for the parent")),
      onlyWhen((body) => JSON.stringify(body).includes("child"), text("for the child")),
    ];
    const one = new FakeGateway(turns());
    expect([answer(await ask(one, "child asks")), answer(await ask(one, "parent asks"))]).toEqual(["for the child", "for the parent"]);
    const two = new FakeGateway(turns());
    expect([answer(await ask(two, "parent asks")), answer(await ask(two, "child asks"))]).toEqual(["for the parent", "for the child"]);
  });

  it("uses a turn once, and answers 500 when no unused turn matches", async () => {
    const gateway = new FakeGateway([onlyWhen((body) => JSON.stringify(body).includes("x"), text("once"))]);
    expect(answer(await ask(gateway, "x"))).toBe("once");
    expect((await ask(gateway, "x")).status).toBe(500);
    expect((await ask(new FakeGateway([onlyWhen(() => false, text("never"))]), "x")).status).toBe(500);
  });

  it("still answers an error turn with its status", async () => {
    expect(await ask(new FakeGateway([fail(429, "slow down")]), "x")).toMatchObject({ status: 429, text: "slow down" });
  });
});

interface Message {
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
}
const message = (response: { text: string }) => (JSON.parse(response.text) as { choices: Array<{ message: Message; finish_reason: string | null }> }).choices[0]!;
/** The `data:` chunks of an SSE body, without the [DONE] line. */
const chunks = (response: { text: string }) =>
  response.text
    .split("\n\n")
    .filter((part) => part.startsWith("data: ") && !part.startsWith("data: [DONE]"))
    .map((part) => JSON.parse(part.slice(6)) as { choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }> });
const TWO = [
  { name: "read", args: { path: "a.md" } },
  { name: "read", args: { path: "b.md" }, id: "given" },
];

describe("FakeGateway: several tool calls in one turn", () => {
  it("JSON: one tool_calls element per call; ids call_1, call_2 unless given", async () => {
    const choice = message(await ask(new FakeGateway([tools(TWO)]), "x"));
    expect(choice.finish_reason).toBe("tool_calls");
    expect(choice.message.tool_calls?.map((call) => [call.id, call.function.name, call.function.arguments])).toEqual([
      ["call_1", "read", '{"path":"a.md"}'],
      ["given", "read", '{"path":"b.md"}'],
    ]);
  });

  it("SSE: one chunk per call with its index, then finish_reason tool_calls", async () => {
    const parts = chunks(await ask(new FakeGateway([tools(TWO)]), "x", STREAM));
    const calls = parts.flatMap((part) => (part.choices[0]?.delta.tool_calls ?? []) as Array<{ index: number; id: string }>);
    expect(calls.map((call) => [call.index, call.id])).toEqual([[0, "call_1"], [1, "given"]]);
    expect(parts.some((part) => part.choices[0]?.finish_reason === "tool_calls")).toBe(true);
  });
});

describe("FakeGateway: text and tool calls in one turn", () => {
  it("JSON: content and tool_calls in one message", async () => {
    const choice = message(await ask(new FakeGateway([mixed("Let me look.", TWO)]), "x"));
    expect(choice.message.content).toBe("Let me look.");
    expect(choice.message.tool_calls).toHaveLength(2);
  });

  it("SSE: a content chunk first, then the tool-call chunks", async () => {
    const deltas = chunks(await ask(new FakeGateway([mixed("Let me look.", TWO)]), "x", STREAM)).map((part) => part.choices[0]?.delta ?? {});
    const content = deltas.findIndex((delta) => delta.content === "Let me look.");
    const firstCall = deltas.findIndex((delta) => delta.tool_calls);
    expect(content).toBeGreaterThanOrEqual(0);
    expect(firstCall).toBeGreaterThan(content);
  });
});

describe("FakeGateway: reasoning content", () => {
  it("emits reasoning_content in the JSON message and in the SSE delta", async () => {
    expect(message(await ask(new FakeGateway([text("done", { reasoning: "because" })]), "x")).message.reasoning_content).toBe("because");
    const deltas = chunks(await ask(new FakeGateway([tools(TWO, { reasoning: "plan" })]), "x", STREAM)).map((part) => part.choices[0]?.delta ?? {});
    expect(deltas.some((delta) => delta.reasoning_content === "plan")).toBe(true);
  });

  it("is read by the production parser as a thinking block (openai-compatible JSON and OpenRouter SSE)", async () => {
    for (const provider of ["openai-compatible", "openrouter"] as const) {
      const result = await runWireTurn({ turns: [text("42", { reasoning: "I added them" })], settings: { provider } });
      const last = [...result.messages].reverse().find((entry) => entry.role === "assistant") as { content: Array<{ type: string; thinking?: string }> };
      expect(last.content.find((block) => block.type === "thinking")?.thinking, provider).toBe("I added them");
      expect(result.answer.text, provider).toBe("42");
    }
  });
});

describe("FakeGateway: held turns", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("records the request at once and answers only after release()", async () => {
    const gateway = new FakeGateway([held(text("late"))]);
    let settled = false;
    const pending = ask(gateway, "a").then((response) => {
      settled = true;
      return response;
    });
    await gateway.waitForRequests(1);
    await tick();
    expect(gateway.chatRequests).toHaveLength(1);
    expect(settled).toBe(false);
    gateway.release();
    expect(answer(await pending)).toBe("late");
  });

  it("release() frees the oldest held request; release(n) the one with that chat-request number", async () => {
    const gateway = new FakeGateway([held(text("one")), held(text("two")), held(text("three"))]);
    const first = ask(gateway, "a");
    const second = ask(gateway, "b");
    const third = ask(gateway, "c");
    await gateway.waitForRequests(3);
    gateway.release(2);
    expect(answer(await second)).toBe("two");
    gateway.release();
    expect(answer(await first)).toBe("one");
    gateway.release();
    expect(answer(await third)).toBe("three");
  });

  it("waitForRequests rejects with a clear message on timeout", async () => {
    await expect(new FakeGateway([text("x")]).waitForRequests(2, { timeoutMs: 20 })).rejects.toThrow(/2 chat request\(s\).*0 arrived/);
  });

  it("works over HTTP: the request is recorded, the answer waits for release", async () => {
    const gateway = new FakeGateway([held(text("over http"))]);
    const server = await listenGateway(gateway);
    try {
      const pending = fetch(`${server.origin}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m" }) }).then((response) => response.text());
      await gateway.waitForRequests(1);
      gateway.release();
      expect(answer({ text: await pending })).toBe("over http");
    } finally {
      await server.close();
    }
  });
});

describe("FakeGateway: a stream that breaks", () => {
  it("SSE: sends the first chunks, then ends with no finish_reason and no [DONE]", async () => {
    const response = await ask(new FakeGateway([breakAfter(text("partial answer"), 1)]), "x", STREAM);
    expect(response.text).not.toContain("[DONE]");
    const parts = chunks(response);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.choices[0]?.delta.content).toBe("partial answer");
    expect(parts.some((part) => part.choices[0]?.finish_reason)).toBe(false);
  });

  it("JSON mode is not supported: a clear error", async () => {
    await expect(ask(new FakeGateway([breakAfter(text("x"), 1)]), "x")).rejects.toThrow(/breakAfter needs a streaming request/);
  });
});

describe("FakeGateway: the new kinds over both transports", () => {
  it("answers tools() through fetch (installGateway) and through HTTP (listenGateway)", async () => {
    const viaInstall = new FakeGateway([tools(TWO)]);
    const undo = installGateway(viaInstall, obsidianMock as unknown as RequestUrlHook);
    try {
      const body = await (await fetch("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m" }) })).text();
      expect(message({ text: body }).message.tool_calls).toHaveLength(2);
    } finally {
      undo();
    }
    const viaHttp = new FakeGateway([tools(TWO)]);
    const server = await listenGateway(viaHttp);
    try {
      const body = await (await fetch(`${server.origin}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m" }) })).text();
      expect(message({ text: body }).message.tool_calls).toHaveLength(2);
    } finally {
      await server.close();
    }
  });
});

describe("makeGatewayService (the Wire seam builder)", () => {
  for (const provider of ["openai-compatible", "openrouter"] as const) {
    it(`runs one text turn through the real provider path on ${provider}`, async () => {
      const { service, gateway } = await makeGatewayService({ provider, turns: [text("pong")] });
      await service.sendPrompt("ping");
      const last = [...service.getMessages()].reverse().find((entry) => entry.role === "assistant") as { content: Array<{ type: string; text?: string }>; errorMessage?: string };
      expect(last.errorMessage).toBeUndefined();
      expect(last.content.find((block) => block.type === "text")?.text).toBe("pong");
      expect(gateway.chatRequests).toHaveLength(1);
    });
  }

  it("bills a turn at the listed price: the cost shown equals costOf(usage)", async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 500 };
    const { service } = await makeGatewayService({ turns: [text("ok", { usage })] });
    await service.sendPrompt("ping");
    expect(costOf(usage)).toBeCloseTo(0.02, 10);
    expect(service.getSessionUsage().cost.total).toBeCloseTo(costOf(usage), 10);
  });
});
