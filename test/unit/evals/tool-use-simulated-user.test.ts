import { describe, expect, it } from "vitest";
import {
  gradeRun,
  validateToolUseSuite,
  type ObservedRun,
} from "../../../scripts/eval/tool-use-core";

function suiteWith(caseOverrides: Record<string, unknown>): unknown {
  const { prompt: _prompt, ...rest } = { prompt: "Read the note.", ...caseOverrides };
  const caseFields = "turns" in caseOverrides ? rest : { prompt: _prompt, ...rest };
  return {
    version: 1,
    name: "simulated-user-test",
    model: "muse-ember-1.1",
    runsPerCase: 1,
    budget: { maxUsd: 1, maxModelCalls: 100, maxTokens: 1_000_000 },
    turn: { timeoutMs: 60_000 },
    cases: [
      {
        id: "demo.case",
        seed: { files: { "Note.md": "# Note\n\nHello.\n" } },
        checks: [{ type: "file_contains", path: "Note.md", text: "Hello" }],
        ...caseFields,
      },
    ],
  };
}

describe("simulated-user turn fields", () => {
  it("accepts a conditional last turn, a between-turn edit, and an active note", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        activeNote: "Note.md",
        turns: [
          {
            say: "Summarize the note. Ask me if anything is unclear.",
            checks: [{ type: "answer_contains", text: "Hello" }],
            after: [
              { path: "Inbox/new.md", content: "# New\n" },
              { path: "Inbox/old.md", delete: true },
            ],
          },
          {
            say: "The short version, please.",
            checks: [],
            ifAskedContains: "which version",
          },
        ],
      }),
    );
    const [evalCase] = suite.cases;
    expect(evalCase.activeNote).toBe("Note.md");
    expect(evalCase.turns[0].after).toEqual([
      { path: "Inbox/new.md", content: "# New\n" },
      { path: "Inbox/old.md", delete: true },
    ]);
    expect(evalCase.turns[1].ifAskedContains).toBe("which version");
  });

  it("rejects a conditional turn that is not last or carries checks", () => {
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          turns: [
            { say: "short version please", checks: [], ifAskedContains: "which" },
            { say: "and finally?", checks: [] },
          ],
        }),
      ),
    ).toThrow(/last turn/);
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          turns: [
            { say: "Summarize.", checks: [] },
            {
              say: "short version please",
              checks: [{ type: "answer_contains", text: "Hello" }],
              ifAskedContains: "which",
            },
          ],
        }),
      ),
    ).toThrow(/no checks/);
  });

  it("rejects a between-turn edit with both content and delete, or neither", () => {
    for (const after of [{ path: "A.md" }, { path: "A.md", content: "x", delete: true }]) {
      expect(() =>
        validateToolUseSuite(
          suiteWith({
            turns: [{ say: "Read it.", checks: [], after }],
          }),
        ),
      ).toThrow(/after/);
    }
  });

  it("grades a skipped conditional last turn by the final vault checks only", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        turns: [
          { say: "Summarize the note.", checks: [{ type: "answer_contains", text: "Hello" }] },
          { say: "The short version, please.", checks: [], ifAskedContains: "which version" },
        ],
      }),
    );
    const observed: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      paths: ["Note.md"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "Hello",
      turns: [{ toolCalls: [], answer: "Hello" }],
    };
    const graded = gradeRun(suite.cases[0], observed);
    expect(graded.ok).toBe(true);
  });
});
