import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Touch target and iOS zoom guarantees in the mobile stylesheet rules (A02-M23, A03-M22, A04-M24). */
const css = readFileSync("styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  selectors: string[];
  body: string;
}

function rules(): Rule[] {
  const out: Rule[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push({ selectors: match[1].split(",").map((selector) => selector.trim().replace(/\s+/g, " ")), body: match[2] });
  }
  return out;
}

function hasRule(selectorPart: string, declaration: RegExp): boolean {
  return rules().some(
    (rule) => rule.selectors.some((selector) => selector.includes(".is-mobile") && selector.includes(selectorPart)) && declaration.test(rule.body),
  );
}

describe("mobile touch targets and iOS zoom", () => {
  it("grows Thought, subagent Stop, and diff-expand to the 44px hit token on touch", () => {
    for (const selector of [".agentic-chat-thought-head", ".agentic-chat-subagent-stop", ".agentic-chat-diff-expand"]) {
      expect(hasRule(selector, /min-height:\s*var\(--ac-hit\)/), selector).toBe(true);
    }
  });

  it("gives the subagent Stop a comfortable width on touch", () => {
    expect(hasRule(".agentic-chat-subagent-stop", /min-width:\s*var\(--ac-hit\)/)).toBe(true);
  });

  it("keeps the tab and session rename inputs at body size on mobile so iOS does not zoom", () => {
    for (const selector of [".agentic-chat-tab-input", ".agentic-chat-session-rename-input"]) {
      expect(hasRule(selector, /font-size:\s*var\(--ac-font-body\)/), selector).toBe(true);
    }
  });
});
