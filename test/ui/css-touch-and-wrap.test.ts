import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("styles.css", "utf8");

function rule(selector: string): string {
  const start = css.indexOf(selector + " {");
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

describe("small-screen rules in styles.css", () => {
  it("leaves the keyboard room to Obsidian in its own phone sidebar page", () => {
    const block = rule("body.is-sidebar-web-view.has-native-chrome.is-phone:not(.is-android) .workspace-drawer .agentic-chat-view");
    expect(block).toContain("--ac-safe-bottom: 0px");
  });

  it("scrolls only the history rows, so the search stays on top", () => {
    expect(rule(".agentic-chat-session-list")).toContain("flex-direction: column");
    expect(rule(".agentic-chat-session-rows")).toContain("overflow-y: auto");
  });

  it("gives history rename and delete the touch size (A03-M32)", () => {
    const block = rule(".agentic-chat-session-rename,\n.agentic-chat-session-delete");
    expect(block).toContain("min-width: var(--ac-hit)");
    expect(block).toContain("min-height: var(--ac-hit)");
    expect(css).toMatch(/\.is-mobile[^{]*\{[^}]*--ac-hit: 44px/);
  });

  it("wraps the report text instead of running off the screen (A08-M35)", () => {
    const block = rule(".agentic-chat-report-modal-body");
    expect(block).toContain("white-space: pre-wrap");
    expect(block).toContain("overflow-wrap: anywhere");
  });

  it("wraps the subagent report block text like the report modal (#783)", () => {
    const block = rule(".agentic-chat-subagent-event pre");
    expect(block).toContain("white-space: pre-wrap");
    expect(block).toContain("overflow-wrap: anywhere");
    const body = rule(".agentic-chat-subagent-event-body");
    expect(body).toContain("overflow-wrap: anywhere");
  });

  it("styles Open full report like the chat chips, with a small icon on the path line (S4)", () => {
    const button = rule(".agentic-chat-view button.agentic-chat-subagent-open-report");
    expect(button).toContain("display: inline-flex");
    expect(button).toContain("border: var(--ac-line) solid var(--ac-border)");
    expect(button).toContain("color: var(--ac-text-muted)");
    const hover = rule(".agentic-chat-view button.agentic-chat-subagent-open-report:hover");
    expect(hover).toContain("color: var(--ac-text)");
    const footer = rule(".agentic-chat-subagent-report-footer");
    expect(footer).toContain("display: flex");
    const icon = rule(".agentic-chat-subagent-open-report-icon svg");
    expect(icon).toContain("width: var(--ac-icon-xs)");
  });
});
