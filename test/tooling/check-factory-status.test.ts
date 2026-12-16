import { describe, expect, it } from "vitest";
import { checkState, describePr, formatStatus, REQUIRED } from "../../scripts/factory-status.mjs";

const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({ name, status, conclusion });
const status = (context: string, state: string) => ({ context, state });
const green = [run("ci", "SUCCESS"), run("e2e", "SUCCESS"), run("witness", "SUCCESS"), run("review", "SUCCESS"), status("review/verdict", "SUCCESS")];
const pr = (extra: Record<string, unknown> = {}) => ({ number: 7, title: "feat: x", isDraft: false, autoMergeRequest: null, statusCheckRollup: green, unresolvedThreads: 0, ...extra });

describe("factory status", () => {
  it("reads a check run or a commit status by name", () => {
    expect(checkState(green, "ci")).toBe("pass");
    expect(checkState(green, "review/verdict")).toBe("pass");
    expect(checkState([run("ci", null, "IN_PROGRESS")], "ci")).toBe("pending");
    expect(checkState([run("ci", "FAILURE"), run("ci", "SUCCESS")], "ci")).toBe("fail");
    expect(checkState(green, "nope")).toBe("missing");
    expect(checkState(undefined, "ci")).toBe("missing");
  });

  it("says who must act, in order of what blocks", () => {
    expect(describePr(pr({ isDraft: true })).next).toContain("mark ready");
    expect(describePr(pr({ statusCheckRollup: [run("ci", "FAILURE"), ...green.slice(1)] })).next).toBe("author: fix ci");
    expect(describePr(pr({ statusCheckRollup: [...green.slice(0, 4), status("review/verdict", "PENDING")] })).next).toContain("gh workflow run opencode-pr-review.yml -f pr=7");
    expect(describePr(pr({ statusCheckRollup: green.slice(0, 3) })).next).toContain("gh workflow run opencode-pr-review.yml -f pr=7");
    expect(describePr(pr({ statusCheckRollup: [run("ci", null, "QUEUED"), ...green.slice(1)] })).next).toBe("CI: waiting for ci");
    expect(describePr(pr({ unresolvedThreads: 2 })).next).toBe("author: answer and resolve 2 review thread(s)");
    expect(describePr(pr()).next).toBe("author: merge, or set auto-merge");
    expect(describePr(pr({ autoMergeRequest: { enabledBy: "x" } })).next).toContain("merges by itself");
  });

  it("prints one row per PR with every required check", () => {
    const text = formatStatus([pr()]);
    for (const name of REQUIRED) expect(text).toContain(name);
    expect(text).toContain("#7 feat: x");
    expect(formatStatus([])).toBe("No open pull requests.");
  });
});
