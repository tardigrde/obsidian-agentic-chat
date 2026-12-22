import { browser, expect } from "@wdio/globals";
import { sendPrompt, submitComposer, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** Skills: argument templates, folder confinement, built-ins, and what /compact does to the history. */

const PACKAGE = ".agentic-plugins/scenario-probe";
const MANIFEST = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "scenario-probe", version: "1.0.0" });

/** Write a skill package with the adapter (dot folders are not in the vault tree), then reload the runtime. */
async function writeSkillPackage(files: Record<string, string>): Promise<void> {
  await browser.executeObsidian(async ({ app }, entries) => {
    for (const [path, content] of Object.entries(entries)) {
      const dir = path.slice(0, path.lastIndexOf("/"));
      let current = "";
      for (const part of dir.split("/")) {
        current = current ? `${current}/${part}` : part;
        if (!(await app.vault.adapter.exists(current))) await app.vault.adapter.mkdir(current);
      }
      await app.vault.adapter.write(path, content);
    }
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { pluginService: { invalidate: () => void } }> } }).plugins.plugins["agentic-chat"];
    plugin.pluginService.invalidate();
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { service: { reloadRuntimeResources: () => Promise<unknown> } };
    await view.service.reloadRuntimeResources();
  }, files);
}

async function removeSkillPackage(): Promise<void> {
  await browser.executeObsidian(async ({ app }, path) => {
    if (await app.vault.adapter.exists(path)) await app.vault.adapter.rmdir(path, true);
    const plugin = (app as unknown as { plugins: { plugins: Record<string, { pluginService: { invalidate: () => void } }> } }).plugins.plugins["agentic-chat"];
    plugin.pluginService.invalidate();
    const view = app.workspace.getLeavesOfType("agentic-chat-chat-view")[0]?.view as unknown as { service: { reloadRuntimeResources: () => Promise<unknown> } };
    await view.service.reloadRuntimeResources();
  }, PACKAGE);
}

export const skillArgsFillPlaceholders: Scenario = {
  id: "CMD-skill-args-placeholders",
  claims: ["CMD-6"],
  vault: {},
  settings: { plugins: { enabled: { "scenario-probe": true } } },
  turns: [text("I ran the skill.")],
  act: async () => {
    await writeSkillPackage({
      [`${PACKAGE}/plugin.json`]: MANIFEST,
      [`${PACKAGE}/skills/probe-skill/SKILL.md`]: "---\nname: probe-skill\ndescription: A probe skill\n---\nfirst=$1 all=$ARGUMENTS\n",
    });
    try {
      await submitComposer("/skill probe-skill alpha beta");
      await waitForTranscript("I ran the skill.", 30_000);
    } finally {
      await removeSkillPackage();
    }
  },
  expect: {
    sees: ["I ran the skill."],
    vault: {},
    // The model gets the filled template, never the raw placeholders.
    wire: { requests: 1, bodyContains: [{ request: 0, text: "first=alpha all=alpha beta" }], bodyAbsent: ["first=$1 all=$ARGUMENTS"] },
  },
};

export const skillCannotEscapeFolder: Scenario = {
  id: "CMD-skill-cannot-escape-folder",
  claims: ["CMD-7"],
  vault: {},
  settings: { plugins: { enabled: { "scenario-probe": true } } },
  turns: [
    tool("skill", { name: "probe-skill", path: "references/inside.md" }, { id: "call_inside" }),
    tool("skill", { name: "probe-skill", path: "../secret.md" }, { id: "call_escape" }),
    text("Checked the skill files."),
  ],
  act: async () => {
    await writeSkillPackage({
      [`${PACKAGE}/plugin.json`]: MANIFEST,
      [`${PACKAGE}/skills/probe-skill/SKILL.md`]: "---\nname: probe-skill\ndescription: A probe skill\n---\nRead the references.\n",
      [`${PACKAGE}/skills/probe-skill/references/inside.md`]: "INSIDE-RESOURCE-7731",
      // One level above the skill folder: the skill tool must refuse it.
      [`${PACKAGE}/secret.md`]: "OUTSIDE-SECRET-8842",
    });
    try {
      await sendPrompt("read the skill files");
      await waitForTranscript("Checked the skill files.", 30_000);
    } finally {
      await removeSkillPackage();
    }
  },
  expect: {
    sees: ["Checked the skill files."],
    vault: {},
    // The file inside the folder reads; the one outside is an error.
    session: { toolResults: { call_inside: { isError: false }, call_escape: { isError: true } } },
    wire: {
      requests: 3,
      bodyContains: [
        { request: 1, text: "INSIDE-RESOURCE-7731" },
        { request: 2, text: "Path must not contain '..' segments." },
      ],
      // The outside file's text never reaches the model.
      bodyAbsent: ["OUTSIDE-SECRET-8842"],
    },
  },
};

export const builtinSkillWithoutVaultFile: Scenario = {
  id: "CMD-builtin-skill-no-vault-file",
  claims: ["CMD-9"],
  vault: {},
  turns: [tool("skill", { name: "self-knowledge" }, { id: "call_b1" }), text("I consulted my own docs.")],
  act: async () => {
    // No package and no skills folder in the vault: the built-in comes from code.
    const files = await browser.executeObsidian(async ({ app }) => {
      const found: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        const listing = await app.vault.adapter.list(dir).catch(() => null);
        for (const file of listing?.files ?? []) if (file.endsWith("SKILL.md")) found.push(file);
        for (const folder of listing?.folders ?? []) await walk(folder);
      };
      if (await app.vault.adapter.exists(".agentic-plugins")) await walk(".agentic-plugins");
      if (await app.vault.adapter.exists("skills")) await walk("skills");
      return found;
    });
    if (files.length > 0) throw new Error(`the vault holds skill files: ${JSON.stringify(files)}`);
    await sendPrompt("what can you do?");
    await waitForTranscript("I consulted my own docs.", 30_000);
  },
  expect: {
    sees: ["I consulted my own docs."],
    vault: {},
    session: { toolResults: { call_b1: { isError: false } } },
    // The built-in listing names it, and its body comes back (a distinctive section).
    wire: { requests: 2, bodyContains: [{ request: 0, text: "self-knowledge" }, { request: 1, text: "Doomloop guard" }] },
  },
};

export const compactRewritesHistory: Scenario = {
  id: "CMD-compact-rewrites-history",
  claims: ["CMD-10"],
  vault: {},
  turns: [text(`First answer. ${"filler ".repeat(40)}`), text("Second answer."), text("The earlier turn in short."), text("Third answer.")],
  act: async () => {
    await sendPrompt(`ALPHA-QUESTION-1111 ${"plan detail ".repeat(40)}`);
    await waitForTranscript("First answer.", 30_000);
    await sendPrompt("BRAVO-QUESTION-2222 and then");
    await waitForTranscript("Second answer.", 30_000);
    await submitComposer("/compact");
    await waitForTranscript("Compacted.", 30_000);
    await sendPrompt("CHARLIE-QUESTION-3333 continue");
    await waitForTranscript("Third answer.", 30_000);
  },
  expect: {
    sees: ["Compacted.", "Third answer."],
    vault: {},
    wire: {
      requests: 4,
      bodyContains: [
        // The summary is what the next request carries.
        { request: 3, text: "The earlier turn in short." },
      ],
      custom: (requests) => {
        const failures: string[] = [];
        const before = (requests[1]?.body?.messages as unknown[] | undefined) ?? [];
        const after = (requests[3]?.body?.messages as unknown[] | undefined) ?? [];
        if (!JSON.stringify(before).includes("ALPHA-QUESTION-1111")) failures.push("control: the request before /compact does not hold the first question");
        // A provider prefix cache keys on the conversation prefix (after the system message): it must have changed.
        const firstConversation = (messages: unknown[]): unknown => messages.slice(1)[0];
        if (JSON.stringify(firstConversation(after)) === JSON.stringify(firstConversation(before))) failures.push("wire: the request after /compact starts with the same conversation message, so the cache prefix survived");
        if (JSON.stringify(after).includes("ALPHA-QUESTION-1111")) failures.push("wire: the request after /compact still holds the compacted question");
        return failures;
      },
    },
  },
};

/** The summary sits in one Compact card after the kept turn, not before it and not as a message. */
export const compactCardBelowKeptTurn: Scenario = {
  id: "CMD-compact-card-below-kept-turn",
  claims: ["CMD-3"],
  vault: {},
  turns: [text("First answer."), text("Second answer."), text("The earlier turn in short.")],
  act: async () => {
    // Long questions, so the summary is smaller than what it replaces.
    await sendPrompt(`alpha question ${"plan detail ".repeat(60)}`);
    await waitForTranscript("First answer.", 30_000);
    await sendPrompt(`bravo question ${"plan detail ".repeat(60)}`);
    await waitForTranscript("Second answer.", 30_000);
    await submitComposer("/compact");
    await waitForTranscript("Summarized earlier conversation", 30_000);
    await waitForTranscript("Compacted.", 30_000);
    const order = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".agentic-chat-user, .agentic-chat-compaction")).map((el) =>
        el.classList.contains("agentic-chat-compaction") ? "card" : (el.innerText.trim().split(/\s/)[0] ?? ""),
      ),
    );
    expect(order).toEqual(["alpha", "bravo", "/compact", "card"]);
  },
  expect: {
    sees: ["Summarized earlier conversation", "Compacted."],
    vault: {},
  },
};
