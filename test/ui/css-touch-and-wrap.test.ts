import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("styles.css", "utf8");

function rule(selector: string): string {
  const start = css.indexOf(selector + " {");
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

describe("small-screen rules in styles.css", () => {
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
  });
});
