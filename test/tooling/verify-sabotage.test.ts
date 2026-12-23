import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASELINE_FILE,
  classify,
  compareBaseline,
  emptyRelatedSet,
  loadCorpus,
  scratchCopy,
  selectFixes,
  selectForPaths,
  selectShard,
  suiteArgs,
  summaryLine,
  validateCorpus,
  workerCount,
} from "../../scripts/sabotage.mjs";

const readSource = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);

const report = (files: Array<{ status: string; tests: string[] }>) => ({
  testResults: files.map((file, index) => ({
    name: `/repo/test/f${index}.test.ts`,
    status: file.status,
    assertionResults: file.tests.map((status, n) => ({ status, fullName: `t${n}` })),
  })),
});

describe("sabotage corpus", () => {
  it("every committed entry still applies to src/ exactly once", () => {
    const entries = loadCorpus();
    expect(entries.length).toBeGreaterThanOrEqual(60);
    expect(validateCorpus(entries, readSource)).toEqual([]);
  });

  it("the baseline names only corpus entries", () => {
    const ids = new Set(loadCorpus().map((entry) => entry.id));
    const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as { caught: string[] };
    expect(baseline.caught.filter((id) => !ids.has(id))).toEqual([]);
  });

  it("rejects a stale anchor, a duplicate id, a no-op, and a path outside src/", () => {
    const source = "const a = 1;\nconst a = 1;\nconst b = 2;\n";
    const base = { claim: "NONE", bug: "b", file: "x.json", path: "src/x.ts" };
    const errors = validateCorpus(
      [
        { ...base, id: "X-twice", old: "const a = 1;", new: "const a = 2;" },
        { ...base, id: "X-gone", old: "const c = 3;", new: "const c = 4;" },
        { ...base, id: "X-gone", old: "const b = 2;", new: "const b = 3;" },
        { ...base, id: "X-noop", old: "const b = 2;", new: "const b = 2;" },
        { ...base, id: "X-outside", path: "scripts/x.mjs", old: "const b = 2;", new: "const b = 3;" },
      ],
      () => source,
    );
    expect(errors).toEqual([
      "x.json: X-twice: anchor matches 2 times in src/x.ts (must be 1)",
      "x.json: X-gone: anchor matches 0 times in src/x.ts (must be 1)",
      "x.json: X-gone: duplicate id",
      "x.json: X-noop: old and new are the same",
      "x.json: X-outside: path must be under src/",
    ]);
  });
});

describe("sabotage outcome", () => {
  it("a failing assertion is caught; a file that cannot load is a broken sabotage; all green survived", () => {
    expect(classify(report([{ status: "failed", tests: ["passed", "failed"] }]))).toBe("caught");
    expect(classify(report([{ status: "failed", tests: [] }, { status: "passed", tests: ["passed"] }]))).toBe("broken");
    expect(classify(report([{ status: "passed", tests: ["passed", "passed"] }]))).toBe("survived");
    expect(classify(null)).toBe("broken");
  });

  it("fails the gate only for an entry the baseline caught that now survives or breaks", () => {
    const results = [
      { id: "A-kept", outcome: "caught" as const },
      { id: "B-dropped", outcome: "survived" as const },
      { id: "C-broken", outcome: "broken" as const },
      { id: "D-new", outcome: "caught" as const },
      { id: "E-still-open", outcome: "survived" as const },
    ];
    expect(compareBaseline(results, { caught: ["A-kept", "B-dropped", "C-broken"] })).toEqual({
      dropped: ["B-dropped", "C-broken"],
      newlyCaught: ["D-new"],
    });
  });

  it("selects the entries a diff touches and reports the catch rate without broken entries", () => {
    const entries = [{ path: "src/a.ts" }, { path: "src/b.ts" }];
    expect(selectForPaths(entries, ["src/b.ts", "README.md"])).toEqual([{ path: "src/b.ts" }]);
    expect(
      summaryLine([
        { id: "A-a", outcome: "caught" },
        { id: "B-b", outcome: "survived" },
        { id: "C-c", outcome: "survived" },
        { id: "D-d", outcome: "broken" },
      ]),
    ).toBe("sabotage: 1 caught, 2 survived, 1 broken; catch rate 33.3%; real bugs: 0/0 caught; invented: 1/4 caught");
  });

  it("runs only the tests related to the changed file, and falls back on an empty related set", () => {
    const related = suiteArgs("src/a.ts", "/tmp/report.json", 4);
    expect(related.slice(0, 3)).toEqual(["related", "src/a.ts", "--run"]);
    expect(related).toContain("--bail=1");
    expect(related).toContain("--maxWorkers=4");
    expect(related).toContain("--outputFile=/tmp/report.json");
    // One scratch worker leaves vitest free to use all cores.
    expect(suiteArgs("src/a.ts", "/tmp/report.json")).not.toContain("--maxWorkers=2");
    expect(suiteArgs(null, "/tmp/report.json").slice(0, 2)).toEqual(["run", "--config"]);
    // A valid report with no test file is an empty related set; a load failure is a broken sabotage, not a fallback.
    expect(emptyRelatedSet({ testResults: [] })).toBe(true);
    expect(emptyRelatedSet({ testResults: [{ status: "failed", assertionResults: [] }] })).toBe(false);
    expect(emptyRelatedSet(null)).toBe(false);
    expect(workerCount({ SABOTAGE_WORKERS: "2" })).toBe(2);
    expect(workerCount({})).toBeGreaterThanOrEqual(1);
    expect(workerCount({})).toBeLessThanOrEqual(4);
  });

  it("keeps the fix field and selects the real-bug entries with --fixes; the line prints both rates", () => {
    const entries = [{ id: "A-a" }, { id: "B-b", fix: "9b2a071f (#562)" }, { id: "C-c", fix: "71a498e3 (#563)" }];
    expect(selectFixes(entries).map((entry) => entry.id)).toEqual(["B-b", "C-c"]);
    expect(
      summaryLine([
        { id: "A-a", outcome: "caught" },
        { id: "B-b", outcome: "caught", fix: "9b2a071f (#562)" },
        { id: "C-c", outcome: "survived", fix: "71a498e3 (#563)" },
      ]),
    ).toBe("sabotage: 2 caught, 1 survived, 0 broken; catch rate 66.7%; real bugs: 1/2 caught; invented: 1/1 caught");
    expect(validateCorpus([{ file: "x.json", id: "A-a", claim: "NONE", bug: "b", path: "src/a.ts", old: "x", new: "y", fix: 7 as unknown as string }], () => "x")).toEqual([
      'x.json: A-a: "fix" must be a string like "<sha> (#<PR>)"',
    ]);
  });
});

describe("sabotage scratch copy", () => {
  it("holds the tree as it is: staged, unstaged, and new files, without the deleted ones", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "sabotage-test-"));
    const root = path.join(parent, "repo");
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    };
    const put = (name: string, text: string) => writeFileSync(path.join(root, name), text);
    let copy = "";
    try {
      mkdirSync(root);
      git("init", "-q");
      for (const name of ["staged", "café", "unstaged", "both", "gone-staged", "gone"]) put(name, "old");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      put("staged", "new");
      put("café", "new");
      put("both", "half");
      put("added", "new");
      git("add", ".");
      git("rm", "-q", "gone-staged");
      put("both", "new");
      put("unstaged", "new");
      put("untracked", "new");
      rmSync(path.join(root, "gone"));

      copy = scratchCopy(root);

      const read = (name: string) => readSource(path.join(copy, name));
      const changed = ["staged", "café", "unstaged", "both", "added", "untracked"];
      expect(changed.map((name) => [name, read(name)])).toEqual(changed.map((name) => [name, "new"]));
      expect([read("gone-staged"), read("gone")]).toEqual([null, null]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
      if (copy) rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe("sabotage shards", () => {
  const entries = Array.from({ length: 14 }, (_, index) => index);

  it("splits the entries into slices that cover each one exactly once", () => {
    const slices = [1, 2, 3, 4, 5, 6].map((index) => selectShard(entries, `${index}/6`));
    expect(slices.flat().sort((a, b) => a - b)).toEqual(entries);
    expect(Math.max(...slices.map((slice) => slice.length)) - Math.min(...slices.map((slice) => slice.length))).toBeLessThanOrEqual(1);
  });

  it("rejects a shard that would silently run nothing", () => {
    for (const bad of [undefined, "", "0/6", "7/6", "1", "a/b"]) expect(() => selectShard(entries, bad)).toThrow(/--shard/);
  });
});
