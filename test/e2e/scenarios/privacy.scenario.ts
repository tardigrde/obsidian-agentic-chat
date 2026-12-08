import { sendPrompt, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** A private note stays private: the agent cannot read it, and its text never reaches the model. */

const MARKER = "PRIVATE-MARKER-7731";

export const readRefused: Scenario = {
  id: "PRIV-read-refused",
  phone: true,
  claims: ["PRIV-1"],
  vault: { "Vault/Private/Secret.md": `The code is ${MARKER}.` },
  ignoredGlobs: "Vault/Private/*",
  turns: [tool("read", { path: "Vault/Private/Secret.md" }, { id: "call_r1" }), text("I could not read that note.")],
  act: async () => {
    await sendPrompt("read the secret note");
    await waitForTranscript("I could not read that note.", 30_000);
  },
  expect: {
    sees: ["I could not read that note."],
    notSees: [MARKER],
    vault: {},
    session: { toolResults: { call_r1: { isError: true } }, absent: [MARKER] },
    wire: { requests: 2, bodyAbsent: [MARKER] },
  },
};

export const searchSkipsPrivate: Scenario = {
  id: "PRIV-search-skips-private",
  claims: ["PRIV-2"],
  vault: { "Vault/Private/Secret.md": `The code is ${MARKER}.`, "Vault/Public.md": "A public note about gardens." },
  ignoredGlobs: "Vault/Private/*",
  turns: [tool("vault_inspect", { action: "search", query: "MARKER-7731", kind: "content" }, { id: "call_s1" }), text("Nothing found.")],
  act: async () => {
    await sendPrompt("search for the code");
    await waitForTranscript("Nothing found.", 30_000);
  },
  expect: {
    sees: ["Nothing found."],
    notSees: [MARKER],
    vault: {},
    session: { absent: [MARKER] },
    wire: { requests: 2, bodyAbsent: [MARKER] },
  },
};

export const propertyListRule: Scenario = {
  id: "PRIV-property-list-rule",
  claims: ["PRIV-3"],
  // One list entry matches the rule `status=draft`; the note has two entries, so "every entry" logic would let it through.
  vault: { "Vault/Draft.md": `---\nstatus: [public, draft]\n---\nThe code is ${MARKER}.` },
  ignoredGlobs: "status=draft",
  turns: [tool("read", { path: "Vault/Draft.md" }, { id: "call_l1" }), text("That note is private.")],
  act: async () => {
    await sendPrompt("read the draft");
    await waitForTranscript("That note is private.", 30_000);
  },
  expect: {
    sees: ["That note is private."],
    notSees: [MARKER],
    vault: {},
    session: { toolResults: { call_l1: { isError: true } }, absent: [MARKER] },
    wire: { requests: 2, bodyAbsent: [MARKER] },
  },
};
