import { $, browser, expect } from "@wdio/globals";
import { after, afterEach, before, describe, it } from "mocha";
import { configureScriptedPlugin, openChat, submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import { clearScriptedTurns, installScriptedTurns, releaseScriptedTurns, textTurn, toolTurn } from "../support/scripted-stream";
import { expectUserSees } from "../support/visible";

type Theme = "light" | "dark";

interface ExpectedButton {
  cls: string;
  background?: "transparent" | string;
  shadow?: "none";
  color?: string;
}

const BUTTONS: ExpectedButton[] = [
  { cls: "agentic-chat-action-row", background: "transparent", shadow: "none" },
  { cls: "agentic-chat-diff-expand", background: "transparent", shadow: "none", color: "--ac-link" },
  { cls: "agentic-chat-edit-cancel", color: "--ac-text-muted" },
  { cls: "agentic-chat-deny-cancel", color: "--ac-text-muted" },
  { cls: "agentic-chat-error-retry", background: "--ac-surface", shadow: "none", color: "--ac-text" },
  { cls: "agentic-chat-menu-item", background: "transparent", shadow: "none", color: "--ac-text" },
  { cls: "agentic-chat-source-chip", background: "transparent", shadow: "none", color: "--ac-text-muted" },
  { cls: "agentic-chat-subagent-open-report", background: "transparent", shadow: "none", color: "--ac-text-muted" },
  { cls: "agentic-chat-subagent-report-link", background: "transparent", shadow: "none", color: "--ac-link" },
];

const HOVER_BUTTONS = [
  "agentic-chat-action-row",
  "agentic-chat-error-retry",
  "agentic-chat-menu-item",
  "agentic-chat-source-chip",
  "agentic-chat-subagent-open-report",
];

const TOKENS = [...new Set(BUTTONS.flatMap((button) => [button.background?.startsWith("--") ? button.background : null, button.color ?? null]).filter((token): token is string => !!token))];

async function setTheme(theme: Theme): Promise<void> {
  await browser.execute((next) => {
    document.body.classList.toggle("theme-dark", next === "dark");
    document.body.classList.toggle("theme-light", next === "light");
  }, theme);
}

async function measureButtons(): Promise<{
  tokens: Record<string, string>;
  buttons: Record<string, { background: string; shadow: string; color: string; focusRing: boolean }>;
}> {
  return await browser.execute(
    (specs, tokens) => {
      const view = document.querySelector<HTMLElement>('[data-ac="view"]');
      const host = document.querySelector<HTMLElement>('[data-ac="messages"]') ?? view;
      if (!view || !host) throw new Error("chat view missing");
      const probe = document.createElement("span");
      view.appendChild(probe);
      const resolved: Record<string, string> = {};
      for (const token of tokens) {
        probe.style.color = `var(${token})`;
        resolved[token] = getComputedStyle(probe).color;
      }
      const composer = document.querySelector<HTMLElement>('[data-ac="composer-input"]');
      const buttons: Record<string, { background: string; shadow: string; color: string; focusRing: boolean }> = {};
      const added: HTMLElement[] = [];
      for (const spec of specs) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = spec.cls;
        button.textContent = "Label";
        host.appendChild(button);
        added.push(button);
        const style = getComputedStyle(button);
        const { backgroundColor: background, boxShadow: shadow, color } = style;
        // Focus that moves on from a text field counts as keyboard focus.
        composer?.focus();
        button.focus();
        const focusRing = button.matches(":focus-visible") && (style.outlineStyle !== "none" || style.boxShadow !== shadow);
        buttons[spec.cls] = { background, shadow, color, focusRing };
      }
      for (const element of added) element.remove();
      probe.remove();
      return { tokens: resolved, buttons };
    },
    BUTTONS,
    TOKENS,
  );
}

describe("chat button styles", function () {
  let originalTheme: Theme = "light";

  before(async function () {
    // First: the plugin must start with the scripted model, not the real one.
    await installScriptedTurns([]);
    originalTheme = await browser.execute(() => (document.body.classList.contains("theme-dark") ? "dark" : "light"));
    await configureScriptedPlugin("yolo");
    await openChat();
  });

  afterEach(async function () {
    await releaseScriptedTurns();
    const stop = await $('[data-ac="stop"]');
    if (await stop.isDisplayed().catch(() => false)) await stop.click();
    await waitForIdle(10_000);
    await releaseScriptedTurns(false);
  });

  after(async function () {
    await setTheme(originalTheme);
    await clearScriptedTurns();
  });

  it("styles the chat buttons with the plugin's values in light and dark themes", async function () {
    for (const theme of ["light", "dark"] as const) {
      await setTheme(theme);
      const measured = await measureButtons();
      for (const spec of BUTTONS) {
        const got = measured.buttons[spec.cls];
        expect(`${theme} ${spec.cls} focus ring=${got?.focusRing}`).toBe(`${theme} ${spec.cls} focus ring=true`);
        if (spec.background !== undefined) {
          const expected = spec.background === "transparent" ? "rgba(0, 0, 0, 0)" : measured.tokens[spec.background];
          expect(`${theme} ${spec.cls} background=${got?.background}`).toBe(`${theme} ${spec.cls} background=${expected}`);
        }
        if (spec.shadow !== undefined) {
          expect(`${theme} ${spec.cls} shadow=${got?.shadow}`).toBe(`${theme} ${spec.cls} shadow=${spec.shadow}`);
        }
        if (spec.color !== undefined) {
          const expected = measured.tokens[spec.color];
          expect(`${theme} ${spec.cls} color=${got?.color}`).toBe(`${theme} ${spec.cls} color=${expected}`);
        }
      }
    }
  });

  it("shows the plugin's hover color on the buttons that have one", async function () {
    for (const cls of HOVER_BUTTONS) {
      await browser.execute((name) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = name;
        button.dataset.probe = name;
        button.textContent = "Label";
        document.querySelector('[data-ac="messages"]')?.appendChild(button);
      }, cls);
      try {
        await $(`[data-probe="${cls}"]`).moveTo();
        await browser.waitUntil(
          async () =>
            await browser.execute((name) => {
              const button = document.querySelector<HTMLElement>(`[data-probe="${name}"]`);
              if (!button?.matches(":hover")) return false;
              const probe = button.parentElement!.createSpan();
              probe.style.backgroundColor = "var(--ac-hover)";
              const expected = getComputedStyle(probe).backgroundColor;
              probe.remove();
              return getComputedStyle(button).backgroundColor === expected;
            }, cls),
          { timeout: 3_000, timeoutMsg: `${cls} does not show the hover color` },
        );
      } finally {
        await browser.execute((name) => document.querySelector(`[data-probe="${name}"]`)?.remove(), cls);
      }
    }
  });

  it("wraps long ask_user choices in a narrow sidebar and answers with the full choice", async function () {
    const question = `Pick one ${"QUESTIONWORD".repeat(14)}?`;
    const choices = [
      `Option one: ${"alpha detail ".repeat(7)}CHOICE-ONE-END`,
      `Option two: ${"bravo detail ".repeat(7)}CHOICE-TWO-END`,
      `Option three: ${"charlie detail ".repeat(7)}CHOICE-THREE-END`,
    ];
    await installScriptedTurns([
      toolTurn("long-ask", "long-ask", "ask_user", { question, choices }),
      textTurn("long-ask-after", "LONG-CHOICE-ANSWERED."),
    ]);
    const previousWidth = await browser.execute(() => {
      const view = document.querySelector<HTMLElement>('[data-ac="view"]');
      if (!view) throw new Error("chat view missing");
      const old = view.style.width;
      view.style.width = "320px";
      return old;
    });
    try {
      await submitComposer("ask me a long choice question");
      await browser.waitUntil(
        async () => (await browser.execute(() => document.querySelectorAll('[data-ac="ask-choice"]').length)) === 3,
        { timeout: 10_000, timeoutMsg: "the ask_user choices never showed" },
      );
      for (let index = 1; index <= 3; index += 1) {
        await expectUserSees(`[data-ac="ask-choice"]:nth-of-type(${index})`);
      }
      const geometry = await browser.execute(() => {
        const card = document.querySelector<HTMLElement>('[data-ac="ask-user"]');
        const questionEl = document.querySelector<HTMLElement>(".agentic-chat-ask-question");
        const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-ac="ask-choice"]'));
        if (!card || !questionEl || buttons.length === 0) return null;
        const cardRect = card.getBoundingClientRect();
        const questionRect = questionEl.getBoundingClientRect();
        return {
          cardLeft: cardRect.left,
          cardRight: cardRect.right,
          question: {
            text: questionEl.textContent ?? "",
            right: questionRect.right,
            scrollWidth: questionEl.scrollWidth,
            clientWidth: questionEl.clientWidth,
          },
          choices: buttons.map((button) => {
            const rect = button.getBoundingClientRect();
            const node = button.firstChild;
            let endLeft = rect.left;
            let endRight = rect.right;
            let endBottom = rect.bottom;
            if (node && node.nodeType === Node.TEXT_NODE) {
              const range = document.createRange();
              const text = node.textContent ?? "";
              range.setStart(node, Math.max(0, text.length - 1));
              range.setEnd(node, text.length);
              const end = range.getBoundingClientRect();
              endLeft = end.left;
              endRight = end.right;
              endBottom = end.bottom;
            }
            return {
              text: button.textContent ?? "",
              left: rect.left,
              right: rect.right,
              top: rect.top,
              bottom: rect.bottom,
              scrollWidth: button.scrollWidth,
              clientWidth: button.clientWidth,
              endLeft,
              endRight,
              endBottom,
            };
          }),
        };
      });
      expect(geometry).not.toBeNull();
      if (!geometry) return;
      expect(geometry.question.right).toBeLessThanOrEqual(geometry.cardRight + 1);
      expect(geometry.question.scrollWidth).toBeLessThanOrEqual(geometry.question.clientWidth);
      for (const choice of geometry.choices) {
        expect(choice.right).toBeLessThanOrEqual(geometry.cardRight + 1);
        expect(choice.left).toBeGreaterThanOrEqual(geometry.cardLeft - 1);
        expect(choice.scrollWidth).toBeLessThanOrEqual(choice.clientWidth);
        expect(choice.endLeft).toBeGreaterThanOrEqual(choice.left - 1);
        expect(choice.endRight).toBeLessThanOrEqual(choice.right + 1);
        expect(choice.endBottom).toBeLessThanOrEqual(choice.bottom + 1);
        expect(choice.text.endsWith("-END")).toBe(true);
      }
      const target = choices[1];
      await $('[data-ac="ask-choice"]:nth-of-type(2)').click();
      await waitForTranscript("LONG-CHOICE-ANSWERED.");
      await waitForIdle();
      await browser.waitUntil(
        async () =>
          (await browser.execute(() => document.querySelector<HTMLElement>(".agentic-chat-ask-record-answer")?.textContent ?? "")) === target,
        { timeout: 5_000, timeoutMsg: "the answer record does not hold the full choice" },
      );
    } finally {
      await browser.execute((width) => {
        const view = document.querySelector<HTMLElement>('[data-ac="view"]');
        if (view) view.style.width = width;
      }, previousWidth);
    }
  });
});
