import { $, browser } from "@wdio/globals";
import { submitComposer, transcriptText, waitForIdle, waitForTranscript } from "../support/chat";
import { readSessionJsonl, type Scenario } from "../support/scenario";
import { must } from "../support/settings-scenario";
import { clickConfirmModalButton, closeAgenticChatSettings, openAgenticChatSettings, selectSettingsTab, waitForSetting } from "../support/settings-ui";
import { expectUserSees } from "../support/visible";
import { held, onlyWhen, text, tool } from "../../support/fake-gateway";

/** What a user types after a slash: help, a typo, a skill of their own, and the export of a chat. */

/** The built-in commands of the menu. Skills are in it too, with their own icon. */
async function commandMenu(): Promise<string[]> {
  await $('[data-ac="composer-input"]').setValue("/");
  const read = async (): Promise<string[]> =>
    await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-autocomplete-item"))
        .filter((item) => item.querySelector("svg.lucide-terminal"))
        .map((item) => /^\/[a-z]+/.exec(item.innerText.trim())?.[0] ?? "?"));
  await browser.waitUntil(async () => (await read()).includes("/help"), { timeout: 5_000, timeoutMsg: "the command menu did not open" });
  return await read();
}

export const helpWithoutTheModel: Scenario = {
  id: "CMD-help",
  claims: ["CMD-2"],
  turns: [],
  act: async () => {
    // Everything the menu offers, and the menu is not a hand-written copy here.
    const commands = await commandMenu();
    must(commands.length >= 10, `the menu has only ${JSON.stringify(commands)}`);
    await submitComposer("/help");
    await waitForTranscript("Slash commands");
    await waitForIdle();
    const help = await transcriptText();
    const missing = commands.filter((command) => !new RegExp(`^${command}\\b`, "m").test(help));
    must(missing.length === 0, `/help does not list ${missing.join(", ")}`);
  },
  expect: { sees: ["Slash commands"], wire: { requests: 0 } },
};

export const slashTypo: Scenario = {
  id: "CMD-typo",
  claims: ["CMD-4"],
  turns: [text("The model got the path.")],
  act: async (gateway) => {
    await submitComposer("/sesions clear");
    await waitForTranscript("/sesions");
    await waitForTranscript("is not a command or a skill");
    await waitForIdle();
    must(gateway.chatRequests.length === 0, "the typo went to the model");
    // The other side: text that only starts with a slash is a message.
    await submitComposer("/home/me/plan.md is where it was");
    await waitForTranscript("The model got the path.", 30_000);
  },
  expect: { sees: ["Unknown command", "The model got the path."], wire: { requests: 1, bodyAbsent: ["/sesions"] } },
};

const SKILL = "scenario-skill";

async function fillField(name: string, field: "input" | "textarea", value: string): Promise<void> {
  await browser.execute(
    (label, kind, next) => {
      const row = Array.from(document.querySelectorAll<HTMLElement>(".modal .setting-item")).find((item) => item.querySelector(".setting-item-name")?.textContent?.trim() === label);
      const input = row?.querySelector<HTMLInputElement | HTMLTextAreaElement>(kind);
      if (!input) throw new Error(`no field ${label} in the New skill window`);
      input.value = next;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    name,
    field,
    value,
  );
}

/** Settings, Advanced, "New skill…": fill in the form and press Create. The settings stay open. */
async function createSkill(description: string, body: string): Promise<void> {
  await openAgenticChatSettings();
  await selectSettingsTab("Advanced");
  await waitForSetting("Import", "plugins");
  await browser.execute(() => {
    Array.from(document.querySelectorAll<HTMLButtonElement>(".setting-item button")).find((button) => button.textContent?.trim() === "New skill…")?.click();
  });
  await $('input[placeholder="e.g. release-notes"]').waitForExist({ timeout: 5_000 });
  await fillField("Skill name", "input", SKILL);
  await fillField("Description", "input", description);
  await fillField("Skill body", "textarea", body);
  await browser.execute(() => {
    Array.from(document.querySelectorAll<HTMLButtonElement>(".modal button")).find((button) => button.textContent?.trim() === "Create skill")?.click();
  });
}

/** The SKILL.md file of the package, or "" when there is none. */
async function skillFile(): Promise<string> {
  return await browser.executeObsidian(async ({ app }, name) => {
    const path = `.agentic-plugins/${name}/skills/${name}/SKILL.md`;
    return (await app.vault.adapter.exists(path)) ? await app.vault.adapter.read(path) : "";
  }, SKILL);
}

async function waitForSkillBody(body: string, why: string): Promise<void> {
  await browser.waitUntil(async () => (await skillFile()).includes(body), { timeout: 10_000, timeoutMsg: why });
}

async function removeSkill(): Promise<void> {
  await browser.executeObsidian(async ({ app }, name) => {
    if (await app.vault.adapter.exists(`.agentic-plugins/${name}`)) await app.vault.adapter.rmdir(`.agentic-plugins/${name}`, true);
    (app as unknown as { plugins: { plugins: Record<string, { pluginService: { invalidate: () => void } }> } }).plugins.plugins["agentic-chat"].pluginService.invalidate();
  }, SKILL);
}

export const runASkill: Scenario = {
  id: "CMD-run-a-skill",
  claims: ["CMD-5"],
  turns: [held(text("The skill ran."))],
  act: async (gateway) => {
    try {
      await createSkill("Counts the herons", "Count every heron in the vault.");
      await waitForSkillBody("Count every heron", "the skill was not created");
      await closeAgenticChatSettings();
      // An open chat loads a new skill a moment later: it is there once the menu offers it.
      await browser.waitUntil(
        async () => {
          const offered = await browser.execute((name) => Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-autocomplete-item")).some((item) => item.innerText.includes(name)), SKILL);
          // The menu is made when the text changes: type again, and look at the next poll.
          if (!offered) await $('[data-ac="composer-input"]').setValue("/scenario");
          return offered;
        },
        { timeout: 10_000, timeoutMsg: "the menu does not offer the new skill" },
      );
      await submitComposer(`/skill ${SKILL}`);
      // The block is there before the answer: it says which skill runs.
      await gateway.waitForRequests(1);
      const block = await browser.execute(() => Array.from(document.querySelectorAll<HTMLElement>('[data-ac="info"]')).at(-1)?.innerText ?? "");
      must(/^Skill\b/.test(block.trim()) && block.includes(SKILL), `the block before the answer is ${JSON.stringify(block)}`);
      await expectUserSees('[data-ac="info"]');
      gateway.release();
      await waitForTranscript("The skill ran.", 30_000);
    } finally {
      await closeAgenticChatSettings();
      await removeSkill();
    }
  },
  expect: { sees: [SKILL, "The skill ran."], wire: { requests: 1, bodyContains: [{ request: 0, text: "Count every heron in the vault." }] } },
};

export const skillNameTaken: Scenario = {
  id: "CMD-skill-name-taken",
  claims: ["CMD-8"],
  turns: [],
  act: async () => {
    const QUESTION = "Replace existing skill package?";
    const asks = async (): Promise<boolean> => await browser.execute((title) => Array.from(document.querySelectorAll<HTMLElement>(".modal")).some((modal) => modal.innerText.includes(title)), QUESTION);
    try {
      await createSkill("The first one", "FIRST-BODY");
      await waitForSkillBody("FIRST-BODY", "the skill was not created");
      must(!(await asks()), "a new name asks about a replacement");
      await closeAgenticChatSettings();
      await createSkill("The second one", "SECOND-BODY");
      await browser.waitUntil(asks, { timeout: 5_000, timeoutMsg: "a name that is taken does not ask" });
      must((await skillFile()).includes("FIRST-BODY"), "the package was replaced before the answer");
      await clickConfirmModalButton("Cancel");
      await browser.waitUntil(async () => !(await asks()), { timeout: 5_000, timeoutMsg: "the question stays open after Cancel" });
      await browser.execute(() => Array.from(document.querySelectorAll<HTMLButtonElement>(".modal button")).find((button) => button.textContent?.trim() === "Create skill")?.click());
      await browser.waitUntil(asks, { timeout: 5_000, timeoutMsg: "after Cancel the form does not ask again" });
      // Looked at only now: a replacement that Cancel started has landed.
      must((await skillFile()).includes("FIRST-BODY"), "Cancel replaced the package");
      await clickConfirmModalButton("Replace");
      await waitForSkillBody("SECOND-BODY", "Replace did not replace the package");
    } finally {
      await closeAgenticChatSettings();
      await removeSkill();
    }
  },
  expect: { wire: { requests: 0 } },
};

const EXPORTS = "Agentic Chat Exports";

/** Every file in the export folder, path to text. */
async function exportedFiles(): Promise<Array<{ path: string; content: string }>> {
  return await browser.executeObsidian(async ({ app }, folder) => {
    if (!(await app.vault.adapter.exists(folder))) return [];
    const { files } = await app.vault.adapter.list(folder);
    return await Promise.all(files.map(async (path) => ({ path, content: await app.vault.adapter.read(path) })));
  }, EXPORTS);
}

async function removeExports(): Promise<void> {
  await browser.executeObsidian(async ({ app }, folder) => {
    if (await app.vault.adapter.exists(folder)) await app.vault.adapter.rmdir(folder, true);
  }, EXPORTS);
}

/** Run an export command and return the one new file it says it saved. */
async function exportWith(command: string): Promise<{ path: string; content: string }> {
  const before = new Set((await exportedFiles()).map((file) => file.path));
  await submitComposer(command);
  await browser.waitUntil(async () => (await exportedFiles()).length > before.size, { timeout: 10_000, timeoutMsg: `${command} wrote no file` });
  const added = (await exportedFiles()).filter((file) => !before.has(file.path));
  must(added.length === 1, `${command} wrote ${added.length} files`);
  await waitForTranscript(added[0].path);
  return added[0];
}

const EXPORT_PROMPT = "ask the explorer about the herons";
// Long enough for the artifact store: the chat keeps only its start.
const REPORT = `HERON-REPORT ${"there are four herons. ".repeat(500)}HERON-TAIL`;
const bodyOf = (body: Record<string, unknown> | undefined): string => JSON.stringify(body ?? {});
const hasReport = (body: Record<string, unknown> | undefined): boolean => /<subagent_report id=[^>]* call=/.test(bodyOf(body));
const isParent = (body: Record<string, unknown> | undefined): boolean => bodyOf(body).includes(EXPORT_PROMPT);

export const exportMarkdown: Scenario = {
  id: "CMD-export-note",
  claims: ["CMD-14"],
  turns: [
    onlyWhen((body) => isParent(body) && !bodyOf(body).includes("call_export_sub"), tool("subagent", { agent: "explorer", task: "Count the birds" }, { id: "call_export_sub" })),
    onlyWhen((body) => !isParent(body), held(text(REPORT))),
    onlyWhen((body) => isParent(body) && bodyOf(body).includes("call_export_sub") && !hasReport(body), text("I asked the explorer.")),
    onlyWhen((body) => isParent(body) && hasReport(body), text("Four herons it is.")),
  ],
  act: async (gateway) => {
    try {
      await submitComposer(EXPORT_PROMPT);
      await waitForTranscript("I asked the explorer.", 30_000);
      await waitForIdle();
      gateway.release();
      await waitForTranscript("Four herons it is.", 40_000);
      await waitForIdle();
      const { path, content } = await exportWith("/export");
      must(path.endsWith(".md"), `/export saved ${path}, not a Markdown note`);
      const sections = content.split(/^## /m).slice(1).map((section) => ({ heading: section.split("\n")[0].trim(), body: section.split("\n").slice(1).join("\n").trim() }));
      const you = sections.filter((section) => section.heading === "You");
      must(you.length === 1 && you[0].body === EXPORT_PROMPT, `the note shows as the user's messages: ${JSON.stringify(you)}`);
      const reports = sections.filter((section) => section.body.includes("HERON-REPORT"));
      must(reports.length === 1 && /^Subagent report: explorer/.test(reports[0].heading) && reports[0].body === REPORT, `the report is in the note as ${JSON.stringify(reports)}`);
      for (const part of ["HERON-REPORT", "HERON-TAIL"]) must(content.split(part).length === 2, `${part} is in the note ${content.split(part).length - 1} times`);
      must(sections.some((section) => section.heading === "Assistant" && section.body.includes("Four herons it is.")), "the answer is not in the note");
      const tags = content.match(/<\/?[a-z][\w-]*[^>\n]*>/gi) ?? [];
      must(tags.length === 0, `the note has internal tags: ${tags.join(" ")}`);
    } finally {
      await removeExports();
    }
  },
  expect: { sees: ["Four herons it is."] },
};

export const exportTranscript: Scenario = {
  id: "CMD-export-json",
  claims: ["CMD-15"],
  phone: true,
  turns: [text("The answer to export.")],
  act: async () => {
    try {
      await submitComposer("a question to export");
      await waitForTranscript("The answer to export.", 30_000);
      await waitForIdle();
      const note = await exportWith("/export");
      const { path, content } = await exportWith("/export json");
      const folder = (file: string): string => file.slice(0, file.lastIndexOf("/"));
      must(path.endsWith(".jsonl") && folder(path) === folder(note.path), `/export json saved ${path}; /export saved ${note.path}`);
      must(content === (await readSessionJsonl()), "the file is not the chat's transcript");
      const lines = content.trimEnd().split("\n").map((line) => JSON.parse(line) as { type?: string });
      must(lines[0]?.type === "session" && content.includes("a question to export") && content.includes("The answer to export."), "the transcript has no header, or lacks a message");
    } finally {
      await removeExports();
    }
  },
  expect: { sees: ["The answer to export."], wire: { requests: 1 } },
};
