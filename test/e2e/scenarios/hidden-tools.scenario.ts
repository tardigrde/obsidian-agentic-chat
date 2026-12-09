import { sendPrompt, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/**
 * What the model must not be offered: the built-in skills while the builtins
 * package is off, and a tool set to Deny. These scenarios run last in the
 * list (see scenarios.e2e.ts): inserting them earlier shifts every later
 * scenario and CTX-attached-note-in-full then misses its attachment.
 */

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

export const deniedToolHidden: Scenario = {
  id: "APPR-denied-tool-hidden",
  claims: ["APPR-12"],
  settings: { approval: { perTool: { write: "deny" } } },
  vault: { "Scenario/Keep.md": "keep me" },
  turns: [tool("write", { path: "Scenario/Denied.md", content: "must not exist" }, { id: "call_dh1" }), text("Write is turned off, so nothing was written.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForTranscript("Write is turned off, so nothing was written.", 30_000);
  },
  expect: {
    sees: ["Write is turned off, so nothing was written."],
    // The stray call is refused and the vault is unchanged: no card, no note.
    vault: {},
    session: { toolResults: { call_dh1: { isError: true } } },
    wire: {
      requests: 2,
      toolsAbsent: ["write"],
      bodyContains: [{ request: 0, text: "approval settings deny write" }],
    },
  },
};
