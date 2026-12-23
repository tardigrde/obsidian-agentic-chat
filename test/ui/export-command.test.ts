import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replayTextTurn } from "../../src/agent/replay-stream";
import { mountChatView, settle, type MountedChatView } from "./support/mount-chat-view";
import { seedOpenRouterWindow } from "../support/agent-service-harness";
import { clearPricingCacheForTests } from "../../src/llm/pricing-cache";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import type { AgentService } from "../../src/agent/agent-service";
import { subagentReportMessage } from "../../src/agent/subagent-reports";

let ui: MountedChatView | undefined;

beforeEach(() => seedOpenRouterWindow(DEFAULT_SETTINGS.openrouterModel));
afterEach(async () => {
  await ui?.close();
  ui = undefined;
  vi.restoreAllMocks();
  clearPricingCacheForTests();
});

async function ask(question = "hello question") {
  ui = await mountChatView({ turns: [replayTextTurn("hello answer")] });
  await ui.send(question);
  await ui.idle();
  await settle(20);
}

function service(): AgentService {
  return (ui!.view as unknown as { service: AgentService }).service;
}

function exportedFiles() {
  return ui!.app.vault.getFiles().filter((file) => file.path.startsWith("Agentic Chat Exports/"));
}

describe("/export", () => {
  it("/export text writes a Markdown note, and /help lists the format argument", async () => {
    await ask();
    await ui!.send("/help");
    await settle(30);
    expect(ui!.root.textContent).toContain("/export [text|json]");

    await ui!.send("/export text");
    await settle(30);
    const files = exportedFiles();
    expect(files).toHaveLength(1);
    expect(files[0]?.path.endsWith(".md")).toBe(true);
    const markdown = await ui!.app.vault.read(files[0]!);
    expect(markdown).toContain("## You\n\nhello question");
    expect(markdown).toContain("hello answer");
  });

  it("/export json writes the session file as it is on disk, and every line parses", async () => {
    await ask();
    const sessionPath = service().getSessionInfo()?.path;
    expect(sessionPath).toBeTruthy();
    const sessionText = await ui!.adapter.read(sessionPath!);

    await ui!.send("/export JSON");
    await settle(30);

    const files = exportedFiles();
    expect(files).toHaveLength(1);
    expect(files[0]?.path.endsWith(".jsonl")).toBe(true);
    const exported = await ui!.app.vault.read(files[0]!);
    expect(exported).toBe(sessionText);
    const lines = exported.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    expect(ui!.root.textContent).toContain(
      'Obsidian shows .jsonl files only when "Detect all file extensions" is on.',
    );
  });

  it("/export writes the full text of a long subagent report, not its saved start", async () => {
    await ask();
    const report = subagentReportMessage({
      childId: "sa-1",
      agent: "explorer",
      task: "inspect",
      toolCallId: "call-1",
      text: 'Subagent "explorer" finished. Its report is stored in full as artifact:art-1.',
      details: { kind: "subagent", children: [{ agent: "explorer", task: "inspect", status: "done", artifactId: "art-1", summary: "REPORT-START" }] },
    });
    const messages = service().getChatMessages();
    vi.spyOn(service(), "getChatMessages").mockReturnValue([...messages, report]);
    const read = vi.spyOn(service(), "readArtifactText").mockResolvedValue("REPORT-START and REPORT-END");

    await ui!.send("/export");
    await settle(30);

    expect(read).toHaveBeenCalledWith("art-1");
    const markdown = await ui!.app.vault.read(exportedFiles()[0]!);
    expect(markdown).toContain("## Subagent report: explorer\n\nREPORT-START and REPORT-END");
    expect(markdown).not.toContain("artifact:art-1");
  });

  it("/export json saves the good backup when a session rewrite was cut off", async () => {
    await ask();
    const sessionPath = service().getSessionInfo()!.path;
    const sessionText = await ui!.adapter.read(sessionPath);
    await ui!.adapter.write(`${sessionPath}.bak`, sessionText);
    await ui!.adapter.write(sessionPath, "torn");

    await ui!.send("/export json");
    await settle(30);

    expect(await ui!.app.vault.read(exportedFiles()[0]!)).toBe(sessionText);
  });

  it.each([
    ["empty", ""],
    ["without a session header", "torn\n{bad json}\n"],
  ])("/export json writes no file when the session file is %s and has no backup", async (_case, content) => {
    await ask();
    await ui!.adapter.write(service().getSessionInfo()!.path, content);

    await ui!.send("/export json");
    await settle(30);

    expect(exportedFiles()).toHaveLength(0);
    expect(ui!.root.textContent).toContain("Export failed: Session file is missing a session header.");
  });

  it("does not show the result in another chat that opened during the export", async () => {
    await ask();
    let release = (_text: string): void => undefined;
    vi.spyOn(service(), "readActiveSession").mockReturnValue(new Promise((resolve) => { release = resolve; }));
    await ui!.send("/export json");
    await service().newSession();
    release('{"type":"session"}\n');
    await settle(30);

    expect(exportedFiles()).toHaveLength(1);
    expect(ui!.root.textContent).not.toContain("Agentic Chat Exports/");
  });

  it("two exports in the same second write two files", async () => {
    await ask();
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 2, 3, 4, 5));
    await ui!.send("/export");
    await settle(30);
    await ui!.send("/export");
    await settle(30);
    expect(ui!.root.textContent).not.toContain("Export failed");
    expect(exportedFiles().map((file) => file.name).sort()).toEqual([
      "Hello question 2026-01-02 03-04-05 (2).md",
      "Hello question 2026-01-02 03-04-05.md",
    ]);
  });

  it("writes no file and says so for an unknown format", async () => {
    await ask();
    await ui!.send("/export xml");
    await settle(30);
    expect(exportedFiles()).toHaveLength(0);
    expect(ui!.root.textContent).toContain(
      'Unknown export format "xml". Use /export text or /export json.',
    );
  });
});
