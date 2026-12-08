import { sendPrompt, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** A plain turn that reads a note: the text reaches the model, and nothing in the vault changes. */

export const readThenAnswer: Scenario = {
  id: "TURN-read-then-answer",
  phone: true,
  claims: ["TURN-1"],
  vault: { "Scenario/Plan.md": "# Plan\nShip on Friday." },
  turns: [tool("read", { path: "Scenario/Plan.md" }, { id: "call_p1" }), text("The plan is to ship on Friday.")],
  act: async () => {
    await sendPrompt("what is the plan?");
    await waitForTranscript("The plan is to ship on Friday.", 30_000);
  },
  expect: {
    sees: ["The plan is to ship on Friday."],
    vault: {},
    session: { roles: ["user", "assistant", "toolResult", "assistant"], toolResults: { call_p1: { isError: false } }, contains: ["Ship on Friday."] },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "Ship on Friday." }] },
  },
};
