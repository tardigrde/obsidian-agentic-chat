import { afterEach, describe, expect, it } from "vitest";
import type { ToolApprovalRequest, UserApprovalChoice } from "../../src/agent/tool-call-controller";
import type { ScriptApprovalPreview } from "../../src/codemode/script-card";
import { scriptToolRow } from "../../src/codemode/script-card";
import { ApprovalCard } from "../../src/ui/approval-card";
import { fakeApp } from "./support/mount-chat-view";

/** The one card a script shows before it runs. */

let card: ApprovalCard | null = null;

afterEach(() => {
  card?.stop();
  card?.el.remove();
  card = null;
});

const SCRIPT: ScriptApprovalPreview = {
  summary: "Join open tickets with project notes",
  source: 'const notes = await tools.vault_inspect({ action: "list", path: "Projects" });\nreturn notes.data.paths.length;',
  tools: [
    scriptToolRow({ name: "vault_inspect", label: "Inspect vault", allowedBy: "settings" }),
    scriptToolRow({ name: "mcp__tickets__list", label: "Tickets: list", mcp: { serverName: "Tickets", readOnlyHint: true, changes: false } }),
    scriptToolRow({ name: "mcp__tickets__update", label: "Tickets: update", mcp: { serverName: "Tickets", readOnlyHint: false, changes: false } }),
  ],
};

function ask(script: ScriptApprovalPreview = SCRIPT): ApprovalCard {
  const request: ToolApprovalRequest = { toolName: "run_script", label: "Run script", args: { summary: script.summary, tools: script.tools.map((tool) => tool.name) }, toolCallId: "call-1", script };
  card = new ApprovalCard({ app: fakeApp().app, request });
  document.body.appendChild(card.el);
  return card;
}

const $ = <T extends Element = HTMLElement>(selector: string) => card?.el.querySelector<T>(selector) ?? null;
const $$ = (selector: string) => Array.from(card?.el.querySelectorAll<HTMLElement>(selector) ?? []);
const button = (label: string) => $$("button").find((el) => el.textContent === label) as HTMLButtonElement | undefined;

describe("script approval card", () => {
  it("shows the summary, the vault line, one row per tool with its risk, and the source folded", () => {
    ask();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Join open tickets with project notes");
    expect($(".agentic-chat-approval-desc")?.textContent).toBe("This script wants to use 3 tools. Built-in tools cannot change your vault. An MCP tool can, if its server can reach it.");
    const rows = $$('[data-ac="script-tool"]');
    expect(rows.map((row) => row.querySelector("code")?.textContent)).toEqual(["vault_inspect", "mcp__tickets__list", "mcp__tickets__update"]);
    expect(rows[0]?.textContent).toContain("Reads your vault (private notes stay hidden).");
    expect(rows[0]?.textContent).toContain("Allowed by your settings or YOLO mode.");
    expect(rows[1]?.querySelector(".agentic-chat-approval-note")?.textContent).toBe("Tickets: server says read-only (not verified).");
    expect(rows[2]?.querySelector(".agentic-chat-approval-warning")?.textContent).toBe("Tickets: may change anything its server can reach.");
    const source = $<HTMLDetailsElement>("details.agentic-chat-approval-details");
    expect(source?.open).toBe(false);
    expect(source?.querySelector("summary")?.textContent).toBe("Script");
    expect(source?.querySelector("pre")?.textContent).toBe(SCRIPT.source);
    expect($$(".agentic-chat-approval-actions button").map((el) => el.textContent)).toEqual(["Allow", "Allow in this chat", "Deny"]);
  });

  it("warns when the script can read notes and also send text out, and only then", () => {
    const warning = () => $('[data-ac="script-sends-notes"]')?.textContent;
    ask();
    expect(warning()).toBe("It can send text from your notes out through: Tickets: list, Tickets: update.");
    card?.el.remove();
    const page = scriptToolRow({ name: "fetch_url", label: "Fetch web page" });
    ask({ ...SCRIPT, tools: [scriptToolRow({ name: "read", label: "Read" }), page] });
    expect(warning()).toBe("It can send text from your notes out through: Fetch web page.");
    card?.el.remove();
    ask({ ...SCRIPT, tools: [page, scriptToolRow({ name: "current_time", label: "Current time" })] });
    expect(warning()).toBeUndefined();
    card?.el.remove();
    ask({ ...SCRIPT, tools: SCRIPT.tools.slice(0, 1) });
    expect(warning()).toBeUndefined();
  });

  it("allows in this chat for the tools that asked, and says which", async () => {
    const c = ask();
    expect(button("Allow in this chat")?.getAttribute("title")).toContain("mcp__tickets__list, mcp__tickets__update");
    button("Allow in this chat")?.click();
    const choice: UserApprovalChoice = await c.choice;
    expect(choice).toEqual({ approved: true, remember: true });
    expect($(".agentic-chat-approval-outcome")?.textContent).toBe("Allowed in this chat: mcp__tickets__list, mcp__tickets__update");
  });

  it("does not say that the grant covers a tool whose calls get their own card", () => {
    ask({ ...SCRIPT, tools: [...SCRIPT.tools, scriptToolRow({ name: "write", label: "Write" }), scriptToolRow({ name: "mcp__tickets__close", label: "Close", mcp: { serverName: "Tickets", readOnlyHint: false, changes: true } })] });
    expect(button("Allow in this chat")?.getAttribute("title")).toContain("stop asking for mcp__tickets__list, mcp__tickets__update in this chat");
  });

  it("names run_script too when its own row asks: the grant covers it", () => {
    ask({ ...SCRIPT, asksItself: true });
    expect(button("Allow in this chat")?.getAttribute("title")).toContain("mcp__tickets__list, mcp__tickets__update, run_script");
    card?.el.remove();
    ask({ ...SCRIPT, asksItself: true, tools: SCRIPT.tools.slice(0, 1) });
    expect(button("Allow in this chat")?.getAttribute("title")).toContain("run_script");
  });

  it("denies in two steps with an optional reason", async () => {
    const c = ask();
    button("Deny")?.click();
    const reason = $<HTMLTextAreaElement>(".agentic-chat-deny-reason-input");
    if (reason) reason.value = "not now";
    button("Confirm deny")?.click();
    expect(await c.choice).toEqual({ approved: false, remember: false, reason: "not now" });
  });
});
