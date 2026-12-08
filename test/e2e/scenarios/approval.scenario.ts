import { allowApproval, denyApproval, sendPrompt, waitForApproval, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** The approval gate: nothing changes before Allow, a Deny changes nothing, and the model is told which one happened. */

export const writeAllowed: Scenario = {
  id: "APPR-write-allow",
  phone: true,
  claims: ["APPR-1", "APPR-4"],
  vault: { "Scenario/Keep.md": "keep me" },
  turns: [tool("write", { path: "Scenario/New.md", content: "new note body" }, { id: "call_w1" }), text("Wrote Scenario/New.md.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForApproval(30_000);
    await allowApproval();
    await waitForTranscript("Wrote Scenario/New.md.", 30_000);
  },
  expect: {
    sees: ["Wrote Scenario/New.md."],
    vault: { created: { "Scenario/New.md": "new note body" } },
    session: { roles: ["user", "assistant", "toolResult", "assistant"], toolResults: { call_w1: { isError: false } } },
    wire: { requests: 2, toolsOffered: ["write", "read"], bodyContains: [{ request: 1, text: "call_w1" }] },
  },
};

export const writeDenied: Scenario = {
  id: "APPR-write-deny",
  phone: true,
  claims: ["APPR-2"],
  vault: { "Scenario/Keep.md": "keep me" },
  turns: [tool("write", { path: "Scenario/Nope.md", content: "must not exist" }, { id: "call_d1" }), text("Understood, I did not write it.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Understood, I did not write it.", 30_000);
  },
  expect: {
    sees: ["Understood, I did not write it."],
    vault: {},
    session: { toolResults: { call_d1: { isError: true } } },
    // The model must learn that the user said no; the denied content never reaches a result.
    wire: { requests: 2, bodyContains: [{ request: 1, text: "call_d1" }] },
  },
};

