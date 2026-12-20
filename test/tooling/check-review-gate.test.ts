import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as gateModule from "../../scripts/check-review-gate.mjs";
import {
  firstRecorded,
  formatReport,
  isGeneratedFile,
  isRenovatePr,
  parseVerdict,
  verdictProblem,
  pullAuthorIsBot,
  readPatchId,
  recordLine,
  reviewGate,
  sizeNotes,
  statusFor,
  touchesSrcFiles,
} from "../../scripts/check-review-gate.mjs";

const HEAD = "1234567890abcdef1234567890abcdef12345678";

function verdictBody(head = HEAD, verdict = "PASS", reviewer = "reviewer-agent") {
  return [
    `Verdict: ${verdict}`,
    `Head: ${head}`,
    `Reviewer: ${reviewer}`,
    "Fast lane: PASS (1702 passed, 173 files)",
  ].join("\n");
}

function comment(
  author: string,
  body: string,
  createdAt = "2026-11-06T12:00:00Z",
  extra: Record<string, unknown> = {},
) {
  return {
    author,
    body,
    createdAt,
    updatedAt: createdAt,
    authorAssociation: "OWNER",
    ...extra,
  };
}

function gate(overrides: Record<string, unknown> = {}) {
  return reviewGate({
    comments: [comment("reviewer", verdictBody())],
    author: "owner",
    headSha: HEAD,
    changedLines: 20,
    changedFiles: 2,
    ...overrides,
  });
}

describe("check-review-gate: lanes and pending (M0)", () => {
  it("passes a PR with no src/ change, with no verdict", () => {
    const result = gate({ comments: [], touchesSrc: false });
    expect(result).toMatchObject({ ok: true, pending: false, noSrc: true });
    expect(formatReport(result, { changedFiles: 0, changedLines: 0 })[0]).toContain("pass (no src/ change)");
    expect(statusFor(result)).toMatchObject({ state: "success" });
  });

  it("detects a src/ change, including a pure deletion", () => {
    expect(touchesSrcFiles("docs/a.md\0src/old.ts\0")).toBe(true);
    expect(touchesSrcFiles("docs/a.md\0scripts/x.mjs\0")).toBe(false);
    expect(touchesSrcFiles("")).toBe(false);
  });

  it("treats a renovate/ branch as a bot PR only in this repo and from a trusted account", () => {
    const base = { ref: "renovate/vitest-4.x", sameRepo: true, authorAssociation: "OWNER" };
    expect(isRenovatePr(base)).toBe(true);
    expect(isRenovatePr({ ...base, ref: "wt/renovate-fix" })).toBe(false);
    // A fork or a stranger can name a branch `renovate/x`: it must still get a verdict.
    expect(isRenovatePr({ ...base, sameRepo: false })).toBe(false);
    expect(isRenovatePr({ ...base, authorAssociation: "NONE" })).toBe(false);
    expect(isRenovatePr({ ...base, authorAssociation: "CONTRIBUTOR" })).toBe(false);
    expect(gate({ comments: [], authorIsBot: isRenovatePr(base) })).toMatchObject({ ok: true });
  });

  it("keys the verdict to the exact diff, whitespace included, and survives a missing commit", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "patch-id-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=n", ...args], { cwd: dir, encoding: "utf8" }).trim();
    const lines = Array.from({ length: 12 }, (_, index) => `line${index + 1}: 1`);
    const withLine9 = (value: string, top = "") => `${top}${lines.map((line, index) => (index === 8 ? value : line)).join("\n")}\n`;
    const commit = (branch: string, from: string, text: string) => {
      git("checkout", "-q", "-B", branch, from);
      writeFileSync(path.join(dir, "f.yml"), text);
      git("commit", "-qam", branch);
      return git("rev-parse", "HEAD");
    };
    try {
      git("init", "-q", "-b", "main");
      writeFileSync(path.join(dir, "f.yml"), withLine9("line9: 1"));
      git("add", ".");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      const narrow = commit("narrow", base, withLine9("  line9: 1"));
      const wide = commit("wide", base, withLine9("      line9: 1"));
      expect(readPatchId(base, narrow, dir)).toMatch(/^[0-9a-f]{40}$/);
      // An indentation-only change is a different diff: the old verdict must not apply to it.
      expect(readPatchId(base, narrow, dir)).not.toBe(readPatchId(base, wide, dir));
      expect(readPatchId(base, "0".repeat(40), dir)).toBeNull();
      // Two different contents of one binary file are two different diffs.
      const binary = (name: string, bytes: number[]) => {
        git("checkout", "-q", "-B", name, base);
        writeFileSync(path.join(dir, "x.bin"), Buffer.from(bytes));
        git("add", "x.bin");
        git("commit", "-qm", name);
        return git("rev-parse", "HEAD");
      };
      expect(readPatchId(base, binary("bin1", [0, 1, 2, 3]), dir)).not.toBe(readPatchId(base, binary("bin2", [0, 9, 9, 9]), dir));
      // The same change on a base that moved the hunk (a line added far above) keeps its id:
      // line numbers and blob hashes are not part of it.
      const moved = commit("moved", base, withLine9("line9: 1", "top: 0\n"));
      const rebased = commit("rebased", moved, withLine9("  line9: 1", "top: 0\n"));
      expect(readPatchId(moved, rebased, dir)).toBe(readPatchId(base, narrow, dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the bot decision from the pull request API shape", () => {
    const repo = "tardigrde/obsidian-agentic-chat";
    const renovate = {
      user: { login: "tardigrde", type: "User" },
      author_association: "OWNER",
      head: { ref: "renovate/undici-8.x", repo: { full_name: repo } },
    };
    expect(pullAuthorIsBot(renovate, repo)).toBe(true);
    // A fork: the head repo is another repository, or null when the fork was deleted.
    expect(pullAuthorIsBot({ ...renovate, head: { ref: "renovate/x", repo: { full_name: "evil/fork" } } }, repo)).toBe(false);
    expect(pullAuthorIsBot({ ...renovate, head: { ref: "renovate/x", repo: null } }, repo)).toBe(false);
    // A stranger on a same-named branch of this repo cannot exist, but the field decides anyway.
    expect(pullAuthorIsBot({ ...renovate, author_association: "NONE" }, repo)).toBe(false);
    expect(pullAuthorIsBot({ ...renovate, head: { ref: "wt/x", repo: { full_name: repo } } }, repo)).toBe(false);
    expect(pullAuthorIsBot({ ...renovate, user: { login: "dependabot[bot]", type: "Bot" }, head: { ref: "dependabot/npm/x" } }, repo)).toBe(true);
    expect(pullAuthorIsBot({}, repo)).toBe(false);
  });

  it("reports pending, not failure, when no verdict exists yet", () => {
    const result = gate({ comments: [] });
    expect(result).toMatchObject({ ok: false, pending: true });
    expect(statusFor(result).state).toBe("pending");
  });

  it("reports failure for a FAIL verdict, and for an edited verdict", () => {
    const failed = gate({ comments: [comment("reviewer", verdictBody(HEAD, "FAIL"))] });
    expect(failed).toMatchObject({ ok: false, pending: false });
    expect(statusFor(failed).state).toBe("failure");
    const edited = gate({
      comments: [comment("reviewer", verdictBody(), "2026-11-06T12:00:00Z", { updatedAt: "2026-11-06T13:00:00Z" })],
    });
    expect(edited).toMatchObject({ ok: false, pending: false });
  });
});

describe("check-review-gate: the verdict follows the diff (patch-id)", () => {
  const PATCH = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const OLD_HEAD = "fedcba0987654321fedcba0987654321fedcba09";
  const withPatch = (head: string, patch: string, verdict = "PASS") =>
    `${verdictBody(head, verdict)}\nPatch: ${patch}`;

  it("reads the Patch line, and ignores a malformed one", () => {
    expect(parseVerdict(withPatch(HEAD, PATCH))).toMatchObject({ patch: PATCH });
    expect(parseVerdict(`${verdictBody()}\nPatch: nope`)).toMatchObject({ patch: null });
  });

  it("keeps a verdict at a new head when the diff is the same", () => {
    const comments = [comment("reviewer", withPatch(OLD_HEAD, PATCH))];
    expect(gate({ comments, patchId: PATCH })).toMatchObject({ ok: true, verdict: "PASS" });
  });

  it("needs a new verdict when the diff changed", () => {
    const comments = [comment("reviewer", withPatch(OLD_HEAD, PATCH))];
    const result = gate({ comments, patchId: OTHER });
    expect(result).toMatchObject({ ok: false, pending: true });
  });

  it("does not use the patch key when the gate has no patch-id", () => {
    const comments = [comment("reviewer", withPatch(OLD_HEAD, PATCH))];
    expect(gate({ comments, patchId: null })).toMatchObject({ ok: false });
  });

  it("keeps a FAIL at a new head with the same diff", () => {
    const comments = [comment("reviewer", withPatch(OLD_HEAD, PATCH, "FAIL"))];
    expect(gate({ comments, patchId: PATCH })).toMatchObject({ ok: false, pending: false });
  });

  it("ignores a Patch line from an account that is not trusted", () => {
    const comments = [comment("stranger", withPatch(OLD_HEAD, PATCH), "2026-11-06T12:00:00Z", { authorAssociation: "NONE" })];
    expect(gate({ comments, patchId: PATCH })).toMatchObject({ ok: false, pending: true });
  });
});

describe("check-review-gate", () => {
  it("accepts an independent PASS at the current head", () => {
    expect(gate()).toMatchObject({
      ok: true,
      errors: [],
      verdict: "PASS",
      reviewer: "reviewer-agent",
      commentsAtHead: 1,
    });
  });

  it("accepts PASS+NOTES and an abbreviated head", () => {
    expect(
      gate({
        comments: [comment("reviewer", verdictBody(HEAD.slice(0, 7), "PASS+NOTES"))],
      }),
    ).toMatchObject({ ok: true, verdict: "PASS+NOTES" });
  });

  it("requires a verdict at the current head", () => {
    const stale = gate({ comments: [comment("reviewer", verdictBody("abcdef1234567890"))] });
    expect(stale.ok).toBe(false);
    expect(stale.errors.join("\n")).toContain("no verdict at head 1234567");
  });

  it("rejects a FAIL verdict", () => {
    const failed = gate({ comments: [comment("reviewer", verdictBody(HEAD, "FAIL"))] });
    expect(failed.ok).toBe(false);
    expect(failed.errors.join("\n")).toContain("is FAIL (reviewer-agent); push a fix");
  });

  it("ignores the author's own verdict unless the repo is single-account", () => {
    const self = gate({ author: "owner", comments: [comment("owner", verdictBody())] });
    expect(self.ok).toBe(false);
    expect(self.errors.join("\n")).toContain("no verdict at head");
    expect(
      gate({
        author: "owner",
        comments: [comment("owner", verdictBody())],
        singleAccount: true,
      }),
    ).toMatchObject({ ok: true });
  });

  it("requires Reviewer and Fast lane fields", () => {
    expect(parseVerdict("Verdict: PASS\nHead: abcdef1234567890")).toBeNull();
    expect(
      parseVerdict("Verdict: PASS\nHead: abcdef1234567890\nReviewer: x"),
    ).toBeNull();
    expect(
      parseVerdict(
        "**Verdict: PASS**\n**Head: `abcdef1234567890`**\n**Reviewer: x**\n**Fast lane: PASS (12 passed, 3 files)**",
      ),
    ).toMatchObject({ verdict: "PASS", head: "abcdef1234567890", reviewer: "x" });
  });

  it("keeps the first verdict at a head: one verdict per head (BRAIN-44 P3)", () => {
    const passThenFail = gate({
      comments: [
        comment("reviewer", verdictBody(), "2026-11-06T12:00:00Z"),
        comment("reviewer", verdictBody(HEAD, "FAIL"), "2026-11-06T12:05:00Z"),
      ],
    });
    expect(passThenFail).toMatchObject({ ok: true, verdict: "PASS", ignoredAtHead: 1 });
    // A FAIL is not cleared by asking again, by the same or another reviewer: push a fix.
    for (const reviewer of ["reviewer-agent", "second-reviewer"]) {
      const failThenPass = gate({
        comments: [
          comment("reviewer", verdictBody(HEAD, "FAIL", "reviewer-agent"), "2026-11-06T12:00:00Z"),
          comment("reviewer", verdictBody(HEAD, "PASS", reviewer), "2026-11-06T12:05:00Z"),
        ],
      });
      expect(failThenPass.ok, reviewer).toBe(false);
      expect(failThenPass.errors.join("\n")).toContain("push a fix");
    }
  });

  it("ignores verdicts from accounts without a trusted association", () => {
    for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", undefined]) {
      const stranger = gate({
        singleAccount: true,
        comments: [comment("stranger", verdictBody(), undefined, { authorAssociation: association })],
      });
      expect(stranger.ok).toBe(false);
      expect(stranger.errors.join("\n")).toContain("no verdict at head");
    }
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(
        gate({ comments: [comment("reviewer", verdictBody(), undefined, { authorAssociation: association })] }).ok,
      ).toBe(true);
    }
  });

  it("ignores bot accounts even with a trusted association", () => {
    const bot = gate({
      comments: [comment("github-actions[bot]", verdictBody(), undefined, { authorType: "Bot" })],
    });
    expect(bot.ok).toBe(false);
  });

  it("orders verdicts by creation time, so editing a comment does not move it", () => {
    const result = gate({
      comments: [
        comment("reviewer", verdictBody(HEAD, "PASS", "second-reviewer"), "2026-11-06T12:05:00Z"),
        comment("reviewer", verdictBody(HEAD, "FAIL", "reviewer-agent"), "2026-11-06T12:00:00Z", {
          updatedAt: "2026-11-06T12:10:00Z",
        }),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.verdict).toBe("FAIL");
  });

  it("keeps the first recorded verdict after its comment is deleted or rewritten", () => {
    const failRun = { startedAt: "2026-11-06T12:01:00Z", messages: [recordLine({ verdict: "FAIL", reviewer: "reviewer-agent" }, HEAD)] };
    const passRun = { startedAt: "2026-11-06T12:30:00Z", messages: [recordLine({ verdict: "PASS", reviewer: "again" }, HEAD)] };
    const recorded = firstRecorded([passRun, failRun], HEAD);
    expect(recorded).toEqual({ verdict: "FAIL", reviewer: "reviewer-agent" });
    // The FAIL comment is gone; only a later PASS is on the PR.
    const deleted = gate({ comments: [comment("reviewer", verdictBody(HEAD, "PASS", "again"))], recorded });
    expect(deleted.ok).toBe(false);
    expect(deleted.errors.join("\n")).toMatch(/FAIL \(reviewer-agent\), recorded by an earlier run/);
    // A record for another head does not count.
    expect(firstRecorded([failRun], "abcdef0123456789abcdef0123456789abcdef01")).toBeNull();
    expect(gate({ recorded: firstRecorded([passRun], HEAD) }).ok).toBe(true);
  });

  it("keeps a recorded PASS final, and records only a clean verdict", () => {
    const recorded = { verdict: "PASS", reviewer: "reviewer-agent" };
    // The PASS comment is gone, or a later FAIL was posted: the first verdict stands.
    expect(gate({ comments: [], recorded }).ok).toBe(true);
    expect(gate({ comments: [comment("reviewer", verdictBody(HEAD, "FAIL", "again"), "2026-11-06T13:00:00Z")], recorded }).ok).toBe(true);
    expect(gate({ recorded }).record).toBeNull();
    // A clean first verdict is recorded; an edited one is not.
    expect(gate().record).toEqual({ verdict: "PASS", reviewer: "reviewer-agent" });
    const edited = comment("reviewer", verdictBody(HEAD, "PASS", "reviewer-agent"), "2026-11-06T12:00:00Z", { updatedAt: "2026-11-06T12:10:00Z" });
    expect(gate({ comments: [edited] }).record).toEqual({ verdict: "FAIL", reviewer: "reviewer-agent (edited)" });
    // A PASS that cites CI is recorded only once CI is green.
    const citesCi = "Verdict: PASS\nHead: " + HEAD + "\nReviewer: r\nFast lane: CI (ci + e2e green at this head)";
    expect(gate({ comments: [comment("reviewer", citesCi)] }).record).toBeNull();
    expect(gate({ comments: [comment("reviewer", citesCi)], ciGreen: true }).record).toEqual({ verdict: "PASS", reviewer: "r" });
  });

  it("burns the head when a verdict was edited, so deleting it and posting a PASS stays red", () => {
    const editedFail = comment("reviewer", verdictBody(HEAD, "FAIL", "reviewer-agent"), "2026-11-06T12:00:00Z", {
      updatedAt: "2026-11-06T12:10:00Z",
    });
    const first = gate({ comments: [editedFail] });
    expect(first.ok).toBe(false);
    expect(first.record).toEqual({ verdict: "FAIL", reviewer: "reviewer-agent (edited)" });
    // The edited FAIL is deleted and a fresh PASS is posted at the same head.
    const run = { startedAt: "2026-11-06T12:11:00Z", messages: [recordLine(first.record!, HEAD)] };
    const after = gate({
      comments: [comment("reviewer", verdictBody(HEAD, "PASS", "again"), "2026-11-06T12:20:00Z")],
      recorded: firstRecorded([run], HEAD),
    });
    expect(after.ok).toBe(false);
    expect(after.errors.join("\n")).toMatch(/FAIL \(reviewer-agent \(edited\)\), recorded by an earlier run/);
  });

  it("fails when a verdict at the head was edited after it was posted", () => {
    const edited = gate({
      comments: [
        comment("reviewer", verdictBody(HEAD, "PASS", "reviewer-agent"), "2026-11-06T12:00:00Z", {
          updatedAt: "2026-11-06T12:10:00Z",
        }),
      ],
    });
    expect(edited.ok).toBe(false);
    expect(edited.errors.join("\n")).toMatch(/edited after it was posted/);
    const untouched = gate({
      comments: [
        comment("reviewer", verdictBody(HEAD, "PASS", "reviewer-agent"), "2026-11-06T12:00:00Z", {
          updatedAt: "2026-11-06T12:00:00Z",
        }),
      ],
    });
    expect(untouched.ok).toBe(true);
  });

  it("requires a test count in Fast lane", () => {
    const base = "Verdict: PASS\nHead: abcdef1234567890\nReviewer: x\n";
    expect(parseVerdict(`${base}Fast lane: lol`)).toBeNull();
    expect(parseVerdict(`${base}Fast lane: PASS`)).toBeNull();
    expect(parseVerdict(`${base}Fast lane: PASS (0 files passed)`)).toBeNull();
    expect(parseVerdict(`${base}Fast lane: PASS (1702 passed, 173 files)`)).toMatchObject({
      verdict: "PASS",
    });
    expect(gate({ comments: [comment("reviewer", `${base.replace("abcdef1234567890", HEAD)}Fast lane: lol`)] }).ok).toBe(
      false,
    );
  });

  it("a large PR passes and its size is printed (#393 D7)", () => {
    expect(sizeNotes({ changedLines: 1000, changedFiles: 25 })).toEqual([]);
    expect(sizeNotes({ changedLines: 1500, changedFiles: 3 })).toEqual([
      "large PR: 1500 added lines under src/ (review guide: 1000)",
    ]);
    const result = gate({ changedLines: 1500, changedFiles: 30 });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const report = formatReport(result, { changedLines: 1500, changedFiles: 30 }).join("\n");
    expect(report).toContain("src/ size 30 files, 1500 added lines");
    expect(report).toContain("large PR: 1500 added lines");
  });

  it("a missing verdict does not pass, and is pending (BRAIN-44 P3)", () => {
    const result = gate({ comments: [] });
    expect(result.ok).toBe(false);
    const report = formatReport(result, { changedLines: 10, changedFiles: 1 });
    expect(report[0]).toBe("review: pending; src/ size 1 files, 10 added lines");
    expect(report.join("\n")).toContain("no verdict at head");
  });

  it("does not require a verdict on a bot's dependency PR", () => {
    expect(gate({ comments: [], authorIsBot: true })).toMatchObject({ ok: true, verdict: null });
  });

  it("the CLI fails when it cannot read the PR: a required check never passes blind", () => {
    const result = spawnSync(process.execPath, ["scripts/check-review-gate.mjs"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("review:");
  });

  it("accepts a verdict that cites CI only when ci and e2e are green at the head", () => {
    const ciBody = verdictBody().replace(/^Fast lane:.*$/m, "Fast lane: CI (ci + e2e green at this head)");
    expect(parseVerdict(ciBody)).not.toBeNull();
    const ciComments = [comment("reviewer", ciBody)];
    expect(gate({ comments: ciComments, ciGreen: true }).ok).toBe(true);
    expect(gate({ comments: ciComments, ciGreen: false }).ok).toBe(false);
    expect(gate({ comments: ciComments }).ok).toBe(false);
    // A verdict with its own counts does not depend on CI.
    expect(gate({ ciGreen: false }).ok).toBe(true);
  });

  it("exposes the src/ budget helpers (#288)", () => {
    // An assertion, not a TypeError, when the helpers are missing.
    expect(typeof gateModule.measureNumstat).toBe("function");
    expect(typeof gateModule.readNumstat).toBe("function");
  });

  it("counts only added lines in src/ toward the budget (#288)", () => {
    const record = (added: string, deleted: string, path: string) => `${added}\t${deleted}\t${path}\0`;
    const rename = (added: string, from: string, to: string) => `${added}\t0\t\0${from}\0${to}\0`;
    const numstat = [
      record("30", "5", "src/agent/a.ts"),
      record("0", "900", "src/old-feature.ts"), // pure deletion: free
      record("500", "0", "docs/development/guide.md"), // docs: free
      record("300", "0", "test/a.test.ts"), // tests: free
      record("200", "0", ".agents/skills/x/features/map.md"), // skills: free
      record("4000", "10", "package-lock.json"),
      record("-", "-", "src/icon.png"), // binary
      rename("7", "src/old/b.ts", "src/new/b.ts"), // rename inside src
      rename("12", "lib/c.ts", "src/c.ts"), // moved into src
      rename("9", "src/d.ts", "lib/d.ts"), // moved out of src
      rename("4", "logs/e.ts", "src/e.ts"), // from a generated path into src
      record("6", "0", "src/café.ts"), // non-ASCII
      record("3", "0", "src/a => b.ts"), // ` => ` inside a real name
      record("2", "0", "src/tab\tname.ts"), // tab inside a name
    ].join("");
    expect(gateModule.measureNumstat(numstat)).toEqual({ changedLines: 64, changedFiles: 7 });
    expect(gateModule.measureNumstat(record("0", "900", "src/a.ts") + record("0", "50", "src/b.ts"))).toEqual({
      changedLines: 0,
      changedFiles: 0,
    });
    expect(gateModule.measureNumstat(record("401", "0", "src/a.ts"))).toEqual({ changedLines: 401, changedFiles: 1 });
  });

  it("measures a real git diff with renames and unusual names (#288)", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "review-gate-numstat-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(path.join(repo, "src"));
      mkdirSync(path.join(repo, "lib"));
      writeFileSync(path.join(repo, "lib", "moved.ts"), Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
      writeFileSync(path.join(repo, "src", "old.ts"), "a\nb\nc\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      const base = git("rev-parse", "HEAD");
      git("mv", "lib/moved.ts", "src/moved.ts");
      writeFileSync(path.join(repo, "src", "moved.ts"), `${readFileSync(path.join(repo, "src", "moved.ts"), "utf8")}\nexport const extra = 1;\n`);
      writeFileSync(path.join(repo, "src", "café.ts"), "1\n2\n");
      writeFileSync(path.join(repo, "src", "a => b.ts"), "1\n");
      writeFileSync(path.join(repo, "docs.md"), "x\n".repeat(50));
      git("rm", "-q", "src/old.ts");
      git("add", "-A");
      git("commit", "-q", "-m", "head");
      const head = git("rev-parse", "HEAD");

      const size = gateModule.measureNumstat(gateModule.readNumstat(base, head, repo));
      // moved.ts: +2 (blank + extra); café.ts: +2; "a => b.ts": +1; docs and the deletion are free.
      expect(size).toEqual({ changedLines: 5, changedFiles: 3 });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("excludes generated files from the size count", () => {
    expect(isGeneratedFile("package-lock.json")).toBe(true);
    expect(isGeneratedFile("docs/package-lock.json")).toBe(false);
    expect(isGeneratedFile("main.min.js")).toBe(true);
    expect(isGeneratedFile("src/main.ts")).toBe(false);
    // A real name that contains " => " is one path, not a rename pair.
    expect(isGeneratedFile("src/a => logs/b.ts")).toBe(false);
  });
});

describe("verdictProblem", () => {
  it("names the line that failed to parse, and is null for a good verdict", () => {
    expect(verdictProblem(verdictBody())).toBeNull();
    expect(verdictProblem("hello")).toBe("no Verdict: line");
    expect(verdictProblem(verdictBody().replace(/Verdict: .*/, "Verdict: MAYBE"))).toBe('bad Verdict line: "Verdict: MAYBE"');
    expect(verdictProblem(verdictBody().replace(/Head: .*/, "Head: nope"))).toBe('bad Head line: "Head: nope"');
  });
});
