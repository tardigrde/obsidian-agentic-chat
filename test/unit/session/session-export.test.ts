import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CHAT_CLOSED_MESSAGE } from "../../../src/agent/cap-stop";
import { exportFileName, hasExportableTurns, sessionToMarkdown } from "../../../src/session/export";
import type { SessionInfo } from "../../../src/session/session-manager";
import { formatSubagentReport } from "../../../src/agent/subagent-reports";
import type { SubagentReport } from "../../../src/tools/subagent-tool";

const info: SessionInfo = {
  id: "s1",
  path: "sessions/x.jsonl",
  createdAt: "2026-06-16T10:00:00.000Z",
  updatedAt: "2026-06-16T11:00:00.000Z",
  name: "Trip planning",
  messageCount: 2,
  firstMessage: "Help me pack",
};

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }] } as unknown as AgentMessage;
}

function assistant(text: string, calls: Array<{ id: string; name: string }> = []): AgentMessage {
  return {
    role: "assistant",
    content: [...calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: {} })), { type: "text", text }],
  } as unknown as AgentMessage;
}

function toolResult(id: string, isError: boolean): AgentMessage {
  return { role: "toolResult", toolCallId: id, isError, content: [{ type: "text", text: "result" }] } as unknown as AgentMessage;
}

describe("export of a step that changed nothing", () => {
  it("says so instead of calling it an error", () => {
    const result = { role: "toolResult", toolCallId: "p1", isError: true, content: [{ type: "text", text: "No change: a.md already has these properties." }] } as unknown as AgentMessage;
    const markdown = sessionToMarkdown([user("set it"), assistant("", [{ id: "p1", name: "set_properties" }]), result], info);
    expect(markdown).toContain("`set_properties` (no change)");
    expect(markdown).not.toContain("(error)");
  });
});

function reportMessage(options: {
  status?: "done" | "error" | "aborted";
  text: string;
  summary?: string;
  artifactId?: string;
  sources?: string[];
}): AgentMessage {
  const status = options.status ?? "done";
  const agent = "explorer";
  const report: SubagentReport = {
    childId: "sa-1",
    agent,
    task: "task",
    toolCallId: "call-1",
    text: options.text,
    details: {
      kind: "subagent",
      children: [
        {
          agent,
          task: "task",
          status,
          ...(options.summary !== undefined ? { summary: options.summary } : {}),
          ...(options.artifactId !== undefined ? { artifactId: options.artifactId } : {}),
          ...(options.sources !== undefined ? { sources: options.sources } : {}),
        },
      ],
    },
  };
  return user(formatSubagentReport(report));
}

const followUp = '\n\n[To follow up with this subagent, call subagent with {action: "continue", id: "sa-1", task}.]';

describe("session export", () => {
  it("renders frontmatter, user and assistant turns", () => {
    const md = sessionToMarkdown([user("Help me pack"), assistant("Sure, here is a list.")], info);
    expect(md).toContain('title: "Trip planning"');
    expect(md).toContain("created: 2026-06-16T10:00:00.000Z");
    expect(md).toContain("source: agentic-chat");
    expect(md).toContain("# Trip planning");
    expect(md).toContain("## You\n\nHelp me pack");
    expect(md).toContain("## Assistant\n\nSure, here is a list.");
    expect(md.endsWith("\n")).toBe(true);
  });

  it("escapes control characters in the frontmatter title", () => {
    const md = sessionToMarkdown([user("hi")], { ...info, name: "line1\nline2" });
    expect(md).toContain('title: "line1\\nline2"');
  });

  it("strips the attachment context preamble from user turns", () => {
    const md = sessionToMarkdown([user("<context>\nattached stuff\n</context>\n\nWhat is this?")], info);
    expect(md).toContain("## You\n\nWhat is this?");
    expect(md).not.toContain("attached stuff");
  });

  it("lists tool calls and flags errored ones", () => {
    const md = sessionToMarkdown(
      [assistant("Done.", [{ id: "t1", name: "write" }, { id: "t2", name: "read" }]), toolResult("t1", true), toolResult("t2", false)],
      info,
    );
    expect(md).toContain("- `write` (error)");
    expect(md).toContain("- `read`");
    expect(md).not.toContain("- `read` (error)");
  });

  it("writes one Assistant section per turn, in the order things happened, and each step names its target", () => {
    const reply = (...content: unknown[]): AgentMessage => ({ role: "assistant", content }) as unknown as AgentMessage;
    const say = (text: string) => ({ type: "text", text });
    const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
    const md = sessionToMarkdown(
      [
        user("Tidy up"),
        reply(say("First I look."), call("1", "read", { path: "Projects/Plan.md" })),
        toolResult("1", false),
        reply(call("2", "vault_inspect", { action: "search", query: "#todo [[Plan]]" }), call("3", "run_script", { summary: "Count open tasks", code: "secret-code" })),
        toolResult("2", false),
        toolResult("3", true),
        reply(call("4", "mcp__notion__search", { query: "x" }), say("Between."), call("5", "rename", { path: "A.md", newPath: "B.md" })),
        toolResult("4", false),
        toolResult("5", false),
        reply(say("All done.")),
        user("Thanks"),
        reply(say("Welcome.")),
      ],
      info,
    );
    expect(md.slice(md.indexOf("## You"))).toBe(
      [
        "## You", "", "Tidy up", "",
        "## Assistant", "", "First I look.", "",
        "- `read`: `Projects/Plan`",
        // As code, so that the exported note adds no tag and no link.
        "- `vault_inspect`: `#todo [[Plan]]`",
        "- `run_script` (error): `Count open tasks`",
        "- `mcp__notion__search`", "",
        "Between.", "",
        "- `rename`: `A → B`", "",
        "All done.", "",
        "## You", "", "Thanks", "",
        "## Assistant", "", "Welcome.", "",
      ].join("\n"),
    );
  });

  it("marks a turn as failed by its last reply, and cuts a long target", () => {
    const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "503" } as unknown as AgentMessage;
    const long = { role: "assistant", content: [{ type: "toolCall", id: "1", name: "web_search", arguments: { query: "q".repeat(500) } }] } as unknown as AgentMessage;
    const md = sessionToMarkdown([user("Go"), long, toolResult("1", false), failed], info);
    expect(md.match(/^## .*$/gm)).toEqual(["## You", "## Assistant (error)"]);
    expect(md).toContain(`\`${"q".repeat(199)}…\``);
    const emoji = { role: "assistant", content: [{ type: "toolCall", id: "1", name: "web_search", arguments: { query: `${"q".repeat(198)}😀 more` } }] } as unknown as AgentMessage;
    expect(sessionToMarkdown([user("Go"), emoji, toolResult("1", false)], info)).toContain(`\`${"q".repeat(198)}😀…\``);
    expect(md).toContain("Error: 503");
    expect(sessionToMarkdown([user("Go"), failed, assistant("Fine now")], info)).toContain("## Assistant\n");
  });

  it("writes a web address without its sign-in and its query, which can hold a token", () => {
    const fetched = { role: "assistant", content: [{ type: "toolCall", id: "1", name: "fetch_url", arguments: { url: "https://me:pw@example.com/report.pdf?token=SIGNED#part" } }] } as unknown as AgentMessage;
    expect(sessionToMarkdown([user("Go"), fetched, toolResult("1", false)], info)).toContain("- `fetch_url`: `https://example.com/report.pdf`");
    const line = (name: string, args: object) => sessionToMarkdown([user("Go"), { role: "assistant", content: [{ type: "toolCall", id: "1", name, arguments: args }] } as unknown as AgentMessage, toolResult("1", false)], info);
    expect(line("fetch_url", { url: "  https://me:pw@example.com/a?token=SIGNED" })).toContain("- `fetch_url`: `https://example.com/a`");
    expect(line("fetch_url", { url: "ftp://example.com/a?token=SIGNED" })).toContain("- `fetch_url`: `ftp://example.com/a`");
    expect(line("fetch_url", { url: "https:example.com/a?token=SIGNED" })).toContain("- `fetch_url`: `https:example.com/a`");
    expect(line("fetch_url", { url: "//me:pw@example.com/a?token=SIGNED" })).toContain("- `fetch_url`: `//example.com/a`");
    expect(line("fetch_url", { url: "example.com/a#token=SIGNED" })).toContain("- `fetch_url`: `example.com/a`");
    expect(line("web_search", { query: "find https://me:pw@example.com/a?token=SIGNED and example.com/b?token=SIGNED docs" })).toContain("- `web_search`: `find https://example.com/a and example.com/b docs`");
    expect(line("run_script", { summary: "Why C# and F#? Get (https://example.com/a?token=SIGNED)" })).toContain("- `run_script`: `Why C# and F#? Get (https://example.com/a`");
    expect(line("web_search", { query: "open example.com/a#token=SIGNED or me:pw@example.com/b or example.com/c?SIGNED docs" })).toContain("- `web_search`: `open example.com/a or example.com/b or example.com/c docs`");
    expect(line("vault_inspect", { action: "search", path: "Notes", query: "example.com/a#SIGNED" })).toContain("- `vault_inspect`: `example.com/a`");
    expect(line("web_search", { query: "https://example.com/a,https://me:pw@example.com/b https:/me:pw@example.com/c a.com/b,me:pw@example.com/d a.com/b,TOKEN@example.com/e https://example.com/f;session-id=SIGNED example.com/g;jsessionid=SIGNED https://medium.com/@name,articles" })).toContain("- `web_search`: `https://example.com/a,https://example.com/b https:/example.com/c a.com/example.com/d a.com/example.com/e https://example.com/f example.com/g https://medium.com/@name,articles`");
    expect(line("web_search", { query: "open https://example.com/TOKEN@example.com:8080/h" })).toContain("- `web_search`: `open https://example.com/example.com:8080/h`");
    expect(line("read", { path: "C#/me@work v1.2 #3.md" })).toContain("- `read`: `C#/me@work v1.2 #3`");
    expect(line("web_search", { query: "https://example.com/a?token=SIGNED" })).toContain("- `web_search`: `https://example.com/a`");
    expect(line("import_document", { url: "https://me:pw@example.com/a?token=SIGNED" })).toContain("- `import_document`: `https://example.com/a`");
  });

  it("does not call a turn failed when the user closed its chat, and says why it stopped", () => {
    const closed = { role: "assistant", content: [{ type: "text", text: "Half" }], stopReason: "aborted", errorMessage: CHAT_CLOSED_MESSAGE } as unknown as AgentMessage;
    expect(sessionToMarkdown([user("Go"), closed], info)).toContain(`## Assistant\n\nHalf\n\n${CHAT_CLOSED_MESSAGE}\n`);
  });

  it("keeps a failed empty assistant turn in the export", () => {
    const failed = { role: "assistant", content: [], stopReason: "error", timestamp: 1 } as unknown as AgentMessage;
    const md = sessionToMarkdown([user("hi"), failed], info);
    expect(md).toContain("## Assistant (error)");
    expect(md).toContain("The reply failed before any content.");
  });

  it("detects whether there's anything to export", () => {
    expect(hasExportableTurns([])).toBe(false);
    expect(hasExportableTurns([user("hi")])).toBe(true);
  });

  it("builds a sanitized, timestamped filename in UTC", () => {
    const now = Date.UTC(2026, 5, 16, 11, 0, 0); // 2026-06-16T11:00:00Z
    expect(exportFileName(info, now)).toBe("Trip planning 2026-06-16 11-00-00.md");
    const messy: SessionInfo = { ...info, name: "a/b:c?d" };
    expect(exportFileName(messy, now)).toBe("a b c d 2026-06-16 11-00-00.md");
    const unnamed: SessionInfo = { ...info, name: undefined };
    expect(exportFileName(unnamed, now)).toBe("Agentic chat conversation 2026-06-16 11-00-00.md");
    expect(exportFileName(info, now, ".jsonl")).toBe("Trip planning 2026-06-16 11-00-00.jsonl");
  });

  it("renders a short subagent report once under its own heading, without tags or model trailers", () => {
    const report = reportMessage({
      text: `Found three notes.${followUp}`,
      summary: "Found three notes.",
      sources: ["Notes/Plan.md"],
    });
    const md = sessionToMarkdown([user("Find notes"), report], info);
    expect(md).toContain("## Subagent report: explorer\n\nFound three notes.");
    expect(md.split("Found three notes.").length - 1).toBe(1);
    expect(md).not.toContain("<subagent_report");
    expect(md).not.toContain("Row summary");
    expect(md).not.toContain("Vault files read");
    expect(md).not.toContain("[To follow up with this subagent");
  });

  it("leaves the notes for the model out of a report without a row summary", () => {
    const cut = "\n\n[This subagent read more files than are listed: only the first 20 are cited as sources.]";
    for (const notes of [followUp, cut, cut + followUp, followUp + cut]) {
      const md = sessionToMarkdown([user("Go"), reportMessage({ text: `Three notes [see below].${notes}` })], info);
      expect(md.endsWith("## Subagent report: explorer\n\nThree notes [see below].\n")).toBe(true);
    }
  });

  it("renders a long subagent report from the artifact map", () => {
    const preview =
      'Preview head\n\n[Showing the first 3,500 of 9,000 characters. The full report is artifact "art-long".]';
    const pointer =
      'Subagent "explorer" finished. Its report is 9,000 characters, too long to inline, and is stored in full as artifact:art-long. ' +
      'Read it with the artifact tool: action "read", id "art-long" (it returns chunks; continue with the offset it gives).';
    const report = reportMessage({ text: pointer, summary: preview, artifactId: "art-long" });
    const md = sessionToMarkdown(
      [user("Build the report"), report],
      info,
      new Map([["art-long", "FULL REPORT\n\nBODY TAIL-9"]]),
    );
    expect(md).toContain("## Subagent report: explorer\n\nFULL REPORT\n\nBODY TAIL-9");
    expect(md).not.toContain("Showing the first");
    expect(md).not.toContain("Read it with the artifact tool");
    expect(md).not.toContain("Row summary");
  });

  it("renders the saved preview when a long report artifact is not in the map", () => {
    const preview =
      'Preview head\n\n[Showing the first 3,500 of 9,000 characters. The full report is artifact "art-long".]';
    const pointer =
      'Subagent "explorer" finished. Its report is 9,000 characters, too long to inline, and is stored in full as artifact:art-long. ' +
      'Read it with the artifact tool: action "read", id "art-long" (it returns chunks; continue with the offset it gives).';
    const report = reportMessage({ text: pointer, summary: preview, artifactId: "art-long" });
    const md = sessionToMarkdown([user("Build the report"), report], info);
    expect(md).toContain("## Subagent report: explorer");
    expect(md).toContain(preview);
    expect(md).not.toContain("Read it with the artifact tool");
    expect(md).not.toContain("Row summary");
  });

  it("marks a failed subagent report and shows its failure text once", () => {
    const report = reportMessage({
      status: "error",
      text: 'Subagent "explorer" failed: Provider returned 503',
      summary: "Provider returned 503",
    });
    const md = sessionToMarkdown([user("Go"), report], info);
    expect(md).toContain("## Subagent report: explorer (failed)");
    expect(md.split("Provider returned 503").length - 1).toBe(1);
    expect(md).not.toContain("Row summary");
  });

  it("marks a stopped subagent report and shows the stop reason", () => {
    const report = reportMessage({
      status: "aborted",
      text: 'Subagent "explorer" was stopped before it finished. Do not start the same task again unless the user asks.',
      summary: "Stopped by the spend cap",
    });
    const md = sessionToMarkdown([user("Go"), report], info);
    expect(md).toContain("## Subagent report: explorer (stopped)");
    expect(md).toContain("Stopped by the spend cap");
    expect(md).not.toContain("was stopped before it finished");
    expect(md).not.toContain("Row summary");

    const noReason = reportMessage({ status: "aborted", text: "Do not start the same task again unless the user asks." });
    expect(sessionToMarkdown([user("Go"), noReason], info)).not.toContain("Do not start the same task again");
  });
});
