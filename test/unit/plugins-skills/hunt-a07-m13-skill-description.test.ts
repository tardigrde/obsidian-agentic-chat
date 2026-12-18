import { describe, expect, it } from "vitest";
import { scaffoldSkillPackage } from "../../../src/plugins/materialize";
import { parseSkillMarkdown } from "../../../src/skills/skill-format";

describe("M13: the New skill wizard must not create a skill that never loads", () => {
  it("A07-M13: refuses a description over the loader's 1024-character limit", () => {
    expect(() =>
      scaffoldSkillPackage({ name: "my-skill", description: "x".repeat(1025), body: "Body" }),
    ).toThrow(/description/i);
  });

  it("A07-M13: refuses a wizard name with a dot that the skill loader would reject", () => {
    expect(() =>
      scaffoldSkillPackage({ name: "my.skill", description: "d", body: "Body" }),
    ).toThrow(/letters, numbers, and hyphens/i);
  });

  it("a scaffolded package at the 1024-code-point limit parses (emoji counted by code point)", () => {
    const pkg = scaffoldSkillPackage({ name: "my-skill", description: "🙂".repeat(1024), body: "Body" });
    const raw = new TextDecoder().decode(pkg.skills[0].files.get("SKILL.md"));
    expect(parseSkillMarkdown(raw, "skills/my-skill/SKILL.md").skill).not.toBeNull();
  });
});
