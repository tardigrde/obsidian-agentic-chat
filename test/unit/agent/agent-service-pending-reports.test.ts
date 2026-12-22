import { describe, expect, it, vi } from "vitest";
import { attemptAsync } from "../support/attempt";
import { makeGatewayService, costOf } from "../../support/agent-service-harness";
import { fail, hang, held, onlyWhen, text, tool, type GatewayTurn, type Usage } from "../../support/fake-gateway";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { failedLastTurnIndex } from "../../../src/agent/message-content";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

const PROMPT = "Use a subagent to map the vault";
const FINDINGS = "Child findings XYZ";
const has = (body: Record<string, unknown> | undefined, needle: string): boolean =>
  JSON.stringify(body ?? {}).includes(needle);
const PARENT = { prompt_tokens: 10, completion_tokens: 5 };
const CHILD_1 = { prompt_tokens: 600, completion_tokens: 200 };
const CHILD_2 = { prompt_tokens: 400, completion_tokens: 100 };
const ANSWER = { prompt_tokens: 30, completion_tokens: 9 };

const tokens = (usage: Usage): number => usage.prompt_tokens + usage.completion_tokens;

function reportQueue(service: unknown) {
  return (service as { reports: { pendingCount: number; pendingMessages(): AgentMessage[]; isPaused: boolean } }).reports;
}

/**
 * A parent that dispatched one child is stopped while the child's final call
 * is held; the child then finishes, so its report waits for the next prompt.
 */
async function pausedReport(extraTurns: GatewayTurn[] = []) {
  const tab = await makeGatewayService({
    turns: [
      onlyWhen(
        (body) => has(body, PROMPT) && !has(body, "Started subagent"),
        tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1", usage: PARENT }),
      ),
      onlyWhen(
        (body) => !has(body, PROMPT) && !has(body, "child-c1"),
        tool("current_time", {}, { id: "child-c1", usage: CHILD_1 }),
      ),
      onlyWhen(
        (body) => has(body, PROMPT) && has(body, "Started subagent"),
        text("Started it.", { usage: ANSWER }),
      ),
      onlyWhen(
        (body) => !has(body, PROMPT) && has(body, "child-c1"),
        held(text(FINDINGS, { usage: CHILD_2 })),
      ),
      ...extraTurns,
    ],
  });
  await tab.service.sendPrompt(PROMPT);
  await tab.gateway.waitForRequests(4);
  // User Stop on the parent, then the child finishes: its report waits for the next prompt.
  tab.service.abort();
  tab.gateway.release();
  await vi.waitFor(() => expect(reportQueue(tab.service).pendingCount).toBe(1));
  await vi.waitFor(() => expect(tab.service.hasRunningSubagents()).toBe(false));
  return tab;
}

describe("G7: a waiting subagent report survives a reload (A02-M5)", () => {
  it("saves the report and spend, starts no turn on load, and delivers it with the next prompt exactly once", async () => {
    const ANSWER_NEXT = { prompt_tokens: 20, completion_tokens: 7 };
    const tab = await pausedReport([
      onlyWhen((body) => has(body, "Next question"), text("Answer after report.", { usage: ANSWER_NEXT })),
    ]);
    const spent = tab.service.getSessionUsage().totalTokens;
    expect(spent).toBeGreaterThan(0);
    const path = tab.service.getSessionInfo()?.path as string;
    const entries = parseSessionEntries(await tab.adapter.read(path));
    expect(entries.some((entry) => entry.type === "pending_report" && JSON.stringify(entry).includes(FINDINGS))).toBe(true);
    // Still waiting: not in the transcript until the next prompt.
    expect(JSON.stringify(tab.service.getMessages())).not.toContain(FINDINGS);
    expect(entries.some((entry) => entry.type === "message" && JSON.stringify(entry).includes(FINDINGS))).toBe(false);

    await tab.service.dispose();
    const requestsBefore = tab.gateway.chatRequests.length;
    const reloaded = await makeGatewayService({
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloaded.service.loadSession(path);
    // Loading restores the queue; it never starts a turn by itself.
    expect(tab.gateway.chatRequests).toHaveLength(requestsBefore);
    expect(reportQueue(reloaded.service).pendingCount).toBe(1);
    expect(JSON.stringify(reloaded.service.getMessages())).not.toContain(FINDINGS);
    expect(reloaded.service.getSessionUsage().totalTokens).toBe(spent);

    await reloaded.service.sendPrompt("Next question");
    const sent = JSON.stringify(tab.gateway.chatRequests.at(-1)?.body ?? {});
    expect(sent).toContain("<subagent_report");
    expect(sent).toContain(FINDINGS);
    expect(sent).toContain("Next question");
    expect(JSON.stringify(reloaded.service.getMessages())).toContain(FINDINGS);
    const totalAfter = spent + tokens(ANSWER_NEXT);
    expect(reloaded.service.getSessionUsage().totalTokens).toBe(totalAfter);
    expect(reportQueue(reloaded.service).pendingCount).toBe(0);
    const delivered = parseSessionEntries(await tab.adapter.read(path));
    expect(delivered.some((entry) => entry.type === "message" && JSON.stringify(entry.message).includes(FINDINGS))).toBe(true);
    expect(delivered.some((entry) => entry.type === "pending_report_done")).toBe(true);

    // A second load sees a delivered report: no duplicate delivery or spend.
    const reloadedAgain = await makeGatewayService({
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloadedAgain.service.loadSession(path);
    expect(reportQueue(reloadedAgain.service).pendingCount).toBe(0);
    expect(reloadedAgain.service.getSessionUsage().totalTokens).toBe(totalAfter);
  });

  it("counts a restored report's spend once with the stopped-child problem record", async () => {
    const tab = await pausedReport();
    const path = tab.service.getSessionInfo()?.path as string;
    const expected = [PARENT, ANSWER, CHILD_1, CHILD_2].reduce((total, usage) => total + costOf(usage), 0);
    expect(tab.service.getSessionUsage().cost.total).toBeCloseTo(expected, 10);
    await tab.service.dispose();
    const reloaded = await makeGatewayService({
      turns: [],
      sharedGateway: tab.gateway,
      adapter: tab.adapter,
      settings: tab.settings,
    });
    await reloaded.service.loadSession(path);
    expect(reloaded.service.getSessionUsage().cost.total).toBeCloseTo(expected, 10);
  });

  it("loads a session with malformed stored pending reports and keeps them on disk", async () => {
    const tab = await makeGatewayService({ turns: [] });
    const info = await tab.sessionManager.createSession({
      provider: "openrouter",
      modelId: "fake-model",
      thinkingLevel: "off",
    });
    const raw = tab.adapter.files.get(info.path) ?? "";
    const entries = parseSessionEntries(raw);
    const header = entries[0];
    const leaf = entries.at(-1)?.id ?? null;
    const sessionId = header?.type === "session" ? header.id : "";
    const base = {
      type: "pending_report",
      timestamp: new Date().toISOString(),
      sessionId,
    };
    const malformed = [
      { ...base, id: "bad-null-message", parentId: leaf, message: null },
      {
        ...base,
        id: "bad-content-part",
        parentId: "bad-null-message",
        message: { role: "user", content: [null, { type: "text", text: "broken" }] },
      },
    ];
    tab.adapter.files.set(info.path, `${raw.trimEnd()}\n${malformed.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

    const reloaded = await makeGatewayService({
      turns: [],
      adapter: tab.adapter,
      settings: tab.settings,
    });
    const outcome = await attemptAsync(() => reloaded.service.loadSession(info.path));
    expect(outcome.error).toBeUndefined();
    expect(reportQueue(reloaded.service).pendingCount).toBe(0);
    const kept = tab.adapter.files.get(info.path) ?? "";
    expect(kept).toContain('"id":"bad-null-message"');
    expect(kept).toContain('"id":"bad-content-part"');
    await reloaded.service.dispose();
  });
  it("keeps the live waiting report across a rewind that preserves its dispatch after compaction", async () => {
    const tab = await makeGatewayService({ turns: [] });
    const info = await tab.sessionManager.createSession({
      provider: "openrouter",
      modelId: "fake-model",
      thinkingLevel: "off",
    });
    const message = (role: string, extra: Record<string, unknown>): AgentMessage =>
      ({ role, ...extra, timestamp: 1 }) as unknown as AgentMessage;
    const dispatch = [
      message("user", { content: [{ type: "text", text: "map the vault" }] }),
      message("assistant", {
        content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: {} }],
        stopReason: "toolUse",
      }),
      message("toolResult", {
        toolCallId: "call-1",
        toolName: "subagent",
        content: [{ type: "text", text: "Started" }],
        isError: false,
      }),
      message("user", { content: [{ type: "text", text: "latest" }] }),
    ];
    for (const entry of dispatch) await tab.sessionManager.appendMessage(entry);
    const report = message("user", {
      content: [
        {
          type: "text",
          text: '<subagent_report id="sa-1" agent="explorer" status="done" call="call-1">\nkept findings\n</subagent_report>',
        },
      ],
    });
    await tab.sessionManager.appendPendingReportTo(info.path, report);
    const summary = message("user", {
      content: [{ type: "text", text: "<conversation-summary>short</conversation-summary>" }],
    });
    await tab.sessionManager.appendCompaction(summary, 3);
    await tab.service.loadSession(info.path);
    expect(reportQueue(tab.service).pendingCount).toBe(1);

    // History index 3: the dispatch stays (summarized), the latest prompt goes.
    await tab.service.truncateMessages(3);

    expect(reportQueue(tab.service).pendingCount).toBe(1);
    await tab.service.dispose();
  });
});

describe("G7: slash commands and commands deliver a waiting report (A07-M6)", () => {
  it("sends a waiting report ahead of /init", async () => {
    const tab = await pausedReport([
      onlyWhen((body) => has(body, "Curate this vault"), text("INIT-DONE", { usage: ANSWER })),
    ]);
    await tab.service.invokeInit("marker");
    const last = JSON.stringify(tab.gateway.chatRequests.at(-1)?.body ?? {});
    expect(last).toContain("<subagent_report");
    expect(last).toContain(FINDINGS);
  });

  it("sends a waiting report ahead of # instructions", async () => {
    const tab = await pausedReport([
      onlyWhen((body) => has(body, "Prefer concise updates"), text("INSTRUCTION-DONE", { usage: ANSWER })),
    ]);
    await tab.service.invokeInstruction("Prefer concise updates.");
    const last = JSON.stringify(tab.gateway.chatRequests.at(-1)?.body ?? {});
    expect(last).toContain("<subagent_report");
    expect(last).toContain(FINDINGS);
  });

  it("sends a waiting report ahead of /agent", async () => {
    const tab = await pausedReport([
      onlyWhen((body) => has(body, "check my inbox"), text("AGENT-DONE", { usage: ANSWER })),
    ]);
    await tab.service.invokeAgent("explorer", "check my inbox");
    const last = JSON.stringify(tab.gateway.chatRequests.at(-1)?.body ?? {});
    expect(last).toContain("<subagent_report");
    expect(last).toContain(FINDINGS);
  });

  it("a command rejected by preflight keeps waiting reports paused after Stop", async () => {
    const tab = await pausedReport();
    expect(reportQueue(tab.service).isPaused).toBe(true);
    tab.settings.openaiCompatibleApiKey = "";
    tab.settings.openrouterApiKey = "";
    // A hosted gateway: a local one may run without a key (A10-M23).
    tab.settings.openaiCompatibleBaseUrl = "https://gateway.example/v1";
    await tab.service.invokeAgent("explorer", "check my inbox");
    expect(tab.service.getError()).toMatch(/API key/i);
    expect(reportQueue(tab.service).isPaused).toBe(true);
    await tab.service.dispose();
  });

  it("D7: a blocked sendPrompt keeps waiting reports paused after Stop", async () => {
    const tab = await pausedReport();
    expect(reportQueue(tab.service).isPaused).toBe(true);
    tab.settings.openaiCompatibleApiKey = "";
    tab.settings.openrouterApiKey = "";
    // A hosted gateway: a local one may run without a key (A10-M23).
    tab.settings.openaiCompatibleBaseUrl = "https://gateway.example/v1";
    await tab.service.sendPrompt("blocked prompt");
    expect(tab.service.getError()).toMatch(/API key/i);
    expect(reportQueue(tab.service).isPaused).toBe(true);
    await tab.service.dispose();
  });
});

describe("G7: Ask again keeps a running child (A07-M1)", () => {
  it("rewinds the failed reply, continues the turn, and still receives the child's report", async () => {
    const REPORT = "child findings after retry";
    const tab = await makeGatewayService({
      turns: [
        onlyWhen(
          (body) => has(body, PROMPT) && !has(body, "Started subagent"),
          tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1" }),
        ),
        onlyWhen(
          (body) => !has(body, PROMPT) && !has(body, "child-c1"),
          tool("current_time", {}, { id: "child-c1" }),
        ),
        onlyWhen(
          (body) => !has(body, PROMPT) && has(body, "child-c1"),
          held(text(REPORT, { usage: CHILD_2 })),
        ),
        onlyWhen(
          (body) => has(body, PROMPT) && has(body, "Started subagent"),
          fail(401, JSON.stringify({ error: { message: "Invalid API key" } })),
        ),
        onlyWhen(
          (body) => has(body, PROMPT) && has(body, "Started subagent"),
          text("Continued after retry.", { usage: ANSWER }),
        ),
        onlyWhen((body) => has(body, REPORT), text("Saw the report.", { usage: ANSWER })),
      ],
    });
    try {
      await tab.service.sendPrompt(PROMPT);
      await vi.waitFor(() => expect(tab.service.hasRunningSubagents()).toBe(true));
      await vi.waitFor(() => expect(tab.service.isStreaming()).toBe(false));
      const failedIndex = failedLastTurnIndex(tab.service.getMessages());
      expect(failedIndex).toBe(3);

      // The Ask again path: truncate the failed reply, then continue the kept turn.
      await tab.service.truncateMessages(failedIndex as number);
      expect(tab.service.isSubagentRunning("sa-1")).toBe(true);
      await tab.service.continueTurn();
      expect(tab.service.isSubagentRunning("sa-1")).toBe(true);

      tab.gateway.release();
      await vi.waitFor(() => expect(JSON.stringify(tab.service.getMessages())).toContain(REPORT));
      await vi.waitFor(() => expect(tab.service.isStreaming()).toBe(false));
      expect(tab.service.hasRunningSubagents()).toBe(false);
    } finally {
      await tab.service.dispose();
    }
  });

  it("an Ask again after Stop still receives a child's report during the retry", async () => {
    const REPORT = "child findings after retry";
    const tab = await makeGatewayService({
      turns: [
        onlyWhen(
          (body) => has(body, PROMPT) && !has(body, "Started subagent"),
          tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1" }),
        ),
        onlyWhen(
          (body) => !has(body, PROMPT) && !has(body, "child-c1"),
          tool("current_time", {}, { id: "child-c1" }),
        ),
        onlyWhen(
          (body) => !has(body, PROMPT) && has(body, "child-c1"),
          held(text(REPORT, { usage: CHILD_2 })),
        ),
        onlyWhen(
          (body) => has(body, PROMPT) && has(body, "Started subagent"),
          fail(401, JSON.stringify({ error: { message: "Invalid API key" } })),
        ),
        onlyWhen(
          (body) => has(body, PROMPT) && has(body, "Started subagent"),
          text("Continued after retry.", { usage: ANSWER }),
        ),
        onlyWhen((body) => has(body, REPORT), text("Saw the report.", { usage: ANSWER })),
      ],
    });
    try {
      await tab.service.sendPrompt(PROMPT);
      await vi.waitFor(() => expect(tab.service.hasRunningSubagents()).toBe(true));
      await vi.waitFor(() => expect(tab.service.isStreaming()).toBe(false));
      const failedIndex = failedLastTurnIndex(tab.service.getMessages());
      expect(failedIndex).toBe(3);
      // User Stop, then Ask again: the kept child's report arrives during the retry.
      tab.service.abort();
      await tab.service.truncateMessages(failedIndex as number);
      expect(tab.service.isSubagentRunning("sa-1")).toBe(true);
      await tab.service.continueTurn();
      tab.gateway.release();
      await vi.waitFor(() => expect(JSON.stringify(tab.service.getMessages())).toContain(REPORT));
      await vi.waitFor(() => expect(tab.service.isStreaming()).toBe(false));
      expect(tab.service.hasRunningSubagents()).toBe(false);
    } finally {
      await tab.service.dispose();
    }
  });

  it("a rejected Ask again after Stop keeps the post-Stop pause", async () => {
    const REPORT = "child findings after rejected retry";
    const tab = await makeGatewayService({
      turns: [
        onlyWhen(
          (body) => has(body, PROMPT) && !has(body, "Started subagent"),
          tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1" }),
        ),
        onlyWhen(
          (body) => !has(body, PROMPT) && !has(body, "child-c1"),
          tool("current_time", {}, { id: "child-c1" }),
        ),
        onlyWhen(
          (body) => !has(body, PROMPT) && has(body, "child-c1"),
          held(text(REPORT, { usage: CHILD_2 })),
        ),
        onlyWhen(
          (body) => has(body, PROMPT) && has(body, "Started subagent"),
          fail(401, JSON.stringify({ error: { message: "Invalid API key" } })),
        ),
        onlyWhen((body) => has(body, REPORT), text("Saw the report.", { usage: ANSWER })),
      ],
    });
    try {
      await tab.service.sendPrompt(PROMPT);
      await vi.waitFor(() => expect(tab.service.hasRunningSubagents()).toBe(true));
      await vi.waitFor(() => expect(tab.service.isStreaming()).toBe(false));
      const failedIndex = failedLastTurnIndex(tab.service.getMessages()) as number;
      tab.service.abort();
      await tab.service.truncateMessages(failedIndex);
      const requests = tab.gateway.chatRequests.length;
      await tab.service.continueTurn(tab.service.getSessionToken() + 1);
      expect(tab.gateway.chatRequests).toHaveLength(requests);
      expect(tab.service.isSubagentRunning("sa-1")).toBe(true);
      tab.gateway.release();
      await vi.waitFor(() => expect(reportQueue(tab.service).pendingCount).toBe(1));
      await vi.waitFor(() => expect(tab.service.hasRunningSubagents()).toBe(false));
      expect(tab.gateway.chatRequests).toHaveLength(requests);
    } finally {
      await tab.service.dispose();
    }
  });

  it("a real session swap still stops the running child", async () => {
    const tab = await makeGatewayService({
      turns: [
        onlyWhen(
          (body) => has(body, PROMPT) && !has(body, "Started subagent"),
          tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1" }),
        ),
        onlyWhen((body) => !has(body, PROMPT), held(text("late child", { usage: CHILD_2 }))),
        onlyWhen(
          (body) => has(body, PROMPT) && has(body, "Started subagent"),
          text("Started it.", { usage: ANSWER }),
        ),
      ],
    });
    await tab.service.sendPrompt(PROMPT);
    await tab.gateway.waitForRequests(3);
    expect(tab.service.hasRunningSubagents()).toBe(true);
    await tab.service.newSession();
    expect(tab.service.hasRunningSubagents()).toBe(false);
    await tab.service.dispose();
  });
});

describe("G7: a report drained after a swap stays in its own session (A04-M4)", () => {
  it("saves it in the old file and never starts a turn or delivers it in the new session", async () => {
    const tab = await makeGatewayService({
      turns: [
        onlyWhen(
          (body) => has(body, PROMPT) && !has(body, "Started subagent"),
          tool("subagent", { agent: "explorer", task: "map the vault" }, { id: "call-1", usage: PARENT }),
        ),
        onlyWhen((body) => !has(body, PROMPT), text(FINDINGS, { usage: CHILD_2 })),
        onlyWhen((body) => has(body, PROMPT) && has(body, "Started subagent"), hang()),
        onlyWhen((body) => has(body, "Continue old"), text("OLD-ANSWER", { usage: ANSWER })),
      ],
    });
    try {
      const first = tab.service.sendPrompt(PROMPT);
      await tab.gateway.waitForRequests(3);
      await vi.waitFor(() => expect(tab.service.hasRunningSubagents()).toBe(false));
      // The child finished while the parent turn hung: its report was steered into that turn.
      expect(reportQueue(tab.service).pendingCount).toBe(0);
      const oldPath = tab.service.getSessionInfo()?.path as string;

      await tab.service.newSession();
      await first;
      const newPath = tab.service.getSessionInfo()?.path as string;
      await vi.waitFor(async () => expect(await tab.adapter.read(oldPath)).toContain('"pending_report"'));
      expect(await tab.adapter.read(oldPath)).toContain(FINDINGS);
      const newRaw = await tab.adapter.read(newPath);
      expect(newRaw).not.toContain('"pending_report"');
      expect(newRaw).not.toContain(FINDINGS);
      const requestsAfterSwap = tab.gateway.chatRequests.length;
      await Promise.resolve();
      expect(tab.gateway.chatRequests).toHaveLength(requestsAfterSwap);
      expect(reportQueue(tab.service).pendingCount).toBe(0);
      // The old session file still has its own pending queue after reload.
      expect(parseSessionEntries(await tab.adapter.read(oldPath)).some((entry) => entry.type === "pending_report")).toBe(true);
      const reloaded = await makeGatewayService({
        turns: [],
        sharedGateway: tab.gateway,
        adapter: tab.adapter,
        settings: tab.settings,
      });
      await reloaded.service.loadSession(oldPath);
      expect(reportQueue(reloaded.service).pendingCount).toBe(1);
      await reloaded.service.sendPrompt("Continue old");
      const last = JSON.stringify(tab.gateway.chatRequests.at(-1)?.body ?? {});
      expect(last).toContain(FINDINGS);
      expect(last).toContain("Continue old");
    } finally {
      await tab.service.dispose();
    }
  });
});
