import { describe, expect, it } from "vitest";
import { SubagentChildView } from "../../src/ui/subagent-tree";
import { settle } from "./support/mount-chat-view";

/**
 * U5 #12: after a reload a child's live timeline is gone; the row loads the
 * stored one (an artifact) instead of showing only the report.
 */
describe("SubagentChildView: the stored timeline after a reload (U5 #12)", () => {
  function slots() {
    const row = createDiv();
    const head = row.createDiv();
    const icon = head.createSpan();
    const time = head.createSpan();
    const detail = row.createDiv();
    return { row, head, icon, time, detail };
  }

  it("loads the stored timeline once for a settled child with no live transcript", async () => {
    const requested: string[] = [];
    const s = slots();
    const view = new SubagentChildView(s, {
      live: false,
      loadTimeline: async (id) => {
        requested.push(id);
        return [
          { type: "tool", name: "read", status: "start", args: { path: "Inbox/A.md" } },
          { type: "tool", name: "read", status: "end" },
          { type: "text", text: "Two gaps." },
        ];
      },
    });
    const child = { agent: "explorer", task: "t", status: "done" as const, summary: "report", timelineArtifactId: "art-9" };
    view.update(child);
    view.update(child);
    await settle();
    expect(requested).toEqual(["art-9"]);
    const log = view["log"] as HTMLElement;
    expect(log.textContent).toContain("Inbox/A.md");
    expect(log.textContent).not.toContain("Two gaps.");
    expect(log.textContent).not.toContain("report");
    expect(log.querySelector(".agentic-chat-subagent-text")).toBeNull();
    expect(s.detail.querySelector(".agentic-chat-subagent-report")).toBeNull();
    expect(s.detail.querySelector('[data-ac="subagent-report-link"]')?.textContent).toBe("Report ↓");
  });

  it("shows tool lines only, ignores streamed text, and shows model/effort plus Report ↓ when settled", () => {
    const s = slots();
    const view = new SubagentChildView({ ...s, toolCallId: "call-1" }, { live: true });
    view.update({
      agent: "explorer",
      task: "t",
      status: "running",
      childId: "sa-1",
      model: "vendor/model-x",
      effort: "low",
      transcript: [
        { type: "text", text: "streamed piece" },
        { type: "tool", name: "read", status: "start", args: { path: "Inbox/A.md" } },
        { type: "tool", name: "read", status: "end" },
      ],
    });
    expect(s.detail.querySelector(".agentic-chat-subagent-meta")?.textContent).toBe("model-x · low");
    expect(s.detail.textContent).not.toContain("streamed piece");
    expect(s.detail.querySelectorAll(".agentic-chat-subagent-tool")).toHaveLength(1);
    expect(s.detail.querySelector('[data-ac="subagent-report-link"]')).toBeNull();
    view.update({
      agent: "explorer",
      task: "t",
      status: "done",
      childId: "sa-1",
      model: "vendor/model-x",
      effort: "low",
      summary: "found 3 notes",
      durationMs: 30_000,
      usage: { input: 1, output: 1, totalTokens: 2, costUsd: 0.0021 },
    });
    expect(s.detail.textContent).not.toContain("found 3 notes");
    expect(s.detail.querySelector(".agentic-chat-subagent-report")).toBeNull();
    const link = s.detail.querySelector<HTMLButtonElement>('[data-ac="subagent-report-link"]');
    expect(link?.tagName).toBe("BUTTON");
    expect(link?.textContent).toBe("Report ↓");
    const children = Array.from(s.detail.children);
    const metaIndex = children.findIndex((el) => el.classList.contains("agentic-chat-subagent-meta"));
    const logIndex = children.findIndex((el) => el.classList.contains("agentic-chat-subagent-log"));
    const linkIndex = children.findIndex((el) => el === link);
    expect(metaIndex).toBeGreaterThanOrEqual(0);
    expect(logIndex).toBeGreaterThan(metaIndex);
    expect(linkIndex).toBeGreaterThan(logIndex);
  });

  it("Report ↓ asks for the report block by child id or tool call id, and carries the report for a waiting one", () => {
    const calls: unknown[] = [];
    const s = slots();
    const view = new SubagentChildView(
      { ...s, toolCallId: "call-9" },
      { live: false, onScrollToReport: (target) => calls.push(target) },
    );
    view.update({ agent: "explorer", task: "t", status: "done", childId: "sa-2", summary: "done" });
    s.detail.querySelector<HTMLButtonElement>('[data-ac="subagent-report-link"]')?.click();
    expect(calls).toEqual([{ childId: "sa-2", toolCallId: "call-9", agent: "explorer", summary: "done", artifactId: undefined }]);
  });

  it("a settled child with no tool lines drops the Starting… placeholder", () => {
    const s = slots();
    const view = new SubagentChildView(s, { live: false });
    view.update({ agent: "explorer", task: "t", status: "running" });
    expect(s.detail.textContent).toContain("Starting…");
    view.update({ agent: "explorer", task: "t", status: "done", summary: "report" });
    expect(s.detail.textContent).not.toContain("Starting…");
  });

  it("a finished or stopped child does not keep a Running tool label", () => {
    const doneSlots = slots();
    const done = new SubagentChildView(doneSlots, { live: false });
    done.update({
      agent: "explorer",
      task: "t",
      status: "running",
      transcript: [
        { type: "tool", name: "vault_inspect", status: "start", args: { action: "list", path: "Library" } },
        { type: "tool", name: "vault_inspect", status: "end" },
      ],
    });
    done.update({ agent: "explorer", task: "t", status: "done", summary: "report" });
    expect(doneSlots.detail.textContent).not.toContain("Running vault_inspect");
    expect(doneSlots.detail.querySelector(".agentic-chat-subagent-tool.is-running")).toBeNull();

    const stoppedSlots = slots();
    const stopped = new SubagentChildView(stoppedSlots, { live: false });
    stopped.update({
      agent: "explorer",
      task: "t",
      status: "running",
      transcript: [{ type: "tool", name: "vault_inspect", status: "start", args: { action: "list", path: "Library" } }],
    });
    stopped.update({ agent: "explorer", task: "t", status: "aborted", summary: "stopped" });
    expect(stoppedSlots.detail.textContent).not.toContain("Running vault_inspect");
    expect(stoppedSlots.detail.querySelector(".agentic-chat-subagent-tool.is-running")).toBeNull();
  });

  it("does not load it while the child runs or when the live timeline is there", async () => {
    let calls = 0;
    const view = new SubagentChildView(slots(), {
      live: false,
      loadTimeline: async () => {
        calls += 1;
        return [];
      },
    });
    view.update({ agent: "explorer", task: "t", status: "running", timelineArtifactId: "art-1" });
    view.update({ agent: "explorer", task: "t", status: "done", timelineArtifactId: "art-1", transcript: [{ type: "text", text: "live" }] });
    await settle();
    expect(calls).toBe(0);
  });
});
