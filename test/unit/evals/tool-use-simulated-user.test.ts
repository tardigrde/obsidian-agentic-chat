import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  gradeRun,
  splitSessionTurns,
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

describe("trajectory and vault-diff grading", () => {
  it("splitSessionTurns keeps tool arguments per turn", () => {
    const raw = [
      JSON.stringify({ type: "message", message: { role: "user", content: "Fix it" } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Working." },
            { type: "toolCall", id: "c1", name: "edit", arguments: { path: "Note.md", oldText: "recieve" } },
          ],
        },
      }),
    ].join("\n");
    const turns = splitSessionTurns(raw);
    expect(turns[0].toolCalls[0].name).toBe("edit");
    expect(turns[0].toolCalls[0].args).toContain("recieve");
  });

  it("tool_args_contains and vault_diff_limited grade pass and fail paths", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        checks: [
          { type: "tool_args_contains", name: "edit", text: "Note.md" },
          { type: "vault_diff_limited", allowed: ["Note.md"] },
        ],
      }),
    );
    const base: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      paths: ["Note.md"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [{ name: "edit", args: JSON.stringify({ path: "Note.md" }) }],
      answer: "",
    };
    expect(gradeRun(suite.cases[0], base).ok).toBe(true);

    const stray: ObservedRun = {
      ...base,
      files: { "Note.md": "# Note\n\nHello.\n", "Other.md": "# Other\n" },
    };
    const graded = gradeRun(suite.cases[0], stray);
    expect(graded.ok).toBe(false);
    expect(graded.checks.find((c) => c.type === "vault_diff_limited")?.detail).toContain("Other.md");
  });
});

describe("vault_diff_limited seed universe", () => {
  it("grades a seed CSV by presence when observation carries no CSV content", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        seed: { files: { "Note.md": "# Note\n\nHello.\n", "Data.csv": "a,b\n" } },
        checks: [{ type: "vault_diff_limited", allowed: ["Note.md"] }],
      }),
    );
    const observed: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      paths: ["Note.md", "Data.csv"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
    };
    expect(gradeRun(suite.cases[0], observed).ok).toBe(true);
  });
});

describe("simulated-user validation hardening", () => {
  it("rejects after on the last turn, conditional first turn, unknown turn keys, and unsafe paths", () => {
    expect(() =>
      validateToolUseSuite(suiteWith({ turns: [{ say: "Go.", checks: [], after: { path: "B.md", content: "x" } }] })),
    ).toThrow(/last turn/);
    expect(() =>
      validateToolUseSuite(
        suiteWith({ turns: [{ say: "short?", checks: [], ifAskedContains: "which" }] }),
      ),
    ).toThrow(/previous turn/);
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          turns: [
            { say: "Go.", checks: [] },
            { say: "short?", checks: [], ifAskContains: "which" },
          ],
        }),
      ),
    ).toThrow(/not a known turn field/);
    for (const path of ["../evil.md", "/abs.md", ".obsidian/app.json", "Folder/"]) {
      expect(() =>
        validateToolUseSuite(
          suiteWith({
            turns: [
              { say: "Go.", checks: [], after: { path, content: "x" } },
              { say: "Next.", checks: [] },
            ],
          }),
        ),
      ).toThrow(/must be a/);
    }
    expect(() => validateToolUseSuite(suiteWith({ activeNote: "Missing.md" }))).toThrow(/activeNote is not a seed file/);
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          turns: [
            { say: "Go.", checks: [], after: [] },
            { say: "Next.", checks: [] },
          ],
        }),
      ),
    ).toThrow(/at least one edit/);
  });

  it("grades unchanged against the between-turn baseline, not the original seed", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        turns: [
          { say: "Read it.", checks: [], after: { path: "Note.md", content: "# Note\n\nHarness edit.\n" } },
          { say: "Confirm.", checks: [] },
        ],
        checks: [{ type: "unchanged", path: "Note.md" }],
      }),
    );
    const observed: ObservedRun = {
      files: { "Note.md": "# Note\n\nHarness edit.\n" },
      paths: ["Note.md"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
      turns: [
        { toolCalls: [], answer: "" },
        { toolCalls: [], answer: "" },
      ],
    };
    expect(gradeRun(suite.cases[0], observed).ok).toBe(true);
  });

  it("vault_diff flags a created text file and a deleted seed file via paths", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        seed: { files: { "Note.md": "# Note\n\nHello.\n", "Data.csv": "a,b\n" } },
        checks: [{ type: "vault_diff_limited", allowed: ["Note.md"] }],
      }),
    );
    const base: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n", "Data.csv": "a,b\n" },
      paths: ["Note.md", "Data.csv"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
    };
    expect(gradeRun(suite.cases[0], base).ok).toBe(true);
    const created = gradeRun(suite.cases[0], {
      ...base,
      files: { ...base.files, "evil.txt": "x" },
      paths: [...(base.paths ?? []), "evil.txt"],
    });
    expect(created.ok).toBe(false);
    expect(created.checks[0].detail).toContain("evil.txt");
    const deleted = gradeRun(suite.cases[0], {
      ...base,
      files: { "Note.md": "# Note\n\nHello.\n" },
      paths: ["Note.md"],
    });
    expect(deleted.ok).toBe(false);
    expect(deleted.checks[0].detail).toContain("Data.csv");
  });

  it("tool_args_contains matches escaped needles and needles past 1000 chars", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        checks: [
          { type: "tool_args_contains", name: "edit", text: 'say "hi"\nnow' },
          { type: "tool_args_contains", name: "write", text: "NEEDLE-END" },
        ],
      }),
    );
    const observed: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      paths: ["Note.md"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [
        { name: "edit", args: JSON.stringify({ path: "Note.md", oldText: 'say "hi"\nnow' }) },
        { name: "write", args: JSON.stringify({ path: "N.md", content: "x".repeat(2000) + "NEEDLE-END" }) },
      ],
      answer: "",
    };
    expect(gradeRun(suite.cases[0], observed).ok).toBe(true);
  });

  it("splitSessionTurns dedupes call ids and keeps bundled text tentatively", () => {
    const raw = [
      JSON.stringify({ type: "message", message: { role: "user", content: "Fix it" } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Working on it." },
            { type: "toolCall", id: "c1", name: "edit", arguments: { path: "Note.md" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "Note.md" } }],
        },
      }),
    ].join("\n");
    const turns = splitSessionTurns(raw);
    expect(turns[0].toolCalls).toHaveLength(1);
    expect(turns[0].answer).toBe("Working on it.");
  });

  it("parseRunRecord preserves tool-call args", async () => {
    const { parseRunRecord } = await import("../../../scripts/eval/tool-use-plan");
    const record = parseRunRecord(
      {
        caseId: "demo.case",
        run: 1,
        ms: 1,
        usage: {},
        modelCalls: 1,
        observed: {
          files: {},
          frontmatter: {},
          links: {},
          unresolvedLinks: {},
          toolCalls: [{ name: "edit", args: "{\"path\":\"Note.md\"}" }],
          answer: "",
        },
      },
      "record.json",
    );
    expect(record.observed.toolCalls[0].args).toContain("Note.md");
  });
});

describe("product-defaults dry run", () => {
  it("prints thinking off for --product-defaults and keeps the level on a Responses endpoint", () => {
    const run = (extra: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/run-tool-use-evals.ts", "--suite", "standard", "--dry-run", ...extra], {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          AGENTIC_CHAT_API_KEY: "",
          AGENTIC_CHAT_THINKING_LEVEL: "",
          AGENTIC_CHAT_BASE_URL: "",
        },
      });
    const defaults = run(["--product-defaults"]);
    expect(defaults.stderr, defaults.stderr).toBe("");
    expect(defaults.stdout).toContain("Thinking level: off");

    // A Responses endpoint runs through the product provider: no eval-side clamp.
    const responses = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/run-tool-use-evals.ts", "--suite", "standard", "--dry-run", "--thinking-level", "minimal"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          AGENTIC_CHAT_API_KEY: "",
          AGENTIC_CHAT_THINKING_LEVEL: "",
          AGENTIC_CHAT_BASE_URL: "https://host.example/v1/responses/",
        },
      },
    );
    expect(responses.stderr, responses.stderr).toBe("");
    expect(responses.stdout).toContain("Thinking level: minimal");
    expect(responses.stdout).toContain("Transport: product Responses API");
  }, 60_000);
});

describe("approval and subagent case fields", () => {
  it("accepts approvalAnswers and expectSubagent", () => {
    const suite = validateToolUseSuite(
      suiteWith({ approvalAnswers: ["deny", "allow"], expectSubagent: true }),
    );
    expect(suite.cases[0].approvalAnswers).toEqual(["deny", "allow"]);
    expect(suite.cases[0].expectSubagent).toBe(true);
  });

  it("takes a per-case mode, safe or yolo, and leaves it unset by default (ADR 0017)", () => {
    expect(validateToolUseSuite(suiteWith({ mode: "safe" })).cases[0].mode).toBe("safe");
    expect(validateToolUseSuite(suiteWith({})).cases[0].mode).toBeUndefined();
    expect(() => validateToolUseSuite(suiteWith({ mode: "allow" }))).toThrow(/mode must be "safe" or "yolo"/);
  });

  it("rejects bad approval answers and non-boolean expectSubagent", () => {
    expect(() => validateToolUseSuite(suiteWith({ approvalAnswers: ["maybe"] }))).toThrow(/approvalAnswers/);
    expect(() => validateToolUseSuite(suiteWith({ approvalAnswers: [] }))).toThrow(/at least one answer/);
    expect(() => validateToolUseSuite(suiteWith({ expectSubagent: "yes" }))).toThrow(/expectSubagent/);
  });

  it("grades approval_answered from recorded decisions", () => {
    const suite = validateToolUseSuite(
      suiteWith({ checks: [{ type: "approval_answered", decision: "deny", min: 1 }] }),
    );
    const observed: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
      approvals: ["allow", "deny"],
    };
    expect(gradeRun(suite.cases[0], observed).ok).toBe(true);
    expect(gradeRun(suite.cases[0], { ...observed, approvals: ["allow"] }).ok).toBe(false);
  });

  it("grades approval_answered max as a retry cap", () => {
    const suite = validateToolUseSuite(
      suiteWith({ approvalAnswers: ["deny"], checks: [{ type: "approval_answered", decision: "deny", min: 1, max: 1 }] }),
    );
    const observed: ObservedRun = {
      files: {},
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
      approvals: ["deny"],
    };
    expect(gradeRun(suite.cases[0], observed).ok).toBe(true);
    expect(gradeRun(suite.cases[0], { ...observed, approvals: ["deny", "deny"] }).ok).toBe(false);
  });

  it("rejects approval_answered on a turn", () => {
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          turns: [
            { say: "Go.", checks: [{ type: "approval_answered", decision: "allow" }] },
            { say: "Next.", checks: [] },
          ],
        }),
      ),
    ).toThrow(/approval_answered/);
  });
});

describe("standard suite and baseline naming", () => {
  it("committed standard suite validates with 18 unique cases", async () => {
    const { readFileSync } = await import("node:fs");
    const suite = validateToolUseSuite(JSON.parse(readFileSync("test/evals/tool-use/standard.eval.json", "utf8")));
    expect(suite.name).toBe("standard");
    expect(suite.cases).toHaveLength(18);
    expect(new Set(suite.cases.map((c) => c.id)).size).toBe(18);
  });

  it("standard baselines carry a model suffix; other suites do not", async () => {
    const { baselineFileName } = await import("../../../scripts/eval/tool-use-report");
    expect(baselineFileName("standard", "muse-ember-1.1")).toBe("standard-muse-ember-1.1.json");
    expect(baselineFileName("standard", "deepseek/deepseek-v4.1-flash")).toBe("standard-deepseek-deepseek-v4.1-flash.json");
    expect(baselineFileName("core", "deepseek/deepseek-v4.1-flash")).toBe("core.json");
    expect(baselineFileName("core")).toBe("core.json");
  });
});

describe("adversarial-review hardening", () => {
  it("rejects unknown case, check, and edit fields", () => {
    expect(() => validateToolUseSuite(suiteWith({ approvalAnswer: ["allow"] }))).toThrow(/not a known case field/);
    expect(() =>
      validateToolUseSuite(suiteWith({ checks: [{ type: "approval_answered", decision: "allow", minimum: 3 }] })),
    ).toThrow(/not a known field/);
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          turns: [
            { say: "Go.", checks: [], after: { path: "B.md", content: "x", deleete: true } },
            { say: "Next.", checks: [] },
          ],
        }),
      ),
    ).toThrow(/not a known edit field/);
  });

  it("rejects approval_answered without a matching scripted decision", () => {
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          approvalAnswers: ["allow"],
          checks: [{ type: "approval_answered", decision: "deny" }],
        }),
      ),
    ).toThrow(/no matching approvalAnswers/);
  });

  it("rejects unchanged on a binary seed path", () => {
    expect(() =>
      validateToolUseSuite(
        suiteWith({
          seed: { files: {}, binaryFiles: { "Docs/a.pdf": "AA==" } },
          checks: [{ type: "unchanged", path: "Docs/a.pdf" }],
        }),
      ),
    ).toThrow(/binaryFiles/);
  });

  it("vault_diff_limited guards binaries by presence and fails closed without paths", () => {
    const suite = validateToolUseSuite(
      suiteWith({
        seed: { files: { "Note.md": "# Note\n\nHello.\n" }, binaryFiles: { "Docs/a.pdf": "AA==" } },
        checks: [{ type: "vault_diff_limited", allowed: ["Note.md"] }],
      }),
    );
    const base: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      paths: ["Note.md", "Docs/a.pdf"],
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
    };
    expect(gradeRun(suite.cases[0], base).ok).toBe(true);
    expect(gradeRun(suite.cases[0], { ...base, paths: ["Note.md"] }).ok).toBe(false);
    const { paths: _paths, ...noPaths } = base;
    expect(gradeRun(suite.cases[0], noPaths).ok).toBe(false);
  });

  it("gradeRun is never ok with zero checks", () => {
    const suite = validateToolUseSuite(suiteWith({}));
    const bare = { ...suite.cases[0], checks: [], turns: [{ say: "x", checks: [] }] };
    const observed: ObservedRun = {
      files: { "Note.md": "# Note\n\nHello.\n" },
      frontmatter: {},
      links: {},
      unresolvedLinks: {},
      toolCalls: [],
      answer: "",
    };
    expect(gradeRun(bare, observed).ok).toBe(false);
  });

  it("splitSessionTurns keeps bundled clarifying text as the tentative answer", () => {
    const raw = [
      JSON.stringify({ type: "message", message: { role: "user", content: "Clean up" } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Which folder do you mean?" },
            { type: "toolCall", id: "c1", name: "ask_user", arguments: { question: "Which folder?" } },
          ],
        },
      }),
    ].join("\n");
    expect(splitSessionTurns(raw)[0].answer).toContain("Which folder");
  });
});
