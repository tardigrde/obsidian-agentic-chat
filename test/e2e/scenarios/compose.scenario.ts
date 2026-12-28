import { $, browser } from "@wdio/globals";
import { openChat, submitComposer, waitForIdle, waitForTranscript } from "../support/chat";
import { chatLeafCount, type Scenario } from "../support/scenario";
import { gatewayUrl, must, restartPlugin } from "../support/settings-scenario";
import { pickSuggestion } from "../support/suggest";
import { expectUserSees } from "../support/visible";
import { text } from "../../support/fake-gateway";

/** Writing a message: keys, selections, the menus of the composer, and the effort knob. */

const INPUT = '[data-ac="composer-input"]';
const MENU = ".agentic-chat-autocomplete";

async function composerValue(): Promise<string> {
  return await browser.execute((input) => document.querySelector<HTMLTextAreaElement>(input)?.value ?? "", INPUT);
}

/** Type like a user: the real keys, so the menus and the shortcuts see them. */
async function type(value: string): Promise<void> {
  // A click in a composer with text moves the cursor, so click only to get the focus.
  if (!(await $(INPUT).isFocused())) await $(INPUT).click();
  await browser.keys(value.split(""));
}

async function chipLabels(): Promise<string[]> {
  return await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-chip-label")).map((el) => el.innerText.trim()));
}

export const enterSends: Scenario = {
  id: "OPEN-enter-and-shift-enter",
  claims: ["OPEN-1", "OPEN-2"],
  turns: [text("Two lines received.")],
  act: async (gateway) => {
    await type("first line");
    await browser.keys(["Shift", "Enter"]);
    await type("second line");
    must((await composerValue()) === "first line\nsecond line", `Shift+Enter did not add a line: ${JSON.stringify(await composerValue())}`);
    must(gateway.chatRequests.length === 0, "Shift+Enter sent the message");
    await browser.keys("Enter");
    await waitForTranscript("Two lines received.", 30_000);
    must((await composerValue()) === "", "the sent text is still in the composer");
  },
  expect: { sees: ["first line", "second line", "Two lines received."], session: { roles: ["user", "assistant"] }, wire: { requests: 1, bodyContains: [{ request: 0, text: "first line\nsecond line" }] } },
};

export const selectionToChat: Scenario = {
  id: "OPEN-selection-to-chat",
  claims: ["OPEN-3"],
  vault: { "Scenario/Lines.md": "alpha line\nbravo line\ncharlie line\ndelta line\n" },
  turns: [text("Read the two lines.")],
  act: async (gateway) => {
    await browser.executeObsidian(async ({ app, obsidian }) => {
      const file = app.vault.getAbstractFileByPath("Scenario/Lines.md");
      if (!(file instanceof obsidian.TFile)) throw new Error("the note is missing");
      const leaf = app.workspace.getLeaf("tab");
      await leaf.openFile(file, { state: { mode: "source" } });
      app.workspace.setActiveLeaf(leaf, { focus: true });
      const view = leaf.view;
      if (!(view instanceof obsidian.MarkdownView)) throw new Error("the note is not in an editor");
      view.editor.setSelection({ line: 1, ch: 0 }, { line: 2, ch: 12 });
    });
    await browser.executeObsidianCommand("agentic-chat:send-to-chat");
    await browser.waitUntil(async () => (await chipLabels()).includes("Scenario/Lines.md:2-3"), { timeout: 5_000, timeoutMsg: "the selected lines are not in the composer" });
    must(gateway.chatRequests.length === 0, "Send selection to chat sent a message");
    // What the chip holds is exactly the selection: it goes with the next message.
    await submitComposer("what do these say");
    await waitForTranscript("Read the two lines.", 30_000);
  },
  expect: {
    sees: ["Read the two lines."],
    wire: {
      requests: 1,
      custom: (requests) => {
        const body = JSON.stringify(requests[0]?.body);
        return [
          ...["bravo line", "charlie line"].filter((line) => !body.includes(line)).map((line) => `the message lacks the selected ${line}`),
          ...["alpha line", "delta line"].filter((line) => body.includes(line)).map((line) => `the message has ${line}, which was not selected`),
        ];
      },
    },
  },
};

/** The menu is above the input card, and every corner of it can be seen and clicked. */
async function menuProblems(): Promise<string[]> {
  return await browser.execute((selector) => {
    const menu = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
    const card = document.querySelector<HTMLElement>('[data-ac="composer-card"]')?.getBoundingClientRect();
    if (!menu || !card || menu.width === 0 || menu.height === 0) return ["no menu"];
    const problems: string[] = [];
    if (menu.bottom > card.top + 2) problems.push(`the menu ends at ${menu.bottom}, below the top of the input card at ${card.top}`);
    for (const [x, y] of [[menu.left + 6, menu.top + 6], [menu.right - 6, menu.top + 6], [menu.left + 6, menu.bottom - 6], [menu.right - 6, menu.bottom - 6]]) {
      const hit = document.elementFromPoint(x, y);
      if (!hit?.closest(selector)) problems.push(`${Math.round(x)},${Math.round(y)} is covered by ${hit?.className ?? "nothing"}`);
    }
    return problems;
  }, MENU);
}

async function menuItems(): Promise<string[]> {
  return await browser.execute((selector) => Array.from(document.querySelectorAll<HTMLElement>(`${selector} .agentic-chat-autocomplete-item`)).map((item) => item.innerText.trim()), MENU);
}

export const commandMenu: Scenario = {
  id: "OPEN-command-menu",
  claims: ["OPEN-6", "CMD-1"],
  turns: [],
  act: async () => {
    await type("/");
    await browser.waitUntil(async () => (await menuItems()).some((item) => item.startsWith("/help")), { timeout: 5_000, timeoutMsg: "/ does not open the command menu" });
    const all = (await menuItems()).length;
    let problems = await menuProblems();
    must(problems.length === 0, `after /: ${problems.join("; ")}`);
    // `/sta` narrows it to the commands with those letters in the name. A match in the description only is not listed.
    await type("sta");
    await browser.waitUntil(async () => (await menuItems()).length < all, { timeout: 5_000, timeoutMsg: "/sta does not narrow the menu" });
    const items = await menuItems();
    must(items.length > 0 && items.every((item) => /^\S*sta/i.test(item)), `/sta lists ${JSON.stringify(items)}`);
    problems = await menuProblems();
    must(problems.length === 0, `after /sta: ${problems.join("; ")}`);
  },
  expect: { wire: { requests: 0 } },
};

export const attachButton: Scenario = {
  id: "OPEN-attach-button",
  claims: ["OPEN-7"],
  vault: { "Scenario/Pick Me.md": "The picked note." },
  turns: [text("Got the note.")],
  act: async () => {
    await $(".agentic-chat-attach").click();
    await browser.waitUntil(async () => (await composerValue()) === "@", { timeout: 5_000, timeoutMsg: "the attach button did not add @" });
    await expectUserSees(MENU);
    // It is the note picker: it finds a note, and a pick attaches it.
    await browser.keys("Pick Me".split(""));
    await browser.waitUntil(async () => (await menuItems()).some((item) => item.includes("Pick Me")), { timeout: 5_000, timeoutMsg: "the picker does not list the note" });
    await browser.keys("Enter");
    await browser.waitUntil(async () => (await chipLabels()).includes("Scenario/Pick Me.md"), { timeout: 5_000, timeoutMsg: "the picked note is not attached" });
    await submitComposer("read it");
    await waitForTranscript("Got the note.", 30_000);
  },
  expect: { sees: ["Got the note."], wire: { requests: 1, bodyContains: [{ request: 0, text: "The picked note." }] } },
};

export const deleteWord: Scenario = {
  id: "OPEN-ctrl-w",
  claims: ["OPEN-8"],
  turns: [],
  act: async () => {
    await type("hello brave world");
    await browser.keys(["Control", "w"]);
    // The plugin leaves Ctrl+W alone on macOS, where Cmd+W closes a tab: nothing may change there.
    const left = process.platform === "darwin" ? "hello brave world" : "hello brave ";
    await browser.waitUntil(async () => (await composerValue()) === left, { timeout: 5_000, timeoutMsg: `the composer does not read ${JSON.stringify(left)} after Ctrl+W` });
    must((await chatLeafCount()) === 1, "Ctrl+W closed the chat pane");
    await expectUserSees(INPUT);
  },
  expect: { wire: { requests: 0 } },
};

export const composerAboveKeyboard: Scenario = {
  id: "OPEN-phone-keyboard",
  claims: ["OPEN-9"],
  phone: "only",
  turns: [text("Typed over the keyboard.")],
  act: async () => {
    // Obsidian Mobile shrinks the app container to the top of the keyboard, and not the drawer: do the same.
    await browser.execute(() => {
      const app = document.querySelector<HTMLElement>(".app-container");
      if (app) app.style.height = `${app.getBoundingClientRect().height - 300}px`;
    });
    try {
      must(await browser.execute(() => document.querySelector('.workspace-drawer [data-ac="view"]') !== null), "the chat is not in the sidebar drawer");
      const room = async (): Promise<number> =>
        await browser.execute(() => {
          const keyboard = document.querySelector<HTMLElement>(".app-container")?.getBoundingClientRect().bottom ?? -1;
          return keyboard - (document.querySelector<HTMLElement>('[data-ac="composer-card"]')?.getBoundingClientRect().bottom ?? 9_999);
        });
      await browser.waitUntil(async () => (await room()) >= 0 && (await room()) <= 40, { timeout: 5_000, timeoutMsg: "the composer is not just above the keyboard" });
      await expectUserSees(INPUT);
      await submitComposer("typed on a phone");
      await waitForTranscript("Typed over the keyboard.", 30_000);
    } finally {
      await browser.execute(() => document.querySelector<HTMLElement>(".app-container")?.style.removeProperty("height"));
    }
  },
  expect: { sees: ["Typed over the keyboard."], wire: { requests: 1 } },
};

async function effort(): Promise<string> {
  return await browser.execute(() => document.querySelector<HTMLElement>('[data-ac="effort"]')?.innerText.trim().toLowerCase() ?? "");
}

/** Click the knob until it is back at the start, and return what it offered. */
async function offeredEfforts(): Promise<string[]> {
  const offered = [await effort()];
  for (let clicks = 0; clicks < 10; clicks += 1) {
    const before = await effort();
    await $('[data-ac="effort"]').click();
    await browser.waitUntil(async () => (await effort()) !== before, { timeout: 5_000 }).catch(async () => {
      // A failed save says so in a notice; no notice means the click was lost or ignored.
      const notices = await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".notice")).map((notice) => notice.innerText.trim()));
      throw new Error(`the effort knob stays on ${before}; offered so far ${JSON.stringify(offered)}; notices ${JSON.stringify(notices)}`);
    });
    const now = await effort();
    if (now === offered[0]) return offered;
    offered.push(now);
  }
  throw new Error(`the effort knob never came back to ${offered[0]}: ${JSON.stringify(offered)}`);
}

export const effortKnob: Scenario = {
  id: "OPEN-effort-knob",
  claims: ["OPEN-10"],
  gateway: {
    models: [
      { id: "thinker", context_length: 128_000, reasoning: { supported_efforts: ["none", "low", "high"] } },
      { id: "always-thinks", context_length: 128_000, reasoning: { supported_efforts: ["minimal", "medium"] } },
    ],
  },
  turns: [text("The provider decided."), text("Thought hard.")],
  act: async () => {
    // A new install: the file holds only what the user must set.
    await restartPlugin({ data: { provider: "openai-compatible", openaiCompatibleBaseUrl: await gatewayUrl(), openaiCompatibleModel: "thinker" } });
    await submitComposer("/new");
    await waitForIdle();
    await browser.waitUntil(async () => (await effort()) === "default", { timeout: 10_000, timeoutMsg: "a new install does not start on Default" });
    await submitComposer("first");
    await waitForTranscript("The provider decided.", 30_000);
    await waitForIdle();
    let offered = await offeredEfforts();
    must(JSON.stringify(offered) === '["default","off","low","high"]', `a model that can turn reasoning off offers ${JSON.stringify(offered)}`);
    while ((await effort()) !== "high") await $('[data-ac="effort"]').click();
    await submitComposer("second");
    await waitForTranscript("Thought hard.", 30_000);
    await waitForIdle();
    // Another model, other choices: no Off, and its own levels.
    await submitComposer("/new");
    await waitForIdle();
    await submitComposer("/model");
    await pickSuggestion("always-thinks");
    await browser.waitUntil(async () => (await $('[data-ac="model-pill"]').getText()).includes("always-thinks"), { timeout: 5_000, timeoutMsg: "the model did not change" });
    offered = await offeredEfforts();
    must(JSON.stringify(offered) === '["default","minimal","medium"]', `a model that always reasons offers ${JSON.stringify(offered)}`);
    await openChat();
  },
  expect: {
    wire: {
      requests: 2,
      custom: (requests) => {
        const sent = requests.map((request) => request.body?.reasoning_effort ?? "none named");
        return JSON.stringify(sent) === '["none named","high"]' ? [] : [`the requests asked for ${JSON.stringify(sent)}`];
      },
    },
  },
};
