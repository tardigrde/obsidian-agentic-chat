import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCard } from "../../src/ui/approval-card";
import { fakeApp, settle, type MountedChatView } from "./support/mount-chat-view";

/** Behavior of the last polish before v1.0.0 (chaos findings). */

let ui: MountedChatView;

afterEach(async () => {
  await ui?.close();
  ui = undefined as unknown as MountedChatView;
  document.body.empty();
});

describe("approval card with a path that is not allowed", () => {
  it.each([
    ["write", { path: "../outside.md", content: "x" }],
    ["write", { path: "/tmp/outside.md", content: "x" }],
    ["write", { path: "", content: "x" }],
    ["delete", { path: "../outside.md" }],
    ["rename", { path: "Notes/a.md", newPath: "../outside.md" }],
    ["set_properties", { path: "../outside.md", properties: {} }],
    ["download_file", { url: "https://example.com/a.png", path: "/tmp/a.png" }],
  ])("%s %j says the path is not allowed and keeps its controls", async (toolName, args) => {
    const card = new ApprovalCard({ app: fakeApp().app, request: { toolName, label: toolName, args } as never });
    document.body.appendChild(card.el);
    await settle();
    expect(card.el.querySelector(".agentic-chat-approval-blocked")?.textContent).toContain("not allowed");
    expect(card.el.querySelector('[data-ac="approval-deny"]')).not.toBeNull();
    card.stop();
  });

  it("cannot be allowed, by button or by Enter; Deny still works", async () => {
    const args = { path: "../outside.md", content: "x" };
    const card = new ApprovalCard({ app: fakeApp().app, request: { toolName: "write", label: "write", args } as never });
    document.body.appendChild(card.el);
    expect(card.el.querySelector<HTMLButtonElement>('[data-ac="approval-allow"]')?.disabled).toBe(true);
    expect(card.el.querySelector<HTMLButtonElement>('[data-ac="approval-always"]')?.disabled).toBe(true);
    card.el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(card.settled).toBe(false);
    const deny = card.el.querySelector<HTMLButtonElement>('[data-ac="approval-deny"]') as HTMLButtonElement;
    deny.click();
    deny.click();
    expect(await card.choice).toMatchObject({ approved: false });
  });

  it("leaves an MCP tool's own path argument alone", async () => {
    const card = new ApprovalCard({ app: fakeApp().app, request: { toolName: "mcp__files__stat", label: "stat", args: { path: "/etc" } } as never });
    document.body.appendChild(card.el);
    await settle();
    expect(card.el.querySelector(".agentic-chat-approval-blocked")).toBeNull();
    card.stop();
  });
});
