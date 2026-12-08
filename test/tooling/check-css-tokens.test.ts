import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALLOWLIST, checkCssTokens, declarations } from "../../scripts/check-css-tokens.mjs";

const styles = readFileSync(fileURLToPath(new URL("../../styles.css", import.meta.url)), "utf8");

describe("css token rule", () => {
  it("styles.css uses only --ac-* tokens outside the token layer, with an empty allowlist", () => {
    expect(ALLOWLIST).toEqual([]);
    expect(checkCssTokens(styles)).toEqual([]);
    expect(declarations(styles).length).toBeGreaterThan(500);
  });

  it("puts the reduced-motion block after every animation rule, so it wins the cascade", () => {
    const reduced = styles.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    const lastAnimation = styles.lastIndexOf("animation: agentic-chat-");
    expect(reduced).toBeGreaterThan(-1);
    expect(lastAnimation).toBeGreaterThan(-1);
    expect(reduced).toBeGreaterThan(lastAnimation);
  });

  it("turns off every animated selector in the reduced-motion block, with the same selector (so the same specificity)", () => {
    const css = styles.replace(/\/\*[\s\S]*?\*\//g, "");
    const reducedStart = css.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    expect(reducedStart).toBeGreaterThan(-1);
    const selectorsOf = (text: string): Array<{ selectors: string[]; body: string }> =>
      [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
        selectors: match[1].split(",").map((selector) => selector.trim()),
        body: match[2],
      }));
    // Every rule that starts an agentic-chat animation, by shorthand or longhand, with or without a final semicolon.
    const animated = selectorsOf(css.slice(0, reducedStart))
      .filter((rule) => /\banimation(?:-name)?\s*:\s*agentic-chat-/.test(rule.body))
      .flatMap((rule) => rule.selectors);
    // The reduced block, read to its closing brace, may hold several rules.
    const open = css.indexOf("{", reducedStart);
    let depth = 1;
    let close = open + 1;
    while (depth > 0 && close < css.length) {
      if (css[close] === "{") depth += 1;
      else if (css[close] === "}") depth -= 1;
      close += 1;
    }
    const turnedOff = selectorsOf(css.slice(open + 1, close - 1))
      .filter((rule) => /\banimation\s*:\s*none/.test(rule.body) && /\btransition\s*:\s*none/.test(rule.body))
      .flatMap((rule) => rule.selectors);
    for (const selector of animated) expect(turnedOff).toContain(selector);
    // The three transition-only selectors cannot be found by their animation, so pin the whole list: a removal fails here.
    expect([...turnedOff].sort()).toEqual(
      [
        ".agentic-chat-spinner",
        ".agentic-chat-dot.is-running",
        ".agentic-chat-dot.is-needs-you",
        ".agentic-chat-subagent-status",
        ".agentic-chat-subagent.is-running .agentic-chat-subagent-status",
        ".agentic-chat-activity-chevron",
        ".agentic-chat-ctx-value",
      ].sort(),
    );
  });

  it("fails on a raw hex colour, a px length, and an Obsidian variable in a component rule", () => {
    const errors = checkCssTokens(`
      .agentic-chat-x {
        color: #ff0000;
        padding: 8px;
        background: var(--background-primary);
        border: 1px solid rgba(0, 0, 0, 0.1);
      }
    `);
    expect(errors.join("\n")).toMatch(/color: #ff0000 }: raw colour/);
    expect(errors.join("\n")).toMatch(/padding: 8px }: px length/);
    expect(errors.join("\n")).toMatch(/background: var\(--background-primary\) }: Obsidian variable/);
    expect(errors.filter((error) => error.includes("border:"))).toHaveLength(2);
  });

  it("fails on a :has() selector (the community-plugin scan warns on it)", () => {
    const errors = checkCssTokens(`.a:has(.b:placeholder-shown) .c { opacity: 0.5; }`);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/:has selector/);
    expect(checkCssTokens(`.a.is-empty .c { opacity: 0.5; }`)).toEqual([]);
  });

  it("allows raw values in --ac-* declarations, in media queries, and inside comments", () => {
    expect(
      checkCssTokens(`
        /* a comment may say #fff or 12px */
        .agentic-chat-view { --ac-space-2: 8px; --ac-accent: var(--interactive-accent); --ac-x: #000; }
        @media (max-width: 400px) { .agentic-chat-x { padding: var(--ac-space-2); } }
        .agentic-chat-y { color: var(--ac-accent); width: 100%; transition: opacity 160ms; }
      `),
    ).toEqual([]);
  });

  it("does not take a named colour inside a longer word", () => {
    expect(checkCssTokens(".x { animation: agentic-chat-red-pulse 1s; color: currentColor; }")).toEqual([]);
    expect(checkCssTokens(".x { color: white; }")).toHaveLength(1);
  });

  it("catches every named colour in any case, but allows transparent and currentColor", () => {
    expect(checkCssTokens(".x { color: Crimson; }")).toHaveLength(1);
    expect(checkCssTokens(".x { border-color: Teal; }")).toHaveLength(1);
    expect(checkCssTokens(".x { background: transparent; color: currentColor; }")).toEqual([]);
  });

  it("allows only --ac-* variables in component rules (any Obsidian variable is caught)", () => {
    expect(checkCssTokens(".x { color: var(--link-color); }").join("\n")).toMatch(/Obsidian variable/);
    expect(checkCssTokens(".x { background: var(--code-background); }")).toHaveLength(1);
    expect(checkCssTokens(".x { color: var(--ac-accent, var(--accent-h)); }")).toHaveLength(1);
  });

  it("checks declarations in at-rule blocks and keeps a quoted ; inside one value", () => {
    expect(checkCssTokens("@font-face { font-family: x; size-adjust: 3px; }")).toHaveLength(1);
    const uri = `.x { background-image: url("data:image/svg+xml;utf8,<path fill='#f00'/>"); }`;
    expect(checkCssTokens(uri).join("\n")).toMatch(/raw colour/);
  });
});
