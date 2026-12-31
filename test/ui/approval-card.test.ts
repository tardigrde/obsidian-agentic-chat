import { afterEach, describe, expect, it } from "vitest";
import type { ToolApprovalRequest } from "../../src/agent/tool-call-controller";
import { STOPPED_APPROVAL_REASON } from "../../src/agent/tool-call-controller";
import { ApprovalCard } from "../../src/ui/approval-card";
import { sectionAbove } from "../../src/vault/diff";
import { fakeApp, seedFile, settle, type FakeApp } from "./support/mount-chat-view";

/** What the inline approval card shows and how each control settles the decision. */

let card: ApprovalCard | null = null;

afterEach(() => {
  card?.stop();
  card?.el.remove();
  card = null;
});

function ask(
  app: FakeApp,
  request: Partial<ToolApprovalRequest> & { toolName: string; args: unknown },
  signal?: AbortSignal,
): ApprovalCard {
  card = new ApprovalCard({ app: app.app, request: { label: request.toolName, ...request } as ToolApprovalRequest, signal });
  document.body.appendChild(card.el);
  return card;
}

const $ = <T extends Element = HTMLElement>(selector: string) => card?.el.querySelector<T>(selector) ?? null;
const $$ = (selector: string) => Array.from(card?.el.querySelectorAll<HTMLElement>(selector) ?? []);
const button = (label: string) => $$("button").find((el) => el.textContent === label) as HTMLButtonElement | undefined;
const diffLines = () =>
  $$(".agentic-chat-approval-diff-line").map((el) => `${el.className.replace("agentic-chat-approval-diff-line ", "")}|${el.textContent}`);
const key = (target: HTMLElement, value: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));

describe("ApprovalCard rendering", () => {
  it.each([
    ["a subagent on a named profile", { toolName: "subagent", args: { agent: "explorer", task: "read", profile: "Work" } }],
    ["a recursive delete", { toolName: "delete", args: { path: "Notes", recursive: true } }],
  ])("%s asks each time, so the card offers no grant for the chat", async (_name, request) => {
    const c = ask(fakeApp(), request);
    await settle();
    expect(button("Allow in this chat")).toBeUndefined();
    expect(button("Deny")).toBeDefined();
    button("Allow")?.click();
    await expect(c.choice).resolves.toEqual({ approved: true, remember: false });
  });

  it("a subagent on the chat's own profile can get a grant for the chat", async () => {
    ask(fakeApp(), { toolName: "subagent", args: { agent: "explorer", task: "read" } });
    await settle();
    expect(button("Allow in this chat")).toBeDefined();
  });

  it("previews an edit as an exact diff with a +/- stat and expandable context; Allow settles once", async () => {
    const app = fakeApp();
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    await seedFile(app, "Notes/long.md", lines.join("\n"));
    const c = ask(app, { toolName: "edit", label: "Edit note", args: { path: "Notes/long.md", edits: [{ oldText: "line 15", newText: "line fifteen" }] } });
    await settle();

    // Compact, as in the design: the head names the action and path, one stat line, no generic description.
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Edit Notes/long.md");
    expect($$(".agentic-chat-approval-summary").map((el) => el.textContent)).toEqual(["+1 −1"]);
    expect($(".agentic-chat-approval-desc")).toBeNull();
    expect(diffLines()).toContain("is-remove|- line 15");
    expect(diffLines()).toContain("is-add|+ line fifteen");
    const shownBefore = diffLines().length;
    const expand = $$(".agentic-chat-diff-expand").find((el) => el.textContent?.includes("above"));
    expect(expand?.textContent).toBe("Show 5 more lines above");
    expand?.click();
    expect(diffLines().length).toBe(shownBefore + 5);

    button("Allow")?.click();
    await expect(c.choice).resolves.toEqual({ approved: true, remember: false });
    // Resolved: one muted line that stays as a record.
    expect(c.el.classList.contains("is-resolved")).toBe(true);
    expect($(".agentic-chat-approval-outcome")?.textContent).toBe("Allowed once");
    expect($(".agentic-chat-diff-window")).toBeNull();
    button("Deny")?.click();
    expect(c.outcome).toBe("allowed");
  });

  it("previews a new file as Create with every line added", async () => {
    const app = fakeApp();
    ask(app, { toolName: "write", args: { path: "Notes/new.md", content: "a\nb" } });
    await settle();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Create Notes/new.md");
    expect($$(".agentic-chat-approval-summary").map((el) => el.textContent)).toEqual(["+2 −0"]);
    expect(diffLines()).toEqual(["is-add|+ a", "is-add|+ b"]);
  });

  it("previews a delete as a trash move and a rename as from -> to", async () => {
    const app = fakeApp();
    await seedFile(app, "Notes/old.md", "bye");
    ask(app, { toolName: "delete", args: { path: "Notes/old.md" } });
    await settle();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Move Notes/old.md to trash");
    expect(diffLines()).toEqual(["is-remove|- bye"]);
    card?.stop();

    ask(app, { toolName: "rename", args: { path: "Notes/old.md", newPath: "Archive/old.md" } });
    await settle();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Rename Notes/old.md → Archive/old.md");
  });

  it("Show more pages a large diff past the first 400 lines until the end", async () => {
    const app = fakeApp();
    const content = Array.from({ length: 600 }, (_, index) => `line ${index + 1}`).join("\n");
    ask(app, { toolName: "write", args: { path: "Notes/large.md", content } });
    await settle();
    expect(diffLines()).toHaveLength(400);
    expect(diffLines().at(-1)).toContain("line 400");
    const below = () => $$(".agentic-chat-diff-expand").find((el) => el.textContent?.includes("below")) as HTMLButtonElement | undefined;
    expect(below()?.textContent).toBe("Show 100 more lines below");
    below()?.click();
    expect(diffLines()[0]).toContain("line 101");
    expect(diffLines().at(-1)).toContain("line 500");
    for (let clicks = 0; clicks < 10 && below(); clicks += 1) below()?.click();
    expect(below()).toBeUndefined();
    expect(diffLines().at(-1)).toContain("line 600");
  });

  it("the head puts the path in its own accent span and wraps instead of cutting it", async () => {
    const app = fakeApp();
    const path = "Meetings/2026/11/Weekly sync notes with a very long name.md";
    ask(app, { toolName: "write", args: { path, content: "a" } });
    await settle();
    expect($(".agentic-chat-approval-title .agentic-chat-approval-path")?.textContent).toBe(path);
    expect($(".agentic-chat-approval-title")?.getAttribute("title")).toBe(`Create ${path}`);
  });

  it("a multi-edit names a section only when every edit is in it", async () => {
    const app = fakeApp();
    await seedFile(app, "Notes/two.md", "## Setup\n\nalpha\n\n## Notes\n\nbeta\n");
    ask(app, { toolName: "edit", args: { path: "Notes/two.md", edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "beta", newText: "BETA" }] } });
    await settle();
    expect($$(".agentic-chat-approval-summary").map((el) => el.textContent)).toEqual(["+2 −2"]);
  });

  it("an exact edit names the section it changes, from the nearest heading above", async () => {
    const app = fakeApp();
    await seedFile(app, "Notes/plan.md", "# Plan\n\nIntro\n\n## Next steps\n\nTBD\n");
    ask(app, { toolName: "edit", args: { path: "Notes/plan.md", edits: [{ oldText: "TBD", newText: "- [ ] Draft scope" }] } });
    await settle();
    expect($$(".agentic-chat-approval-summary").map((el) => el.textContent)).toEqual(['+1 −1 · in "Next steps"']);
  });

  it("Show more stops (and its buttons go) once the window is too large to diff", async () => {
    const app = fakeApp();
    const head = Array.from({ length: 100 }, (_, index) => `head ${index}`).join("\n");
    const oldText = Array.from({ length: 490 }, (_, index) => `old ${index}`).join("\n");
    const newText = Array.from({ length: 490 }, (_, index) => `new ${index}`).join("\n");
    await seedFile(app, "Notes/wide.md", `${head}\n${oldText}`);
    ask(app, { toolName: "edit", args: { path: "Notes/wide.md", edits: [{ oldText, newText }] } });
    await settle();
    const above = () => $$(".agentic-chat-diff-expand") as HTMLButtonElement[];
    expect(above().length).toBeGreaterThan(0);
    // Each click grows the window by 5 lines; soon a diff of it is too large.
    for (let clicks = 0; clicks < 20 && above().length > 0; clicks += 1) {
      above()[0]?.click();
      await settle();
    }
    // The window hit the diff limit: no dead "Show more" is left.
    expect(above()).toHaveLength(0);
    expect(diffLines().length).toBeGreaterThan(0);
  });

  it("an exact edit over a huge region shows the large-change summary instead of throwing", async () => {
    const app = fakeApp();
    const oldText = Array.from({ length: 600 }, (_, index) => `old ${index}`).join("\n");
    const newText = Array.from({ length: 600 }, (_, index) => `new ${index}`).join("\n");
    await seedFile(app, "Notes/big.md", oldText);
    ask(app, { toolName: "edit", args: { path: "Notes/big.md", edits: [{ oldText, newText }] } });
    await settle();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Edit Notes/big.md");
    expect($$(".agentic-chat-approval-summary").map((el) => el.textContent)).toEqual(["Large change: 600 → 600 lines (diff omitted)."]);
  });

  it("keeps the raw arguments when an edit no longer matches the file", async () => {
    const app = fakeApp();
    await seedFile(app, "Notes/a.md", "current text");
    ask(app, { toolName: "edit", args: { path: "Notes/a.md", edits: [{ oldText: "gone", newText: "x" }] } });
    await settle();
    // No concrete preview: the generic description stays, so the user knows what the tool does.
    expect($(".agentic-chat-approval-desc")).not.toBeNull();
    expect($(".agentic-chat-approval-args")?.textContent).toContain('"oldText": "gone"');
    expect($(".agentic-chat-diff-window")).toBeNull();
  });

  it("previews a recursive folder delete with the item count and recursive flag", async () => {
    const app = fakeApp();
    await seedFile(app, "Notes/Full/one.md", "one");
    await seedFile(app, "Notes/Full/Deep/two.md", "two");
    app.vault.addDiskOnlyFile("Notes/Full/.hidden.md", "hidden");
    ask(app, { toolName: "delete", args: { path: "Notes/Full", recursive: true } });
    await settle();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Move Notes/Full to trash");
    const summary = $(".agentic-chat-approval-summary")?.textContent ?? "";
    expect(summary).toContain("4 items");
    expect(summary).toContain("recursive");
    expect(summary).not.toContain("+0");
  });

  it("previews an unindexed dot-folder delete with its disk item count", async () => {
    const app = fakeApp();
    await seedFile(app, ".Hidden/secret.md", "hidden");
    app.vault.hideFolderFromTree(".Hidden");
    Object.assign(app.app.vault.adapter, {
      stat: async (path: string) => (path === ".Hidden" ? { type: "folder" } : null),
    });
    ask(app, { toolName: "delete", args: { path: ".Hidden", recursive: true } });
    await settle();
    expect($(".agentic-chat-approval-title")?.textContent).toBe("Move .Hidden to trash");
    const summary = $(".agentic-chat-approval-summary")?.textContent ?? "";
    expect(summary).toContain("1 item");
    expect(summary).toContain("recursive");
    expect(summary).not.toContain("+0");
  });

  it("fails closed in the folder delete preview when the disk listing fails", async () => {
    const app = fakeApp();
    await seedFile(app, "Notes/Full/one.md", "one");
    Object.assign(app.app.vault.adapter, {
      list: async () => {
        throw new Error("permission denied");
      },
    });
    ask(app, { toolName: "delete", args: { path: "Notes/Full", recursive: true } });
    await settle();
    const summary = $(".agentic-chat-approval-summary")?.textContent ?? "";
    expect(summary).toContain("Cannot preview this folder");
    expect(summary).toContain("permission denied");
    expect(summary).not.toContain("items");
  });

  it("D6: fails closed with an error instead of +0 -0 when a stat-less adapter cannot list the target", async () => {
    const app = fakeApp();
    await seedFile(app, ".Hidden/one.md", "one");
    app.vault.hideFolderFromTree(".Hidden");
    Object.assign(app.app.vault.adapter, {
      stat: undefined,
      list: async () => {
        throw new Error("permission denied");
      },
    });
    ask(app, { toolName: "delete", args: { path: ".Hidden", recursive: true } });
    await settle();
    const summary = $(".agentic-chat-approval-summary")?.textContent ?? "";
    expect(summary).toContain("Cannot preview this folder");
    expect(summary).toContain("permission denied");
    expect(summary).not.toContain("+0");
  });

  it("shows every argument when a non-preview tool has a long first argument", () => {
    ask(fakeApp(), {
      toolName: "mcp__srv__send",
      args: { first: "x".repeat(2_500), last: "LATER_ARGUMENT_VISIBLE" },
    });
    const text = $(".agentic-chat-approval-args")?.textContent ?? "";
    expect(text).toContain("LATER_ARGUMENT_VISIBLE");
    expect(text.length).toBeGreaterThan(2_500);
  });
});

describe("ApprovalCard decisions", () => {
  it("the deny reason box has a Cancel button that disarms without denying", async () => {
    const c = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    button("Deny")?.click();
    expect(c.phase).toBe("deny-armed");
    const cancel = $<HTMLButtonElement>('[data-ac="approval-deny-cancel"]');
    expect(cancel?.textContent).toBe("Cancel");
    expect($(".agentic-chat-deny-reason")?.style.display).not.toBe("none");
    cancel?.click();
    expect(c.phase).toBe("open");
    expect($(".agentic-chat-deny-reason")?.style.display).toBe("none");
    expect(button("Deny")?.textContent).toBe("Deny");
    expect(c.settled).toBe(false);
    expect($<HTMLInputElement>(".agentic-chat-deny-reason-input")?.value).toBe("");
  });

  it("Allow in this chat remembers the choice for the tool in this chat (A5)", async () => {
    const c = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    button("Allow in this chat")?.click();
    await expect(c.choice).resolves.toEqual({ approved: true, remember: true });
    expect($(".agentic-chat-approval-outcome")?.textContent).toBe("Allowed in this chat: write");
  });

  it("a web download offers Always allow now that it has a settings row", async () => {
    ask(fakeApp(), { toolName: "download_file", args: { url: "https://example.com/a.pdf", path: "a.pdf" } });
    await settle();
    expect($('[data-ac="approval-always"]')).not.toBeNull();
    expect($(".agentic-chat-approval-note")?.textContent ?? "").not.toContain("cannot be remembered");
  });

  it("Enter allows; Esc arms the deny, and Enter in the reason confirms it with the reason", async () => {
    const allowed = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    key(allowed.el, "Enter");
    await expect(allowed.choice).resolves.toEqual({ approved: true, remember: false });

    const denied = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    key(denied.el, "Escape");
    expect(denied.phase).toBe("deny-armed");
    expect(button("Confirm deny")).toBeDefined();
    const reason = $<HTMLTextAreaElement>(".agentic-chat-deny-reason-input");
    reason!.value = "wrong folder";
    key(reason!, "Enter");
    await expect(denied.choice).resolves.toEqual({ approved: false, remember: false, reason: "wrong folder" });
    expect($(".agentic-chat-approval-outcome")?.textContent).toBe("Denied");
  });

  it("Esc in the reason disarms the deny; Enter on the card with the deny armed never allows", async () => {
    const c = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    button("Deny")?.click();
    expect(c.phase).toBe("deny-armed");
    key($<HTMLTextAreaElement>(".agentic-chat-deny-reason-input")!, "Escape");
    expect(c.phase).toBe("open");
    expect(button("Deny")).toBeDefined();

    button("Deny")?.click();
    key(c.el, "Enter");
    await expect(c.choice).resolves.toEqual({ approved: false, remember: false, reason: undefined });
  });

  it("settles as stopped when the turn aborts, and a late click does not change it", async () => {
    const controller = new AbortController();
    const c = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } }, controller.signal);
    controller.abort();
    await expect(c.choice).resolves.toEqual({ approved: false, remember: false, reason: STOPPED_APPROVAL_REASON, stopped: true });
    expect($(".agentic-chat-approval-outcome")?.textContent).toBe("Stopped");
    button("Allow")?.click();
    expect(c.outcome).toBe("stopped");
  });

  it("settles at once when the turn was already aborted, and stop() (a closing tab) settles once", async () => {
    const controller = new AbortController();
    controller.abort();
    const early = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } }, controller.signal);
    expect(early.settled).toBe(true);
    await expect(early.choice).resolves.toMatchObject({ stopped: true });

    const closing = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    closing.stop();
    closing.stop();
    await expect(closing.choice).resolves.toMatchObject({ approved: false, stopped: true });
  });

  it("ignores held-key repeats and IME composing in the card and deny-reason handlers", async () => {
    const c = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    const dispatch = (target: Element, init: KeyboardEventInit) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    dispatch(c.el, { key: "Enter", repeat: true });
    dispatch(c.el, { key: "Enter", isComposing: true });
    expect(c.settled).toBe(false);
    key(c.el, "Enter");
    await expect(c.choice).resolves.toEqual({ approved: true, remember: false });

    const denied = ask(fakeApp(), { toolName: "write", args: { path: "a.md", content: "" } });
    button("Deny")?.click();
    const reason = $<HTMLTextAreaElement>(".agentic-chat-deny-reason-input")!;
    reason.value = "why";
    dispatch(reason, { key: "Enter", repeat: true });
    dispatch(reason, { key: "Enter", isComposing: true });
    dispatch(reason, { key: "Escape", repeat: true });
    expect(denied.phase).toBe("deny-armed");
    dispatch(reason, { key: "Enter" });
    await expect(denied.choice).resolves.toEqual({ approved: false, remember: false, reason: "why" });
  });
});

describe("the section hint above a change", () => {
  it("reads the heading text as before: closing hashes, tabs, and inner hashes", () => {
    const cases: Array<[string, string | undefined]> = [
      ["## Next steps\nTBD", "Next steps"],
      ["## Title ##\nTBD", "Title"],
      ["#\tTabbed  \nTBD", "Tabbed"],
      ["### C# notes\nTBD", "C# notes"],
      ["####### seven\nTBD", undefined],
      ["#nospace\nTBD", undefined],
    ];
    for (const [content, heading] of cases) expect(sectionAbove(content, "TBD"), content).toBe(heading);
  });

  it("stays fast on a long heading line, so opening the card never freezes the app", () => {
    const content = `# a${" ".repeat(3_000)}b\nTBD`;
    const start = performance.now();
    expect(sectionAbove(content, "TBD")).toBe(`a${" ".repeat(3_000)}b`.slice(0, 39) + "…");
    expect(performance.now() - start).toBeLessThan(500);
  });
});
