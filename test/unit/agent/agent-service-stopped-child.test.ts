import type { ObsidianSessionManager } from "../../../src/session/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { costOf, makeGatewayService, seedOpenRouterWindow, type GatewayServiceOptions } from "../../support/agent-service-harness";
import { hang, onlyWhen, text, tool } from "../../support/fake-gateway";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";

const PROMPT = "Use a subagent to map the vault";
const has = (body: Record<string, unknown> | undefined, needle: string): boolean => JSON.stringify(body ?? {}).includes(needle);
const PARENT = { prompt_tokens: 10, completion_tokens: 5 };
const CHILD = { prompt_tokens: 400, completion_tokens: 100 };
const ANSWER = { prompt_tokens: 30, completion_tokens: 9 };
const BILLED_TOKENS = [PARENT, CHILD, ANSWER].reduce((total, usage) => total + usage.prompt_tokens + usage.completion_tokens, 0);

type StartOptions = Pick<GatewayServiceOptions, "summarize" | "provider" | "settings">;

/** A parent that starts one child; the child bills one call, then its next request never answers. */
async function startStuckChild(options: StartOptions = {}) {
  const tab = await makeGatewayService({
    ...options,
    turns: [
      onlyWhen((body) => has(body, PROMPT) && !has(body, "Started subagent"), tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1", usage: PARENT })),
      onlyWhen((body) => !has(body, PROMPT) && !has(body, "child-c1"), tool("current_time", {}, { id: "child-c1", usage: CHILD })),
      onlyWhen((body) => !has(body, PROMPT) && has(body, "child-c1"), hang()),
      onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent") && !has(body, "Thanks"), text("Started it.", { usage: ANSWER })),
      onlyWhen((body) => has(body, "Thanks"), text("Understood.", { usage: ANSWER })),
    ],
  });
  await tab.service.sendPrompt(PROMPT);
  // The child's first call is billed live, while it still runs.
  await vi.waitFor(() => expect(tab.service.getSessionUsage().totalTokens).toBe(BILLED_TOKENS));
  expect(tab.service.hasRunningSubagents()).toBe(true);
  return tab;
}

beforeEach(() => seedOpenRouterWindow("test/compaction-model"));
afterEach(() => clearPricingCacheForTests());

describe("a stopped subagent (#578 SC-4)", () => {
  it("keeps its spend in the conversation total after a reload", async () => {
    const { service, adapter, settings, gateway } = await startStuckChild();
    const spent = service.getSessionUsage().cost.total;
    const path = service.getSessionInfo()?.path as string;

    service.abortSubagentChild("sa-1");
    // Its report waits for the next user message; the session records the stop meanwhile.
    await vi.waitFor(async () => expect((await adapter.read(path)).includes('"agent_problem"')).toBe(true));
    expect(service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
    await service.dispose();

    const reloaded = await makeGatewayService({ turns: [], sharedGateway: gateway, adapter, settings });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
    const [problem] = reloaded.service.agentProblems();
    expect(problem).toMatchObject({ category: "child_aborted", toolCallId: "call-1", childId: "sa-1", agent: "explorer", summary: "Stopped by user" });
    expect((problem as { usage?: { costUsd: number } }).usage?.costUsd).toBeCloseTo(costOf(CHILD), 10);
  });

  it("keeps the spend of a child still running when its tab closes (an Obsidian reload)", async () => {
    const { service, adapter, settings, gateway } = await startStuckChild();
    const spent = service.getSessionUsage().cost.total;
    const path = service.getSessionInfo()?.path as string;

    await service.dispose();
    // No poll: dispose resolves only once the stopped child's record is durable.
    expect((await adapter.read(path)).includes('"agent_problem"')).toBe(true);

    const reloaded = await makeGatewayService({ turns: [], sharedGateway: gateway, adapter, settings });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
    // The user did not stop it: the row says the chat closed, not "Stopped by user".
    expect(reloaded.service.agentProblems()[0]).toMatchObject({ summary: "Stopped: the chat was closed or reloaded before it finished." });
  });

  it("dispose does not hang on a child that ignores Stop", async () => {
    const { service } = await startStuckChild();
    const { registry } = (service as unknown as { subagents: { registry: { whenIdle(): Promise<void> } } }).subagents;
    vi.spyOn(registry, "whenIdle").mockReturnValue(new Promise<void>(() => undefined));
    let disposed = false;
    vi.useFakeTimers();
    try {
      void service.dispose().then(() => { disposed = true; });
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    expect(disposed).toBe(true);
  });

  it("dispose resolves only after a stopped child's record is durable", async () => {
    const { service, adapter } = await startStuckChild();
    const path = service.getSessionInfo()?.path as string;

    // Hold only the `agent_problem` append: the record lands in the file
    // solely when the gate opens, whenever the child settles.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const originalAppend = adapter.append.bind(adapter);
    adapter.append = async (appendPath: string, data: string) => {
      if (appendPath === path && data.includes('"agent_problem"')) await gate;
      return originalAppend(appendPath, data);
    };

    const disposing = service.dispose();
    let settledWhileGated = false;
    let durableWhileGated = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        disposing.then(() => "settled" as const),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 3000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (outcome === "settled") {
        settledWhileGated = true;
        durableWhileGated = (await adapter.read(path)).includes('"agent_problem"');
      }
    } finally {
      release();
    }
    await disposing;
    const durableAfter = (await adapter.read(path)).includes('"agent_problem"');
    expect(settledWhileGated ? durableWhileGated : durableAfter).toBe(true);
  });

  it("a child stopped by a session switch still records its spend in the old session", async () => {
    const { service, adapter, settings, gateway } = await startStuckChild();
    const spent = service.getSessionUsage().cost.total;
    const path = service.getSessionInfo()?.path as string;

    await service.newSession();
    await vi.waitFor(async () => expect((await adapter.read(path)).includes('"agent_problem"')).toBe(true), { timeout: 2000, interval: 10 });

    const newPath = service.getSessionInfo()?.path as string;
    expect(newPath).not.toBe(path);
    expect((await adapter.read(newPath)).includes('"agent_problem"')).toBe(false);

    const reloaded = await makeGatewayService({ turns: [], sharedGateway: gateway, adapter, settings });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(spent, 10);
  });

  it("a child that settles after the session moved, before the tab cleared it, records in its own session", async () => {
    const { service, adapter, settings } = await startStuckChild();
    const path = service.getSessionInfo()?.path as string;
    const { sessionManager } = service as unknown as { sessionManager: ObsidianSessionManager };

    // The pointer moves first; activation (which clears the children) has not run yet.
    await sessionManager.createSession({ provider: settings.provider, modelId: "m", thinkingLevel: "off" });
    service.abortSubagentChild("sa-1");

    await vi.waitFor(async () => expect((await adapter.read(path)).includes('"agent_problem"')).toBe(true), { timeout: 2000, interval: 10 });
    expect((await adapter.read(sessionManager.getActiveSessionInfo().path)).includes('"agent_problem"')).toBe(false);
  });

  it("counts the spend once when the stopped child's report reaches the transcript", async () => {
    const tab = await startStuckChild();
    const spent = tab.service.getSessionUsage().cost.total;
    const path = tab.service.getSessionInfo()?.path as string;
    tab.service.abortSubagentChild("sa-1");
    await vi.waitFor(async () => expect((await tab.adapter.read(path)).includes('"agent_problem"')).toBe(true));

    // The next user message carries the waiting report into the transcript.
    await tab.service.sendPrompt("Thanks");
    const entries = parseSessionEntries(await tab.adapter.read(path));
    expect(entries.some((entry) => entry.type === "message" && JSON.stringify(entry.message).includes("<subagent_report"))).toBe(true);
    expect(tab.service.getSessionUsage().cost.total).toBeCloseTo(spent + costOf(ANSWER), 10);

    const reloaded = await makeGatewayService({ turns: [], sharedGateway: tab.gateway, adapter: tab.adapter, settings: tab.settings });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(spent + costOf(ANSWER), 10);
  });

  it("counts the spend once after compaction folds the stopped child's report", async () => {
    const tab = await startStuckChild({
      summarize: async () => "Summary of earlier turns.",
      provider: "openrouter",
      settings: { openrouterModel: "test/compaction-model" },
    });
    const path = tab.service.getSessionInfo()?.path as string;
    tab.service.abortSubagentChild("sa-1");
    await vi.waitFor(async () => expect((await tab.adapter.read(path)).includes('"agent_problem"')).toBe(true));

    // The report lands, counts once, and the next compaction folds it into a summary.
    await tab.service.sendPrompt("Thanks");
    const before = tab.service.getSessionUsage().totalTokens;
    const compacted = await tab.service.compactNow();
    expect(compacted.compacted).toBe(true);
    // The summary carries the report's spend; the problem must not add it again.
    expect(tab.service.getSessionUsage().totalTokens).toBe(before);

    const reloaded = await makeGatewayService({ turns: [], sharedGateway: tab.gateway, adapter: tab.adapter, settings: tab.settings });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().totalTokens).toBe(before);
  });
});
