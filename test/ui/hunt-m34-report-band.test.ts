import { afterEach, describe, expect, it, vi } from "vitest";
import { formatSubagentReport } from "../../src/agent/subagent-reports";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  vi.useRealTimers();
});

describe("A07-M34: a 4001-8000 char report cut in the row must still be openable in full", () => {
  it("shows the tail beyond 4000 chars or offers Open full report", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    ui = await mountChatView();
    const summary = `${"x".repeat(4500)}TAILMARKER${"y".repeat(1000)}`;
    ui.emit({ type: "agent_start" });
    ui.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    ui.emit({ type: "tool_execution_start", toolCallId: "t-band", toolName: "subagent", args: { agent: "explorer", task: "map" } });
    ui.emit({
      type: "tool_execution_end",
      toolCallId: "t-band",
      result: {
        content: [{ type: "text", text: "started" }],
        details: { kind: "subagent", children: [{ agent: "explorer", task: "map", status: "done", childId: "sa-1", summary }] },
      },
      isError: false,
    });
    ui.emit({ type: "message_end", message: { role: "assistant", content: [] } });
    ui.emit({
      type: "message_end",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: formatSubagentReport({
              childId: "sa-1",
              agent: "explorer",
              task: "map",
              toolCallId: "t-band",
              text: summary,
              details: { kind: "subagent", children: [{ agent: "explorer", task: "map", status: "done", childId: "sa-1", summary }] },
            }),
          },
        ],
      },
    });
    ui.emit({ type: "agent_end" });
    await settle();

    const row = Array.from(ui.root.querySelectorAll('[data-ac="step"]')).at(-1) as HTMLElement;
    const block = ui.root.querySelector<HTMLElement>('[data-ac="subagent-event"]');
    expect(row.textContent ?? "").not.toContain("TAILMARKER");
    expect(block?.textContent ?? "").toContain("TAILMARKER");
  });
});
