import { alwaysAllowApproval, allowApproval, denyApproval, sendPrompt, stopFromComposer, waitForApproval, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** More of the approval gate: refused paths, the deny reason, Allow in this chat, Stop, and the other mutating tools. */

export const pathOutsideVault: Scenario = {
  id: "APPR-path-outside-vault",
  claims: ["APPR-9"],
  phone: true,
  vault: { "Scenario/Keep.md": "keep me" },
  turns: [tool("write", { path: "../outside.md", content: "escape" }, { id: "call_o1" }), text("That path is not allowed.")],
  act: async () => {
    await sendPrompt("write outside the vault");
    await waitForTranscript("That path is not allowed.", 30_000);
  },
  expect: {
    sees: ["That path is not allowed."],
    vault: {},
    session: { toolResults: { call_o1: { isError: true } } },
    // The model gets the real error, not a silence.
    wire: { requests: 2, bodyContains: [{ request: 1, text: "call_o1" }, { request: 1, text: "not allowed" }] },
  },
};

export const denyWithReason: Scenario = {
  id: "APPR-deny-reason-reaches-model",
  claims: ["APPR-5"],
  vault: {},
  turns: [tool("write", { path: "Scenario/Nope.md", content: "no" }, { id: "call_n1" }), text("Understood.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForApproval(30_000);
    await denyApproval("use the Archive folder instead");
    await waitForTranscript("Understood.", 30_000);
  },
  expect: {
    sees: ["Understood."],
    vault: {},
    session: { toolResults: { call_n1: { isError: true } } },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "use the Archive folder instead" }] },
  },
};

export const alwaysAllowThisChat: Scenario = {
  id: "APPR-always-allow-this-chat",
  // Proves the "Allow in this chat" half of APPR-7: the second write does not ask.
  // "Only this chat" and "never changes settings" stay with the approval-deterministic spec.
  claims: ["APPR-7"],
  vault: {},
  turns: [
    tool("write", { path: "Scenario/One.md", content: "one" }, { id: "call_a1" }),
    tool("write", { path: "Scenario/Two.md", content: "two" }, { id: "call_a2" }),
    text("Both notes are written."),
  ],
  act: async () => {
    await sendPrompt("write two notes");
    await waitForApproval(30_000);
    await alwaysAllowApproval();
    // The second write must not ask again.
    await waitForTranscript("Both notes are written.", 30_000);
  },
  expect: {
    sees: ["Both notes are written."],
    vault: { created: { "Scenario/One.md": "one", "Scenario/Two.md": "two" } },
    session: { toolResults: { call_a1: { isError: false }, call_a2: { isError: false } } },
    wire: { requests: 3 },
  },
};

export const stopAtCard: Scenario = {
  id: "APPR-stop-at-card",
  claims: ["APPR-6"],
  phone: true,
  vault: {},
  turns: [tool("write", { path: "Scenario/Never.md", content: "never" }, { id: "call_s1" })],
  act: async () => {
    await sendPrompt("write the note");
    await waitForApproval(30_000);
    await stopFromComposer();
  },
  expect: {
    // Nothing is written, and the model is not asked again after Stop.
    vault: {},
    wire: { requests: 1 },
  },
};

export const autoAllowPolicy: Scenario = {
  id: "APPR-per-tool-allow-no-card",
  claims: ["APPR-13"],
  settings: { approval: { perTool: { write: "allow" } } },
  vault: {},
  turns: [tool("write", { path: "Scenario/Auto.md", content: "auto" }, { id: "call_p1" }), text("Written without asking.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForTranscript("Written without asking.", 30_000);
  },
  expect: {
    sees: ["Written without asking."],
    vault: { created: { "Scenario/Auto.md": "auto" } },
    session: { toolResults: { call_p1: { isError: false } } },
    wire: { requests: 2 },
  },
};

export const denyPolicy: Scenario = {
  id: "APPR-deny-row-blocks",
  claims: [],
  settings: { approval: { perTool: { write: "deny" } } },
  vault: {},
  turns: [tool("write", { path: "Scenario/Blocked.md", content: "blocked" }, { id: "call_b1" }), text("The write is blocked by policy.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForTranscript("The write is blocked by policy.", 30_000);
  },
  expect: {
    sees: ["The write is blocked by policy."],
    vault: {},
    wire: { requests: 2 },
  },
};

export const editAllowed: Scenario = {
  id: "APPR-edit-allow",
  claims: [],
  vault: { "Scenario/Doc.md": "line one\nline two\n" },
  turns: [tool("edit", { path: "Scenario/Doc.md", edits: [{ oldText: "line two", newText: "line TWO" }] }, { id: "call_e1" }), text("Edited.")],
  act: async () => {
    await sendPrompt("fix line two");
    await waitForApproval(30_000);
    await allowApproval();
    await waitForTranscript("Edited.", 30_000);
  },
  expect: {
    sees: ["Edited."],
    vault: { changed: { "Scenario/Doc.md": "line one\nline TWO\n" } },
    session: { toolResults: { call_e1: { isError: false } } },
    wire: { requests: 2 },
  },
};

export const deleteAllowed: Scenario = {
  id: "APPR-delete-allow",
  claims: [],
  vault: { "Scenario/Old.md": "old", "Scenario/Keep.md": "keep" },
  turns: [tool("delete", { path: "Scenario/Old.md" }, { id: "call_x1" }), text("Deleted.")],
  act: async () => {
    await sendPrompt("delete the old note");
    await waitForApproval(30_000);
    await allowApproval();
    await waitForTranscript("Deleted.", 30_000);
  },
  expect: {
    sees: ["Deleted."],
    vault: { removed: ["Scenario/Old.md"] },
    session: { toolResults: { call_x1: { isError: false } } },
    wire: { requests: 2 },
  },
};

export const renameAllowed: Scenario = {
  id: "APPR-rename-allow",
  claims: [],
  vault: { "Scenario/Before.md": "same body" },
  turns: [tool("rename", { path: "Scenario/Before.md", newPath: "Scenario/After.md" }, { id: "call_m1" }), text("Renamed.")],
  act: async () => {
    await sendPrompt("rename the note");
    await waitForApproval(30_000);
    await allowApproval();
    await waitForTranscript("Renamed.", 30_000);
  },
  expect: {
    sees: ["Renamed."],
    // A rename is one removed path and one created path with the same text.
    vault: { created: { "Scenario/After.md": "same body" }, removed: ["Scenario/Before.md"] },
    session: { toolResults: { call_m1: { isError: false } } },
    wire: { requests: 2 },
  },
};
