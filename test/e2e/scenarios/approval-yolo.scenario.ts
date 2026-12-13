import { denyApproval, sendPrompt, waitForApproval, waitForTranscript } from "../support/chat";
import type { Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** YOLO runs what is allowed without asking. It never turns a Deny row into an Allow, and a per-tool Ask still asks. */

export const yoloWithDenyChanges: Scenario = {
  id: "APPR-yolo-deny-row",
  claims: ["APPR-11"],
  phone: true,
  mode: "yolo",
  settings: { approval: { perTool: { write: "deny" } } },
  vault: { "Scenario/Keep.md": "keep me" },
  turns: [tool("write", { path: "Scenario/Blocked.md", content: "blocked" }, { id: "call_y1" }), text("The write was refused.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForTranscript("The write was refused.", 30_000);
  },
  expect: {
    sees: ["The write was refused."],
    // No card, no note: the vault is unchanged and the tool result is an error.
    vault: {},
    session: { toolResults: { call_y1: { isError: true } } },
    wire: { requests: 2, bodyContains: [{ request: 1, text: "call_y1" }] },
  },
};

export const yoloPerToolAsk: Scenario = {
  id: "APPR-yolo-per-tool-ask",
  claims: ["APPR-11"],
  mode: "yolo",
  settings: { approval: { perTool: { write: "ask" } } },
  vault: {},
  turns: [tool("write", { path: "Scenario/Asked.md", content: "asked" }, { id: "call_y2" }), text("Not written.")],
  act: async () => {
    await sendPrompt("write the note");
    // The per-tool Ask wins over YOLO: the card shows. Deny writes nothing.
    await waitForApproval(30_000);
    await denyApproval();
    await waitForTranscript("Not written.", 30_000);
  },
  expect: {
    sees: ["Not written."],
    vault: {},
    session: { toolResults: { call_y2: { isError: true } } },
    wire: { requests: 2 },
  },
};

export const yoloAllowsWithoutCard: Scenario = {
  id: "APPR-yolo-allow-no-card",
  claims: ["APPR-13"],
  mode: "yolo",
  vault: {},
  turns: [tool("write", { path: "Scenario/Yolo.md", content: "yolo" }, { id: "call_y3" }), text("Written.")],
  act: async () => {
    await sendPrompt("write the note");
    await waitForTranscript("Written.", 30_000);
  },
  expect: {
    sees: ["Written."],
    vault: { created: { "Scenario/Yolo.md": "yolo" } },
    session: { toolResults: { call_y3: { isError: false } } },
    wire: { requests: 2 },
  },
};

