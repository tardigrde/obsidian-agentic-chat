import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sessionToMarkdown } from "../../../src/session/export";
import { formatSubagentReport } from "../../../src/agent/subagent-reports";
import type { SubagentReport } from "../../../src/tools/subagent-tool";

describe("export (1.6.1 owner test)", () => {
  it("shows the ask_user question and the answer the user picked", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "q1", name: "ask_user", arguments: {} }] },
      { role: "toolResult", toolCallId: "q1", isError: false, content: [], details: { kind: "ask_user", status: "answered", question: "Which\nfolder?", answer: "Projects" } },
    ] as unknown as AgentMessage[];
    expect(sessionToMarkdown(messages, undefined)).toContain("- `ask_user`: Which folder? → Projects");
  });

  it("cuts the sign-in and the query of an address in the question and in the answer", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "q1", name: "ask_user", arguments: {} }] },
      { role: "toolResult", toolCallId: "q1", isError: false, content: [], details: { kind: "ask_user", status: "answered", question: "Open https://me:pw@example.com/a?token=SIGNED now?", answer: "No, example.com/b#SIGNED" } },
    ] as unknown as AgentMessage[];
    expect(sessionToMarkdown(messages, undefined)).toContain("- `ask_user`: Open https://example.com/a now? → No, example.com/b\n");
  });

  it("puts the headings of a subagent report below its section heading", () => {
    const text = "# Findings\n\n```sh\n# a comment\n```\n\n## Detail";
    const report = { childId: "sa-1", agent: "explorer", task: "t", toolCallId: "c", text, details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done" }] } } as unknown as SubagentReport;
    const markdown = sessionToMarkdown([{ role: "user", content: [{ type: "text", text: formatSubagentReport(report) }] } as unknown as AgentMessage], undefined);
    expect(markdown).toContain("\n### Findings\n");
    expect(markdown).toContain("\n# a comment\n");
    expect(markdown).toContain("\n#### Detail");
  });

  it("keeps a code block open past a fence line with a language tag, and nests an indented heading", () => {
    const text = "```md\n```js\n# inside\n```\n\n  # Indented";
    const report = { childId: "sa-1", agent: "explorer", task: "t", toolCallId: "c", text, details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done" }] } } as unknown as SubagentReport;
    const markdown = sessionToMarkdown([{ role: "user", content: [{ type: "text", text: formatSubagentReport(report) }] } as unknown as AgentMessage], undefined);
    expect(markdown).toContain("\n# inside\n");
    expect(markdown).toContain("\n  ### Indented");
  });
});
