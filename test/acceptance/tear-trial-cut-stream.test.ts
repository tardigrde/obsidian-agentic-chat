import { describe, expect, it } from "vitest";
import { text, type GatewayTurn } from "../support/fake-gateway";
import { runWireTurn } from "../helpers/wire-turn";

/**
 * Tear trial, phase 2 (2026-12-11): cut-stream-after-tool-call pins.
 * A dropped connection after a complete tool-call chunk (no finish_reason,
 * no [DONE]) behaves differently per provider compat flag: OpenRouter
 * (supportsFinishReason) errors and never executes; openai-compatible
 * (flag off, L4) derives stopReason=toolUse and DOES execute. The second
 * behaviour is by design today and pinned here as a decision record —
 * if the owner wants neither to execute, the openai-compatible case flips.
 * Mid-arguments cuts must never execute on either shape.
 */

function chunk(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-cut",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`;
}

function rawCut(argumentsText: string): GatewayTurn {
  return {
    kind: "raw",
    status: 200,
    contentType: "text/event-stream",
    body:
      chunk({ role: "assistant", content: "Checking the time." }) +
      chunk({
        tool_calls: [
          { index: 0, id: "call_1", type: "function", function: { name: "current_time", arguments: argumentsText } },
        ],
      }),
  };
}

const toolResults = (messages: unknown[]): unknown[] =>
  messages.filter((m) => (m as { role?: string }).role === "toolResult");

describe("cut stream after a tool-call chunk (tear trial pins)", () => {
  it("openai-compatible: a complete tool call in a cut stream executes (L4 by design)", async () => {
    const run = await runWireTurn({ turns: [rawCut('{"timezone":"UTC"}'), text("done")] });
    expect(toolResults(run.messages)).toHaveLength(1);
    expect(run.answer.text).toBe("done");
    expect(run.gateway.chatRequests).toHaveLength(2);
  });

  it("openrouter: a complete tool call in a cut stream does not execute and does not retry", async () => {
    const run = await runWireTurn({
      turns: [rawCut('{"timezone":"UTC"}'), text("done")],
      settings: { provider: "openrouter", openrouterApiKey: "or-key" },
    });
    expect(toolResults(run.messages)).toHaveLength(0);
    expect(run.gateway.chatRequests).toHaveLength(1);
    expect(run.answer.errorMessage).toBeDefined();
  });

  // Live finding verified 2026-12-11: pi-ai repairs truncated JSON
  // ({"timezone":"UT -> {timezone:"UT"}) and, with supportsFinishReason
  // off, derives stopReason=toolUse, so the tool EXECUTES with repaired
  // arguments. For write/edit tools that is a truncated write. Remove
  // .fails when cut streams never execute tool calls.
  it.fails("a tool call cut mid-arguments never executes (openai-compatible)", async () => {
    const run = await runWireTurn({ turns: [rawCut('{"timezone":"UT'), text("done")] });
    expect(toolResults(run.messages)).toHaveLength(0);
    expect(run.gateway.chatRequests).toHaveLength(1);
  });

  it("a tool call cut mid-arguments never executes (openrouter)", async () => {
    const run = await runWireTurn({
      turns: [rawCut('{"timezone":"UT'), text("done")],
      settings: { provider: "openrouter", openrouterApiKey: "or-key" },
    });
    expect(toolResults(run.messages)).toHaveLength(0);
    expect(run.gateway.chatRequests).toHaveLength(1);
  });
});
