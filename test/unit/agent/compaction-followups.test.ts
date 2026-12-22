import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentService } from "../../../src/agent/agent-service";
import type { SubagentReportDelivery } from "../../../src/agent/subagent-reports";
import type { SubagentReport } from "../../../src/tools/subagent-tool";
import { AgentConversationCompaction } from "../../../src/agent/conversation-compaction";
import { clearPricingCacheForTests } from "../../../src/llm/pricing-cache";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { makeGatewayService } from "../../support/agent-service-harness";
import { text } from "../../support/fake-gateway";

beforeEach(() => clearPricingCacheForTests());
afterEach(() => clearPricingCacheForTests());

const reports = (service: AgentService): SubagentReportDelivery => (service as unknown as { reports: SubagentReportDelivery }).reports;

const report = {
  childId: "sa-1",
  agent: "explorer",
  toolCallId: "call-1",
  text: "findings",
  details: { children: [{ status: "done" }] },
} as unknown as SubagentReport;

/** Two turns, then a /compact whose summary call waits until the test lets it go. */
async function heldCompaction() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const summarizing = new Promise<void>((resolve) => (started = resolve));
  const tab = await makeGatewayService({
    turns: [text("First answer."), text("Second answer."), text("Report read.")],
    settings: { openaiCompatibleContextWindow: 128_000 },
    summarize: async () => {
      started();
      await gate;
      return "Short summary.";
    },
  });
  await tab.service.sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
  await tab.service.sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);
  const run = tab.service.compactNow();
  await summarizing;
  return { tab, run, release };
}

const settled = () => new Promise<void>((resolve) => window.setTimeout(resolve, 20));

describe("manual /compact under Stop, a report, and a chat switch", () => {
  it("a Stop while the record waits to be written changes nothing and saves the stopped card", async () => {
    const tab = await makeGatewayService({
      turns: [text("First answer."), text("Second answer.")],
      settings: { openaiCompatibleContextWindow: 128_000 },
      summarize: async () => "Short summary.",
    });
    await tab.service.sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
    await tab.service.sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);
    const before = JSON.stringify(tab.service.getMessages());
    const append = tab.sessionManager.appendCompaction.bind(tab.sessionManager);
    tab.sessionManager.appendCompaction = async (...args) => {
      tab.service.abort();
      return append(...args);
    };

    const result = await tab.service.compactNow();

    expect(result).toMatchObject({ compacted: false, reason: "aborted" });
    expect(JSON.stringify(tab.service.getMessages())).toBe(before);
    const kinds = tab.service.getChatTranscript().items.map((item) => item.kind);
    expect(kinds).not.toContain("compaction");
    expect(kinds).toContain("notice");
    await tab.service.dispose();
  });

  it("Stop on /compact does not hold back a subagent's report", async () => {
    const { tab, run, release } = await heldCompaction();
    tab.service.abort();
    release();
    await run;
    expect(reports(tab.service).isPaused).toBe(false);
    await tab.service.dispose();
  });

  it("a subagent report that arrives during /compact starts its turn only after it", async () => {
    const { tab, run, release } = await heldCompaction();
    const requests = tab.gateway.requests.length;

    reports(tab.service).deliver(report);
    await settled();
    expect(tab.gateway.requests.length).toBe(requests);
    expect(tab.service.isStreaming()).toBe(false);

    release();
    expect(await run).toMatchObject({ compacted: true });
    await expect.poll(() => tab.gateway.requests.length).toBe(requests + 1);
    await tab.service.dispose();
  });

  it("Stop on /compact keeps the turn of a report that arrived during it", async () => {
    const { tab, run, release } = await heldCompaction();
    const requests = tab.gateway.requests.length;
    reports(tab.service).deliver(report);
    await settled();
    tab.service.abort();
    release();
    await run;
    await expect.poll(() => tab.gateway.requests.length).toBe(requests + 1);
    await tab.service.dispose();
  });

  it("a model picked during /compact applies to the turn of a waiting report", async () => {
    const { tab, run, release } = await heldCompaction();
    const before = tab.gateway.chatRequests.length;
    reports(tab.service).deliver(report);
    await tab.service.setActiveModel("openai-compatible", "picked/model");
    release();
    await run;
    await expect.poll(() => tab.gateway.chatRequests.length).toBe(before + 1);
    expect(tab.gateway.chatRequests.at(-1)?.body?.model).toBe("picked/model");
    await tab.service.dispose();
  });

  it("records no skipped pass in a chat that was swapped in while it ran", async () => {
    let token = 1;
    const recorded: string[] = [];
    const compaction = new AgentConversationCompaction({
      getAgent: () => ({ state: { messages: [], model: { contextWindow: 128_000 } } }) as never,
      getSettings: () => DEFAULT_SETTINGS,
      session: { getSessionToken: () => token, getBinding: () => ({ expectedPath: "a", expectedGeneration: 0 }) },
      runtime: {
        compact: async () => null,
        compactWithResult: async () => {
          token = 2;
          return { status: "skipped", reason: "no_gain", message: "Nothing compacted.", costUsd: 0.01 };
        },
      },
      audit: { record: async (event) => void recorded.push((event as { action: string }).action) },
      getOverheadTokens: () => 0,
      setError: () => {},
    });

    await compaction.runManual();

    expect(recorded).toEqual(["start"]);
  });
});
