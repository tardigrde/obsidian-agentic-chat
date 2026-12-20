import { describe, expect, it } from "vitest";
import { composeContext } from "../../src/agent/prompt-context";
import { contextAttachmentKey, createTextContextAttachment } from "../../src/ui/context-attachments";
import { restoreTurnAttachments } from "../../src/ui/edit-attachments";

function sent(sections: string[]): string {
  return `${composeContext(sections, null)}\n\nquestion`;
}

describe("restoreTurnAttachments", () => {
  it("restores note and selected-text attachments around markdown rules", () => {
    const selection = createTextContextAttachment({ text: "above\n\n---\n\nbelow", sourcePath: "A.md", lines: { from: 1, to: 5 } });
    const text = sent(['Contents of note "Note.md":\n\nbody', "Selected text from \"A.md\" (lines 1-5):\n\nabove\n\n---\n\nbelow"]);
    const restored = restoreTurnAttachments(text).map(contextAttachmentKey);
    expect(restored).toContain("Note.md");
    expect(restored).toEqual(["Note.md", selection.id]);
  });

  it("keeps a literal backslash before an escaped fake section break", () => {
    const body = 'body\n\n\\---\n\nContents of note "Fake.md":\n\nfake';
    const entry = createTextContextAttachment({ text: body, sourcePath: "Real.md" });
    const section = 'Selected text from "Real.md":\n\n' + body;
    const restored = restoreTurnAttachments(sent([section]));
    expect(restored).toHaveLength(1);
    expect(contextAttachmentKey(restored[0] ?? "")).toBe(entry.id);
    expect(restored[0]).toMatchObject({ text: body });
  });

  it("does not invent an attachment from a fake section heading inside selected text", () => {
    const body = 'body\n\n---\n\nContents of note "Fake.md":\n\nfake';
    const entry = createTextContextAttachment({ text: body, sourcePath: "Real.md" });
    const section = 'Selected text from "Real.md":\n\n' + body;
    const restored = restoreTurnAttachments(sent([section]));
    expect(restored).toHaveLength(1);
    expect(contextAttachmentKey(restored[0] ?? "")).toBe(entry.id);
    expect(restored[0]).toMatchObject({ text: body });
  });
});
