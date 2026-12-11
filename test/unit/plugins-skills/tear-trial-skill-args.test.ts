import { describe, expect, it } from "vitest";
import { buildSkillInvocation } from "../../../src/skills/skills";
import type { Skill } from "../../../src/skills/skill-prompt";

/**
 * Tear trial, phase 2 (2026-12-11): skill argument substitution witness.
 * The placeholder gate (ARG_PLACEHOLDER in skills.ts) correctly refuses
 * currency-only bodies, but once any real placeholder matches,
 * substituteArgs runs /\$(\d+)/g over the whole body: in a mixed body,
 * "$10" becomes args[9] (empty) before "$1" is substituted.
 */

const skill = (content: string): Skill => ({
  name: "probe",
  description: "d",
  content,
  filePath: "(built-in)",
});

describe("skill invocation argument substitution (tear trial witness)", () => {
  // Live bug verified by reading src/skills/command-args.ts:49 on 2026-12-11.
  it.fails("currency amounts survive substitution when the body also has a real placeholder", () => {
    const out = buildSkillInvocation(skill("Costs $10. Summarise $1."), '"the note"');
    expect(out).toContain("Costs $10");
    expect(out).toContain("Summarise the note");
  });

  it("a real placeholder still substitutes (control)", () => {
    const out = buildSkillInvocation(skill("Summarise $1"), '"the note"');
    expect(out).toContain("Summarise the note");
  });
});
