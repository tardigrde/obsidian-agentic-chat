import { afterEach, describe, expect, it } from "vitest";
import type { ToolApprovalRequest } from "../../src/agent/tool-call-controller";
import type { PlannedChange } from "../../src/codemode/change-list";
import { ApprovalCard } from "../../src/ui/approval-card";
import { renderScriptRunStep } from "../../src/ui/step-card";
import { fakeApp, seedFile, type FakeApp } from "./support/mount-chat-view";

/** The card of the changes a script planned. */

let card: ApprovalCard | null = null;

afterEach(() => {
  card?.stop();
  card?.el.remove();
  card = null;
});

const change = (tool: string, args: Record<string, unknown>, overwrites = false): PlannedChange => ({ id: `run_script:c1:${String(args.path)}`, tool, args, state: "", overwrites });
const properties = (count: number) => Array.from({ length: count }, (_, i) => change("set_properties", { path: `N${i}.md`, properties: { done: true } }));

function ask(changes: PlannedChange[], small: boolean, fake: FakeApp = fakeApp()): ApprovalCard {
  const request: ToolApprovalRequest = { toolName: "run_script", label: "Run script", args: {}, toolCallId: "c1", changes: { summary: "Archive the jobs", changes, small } };
  card = new ApprovalCard({ app: fake.app, request });
  document.body.appendChild(card.el);
  return card;
}

const $ = <T extends Element = HTMLElement>(selector: string) => card?.el.querySelector<T>(selector) ?? null;
const $$ = (selector: string) => Array.from(card?.el.querySelectorAll<HTMLElement>(selector) ?? []);
const buttons = () => $$(".agentic-chat-approval-actions button").map((el) => el.textContent);
const row = (path: string) => $$('[data-ac="script-change"]').find((el) => el.textContent?.includes(path));

describe("script changes card", () => {
  it("counts the changes by kind, and keeps what can lose a note open in a long list", () => {
    ask([...properties(11), change("write", { path: "Old.md", content: "new" }, true), change("delete", { path: "Empty.md" })], false);
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Archive the jobs");
    expect($(".agentic-chat-approval-desc")?.textContent).toBe("1 delete, 1 overwrite, 11 property changes. Nothing is changed yet.");
    expect($$(".agentic-chat-script-changes-title").map((el) => el.textContent)).toEqual(["Deletes (1)", "Replaces the whole note (1)", "Property changes (11)"]);
    // Only the harmless group is folded, and every change of the list is on the card.
    expect(row("Empty.md")?.closest("details")).toBeNull();
    expect(row("N3.md")?.closest("details")?.open).toBe(false);
    expect($$('[data-ac="script-change"]')).toHaveLength(13);
    expect(buttons()).toEqual(["Allow 13 changes", "Deny"]);
  });

  it("shows both paths of a move, the address of a download, and every new property value", () => {
    ask([
      change("rename", { path: "A.md", newPath: "Done/A.md" }),
      change("download_file", { path: "Files/a.pdf", url: "https://example.com/a.pdf" }),
      change("set_properties", { path: "B.md", properties: { status: "", old: null, tags: ["x", "y"] } }),
    ], false);
    expect(row("A.md")?.textContent).toBe("A.md → Done/A.md");
    expect(row("Files/a.pdf")?.textContent).toContain("From https://example.com/a.pdf");
    expect(row("B.md")?.textContent).toContain('status: (empty), remove old, tags: ["x","y"]');
  });

  it("shows every value of an MCP call, the empty ones too, and that nothing can take it back", () => {
    const text = "line one\n" + "long ".repeat(200) + "end";
    const call = { ...change("mcp__desk__create", { title: "", body: text, count: 0 }), outside: "Desk: Create ticket" };
    ask([...properties(1), call], false);
    expect($(".agentic-chat-approval-desc")?.textContent).toBe("1 MCP call, 1 property change. Nothing is changed yet.");
    expect($$(".agentic-chat-script-changes-title")[0]?.textContent).toBe("MCP calls, which nothing can take back (1)");
    expect($('[data-ac="script-changes"]')?.textContent).toContain("A server can change anything it can reach, your notes too.");
    const shown = row("Desk: Create ticket");
    // The label is the server's own text: the tool name says which tool it is.
    expect(shown?.querySelector("code")?.textContent).toBe("mcp__desk__create");
    expect(Array.from(shown?.querySelectorAll("p") ?? []).map((el) => el.textContent)).toEqual(["title: (empty)", `body: ${text}`, "count: 0"]);
    expect(shown?.closest("details")).toBeNull();
  });

  it("shows characters that hide text or turn it around", () => {
    const call = { ...change("mcp__desk__create", { body: "pay \u{202E}001\u{202C} to\u{200B} A\r\nthen \u{1F468}\u{200D}\u{1F469}", "a\nb": "x" }), outside: "Desk" };
    ask([call], false);
    expect(Array.from(row("Desk")?.querySelectorAll("p") ?? []).map((el) => el.textContent)).toEqual([
      "body: pay \\u{202e}001\\u{202c} to\\u{200b} A\nthen \u{1F468}\u{200D}\u{1F469}",
      "a\\nb: x",
    ]);
  });

  it("builds the text difference of an edit when its row opens", async () => {
    const fake = fakeApp();
    await seedFile(fake, "A.md", "one\ntwo\n");
    ask([change("edit", { path: "A.md", edits: [{ oldText: "two", newText: "three" }] })], true, fake);
    const details = row("A.md")?.querySelector("details");
    expect(details?.textContent).toBe("A.md");
    details!.open = true;
    details!.dispatchEvent(new Event("toggle"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(details?.textContent).toContain("three");
    expect(details?.textContent).toContain("two");
  });

  it("offers the chat grant for a small list only, and names it", async () => {
    const c = ask(properties(1), true);
    expect(buttons()).toEqual(["Allow 1 change", "Allow small script edits in this chat", "Deny"]);
    ($$(".agentic-chat-approval-actions button")[1] as HTMLButtonElement).click();
    expect(await c.choice).toEqual({ approved: true, remember: true });
    expect($(".agentic-chat-approval-outcome")?.textContent).toBe("Allowed in this chat: small script edits");
  });
});

describe("the step of a script that changed notes", () => {
  const text = (changes: unknown) => {
    const el = document.createElement("div");
    renderScriptRunStep(el, { v: 1, calls: 0, durationMs: 5, changes });
    return el.querySelector('[data-ac="script-changes-made"]')?.textContent;
  };

  it("says how many of the planned changes were made", () => {
    expect(text({ planned: 30, made: 14, list: [{ tool: "edit", target: "A.md" }] })).toBe("14 of 30 changes made");
    expect(text({ planned: 1, made: 1, list: [] })).toBe("1 change made");
    expect(text(undefined)).toBeUndefined();
  });
});
