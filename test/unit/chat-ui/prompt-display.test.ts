import { describe, expect, it } from "vitest";
import { promptDisplayText } from "../../../src/ui/prompt-display";

describe("promptDisplayText", () => {
  it("keeps a skill body's own closing-tag line out of the replayed bubble", () => {
    const prompt =
      '<skill name="demo" location="skills/demo/SKILL.md">\nExample markup:\n</skill>\nstill the body\n</skill>\n\nextra words';

    expect(promptDisplayText(prompt)).toBe("/skill demo extra words");
  });
});
