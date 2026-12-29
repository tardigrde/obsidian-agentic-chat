import { describe, expect, it, vi } from "vitest";
import { refreshCapabilities } from "../../../src/llm/capability-store";
import { costOf, makeGatewayService, wireUserTexts } from "../../support/agent-service-harness";
import { held, text, tools } from "../../support/fake-gateway";

/** 1000 prompt + 500 completion tokens: $0.02 at the fake gateway's listed price (`costOf`). */
const USAGE = { prompt_tokens: 1000, completion_tokens: 500 };
const SPENT = costOf(USAGE);
const TOTAL_CAP = (usd: number) => ({ enabled: true, costAlertUsd: 0, costCapUsd: 0, totalCapUsd: usd });

describe("AgentService", () => {
  it("clears queued steering when the spend cap stops a run", async () => {
    const { service, settings, gateway } = await makeGatewayService({
      turns: [held(text("first answer", { usage: USAGE })), text("second answer")],
      settings: { notifications: { ...TOTAL_CAP(0), costCapUsd: 0.01 } },
    });

    const run = service.sendPrompt("initial request");
    await gateway.waitForRequests(1);
    await service.steerPrompt("stale steering");

    gateway.release();
    await run;
    expect(service.isStreaming()).toBe(false);
    expect(service.getError()).toMatch(/stopped this turn/i);

    // Raise the cap and send again. Any queued stop-time messages would be
    // drained into this run's context; a stop must leave the queue empty.
    settings.notifications.costCapUsd = 1;
    await service.sendPrompt("fresh request");
    expect(gateway.chatRequests).toHaveLength(2);
    expect(wireUserTexts(gateway.chatRequests[1]?.body)).toEqual(["initial request", "fresh request"]);
  });

  it("counts every profile toward the same caps (#673)", async () => {
    for (const kind of ["conversation", "total"]) {
      await spendsAcrossProfiles(kind, "openai-compatible", "work");
      await spendsAcrossProfiles(kind, "work", "openai-compatible");
    }
  });

  async function spendsAcrossProfiles(kind: string, first: string, second: string): Promise<void> {
    const work = { name: "Work", provider: "openai-compatible" as const, baseUrl: "https://work.example.com/v1", baseUrlCredentials: "", apiFormat: "chat-completions" as const, apiKey: "work-key", model: "fake-model", contextWindow: 0, thinkingLevel: "default" as const };
    const cap = kind === "total" ? TOTAL_CAP(0.01) : { ...TOTAL_CAP(0), costCapUsd: 0.01 };
    const { service, gateway } = await makeGatewayService({
      turns: [text("paid", { usage: USAGE }), text("must not run")],
      settings: { profiles: { work }, notifications: cap, spendLedger: { days: {} } },
    });
    await refreshCapabilities("openai-compatible", work.baseUrl, "fake-model");
    await service.setActiveModel(first, "fake-model");
    await service.sendPrompt("one");
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);
    await service.setActiveModel(second, "fake-model");
    await service.sendPrompt("two");
    expect(service.promptBlockReason(), `${kind}: ${first} then ${second}`).toMatch(/Spend cap of .* reached/);
    expect(gateway.chatRequests).toHaveLength(1);
  }

  it("SON-2: a rewind to zero keeps the conversation cost and the spend cap, across a reload", async () => {
    const tab = await makeGatewayService({ turns: [text("ok", { usage: USAGE }), text("must not run")] });
    tab.settings.notifications.costCapUsd = 0.01;
    await tab.service.sendPrompt("one");
    expect(tab.service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);

    await tab.service.truncateMessages(0);
    expect(tab.service.getMessages()).toHaveLength(0);
    expect(tab.service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);

    const path = tab.service.getSessionInfo()?.path as string;
    const reloaded = await makeGatewayService({ turns: [], sharedGateway: tab.gateway, adapter: tab.adapter, settings: tab.settings });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);
    await reloaded.service.sendPrompt("two");
    expect(reloaded.service.getError()).toMatch(/spend cap/i);
    expect(tab.gateway.chatRequests).toHaveLength(1);
    await tab.service.dispose();
    await reloaded.service.dispose();
  });

  it("getSessionUsage reads a rewound session's carried usage from the header, not a rebuilt context", async () => {
    const tab = await makeGatewayService({ turns: [text("ok", { usage: USAGE })] });
    await tab.service.sendPrompt("one");
    await tab.service.truncateMessages(0);

    const build = vi.spyOn(tab.sessionManager, "buildSessionContext");
    expect(tab.service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);
    expect(build).not.toHaveBeenCalled();
    build.mockRestore();
    await tab.service.dispose();
  });

  it("blocks new turns once the spend cap per conversation is reached", async () => {
    const { service, settings, gateway } = await makeGatewayService({ turns: [text("ok", { usage: USAGE }), text("must not run")] });
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("one"); // allowed: cost is 0 at send time
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);

    await service.sendPrompt("two"); // blocked: the spend already reached the cap
    expect(service.getError()).toMatch(/spend cap/i);
    // The blocked prompt never ran, so only the first turn's two messages exist.
    expect(service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(gateway.chatRequests).toHaveLength(1);
  });

  it("counts spend across conversations and blocks every tab at the all-conversations cap", async () => {
    const tabA = await makeGatewayService({ turns: [text("ok", { usage: USAGE }), text("ok", { usage: USAGE }), text("must not run")] });
    // Two tabs of one plugin share one gateway, one settings object and one ledger.
    const tabB = await makeGatewayService({ turns: [], sharedGateway: tabA.gateway });
    const shared = tabA.settings;
    shared.notifications = TOTAL_CAP(0.03);
    shared.spendLedger = { days: {} };
    tabB.settings.notifications = shared.notifications;
    tabB.settings.spendLedger = shared.spendLedger;

    await tabA.service.sendPrompt("one"); // 0.02 spent: under the cap
    await tabB.service.sendPrompt("two"); // allowed: 0.02 < 0.03 at send time; 0.04 spent after it
    expect(Object.values(shared.spendLedger.days).reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(2 * SPENT, 6);

    await tabA.service.sendPrompt("three"); // blocked by the total, though this conversation spent only 0.02
    expect(tabA.service.getError()).toMatch(/across all conversations/i);
    expect(tabA.service.getMessages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(tabA.gateway.chatRequests).toHaveLength(2);
  });

  it("says so in the console when the spend ledger cannot be saved (the total would reset after a restart)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const tab = await makeGatewayService({
      turns: [text("ok", { usage: USAGE })],
      saveSettings: async () => {
        throw new Error("disk full");
      },
    });
    tab.settings.spendLedger = { days: {} };
    await tab.service.sendPrompt("one");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn.mock.calls.flat().join(" ")).toContain("could not save the spend ledger");
    warn.mockRestore();
  });

  it("counts a paid reply once when its session write fails, saved later or never", async () => {
    for (const failures of [1, Number.POSITIVE_INFINITY]) {
      const tab = await makeGatewayService({ turns: [text("ok", { usage: USAGE }), text("must not run")] });
      tab.settings.spendLedger = { days: {} };
      tab.settings.notifications = TOTAL_CAP(0.01);
      const append = tab.sessionManager.appendMessage.bind(tab.sessionManager);
      let left = failures;
      vi.spyOn(tab.sessionManager, "appendMessage").mockImplementation(async (message) => {
        if (message.role === "assistant" && left-- > 0) throw new Error("disk full");
        return append(message);
      });
      await tab.service.sendPrompt("one");
      expect(Object.values(tab.settings.spendLedger.days).reduce((sum, usd) => sum + usd, 0), `${failures} failed writes`).toBeCloseTo(SPENT, 6);
      await tab.service.newSession();
      await tab.service.sendPrompt("two");
      expect(tab.service.getError()).toMatch(/across all conversations/i);
      expect(tab.gateway.chatRequests).toHaveLength(1);
    }
  });

  it("keeps counting spend after a conversation is deleted", async () => {
    const tab = await makeGatewayService({ turns: [text("ok", { usage: USAGE }), text("must not run")] });
    tab.settings.spendLedger = { days: {} };
    tab.settings.notifications = TOTAL_CAP(0.01);
    await tab.service.sendPrompt("one");
    await tab.service.newSession(); // the old conversation's messages are gone from this tab
    expect(tab.service.getSessionUsage().cost?.total ?? 0).toBe(0);
    await tab.service.sendPrompt("two");
    expect(tab.service.getError()).toMatch(/across all conversations/i);
    expect(tab.gateway.chatRequests).toHaveLength(1);
  });

  it("aborts an in-flight turn once the running turn crosses the spend cap", async () => {
    // Turn 1 is a tool call that already costs 0.02 (> the 0.01 cap); the loop
    // must abort after that turn instead of proceeding to a second turn.
    const { service, settings, gateway } = await makeGatewayService({
      turns: [tools([{ name: "write", args: { path: "n.md", content: "x" }, id: "c1" }], { usage: USAGE }), text("should not run", { usage: USAGE })],
    });
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("go"); // cost is 0 at send time, so the turn starts
    // The "stopped this turn" wording is only produced by the in-flight
    // enforceSpendCap path (the pre-send block uses different wording), so this
    // proves the cap fired mid-run and aborted the agent.
    expect(service.getError()).toMatch(/stopped this turn/i);
    expect(gateway.chatRequests).toHaveLength(1);
  });

  it("a cap reached after a reply with tool calls lets every tool finish, then stops before the next model call", async () => {
    const calls = ["c1", "c2", "c3"].map((id) => ({ name: "current_time", args: {}, id }));
    const { service, settings, gateway } = await makeGatewayService({ turns: [tools(calls, { usage: USAGE }), text("must not run", { usage: USAGE })] });
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("go");

    const messages = service.getMessages();
    // Tools cost no model tokens: all three ran and every call has a result (none cut, none "Operation aborted").
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(results.some((message) => (message as { isError?: boolean }).isError)).toBe(false);
    // The next model request was not made, and the cap message is the one error.
    expect(JSON.stringify(messages)).not.toContain("must not run");
    expect(gateway.chatRequests).toHaveLength(1);
    expect(service.getError()).toMatch(/Spend cap of \$0\.01 reached/);
    // The cut request leaves no raw abort text behind (no `throwIfAborted`, nothing for a Retry button).
    expect(messages.some((message) => Boolean((message as { errorMessage?: string }).errorMessage))).toBe(false);
  });

  it("the all-conversations cap also lets every started tool finish, then stops before the next model call", async () => {
    const calls = ["c1", "c2", "c3"].map((id) => ({ name: "current_time", args: {}, id }));
    const { service, settings, gateway } = await makeGatewayService({ turns: [tools(calls, { usage: USAGE }), text("must not run", { usage: USAGE })] });
    settings.spendLedger = { days: {} };
    settings.notifications = TOTAL_CAP(0.01);

    await service.sendPrompt("go");

    const messages = service.getMessages();
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(results.some((message) => (message as { isError?: boolean }).isError)).toBe(false);
    expect(JSON.stringify(messages)).not.toContain("must not run");
    expect(gateway.chatRequests).toHaveLength(1);
    expect(service.getError()).toMatch(/across all conversations/i);
    expect(messages.some((message) => Boolean((message as { errorMessage?: string }).errorMessage))).toBe(false);
  });

  it("a reply that crosses the cap starts no subagent and bills no child request (SC-1, #578)", async () => {
    const calls = ["c1", "c2"].map((id) => ({ name: "subagent", args: { agent: "explorer", task: `task ${id}` }, id }));
    const { service, settings, gateway } = await makeGatewayService({
      turns: [tools(calls, { usage: USAGE }), text("child must not run", { usage: USAGE }), text("child must not run", { usage: USAGE })],
    });
    settings.notifications.costCapUsd = 0.01;

    await service.sendPrompt("Use two subagents");
    // A started child runs in the background: wait until none runs before counting requests.
    await vi.waitFor(() => expect(service.hasRunningSubagents()).toBe(false));

    // Only the parent's reply was billed: no child model request was made.
    expect(gateway.chatRequests).toHaveLength(1);
    expect(service.getSessionUsage().cost?.total).toBeCloseTo(SPENT, 6);
    // Each call has a result that says why nothing started.
    const results = service.getMessages().filter((message) => message.role === "toolResult") as Array<{ isError: boolean; content: Array<{ text?: string }> }>;
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.content.map((part) => part.text ?? "").join("")).toMatch(/Spend cap of \$0\.01 reached/);
    }
  });

  it("a billed turn on one model does not silence the unknown-price warning for a switched-to unpriced model", async () => {
    const { Notice } = await import("obsidian");
    const instances = (Notice as unknown as { instances: Array<{ message: string }> }).instances;
    instances.length = 0;
    const { service } = await makeGatewayService({
      provider: "openrouter",
      turns: [text("ok", { usage: { ...USAGE, cost: 0.02 } }), text("ok again")],
      settings: { notifications: { ...TOTAL_CAP(0), costCapUsd: 5 } },
    });

    await service.sendPrompt("one");
    // Setup guard: the first turn really is provider-billed, which is what
    // suppresses the warning for every later model today.
    const billed = service.getMessages().some((message) => message.role === "assistant" && message.usage?.cost.totalFromProvider === true);
    expect(billed).toBe(true);

    instances.length = 0;
    await service.setActiveModel("openrouter", "unpriced-model");
    expect(service.isSessionPriceUnknown()).toBe(true);
    await service.sendPrompt("two");

    const texts = instances.map((notice) => notice.message);
    expect(texts.some((text) => text.includes("unpriced-model") && text.includes("spend limits cannot stop this conversation"))).toBe(true);
  });

  it("warns once when a spend cap cannot count an unpriced model (#625 agent review)", async () => {
    const { Notice } = await import("obsidian");
    const instances = (Notice as unknown as { instances: Array<{ message: string }> }).instances;
    instances.length = 0;
    const { service } = await makeGatewayService({
      turns: [text("ok"), text("ok again")],
      settings: {
        openaiCompatibleModel: "unpriced-model",
        notifications: { ...TOTAL_CAP(0), costCapUsd: 5 },
      },
    });
    await service.sendPrompt("one");
    await service.sendPrompt("two");
    const texts = instances.map((notice) => notice.message);
    expect(texts.filter((text) => text.includes("spend limits cannot stop this conversation"))).toHaveLength(1);
    expect(texts.some((text) => text.includes("unpriced-model"))).toBe(true);
  });

  it("does not bill a second compaction chunk once the first chunk crosses the per-conversation cap", async () => {
    // Two cheap turns, then a manual compaction whose first summary chunk
    // alone crosses the $0.01 cap. Chunk 1's cost reaches the
    // all-conversations ledger at once but not this conversation's total
    // (it lands there only when the summary commits), so the between-chunk
    // cap check must account for the in-flight summary usage.
    const SMALL = { prompt_tokens: 100, completion_tokens: 100 };
    const SUMMARY = { prompt_tokens: 2000, completion_tokens: 300 };
    const { service, settings, gateway } = await makeGatewayService({
      provider: "openai-compatible",
      turns: [
        text("ok", { usage: SMALL }),
        text("ok", { usage: SMALL }),
        text("Summary chunk.", { usage: SUMMARY }),
        text("Summary chunk.", { usage: SUMMARY }),
        text("Summary chunk.", { usage: SUMMARY }),
        text("Summary chunk.", { usage: SUMMARY }),
        text("must not run", { usage: SUMMARY }),
      ],
      settings: { openaiCompatibleContextWindow: 30_000 },
    });
    settings.notifications.costCapUsd = 0.01;
    settings.spendLedger = { days: {} };

    await service.sendPrompt(`first ${"word ".repeat(20_000)}`);
    await service.sendPrompt(`second ${"word ".repeat(20_000)}`);
    const result = await service.compactNow();

    expect(gateway.chatRequests).toHaveLength(3);
    expect(result.compacted).toBe(false);
  });
});
