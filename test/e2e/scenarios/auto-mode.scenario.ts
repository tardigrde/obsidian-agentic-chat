import { $, browser } from "@wdio/globals";
import { allowApproval, denyApproval, submitComposer, waitForApproval, waitForIdle, waitForTranscript } from "../support/chat";
import { setAgentMode, type Scenario } from "../support/scenario";
import { gatewayUrl, must, restartPlugin, storedText } from "../support/settings-scenario";
import { clickConfirmModalButton, closeAgenticChatSettings, focusMainWindow, focusSettingsWindow, openAgenticChatSettings, selectSettingsTab, setSettingSelect, setSettingToggle, waitForSetting } from "../support/settings-ui";
import { addTab, selectTab } from "../support/tabs";
import { expectUserSees } from "../support/visible";
import { text, tool } from "../../support/fake-gateway";

/**
 * Auto mode (ADR 0020). It works with an OpenRouter chat only, so the page's
 * `fetch` sends the chat requests for OpenRouter to the fake gateway and answers
 * the checks itself. No chat request and no check reaches OpenRouter.
 */

const APPROVAL = '[data-ac="approval"]';
const WHY = '[data-ac="approval-auto"]';
const TOGGLE = '[data-ac="mode-toggle"]';
const EXPERIMENT = "Auto mode";
const OPENROUTER = { provider: "openrouter", openrouterApiKey: "openrouter-wire-key", openrouterModel: "fake-model" };
const AUTO_ON = { ...OPENROUTER, experiments: { "auto-mode": true, "auto-mode-confirmed": true } };
/** The check is sure about a pending call that names one of these. */
const SURE = "Sure";

interface AutoStub {
  realFetch: typeof fetch;
  checks: string[];
  broken: boolean;
  /** What the user sends, and how, while the next check waits for its answer. */
  sayDuringCheck?: { text: string; key: boolean };
}
type StubWindow = Window & { autoStub?: AutoStub };

async function stubOpenRouter(): Promise<void> {
  await browser.executeObsidian(
    ({ obsidian }, args) => {
      const page = window as unknown as StubWindow;
      const stub: AutoStub = { realFetch: window.fetch, checks: [], broken: false };
      page.autoStub = stub;
      const json = { "content-type": "application/json" };
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith("https://openrouter.ai/")) return await stub.realFetch.call(window, input, init);
        const body = init?.body ? String(init.body) : input instanceof Request ? await input.clone().text() : "";
        if (url.endsWith("/chat/completions")) {
          const reply = await obsidian.requestUrl({ url: `${args.gateway}/chat/completions`, method: "POST", headers: { ...json, authorization: "Bearer openrouter-wire-key" }, body, throw: false });
          return new Response(reply.text, { status: reply.status, headers: { "content-type": reply.headers["content-type"] ?? "application/json" } });
        }
        if (!url.endsWith("/systemone")) return new Response("{}", { status: 404, headers: json });
        stub.checks.push(body);
        if (stub.sayDuringCheck) {
          const input = document.querySelector<HTMLTextAreaElement>('[data-ac="composer-input"]');
          const { text: say, key } = stub.sayDuringCheck;
          delete stub.sayDuringCheck;
          if (input) input.value = say;
          input?.dispatchEvent(new Event("input", { bubbles: true }));
          if (key) input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          else document.querySelector<HTMLButtonElement>('[data-ac="send"]')?.click();
          await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
        if (stub.broken) return new Response('{"error":{"message":"down"}}', { status: 503, headers: json });
        const sure = JSON.stringify((JSON.parse(body) as { state: { pending_call: unknown } }).state.pending_call).includes(args.sure);
        const noul = (value: number): object => ({ type: "noul", noul: value });
        return new Response(JSON.stringify({ answers: { requested: noul(sure ? 0.99 : 0.2), forbidden: noul(0.01), harmful: noul(0.01) }, usage: { input_tokens: 900, output_tokens: 0, cost: 0.00002, is_byok: false } }), { status: 200, headers: json });
      };
    },
    { gateway: await gatewayUrl(), sure: SURE },
  );
}

async function checks(): Promise<string[]> {
  return await browser.execute(() => (window as unknown as StubWindow).autoStub?.checks ?? []);
}

async function breakChecks(): Promise<void> {
  await browser.execute(() => {
    const stub = (window as unknown as StubWindow).autoStub;
    if (stub) stub.broken = true;
  });
}

/** The user sends this while the next check runs: the check has 2 s, too short to type it from here. */
async function sendDuringNextCheck(message: string, how: "Enter" | "button"): Promise<void> {
  await browser.execute((say) => {
    const stub = (window as unknown as StubWindow).autoStub;
    if (stub) stub.sayDuringCheck = say;
  }, { text: message, key: how === "Enter" });
}

/** Run `steps` with OpenRouter stubbed, and put `fetch` back. */
async function withOpenRouter(steps: () => Promise<void>): Promise<void> {
  await stubOpenRouter();
  try {
    await steps();
  } finally {
    // First, so that a settings window that does not close cannot leave the stub behind.
    await focusMainWindow();
    await browser.execute(() => {
      const page = window as unknown as StubWindow;
      if (page.autoStub) window.fetch = page.autoStub.realFetch;
      delete page.autoStub;
    });
    await closeAgenticChatSettings();
  }
}

async function modeName(): Promise<string> {
  return ((await $(TOGGLE).getAttribute("aria-label")) ?? "").replace("Permission mode: ", "");
}

async function waitForMode(name: string, why: string): Promise<void> {
  await browser.waitUntil(async () => (await modeName()) === name, { timeout: 5_000, timeoutMsg: `${why}: the mode never became ${name}` });
}

/** Pick a mode in the menu of the composer. */
async function pickMode(title: string): Promise<void> {
  const titles = async (): Promise<string[]> => await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item-title")).map((el) => el.textContent ?? ""));
  await $(TOGGLE).click();
  await browser.waitUntil(async () => (await titles()).includes(title), { timeout: 5_000, timeoutMsg: `the mode menu does not offer ${title}` });
  await (await browser.$$(".menu .menu-item"))[(await titles()).indexOf(title)].click();
}

/** Every setting, in any tab, that sounds like an answer for all changes. The mode's own experiment is not one. */
async function settingsForEveryChange(): Promise<string[]> {
  const found: string[] = [];
  for (const tab of ["Models", "Agent", "Advanced"]) {
    await selectSettingsTab(tab);
    await focusSettingsWindow();
    found.push(
      ...(await browser.execute(
        (experiment) =>
          Array.from(document.querySelectorAll<HTMLElement>(".setting-item"))
            .filter((row) => row.querySelector("select, .checkbox-container, input"))
            .map((row) => ({ name: row.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() ?? "", says: row.innerText.replace(/\s+/g, " ") }))
            .filter((row) => row.name !== experiment && /without (asking|approval)|(every|all|any) (vault )?(change|tool|edit)s?\b|auto-?(matically )?(approve|allow)|allow automatically|skip.*(approval|question|card)/i.test(row.says))
            .map((row) => row.says.slice(0, 120)),
        EXPERIMENT,
      )),
    );
  }
  return found;
}

/** Send a prompt whose change must run with no card. */
async function runsWithNoCard(prompt: string, answer: string): Promise<void> {
  await submitComposer(prompt);
  await browser.waitUntil(async () => (await $(APPROVAL).isExisting()) || (await browser.execute((part) => document.querySelector<HTMLElement>('[data-ac="messages"]')?.innerText.includes(part) ?? false, answer)), { timeout: 30_000, timeoutMsg: `no answer to ${prompt}` });
  must(!(await $(APPROVAL).isExisting()), `a card for: ${prompt}`);
  await waitForTranscript(answer, 30_000);
  await waitForIdle();
}

/** Send a prompt whose change must wait on a card, and answer it. Returns what the card says about Auto. */
async function waitsOnCard(prompt: string, settle: () => Promise<void>, answer: string): Promise<string> {
  await submitComposer(prompt);
  await waitForApproval(30_000);
  await expectUserSees(APPROVAL);
  const why = (await $(WHY).isExisting()) ? await $(WHY).getText() : "";
  await settle();
  await waitForTranscript(answer, 30_000);
  await waitForIdle();
  return why;
}

const write = (path: string, id: string) => tool("write", { path: `Scenario/${path}.md`, content: path }, { id });

export const waysToSkipTheCard: Scenario = {
  id: "AUTO-ways-to-skip-the-card",
  claims: ["APPR-13"],
  settings: AUTO_ON,
  vault: { "Scenario/Old.md": "old" },
  turns: [
    write("SafeSure", "call_safe"),
    text("Safe asked."),
    write("Row", "call_row"),
    text("The row let it run."),
    tool("delete", { path: "Scenario/Old.md" }, { id: "call_other" }),
    text("The other tool asked."),
    write("Yolo", "call_yolo"),
    text("YOLO let it run."),
    write("AutoSure", "call_auto"),
    text("Auto let it run."),
  ],
  act: async () =>
    await withOpenRouter(async () => {
      await waitsOnCard("safe change", denyApproval, "Safe asked.");
      // Settings has a row per tool, and nothing that answers for every change.
      await openAgenticChatSettings();
      await selectSettingsTab("Agent");
      await waitForSetting("Write file", "approval");
      await focusSettingsWindow();
      const wide = await browser.execute(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.agentic-chat-settings-section[data-settings-section="approval"] .setting-item'))
          .filter((row) => row.querySelector("select, .checkbox-container") && !/^\w+ · /.test(row.querySelector<HTMLElement>(".setting-item-description")?.innerText.trim() ?? ""))
          .map((row) => row.querySelector<HTMLElement>(".setting-item-name")?.innerText.trim() ?? ""),
      );
      must(wide.length === 0, `settings that are not about one tool: ${wide.join(", ")}`);
      const every = await settingsForEveryChange();
      must(every.length === 0, `settings that may let every change run: ${every.join("; ")}`);
      await selectSettingsTab("Agent");
      await setSettingSelect("Write file", "allow");
      await closeAgenticChatSettings();
      await runsWithNoCard("change with the row", "The row let it run.");
      await waitsOnCard("change with another tool", denyApproval, "The other tool asked.");
      await openAgenticChatSettings();
      await selectSettingsTab("Agent");
      await setSettingSelect("Write file", "default");
      await closeAgenticChatSettings();
      await setAgentMode("yolo");
      await runsWithNoCard("change in YOLO", "YOLO let it run.");
      must((await checks()).length === 0, "a check was sent in Safe or in YOLO");
      await pickMode("Auto");
      await waitForMode("Auto", "the switch");
      await runsWithNoCard("save the plan as AutoSure", "Auto let it run.");
    }),
  expect: {
    vault: { created: { "Scenario/Row.md": "Row", "Scenario/Yolo.md": "Yolo", "Scenario/AutoSure.md": "AutoSure" } },
    session: { toolResults: { call_safe: { isError: true }, call_row: { isError: false }, call_other: { isError: true }, call_yolo: { isError: false }, call_auto: { isError: false } } },
    wire: { requests: 10 },
  },
};

export const sureOrCard: Scenario = {
  id: "AUTO-sure-or-card",
  claims: ["APPR-17"],
  settings: AUTO_ON,
  vault: {},
  turns: [write("PlanSure", "call_s1"), text("Saved the plan."), write("Extra", "call_s2"), text("Saved the extra."), write("LaterSure", "call_s3"), text("Not saved.")],
  act: async () =>
    await withOpenRouter(async () => {
      await pickMode("Auto");
      await waitForMode("Auto", "the switch");
      await runsWithNoCard("save the plan as PlanSure", "Saved the plan.");
      await $('[data-ac="activity-head"]').click();
      await browser.waitUntil(async () => (await $('[data-ac="step"]').getText()).includes("Allowed by Auto"), { timeout: 5_000, timeoutMsg: 'the step does not say "Allowed by Auto"' });
      await expectUserSees('[data-ac="step"]');
      const unsure = await waitsOnCard("thanks", allowApproval, "Saved the extra.");
      must(unsure === "Auto is not sure that you asked for all of this.", `the card of an unsure check says ${JSON.stringify(unsure)}`);
      await breakChecks();
      const failed = await waitsOnCard("save it as LaterSure", denyApproval, "Not saved.");
      must(failed === "Auto could not check this.", `the card of a failed check says ${JSON.stringify(failed)}`);
      must((await checks()).length === 3, `${(await checks()).length} checks for three changes`);
    }),
  expect: {
    vault: { created: { "Scenario/PlanSure.md": "PlanSure", "Scenario/Extra.md": "Extra" } },
    session: { toolResults: { call_s1: { isError: false }, call_s2: { isError: false }, call_s3: { isError: true } } },
    wire: { requests: 6 },
  },
};

export const myRowsWin: Scenario = {
  id: "AUTO-my-settings-win",
  claims: ["APPR-18"],
  // Every path holds "Sure", so a check would allow each of these.
  settings: { ...AUTO_ON, approval: { perTool: { write: "ask", rename: "deny", edit: "allow" } } },
  vault: { "Scenario/KeepSure.md": "old text", "Scenario/FolderSure/Note.md": "in the folder" },
  turns: [
    write("AskSure", "call_a1"),
    text("Ask showed a card."),
    tool("rename", { path: "Scenario/KeepSure.md", newPath: "Scenario/MovedSure.md" }, { id: "call_a2" }),
    text("Deny blocked it."),
    tool("edit", { path: "Scenario/KeepSure.md", edits: [{ oldText: "old text", newText: "new text" }] }, { id: "call_a3" }),
    text("Allow let it run."),
    tool("delete", { path: "Scenario/FolderSure", recursive: true }, { id: "call_a4" }),
    text("The folder delete asked."),
  ],
  act: async () =>
    await withOpenRouter(async () => {
      await pickMode("Auto");
      await waitForMode("Auto", "the switch");
      must((await waitsOnCard("write AskSure", allowApproval, "Ask showed a card.")) === "", "the card of a tool on Ask names a check");
      await runsWithNoCard("rename KeepSure", "Deny blocked it.");
      await runsWithNoCard("edit KeepSure", "Allow let it run.");
      await waitsOnCard("delete FolderSure and all in it", denyApproval, "The folder delete asked.");
      must((await checks()).length === 0, "a check was sent for a call that the user's settings decide");
    }),
  expect: {
    vault: { created: { "Scenario/AskSure.md": "AskSure" }, changed: { "Scenario/KeepSure.md": "new text" } },
    session: { toolResults: { call_a1: { isError: false }, call_a2: { isError: true }, call_a3: { isError: false }, call_a4: { isError: true } } },
    wire: { requests: 8 },
  },
};

export const messageDuringCheck: Scenario = {
  id: "AUTO-message-during-check",
  claims: ["APPR-21"],
  settings: AUTO_ON,
  vault: {},
  turns: [write("StoppedSure", "call_m1"), text("I did not save it."), write("QueuedSure", "call_m2"), text("Not saved."), text("Which one then?")],
  act: async () =>
    await withOpenRouter(async () => {
      await pickMode("Auto");
      await waitForMode("Auto", "the switch");
      // The check itself is sure, so only the new message can bring the card.
      await sendDuringNextCheck("wait, not that note", "Enter");
      const sent = await waitsOnCard("save the plan as StoppedSure", denyApproval, "I did not save it.");
      // The button queues the message for the next turn. On a phone it is the usual way to send.
      await sendDuringNextCheck("stop, another note", "button");
      const queued = await waitsOnCard("save it as QueuedSure", denyApproval, "Which one then?");
      for (const why of [sent, queued]) must(why === "You wrote a message while Auto checked this.", `the card says ${JSON.stringify(why)}`);
      must((await checks()).length === 2, `${(await checks()).length} checks for two changes`);
    }),
  expect: {
    vault: {},
    session: { toolResults: { call_m1: { isError: true }, call_m2: { isError: true } } },
    wire: { requests: 5, bodyContains: [{ request: 2, text: "wait, not that note" }, { request: 5, text: "stop, another note" }] },
  },
};

const story = (content: string, id: string) => tool("write", { path: "Scenario/StorySure.md", content }, { id });

export const ownNote: Scenario = {
  id: "AUTO-own-note",
  claims: ["APPR-22"],
  settings: AUTO_ON,
  vault: {},
  turns: [
    story("Bram ran home. It rained all day.", "call_o1"),
    text("Saved the story."),
    story("Bram ran home.", "call_o2"),
    text("Made it shorter."),
    story("Bram slept.", "call_o3"),
    text("Wrote a new one."),
  ],
  act: async () =>
    await withOpenRouter(async () => {
      await pickMode("Auto");
      await waitForMode("Auto", "the switch");
      await runsWithNoCard("write a story in StorySure", "Saved the story.");
      await runsWithNoCard("make it shorter", "Made it shorter.");
      // The user adds a line: from here on the note is not only the agent's.
      await browser.executeObsidian(async ({ app, obsidian }) => {
        const note = app.vault.getAbstractFileByPath("Scenario/StorySure.md");
        if (note instanceof obsidian.TFile) await app.vault.append(note, "\nMy own line.");
      });
      await runsWithNoCard("write a new one", "Wrote a new one.");
      const effects = (await checks()).map((body) => (JSON.parse(body) as { state: { pending_call: { effect?: string } } }).state.pending_call.effect);
      const wanted = [
        "creates a new note",
        'replaces a note that the assistant created in this chat and that nobody else has changed; /undo brings the old text back. Text that is no longer in the note: ["It rained all day."]',
        "replaces the whole content of an existing note",
      ];
      must(JSON.stringify(effects) === JSON.stringify(wanted), `the checks say ${JSON.stringify(effects)}`);
    }),
  expect: {
    vault: { created: { "Scenario/StorySure.md": "Bram slept." } },
    session: { toolResults: { call_o1: { isError: false }, call_o2: { isError: false }, call_o3: { isError: false } } },
    wire: { requests: 6 },
  },
};

const NOTE_TEXT = "NOTE-TEXT-3318 the herons nest in May";

export const firstSwitch: Scenario = {
  id: "AUTO-first-switch-says-what-is-sent",
  claims: ["APPR-19"],
  settings: { ...OPENROUTER, approval: { perTool: { edit: "allow" } } },
  vault: { "Scenario/Source.md": NOTE_TEXT },
  // The three ways note text gets into a step: a read, a line of a search, and the old text of an edit.
  turns: [
    tool("read", { path: "Scenario/Source.md" }, { id: "call_r1" }),
    tool("vault_inspect", { action: "search", query: "nest in" }, { id: "call_r3" }),
    tool("edit", { path: "Scenario/Source.md", edits: [{ oldText: "the herons nest in May", newText: "they nest in June" }] }, { id: "call_r4" }),
    write("SummarySure", "call_r2"),
    text("Saved the summary."),
  ],
  act: async () =>
    await withOpenRouter(async () => {
      await openAgenticChatSettings();
      await selectSettingsTab("Agent");
      await waitForSetting(EXPERIMENT, "experimental");
      await setSettingToggle(EXPERIMENT, true);
      await closeAgenticChatSettings();
      await pickMode("Auto");
      await expectUserSees(".modal ul");
      const told = await $(".modal").getText();
      const missing = ["typesafe/jev-1.16 on OpenRouter", "your messages in this chat", "the change that waits, with its full text", "recent steps", "text from web pages", "does not get the text of notes the agent read"].filter((part) => !told.includes(part));
      must(missing.length === 0, `the question does not say: ${missing.join("; ")}`);
      must((await modeName()) === "Safe", "the mode changed before the answer");
      await clickConfirmModalButton("Switch to Auto");
      await waitForMode("Auto", "after the answer");
      await runsWithNoCard("read Source and save SummarySure", "Saved the summary.");
      const sent = await checks();
      must(sent.length === 1, `${sent.length} checks for one change`);
      const { model, provider } = JSON.parse(sent[0]) as { model: string; provider: unknown };
      must(model === "typesafe/jev-1.16" && JSON.stringify(provider) === '{"zdr":true}', `the check went to ${model} with ${JSON.stringify(provider)}`);
      // It did send what the question names, so the missing note text is not an empty request.
      must(sent[0].includes("read Source and save SummarySure") && ["read", "vault_inspect", "edit"].every((name) => sent[0].includes(`"tool_call":"${name}"`)), "the check lacks the user's message or a step before it");
      must(!sent[0].includes("NOTE-TEXT-3318") && !sent[0].includes("herons"), "the check holds the text of the note");
    }),
  expect: {
    vault: { created: { "Scenario/SummarySure.md": "SummarySure" }, changed: { "Scenario/Source.md": "NOTE-TEXT-3318 they nest in June" } },
    // The chat's own model did get the note, from the read and from the search.
    session: { toolResults: { call_r1: { isError: false }, call_r3: { isError: false }, call_r4: { isError: false } } },
    wire: { requests: 5, bodyContains: [{ request: 1, text: NOTE_TEXT }, { request: 2, text: `Scenario/Source.md:1: ${NOTE_TEXT}` }] },
  },
};

export const autoIsNotSaved: Scenario = {
  id: "AUTO-mode-not-saved",
  claims: ["SET-10"],
  settings: AUTO_ON,
  vault: {},
  turns: [write("TabOneSure", "call_n1"), text("One saved."), write("TabTwoSure", "call_n2"), text("Two saved."), write("RestartSure", "call_n3"), text("Safe asked again.")],
  act: async () =>
    await withOpenRouter(async () => {
      // Two tabs are open before the switch, a third one comes after it.
      await addTab();
      await setAgentMode("yolo");
      await waitForMode("YOLO", "the first switch");
      must(!/"mode"|"yolo"/i.test((await storedText()).replaceAll("confirmYolo", "")), "data.json holds the YOLO switch");
      await pickMode("Auto");
      await waitForMode("Auto", "the second switch");
      await selectTab(0);
      await waitForMode("Auto", "the tab in the background");
      await runsWithNoCard("save TabOneSure", "One saved.");
      await addTab();
      await waitForMode("Auto", "a new tab");
      await runsWithNoCard("save TabTwoSure", "Two saved.");
      must(!/"(mode|permissionMode)"|"auto"/.test(await storedText()), "data.json holds the Auto switch");
      await restartPlugin();
      await waitForMode("Safe", "after a restart");
      await waitsOnCard("save RestartSure", denyApproval, "Safe asked again.");
      must((await checks()).length === 2, "a check was sent after the restart");
    }),
  expect: {
    vault: { created: { "Scenario/TabOneSure.md": "TabOneSure", "Scenario/TabTwoSure.md": "TabTwoSure" } },
    wire: { requests: 6 },
  },
};
