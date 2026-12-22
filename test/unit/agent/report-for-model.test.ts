import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type Model, type TranscriptContext } from "@earendil-works/pi-ai";
import { formatSubagentReport, messageForModel, messageText, parseSubagentReport, subagentReportMessage } from "../../../src/agent/subagent-reports";
import { toLlmMessages } from "../../../src/agent/stop-notice";
import { nextSummaryChunk } from "../../../src/agent/compaction-chunks";
import { generateSummaryWithStream } from "../../../src/agent/compaction-summary";
import { estimateContextUsage } from "../../../src/agent/compaction";
import type { SubagentChildStatus, SubagentReport } from "../../../src/tools/subagent-tool";

const FOLLOW_UP = '\n\n[To follow up with this subagent, call subagent with {action: "continue", id: "sa-1", task}.]';

interface ReportOverrides {
  status?: SubagentChildStatus["status"];
  text?: string;
  summary?: string;
  sources?: string[];
  artifactId?: string;
}

function report(overrides: ReportOverrides = {}): SubagentReport {
  const child: SubagentChildStatus = {
    agent: "explorer",
    task: "inspect",
    status: overrides.status ?? "done",
    ...(overrides.summary !== undefined ? { summary: overrides.summary } : {}),
    ...(overrides.sources ? { sources: overrides.sources } : {}),
    ...(overrides.artifactId ? { artifactId: overrides.artifactId } : {}),
  };
  return {
    childId: "sa-1",
    agent: "explorer",
    task: "inspect",
    toolCallId: "call-1",
    details: { kind: "subagent", children: [child] },
    text: overrides.text ?? "done report",
  };
}

function reportMessage(overrides: ReportOverrides = {}): AgentMessage {
  return subagentReportMessage(report(overrides));
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function requestText(message: AgentMessage): string {
  const sent = toLlmMessages([message]);
  expect(sent).toHaveLength(1);
  return messageText(sent[0]);
}

describe("the model gets each subagent report once", () => {
  it("sends a short done report once, without its row summary, keeping sources and the follow-up note", () => {
    const body = "Found three notes about the release.";
    const sources = ["Inbox/A.md", "Inbox/B.md"];
    const message = reportMessage({ text: body + FOLLOW_UP, summary: body, sources });

    const text = requestText(message);

    expect(count(text, body)).toBe(1);
    expect(text).not.toContain("Row summary");
    expect(text).not.toContain('sum="1"');
    expect(text).toContain(`Vault files read: ${JSON.stringify(sources)}`);
    expect(text).toContain(FOLLOW_UP);
    expect(text).toBe(formatSubagentReport(report({ text: body + FOLLOW_UP, sources })));
  });

  it("sends the artifact pointer for a long report and none of the preview text", () => {
    const pointer =
      'Subagent "explorer" finished. Its report is 12,000 characters, too long to inline, and is stored in full as artifact:art-1. ' +
      'Read it with the artifact tool: action "read", id "art-1" (it returns chunks; continue with the offset it gives).';
    const preview = `PREVIEW-ONLY ${"head of the report ".repeat(20)}`;
    const message = reportMessage({ text: pointer + FOLLOW_UP, summary: preview, artifactId: "art-1" });

    const text = requestText(message);

    expect(text).toContain(pointer);
    expect(text).toContain("artifact:art-1");
    expect(text).not.toContain("PREVIEW-ONLY");
    expect(text).not.toContain("[Showing the first");
    expect(text).not.toContain("Row summary");
  });

  it("sends a failed report's failure text once", () => {
    const failure = "The provider returned 500 while the child was reading Inbox/A.md";
    const message = reportMessage({
      status: "error",
      text: `Subagent "explorer" failed: ${failure}${FOLLOW_UP}`,
      summary: failure,
    });

    const text = requestText(message);

    expect(count(text, failure)).toBe(1);
    expect(text).toContain(`Subagent "explorer" failed: ${failure}`);
    expect(text).not.toContain("Row summary");
  });

  it("keeps a stopped report's stop reason", () => {
    const stopReason = "Stopped by the spend cap";
    const message = reportMessage({
      status: "aborted",
      text: 'Subagent "explorer" was stopped before it finished. Do not start the same task again unless the user asks.',
      summary: stopReason,
    });

    expect(messageForModel(message)).toBe(message);
    const text = requestText(message);
    expect(count(text, stopReason)).toBe(1);
    expect(text).toContain("Row summary");
  });

  it("leaves the saved message unchanged so the row summary still parses", () => {
    const body = "Found three notes about the release.";
    const message = reportMessage({ text: body + FOLLOW_UP, summary: body, sources: ["Inbox/A.md"] });
    const saved = messageText(message);

    const modeled = messageForModel(message);

    expect(modeled).not.toBe(message);
    expect(messageText(message)).toBe(saved);
    expect(messageText(modeled)).not.toContain("Row summary");
    const parsed = parseSubagentReport(saved);
    expect(parsed?.summary).toBe(body);
    expect(parsed?.sources).toEqual(["Inbox/A.md"]);
  });

  it("returns the same object for a user message that only quotes Row summary:", () => {
    const plain = {
      role: "user",
      content: [{ type: "text", text: 'The note quotes "Row summary:" without being a report.' }],
      timestamp: 5,
    } as AgentMessage;

    expect(messageForModel(plain)).toBe(plain);
  });

  it("returns the same object for a report without a summary", () => {
    const message = reportMessage({ text: "done report" });
    expect(messageForModel(message)).toBe(message);
  });

  it("sends the report once to compaction", async () => {
    const body = "Found the notes and summarized them. ".repeat(20).trim();
    const message = reportMessage({ text: body + FOLLOW_UP, summary: body, sources: ["Inbox/A.md"] });
    const prompts: string[] = [];
    const model = {
      id: "test/model",
      name: "test/model",
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: "",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
    } as Model<"openai-completions">;
    const streamFn = ((_model: Model<"openai-completions">, context: TranscriptContext) => {
      prompts.push(messageText(context.messages.find((entry) => entry.role === "user")));
      const stream = createAssistantMessageEventStream();
      const reply = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "## Goal\nKeep the report." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...reply, content: [] } });
        stream.push({ type: "done", reason: "stop", message: reply });
        stream.end(reply);
      });
      return stream;
    }) as never;

    const result = await generateSummaryWithStream([message], model, streamFn, 16_384, "key");

    expect(result.ok).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(count(prompts[0], body)).toBe(1);
    expect(prompts[0]).not.toContain("Row summary");
    expect(prompts[0]).toContain("Vault files read");
  });

  it("leaves the row summary out when compaction splits a large report", () => {
    const message = reportMessage({ text: "report line ".repeat(2_000), summary: "SUMMARY-ONLY", sources: ["Inbox/A.md"] });
    const queue = [message];
    const sent: string[] = [];
    while (queue.length > 0) sent.push(...nextSummaryChunk(queue, 1_000).map(messageText));
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.join("")).toContain("Vault files read");
    expect(sent.join("")).not.toContain("SUMMARY-ONLY");
  });

  it("estimates a report message as the text that is sent", () => {
    const body = "Found the notes and summarized them. ".repeat(20).trim();
    const message = reportMessage({ text: body + FOLLOW_UP, summary: body, sources: ["Inbox/A.md"] });
    const sent = messageForModel(message);
    expect(messageText(sent)).not.toContain("Row summary");
    const sentOnly = {
      role: "user",
      content: [{ type: "text", text: messageText(sent) }],
      timestamp: 1,
    } as AgentMessage;

    expect(estimateContextUsage([message])).toBe(estimateContextUsage([sentOnly]));
  });
});
