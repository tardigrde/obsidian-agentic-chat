import { browser } from "@wdio/globals";
import { sendPrompt, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** Limits the agent works inside: the skill list the Deny setting hides, and hidden files. */

export const skillDenyHidesList: Scenario = {
  id: "CMD-skill-deny-hides-list",
  claims: ["CMD-12"],
  settings: { approval: { perTool: { skill: "deny" } } },
  vault: {},
  turns: [text("No skills for me.")],
  act: async () => {
    await sendPrompt("what skills do you have?");
    await waitForTranscript("No skills for me.", 30_000);
  },
  expect: {
    sees: ["No skills for me."],
    vault: {},
    wire: {
      requests: 1,
      custom: (requests) => (JSON.stringify(requests[0]?.body).includes("available_skills") ? ["wire: the prompt still lists the skills"] : []),
    },
  },
};

export const skillListShownByDefault: Scenario = {
  id: "CMD-skill-list-shown-by-default",
  claims: [],
  vault: {},
  turns: [text("I have skills.")],
  act: async () => {
    await sendPrompt("what skills do you have?");
    await waitForTranscript("I have skills.", 30_000);
  },
  expect: {
    sees: ["I have skills."],
    vault: {},
    // The control for the scenario above: without the Deny, the prompt lists the skills.
    wire: { requests: 1, bodyContains: [{ request: 0, text: "available_skills" }] },
  },
};

export const builtinsOffHidesSkills: Scenario = {
  id: "CMD-builtins-off-hides-skills",
  claims: ["CMD-11"],
  settings: { plugins: { enabled: { builtins: false } } },
  vault: {},
  turns: [text("No built-in skills are available.")],
  act: async () => {
    await sendPrompt("what skills do you have?");
    await waitForTranscript("No built-in skills are available.", 30_000);
  },
  expect: {
    sees: ["No built-in skills are available."],
    vault: {},
    wire: {
      requests: 1,
      // The catalog form (<name>…</name>) is the check: the static system prompt names the self-knowledge skill either way.
      // The control is CMD-skill-list-shown-by-default: with builtins on, the catalog entries reach the prompt.
      bodyAbsent: ["<name>self-knowledge</name>", "<name>install-plugin</name>", "<name>deep-research</name>"],
    },
  },
};

// SUB-5 (at most ten subagents) stays at the unit level: the browser holds only six open requests per host, so ten running children would block the parent's own request.

const HIDDEN_PLAN = "HIDDEN-PLAN-4410";
const HIDDEN_SECRET = "HIDDEN-SECRET-5521";

export const hiddenFiles: Scenario = {
  id: "APPR-hidden-files-by-exact-path",
  claims: ["APPR-10"],
  ignoredGlobs: ".scenario-hidden/Secret.md",
  vault: { "Scenario/Visible.md": "visible" },
  turns: [
    tool("read", { path: ".scenario-hidden/Plan.md" }, { id: "call_h1" }),
    tool("vault_inspect", { action: "list" }, { id: "call_h2" }),
    tool("read", { path: ".scenario-hidden/Secret.md" }, { id: "call_h3" }),
    text("Hidden files checked."),
  ],
  act: async () => {
    await browser.executeObsidian(async ({ app }, args) => {
      await app.vault.adapter.mkdir(args.dir);
      await app.vault.adapter.write(`${args.dir}/Plan.md`, args.plan);
      await app.vault.adapter.write(`${args.dir}/Secret.md`, args.secret);
    }, { dir: ".scenario-hidden", plan: HIDDEN_PLAN, secret: HIDDEN_SECRET });
    try {
      await sendPrompt("check the hidden files");
      await waitForTranscript("Hidden files checked.", 40_000);
    } finally {
      await browser.executeObsidian(async ({ app }) => {
        if (await app.vault.adapter.exists(".scenario-hidden")) await app.vault.adapter.rmdir(".scenario-hidden", true);
      });
    }
  },
  expect: {
    sees: ["Hidden files checked."],
    vault: {},
    // The exact path reads; the ignored one is refused; the listing never names the hidden folder.
    session: { toolResults: { call_h1: { isError: false }, call_h2: { isError: false }, call_h3: { isError: true } } },
    wire: {
      requests: 4,
      bodyContains: [{ request: 1, text: HIDDEN_PLAN }],
      bodyAbsent: [HIDDEN_SECRET],
      custom: (requests) => {
        const listing = ((requests[2]?.body?.messages as Array<{ role?: string; tool_call_id?: string; content?: unknown }> | undefined) ?? []).find(
          (message) => message.role === "tool" && message.tool_call_id === "call_h2",
        );
        if (!listing) return ["wire: no listing result reached the model"];
        return JSON.stringify(listing.content).includes("scenario-hidden") ? ["wire: the listing shows the hidden folder"] : [];
      },
    },
  },
};
