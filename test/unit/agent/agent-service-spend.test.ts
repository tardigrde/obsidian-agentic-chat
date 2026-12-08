import { describe, expect, it, vi } from "vitest";
import { type Model, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { type StreamFn } from "@earendil-works/pi-agent-core";
import { scriptedCostStreamFn, controlledStreamFn, waitFor, userTexts, makeService } from "../../support/agent-service-harness";

describe("AgentService", () => {
  it("clears queued steering when the spend cap stops a run", async () => {
    const controlled = controlledStreamFn(["first answer", "must not run"], 0.02);
    const { service, settings } = makeService(controlled.streamFn);
    settings.notifications.costCapUsd = 0.01;

    const run = service.sendPrompt("initial request");
    await waitFor(() => controlled.runs.length === 1 && service.isStreaming(), "first active stream");
    await service.steerPrompt("stale steering");

    controlled.runs[0].finish();
    await run;
    await waitFor(() => !service.isStreaming(), "spend-capped run to settle");
    expect(service.getError()).toMatch(/stopped this turn/i);

    // Raise the cap and send again. Any queued stop-time messages would be
    // drained into this run's context; a stop must leave the queue empty.
    settings.notifications.costCapUsd = 1;
    const next = service.sendPrompt("fresh request");
    await waitFor(() => controlled.runs.length === 2, "fresh run");
    expect(userTexts(controlled.runs[1].context.messages)).toEqual(["initial request", "fresh request"]);
    controlled.runs[1].finish();
    await next;
  });

  it("blocks new turns once the spend cap per conversation is reached", async () => {
    const costStream: StreamFn = ((model: Model<"openai-completions">) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
        },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    }) as unknown as StreamFn;

    const { service, settings } = makeService(costStream);
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("one"); // allowed: cost is 0 at send time
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(0.02, 6);

    await service.sendPrompt("two"); // blocked: 0.02 already ≥ 0.01 cap
    expect(service.getError()).toMatch(/spend cap/i);
    // The blocked prompt never ran, so only the first turn's two messages exist.
    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("counts spend across conversations and blocks every tab at the all-conversations cap", async () => {
    const reply = () => scriptedCostStreamFn([{ content: [{ type: "text", text: "ok" }], stopReason: "stop", costTotal: 0.02 }]);
    const tabA = makeService(reply());
    const tabB = makeService(reply());
    // Two tabs of one plugin share one settings object and one ledger.
    const shared = tabA.settings;
    shared.notifications = { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0.03 };
    shared.spendLedger = { days: {} };
    tabB.settings.notifications = shared.notifications;
    tabB.settings.spendLedger = shared.spendLedger;

    await tabA.service.sendPrompt("one"); // 0.02 spent: under the cap
    await tabB.service.sendPrompt("two"); // allowed: 0.02 < 0.03 at send time; 0.04 spent after it
    expect(Object.values(shared.spendLedger.days).reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(0.04, 6);

    await tabA.service.sendPrompt("three"); // blocked by the total, though this conversation spent only 0.02
    expect(tabA.service.getError()).toMatch(/across all conversations/i);
    expect(tabA.service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("says so in the console when the spend ledger cannot be saved (the total would reset after a restart)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const tab = makeService(
      scriptedCostStreamFn([{ content: [{ type: "text", text: "ok" }], stopReason: "stop", costTotal: 0.02 }]),
      undefined,
      undefined,
      undefined,
      undefined,
      async () => { throw new Error("disk full"); },
    );
    tab.settings.spendLedger = { days: {} };
    await tab.service.sendPrompt("one");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn.mock.calls.flat().join(" ")).toContain("could not save the spend ledger");
    warn.mockRestore();
  });

  it("keeps counting spend after a conversation is deleted", async () => {
    const tab = makeService(scriptedCostStreamFn([{ content: [{ type: "text", text: "ok" }], stopReason: "stop", costTotal: 0.02 }]));
    tab.settings.spendLedger = { days: {} };
    tab.settings.notifications = { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0.01 };
    await tab.service.sendPrompt("one");
    await tab.service.newSession(); // the old conversation's messages are gone from this tab
    expect(tab.service.getSessionUsage().cost?.total ?? 0).toBe(0);
    await tab.service.sendPrompt("two");
    expect(tab.service.getError()).toMatch(/across all conversations/i);
  });

  it("aborts an in-flight turn once the running turn crosses the spend cap", async () => {
    // Turn 1 is a tool call that already costs 0.02 (> the 0.01 cap); the loop
    // must abort after that turn instead of proceeding to a second turn.
    const stream = scriptedCostStreamFn([
      { content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "n.md", content: "x" } }], stopReason: "toolUse", costTotal: 0.02 },
      { content: [{ type: "text", text: "should not run" }], stopReason: "stop", costTotal: 0.02 },
    ]);
    const { service, settings } = makeService(stream, async () => ({ approved: true, remember: false }));
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("go"); // cost is 0 at send time, so the turn starts
    // The "stopped this turn" wording is only produced by the in-flight
    // enforceSpendCap path (the pre-send block uses different wording), so this
    // proves the cap fired mid-run and aborted the agent.
    expect(service.getError()).toMatch(/stopped this turn/i);
  });

  it("a cap reached after a reply with tool calls lets every tool finish, then stops before the next model call", async () => {
    const calls = ["c1", "c2", "c3"].map((id) => ({ type: "toolCall" as const, id, name: "current_time", arguments: {} }));
    const stream = scriptedCostStreamFn([
      { content: calls, stopReason: "toolUse", costTotal: 0.02 },
      { content: [{ type: "text", text: "must not run" }], stopReason: "stop", costTotal: 0.02 },
    ]);
    const { service, settings } = makeService(stream, async () => ({ approved: true, remember: false }));
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("go");

    const messages = service.getMessages();
    // Tools cost no model tokens: all three ran and every call has a result (none cut, none "Operation aborted").
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(results.some((message) => (message as { isError?: boolean }).isError)).toBe(false);
    // The next model request was not made, and the cap message is the one error.
    expect(JSON.stringify(messages)).not.toContain("must not run");
    expect(service.getError()).toMatch(/Spend cap of \$0\.01 reached/);
    // The cut request leaves no raw abort text behind (no `throwIfAborted`, nothing for a Retry button).
    expect(messages.some((message) => Boolean((message as { errorMessage?: string }).errorMessage))).toBe(false);
  });

  it("the all-conversations cap also lets every started tool finish, then stops before the next model call", async () => {
    const calls = ["c1", "c2", "c3"].map((id) => ({ type: "toolCall" as const, id, name: "current_time", arguments: {} }));
    const stream = scriptedCostStreamFn([
      { content: calls, stopReason: "toolUse", costTotal: 0.02 },
      { content: [{ type: "text", text: "must not run" }], stopReason: "stop", costTotal: 0.02 },
    ]);
    const { service, settings } = makeService(stream, async () => ({ approved: true, remember: false }));
    settings.spendLedger = { days: {} };
    settings.notifications = { enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: 0.01 };

    await service.sendPrompt("go");

    const messages = service.getMessages();
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(results.some((message) => (message as { isError?: boolean }).isError)).toBe(false);
    expect(JSON.stringify(messages)).not.toContain("must not run");
    expect(service.getError()).toMatch(/across all conversations/i);
    expect(messages.some((message) => Boolean((message as { errorMessage?: string }).errorMessage))).toBe(false);
  });

});
