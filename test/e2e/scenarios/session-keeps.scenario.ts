import { browser } from "@wdio/globals";
import { allowApproval, sendPrompt, submitComposer, waitForTranscript } from "../support/chat";
import { snapshotSession, type Scenario } from "../support/scenario";
import { text, tool } from "../../support/fake-gateway";

/** A rewind or a compaction rewrites the session file. It must keep the entries that are not messages. */

export const compactKeepsCheckpoint: Scenario = {
  id: "SESS-compact-keeps-checkpoint",
  claims: ["SESS-10"],
  vault: { "Scenario/Doc.md": "line one\nline two\n" },
  turns: [
    tool("edit", { path: "Scenario/Doc.md", edits: [{ oldText: "line two", newText: "line TWO" }] }, { id: "call_c1" }),
    text("Edited."),
    text("Second answer."),
    text("SUMMARY-OF-THE-CHAT"),
  ],
  act: async () => {
    await sendPrompt("fix line two");
    await allowApproval();
    await waitForTranscript("Edited.", 30_000);
    // /compact keeps the latest turn verbatim, so the edit needs a turn after it.
    await sendPrompt("and then?");
    await waitForTranscript("Second answer.", 30_000);
    await snapshotSession();
    await submitComposer("/compact");
    await waitForTranscript("Compacted.", 30_000);
  },
  expect: {
    sees: ["Compacted."],
    vault: { changed: { "Scenario/Doc.md": "line one\nline TWO\n" } },
    session: { keeps: ["file_checkpoint"] },
  },
};

export const rewindKeepsCheckpoint: Scenario = {
  id: "SESS-rewind-keeps-checkpoint",
  claims: ["SESS-10"],
  vault: { "Scenario/Doc.md": "line one\nline two\n" },
  turns: [
    tool("edit", { path: "Scenario/Doc.md", edits: [{ oldText: "line two", newText: "line TWO" }] }, { id: "call_r1" }),
    text("Edited."),
    text("Second answer."),
    text("Answer to the edited question."),
  ],
  act: async () => {
    await sendPrompt("fix line two");
    await allowApproval();
    await waitForTranscript("Edited.", 30_000);
    await sendPrompt("and then?");
    await waitForTranscript("Second answer.", 30_000);
    await snapshotSession();
    // Edit the second question: the chat rewinds to it (user, call, result, answer, then the question at index 4) and sends the edit.
    await browser.executeObsidian(async ({ app }, viewType) => {
      const view = app.workspace.getLeavesOfType(viewType)[0]?.view as unknown as { editAndResend: (index: number, text: string) => Promise<void> };
      await view.editAndResend(4, "a different question");
    }, "agentic-chat-chat-view");
    await waitForTranscript("Answer to the edited question.", 30_000);
  },
  expect: {
    sees: ["Answer to the edited question."],
    notSees: ["Second answer."],
    vault: { changed: { "Scenario/Doc.md": "line one\nline TWO\n" } },
    session: { keeps: ["file_checkpoint"] },
  },
};
