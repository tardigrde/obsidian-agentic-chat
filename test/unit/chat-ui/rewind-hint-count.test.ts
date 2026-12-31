import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { subagentReportMessage } from "../../../src/agent/subagent-reports";
import { rewindHint } from "../../../src/ui/prompt-edit-state";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as unknown as AgentMessage;

describe("rewind warning count (#784)", () => {
  it("counts only the messages the user sent, not subagent reports", () => {
    const report = subagentReportMessage({
      childId: "sa-1",
      agent: "explorer",
      task: "t",
      toolCallId: "c",
      text: "done",
      details: { kind: "subagent", children: [{ agent: "explorer", task: "t", status: "done" }] },
    });
    expect(rewindHint([report, user("next")])).toContain("this reply and 1 later message.");
  });

  it("says replaces this message when there is no reply after the edited message", () => {
    expect(rewindHint([])).toBe("Rewind to here: sending replaces this message. Files stay changed. /commands are sent as text.");
  });
});
