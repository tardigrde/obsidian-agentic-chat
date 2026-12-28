import { startState } from "../../scripts/chaos/start-state";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findingKey, firstNewFinding, firstCatch, parseSeeds, cleanVerdict, flagValue, pickSet, plantRan, plantSource, readFinding, resolvePlants, summarize, type Plant, type ScoreRow, type ScoreSet } from "../../scripts/chaos/score-core";
import { loadCorpus } from "../../scripts/sabotage.mjs";

const plant = (id: string, patch: Partial<Plant> = {}): Plant => ({ id, bug: id, path: "src/a.ts", old: "ok()", new: "no()", ...patch });

describe("chaos score", () => {
  it("treats a finding as the same one when only its numbers or the temp vault differ", () => {
    const one = { source: "oracle:plugin-error", message: "step 12 failed in vault-AbC123" };
    const two = { source: "oracle:plugin-error", message: "step 7 failed in vault-zZ9" };
    expect(findingKey(one)).toBe(findingKey(two));
    expect(firstNewFinding([one], new Set([findingKey(two)]))).toBeUndefined();
    expect(firstNewFinding([one, { source: "oracle:stuck", message: "x" }], new Set([findingKey(two)]))?.source).toBe("oracle:stuck");
  });

  it("counts a subagent row that is not the known done-into-stopped one", () => {
    const set = JSON.parse(readFileSync("scripts/chaos/score-set.json", "utf8")) as ScoreSet;
    const known = new Set((set.open ?? []).map((entry) => entry.key));
    const row = (state: string) => ({ source: "oracle:redraw", message: `after the chat is drawn again a step line is gone or different: "Subagentexplorer: List the notes.${state}fake-model · default"` });
    expect(firstNewFinding([row("done"), row("failed")], known)).toBeUndefined();
    expect(firstNewFinding([row("stopped")], known)).toBeDefined();
  });

  it("refuses a set with an unknown id, a stale anchor, or a bug listed twice", () => {
    const set: ScoreSet = { canary: plant("canary"), bugs: [{ id: "gone", needs: "" }, { id: "stale", needs: "" }, { id: "canary", needs: "" }] };
    const { plants, errors } = resolvePlants(set, [plant("stale", { old: "absent" }), plant("canary")], () => "x = ok();");
    expect(errors).toEqual(["gone: not in test/sabotage", "stale: its anchor must occur once in src/a.ts, found 0", "canary: listed twice"]);
    expect(plants.map((entry) => entry.id)).toEqual(["canary"]);
  });

  it("writes a replacement with a $ as it stands", () => {
    expect(plantSource("a = ok();", plant("p", { new: "'$&'" }))).toBe("a = '$&';");
  });

  it("is not ok when the canary is missed or a plant is broken", () => {
    const row = (id: string, outcome: ScoreRow["outcome"]): ScoreRow => ({ id, outcome, seconds: 1 });
    expect(summarize([row("c", "caught"), row("a", "missed")], "c")).toEqual({ ok: true, line: "caught 0 of 1; missed 1 (0 never ran), flaky 0, also on clean 0, broken 0; canary caught" });
    expect(summarize([row("c", "missed"), row("a", "caught")], "c").ok).toBe(false);
    expect(summarize([row("c", "caught"), row("a", "broken")], "c").ok).toBe(false);
  });

  it("reads a saved finding as the driver spelled it while it ran", () => {
    // The shape of driver-result.json: no source field, the source in front of the message.
    const saved = readFinding({ step: "x004", message: "[oracle:stuck] a turn ran for more than 90s" });
    const live = { source: "oracle:stuck", message: "a turn ran for more than 90s" };
    expect(findingKey(saved)).toBe(findingKey(live));
    expect(firstNewFinding([live], new Set([findingKey(saved)]))).toBeUndefined();
  });

  it("goes on to the next seed when a find does not verify", async () => {
    const hits = { 1: "flaky", 2: undefined, 3: "caught" } as const;
    const asked: number[] = [];
    const attempt = async (seed: number) => {
      asked.push(seed);
      const outcome = hits[seed as keyof typeof hits];
      return outcome ? { outcome, seed } : undefined;
    };
    expect(await firstCatch([1, 2, 3], attempt)).toEqual({ outcome: "caught", seed: 3 });
    expect(asked).toEqual([1, 2, 3]);
    expect(await firstCatch([1, 2], attempt)).toEqual({ outcome: "flaky", seed: 1 });
    expect(await firstCatch([2], attempt)).toBeUndefined();
  });

  it("tries the next seed when one does not run, and reports the failure if none catches", async () => {
    const attempt = (caughtOn: number) => async (seed: number) => {
      if (seed === 1) throw new Error("no display");
      return seed === caughtOn ? { outcome: "caught" as const, seed } : undefined;
    };
    expect(await firstCatch([1, 2], attempt(2))).toEqual({ outcome: "caught", seed: 2 });
    await expect(firstCatch([1, 2], attempt(9))).rejects.toThrow("no display");
  });

  it("counts a catch only when the clean replay got as far as the finding", () => {
    const key = findingKey({ source: "oracle:stuck", message: "a turn ran for more than 90s" });
    const same = { source: "oracle:stuck", message: "a turn ran for more than 95s" };
    expect(cleanVerdict({ steps: 30, findings: [] }, "x030", key)).toBe("caught");
    expect(cleanVerdict({ steps: 30, findings: [same] }, "x030", key)).toBe("also-on-clean");
    expect(cleanVerdict({ steps: 12, findings: [] }, "x030", key)).toBe("flaky");
  });

  it("gives the same key to a finding that names the run's own temp folder", () => {
    const at = (folder: string) => findingKey({ source: "oracle:error", message: `boom @ file:///tmp/${folder}/vault/main.js:10` });
    expect(at("chaos-monkey-BCg8YM")).toBe(at("chaos-monkey-Y9fnen"));
  });

  it("refuses a flag that has no value", () => {
    expect(flagValue(["score.ts"], "--only")).toBeUndefined();
    expect(flagValue(["score.ts", "--only", "a,b"], "--only")).toBe("a,b");
    expect(() => flagValue(["score.ts", "--only"], "--only")).toThrow("--only needs a value");
    expect(() => flagValue(["score.ts", "--only", "--seeds", "1"], "--only")).toThrow("--only needs a value");
  });

  it("refuses seeds that would run nothing", () => {
    expect(parseSeeds(undefined)).toEqual([1, 2, 3]);
    expect(parseSeeds("21,3")).toEqual([21, 3]);
    for (const bad of [",", "", "foo", "1,1", "-1", "1.5"]) expect(() => parseSeeds(bad)).toThrow("--seeds");
  });

  it("says whether the function that holds a plant ran", () => {
    const source = "function used() {\n  return ok();\n}\nfunction idle() {\n  return later();\n}\n";
    const ran = ["src/a.ts:0:0", "src/other.ts:3:0"];
    expect(plantRan(source, plant("p", { old: "ok()" }), ran)).toBe(true);
    expect(plantRan(source, plant("p", { old: "later()" }), ran)).toBe(false);
    expect(plantRan("const x = ok();", plant("p"), ran)).toBeUndefined();
    expect(plantRan(source, plant("p", { path: "src/a.svelte" }), ran)).toBeUndefined();
  });

  it("keeps the committed set planted on real code", () => {
    const set = JSON.parse(readFileSync("scripts/chaos/score-set.json", "utf8")) as ScoreSet;
    const { plants, errors } = resolvePlants(set, loadCorpus(), (file) => readFileSync(file, "utf8"));
    expect(errors).toEqual([]);
    expect(plants.length).toBe(set.bugs.length + 1);
    expect(set.bugs.length).toBeGreaterThanOrEqual(20);
  });
});

describe("the score set", () => {
  const set = JSON.parse(readFileSync("scripts/chaos/score-set.json", "utf8")) as ScoreSet;
  const subagentRow = { source: "oracle:redraw", message: 'after the chat is drawn again a step line is gone or different: "Subagentexplorer: List the notes.donefake-model · default"' };

  it("never counts a known open bug that shows only sometimes, and still counts the others of its check", () => {
    const known = new Set((set.open ?? []).map((entry) => entry.key));
    expect(firstNewFinding([subagentRow], known)).toBeUndefined();
    const other = { source: "oracle:redraw", message: 'after the chat is drawn again a step line is gone or different: "ReadWelcome.md"' };
    expect(firstNewFinding([subagentRow, other], known)).toBe(other);
  });

  it("never counts the question row that still says it waits, which also shows only sometimes", () => {
    const row = { source: "oracle:redraw", message: 'after the chat is drawn again a step line is gone or different: "AskWhich folder should I use?question: Which folder should I use?"' };
    expect(firstNewFinding([row], new Set((set.open ?? []).map((entry) => entry.key)))).toBeUndefined();
  });

  it("holds unseen bugs apart from the ones the harness is tuned on, and both resolve", () => {
    const corpus = loadCorpus();
    const read = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);
    const scored = set.bugs.map((bug) => bug.id);
    expect(set.holdout?.length).toBe(20);
    expect(set.holdout?.filter((id) => scored.includes(id))).toEqual([]);
    expect(set.fresh?.length).toBe(20);
    expect(set.fresh?.filter((id) => scored.includes(id) || set.holdout?.includes(id))).toEqual([]);
    for (const name of ["main", "holdout", "fresh"] as const) expect(resolvePlants(pickSet(set, name), corpus, read).errors).toEqual([]);
  });

  it("runs a phone seed and a full-tabs seed when none is named", () => {
    const states = parseSeeds(undefined).map(startState);
    expect(states.some((state) => state.phone)).toBe(true);
    expect(states.some((state) => state.fullTabs)).toBe(true);
  });
});
