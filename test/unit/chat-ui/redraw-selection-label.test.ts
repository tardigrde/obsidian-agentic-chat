import { describe, expect, it } from "vitest";
import { assemblePrompt, composeContext } from "../../../src/agent/prompt-context";
import { attachmentsNamedIn, contextAttachmentLabel, createTextContextAttachment, textContextSection } from "../../../src/ui/context-attachments";

describe("the attach line of a message drawn from its history", () => {
  it("names a selection as the sent message did", () => {
    const attached = [
      createTextContextAttachment({ text: "two lines", sourcePath: "Notes/a.md", lines: { from: 2, to: 4 } }),
      createTextContextAttachment({ text: "typed elsewhere" }),
      createTextContextAttachment({ text: "no lines", sourcePath: "Notes/b.md" }),
    ];
    const prompt = assemblePrompt(composeContext(attached.map((entry) => textContextSection(entry, false)), null), "What is this?");

    expect(attachmentsNamedIn(prompt)).toEqual(attached.map(contextAttachmentLabel));
  });
});
