import { describe, expect, it } from "vitest";
import { issueKey, issueWith, knownKeys, nightSeeds, shrink, upToStep, type Confirmed } from "../../scripts/chaos/nightly-core";

/** A finding that needs these steps, in any run that still has them. */
const needs = (...wanted: number[]) => {
  const tried: number[][] = [];
  const reproduces = async (kept: number[]): Promise<boolean> => {
    tried.push(kept);
    return wanted.every((step) => kept.includes(step));
  };
  return { tried, reproduces };
};
const steps = Array.from({ length: 40 }, (_, index) => index + 1);

const found = (patch: Partial<Confirmed> = {}): Confirmed => ({
  key: "redraw|a step line is gone",
  message: "a step line is gone: \"@Welcome ```\"",
  seed: 7,
  step: "x040",
  commit: "abc1234",
  decisions: ['{"step":3,"decision":{"action":"send","text":"@Welcome"}}'],
  ...patch,
});

describe("shrinking a finding", () => {
  it("keeps only the steps the finding needs, in their order", async () => {
    const { reproduces } = needs(3, 29, 40);
    expect(await shrink(steps, reproduces, 200)).toEqual([3, 29, 40]);
  });

  it("stops at the attempt limit with the smallest run it has proved", async () => {
    const { tried, reproduces } = needs(3, 29, 40);
    const kept = await shrink(steps, reproduces, 5);
    expect(tried).toHaveLength(5);
    expect(kept).toEqual(expect.arrayContaining([3, 29, 40]));
    expect(kept.length).toBeLessThan(steps.length);
  });

  it("never asks for an empty run, and keeps the whole run when nothing can go", async () => {
    const { tried, reproduces } = needs(1, 2);
    expect(await shrink([1, 2], reproduces, 50)).toEqual([1, 2]);
    expect(tried.every((kept) => kept.length > 0)).toBe(true);
  });

  it("drops the steps that ran after the finding", () => {
    const lines = ['{"step":1}', '{"step":2}', '{"step":3}'];
    expect(upToStep(lines, "x002")).toEqual(lines.slice(0, 2));
  });

  it("keeps the whole run for a finding the end of the run raised", () => {
    const lines = ['{"step":1}', '{"step":2}'];
    expect(upToStep(lines, "end")).toEqual(lines);
  });

  it("ends on a run without steps", async () => {
    expect(await shrink([], async () => false, 5)).toEqual([]);
  });
});

describe("one problem, one key", () => {
  const key = (message: string, source = "oracle:redraw") => issueKey({ source, message });

  it("is the same whatever long text the row holds, and whatever the numbers are", () => {
    expect(key('a step line is gone: "DeleteFuzz/Two 1ms path"')).toBe(key('a step line is gone: "DeleteFuzz/Two 40ms"'));
    expect(key('a step line is gone: "Subagentexplorer: List the notes. 3s"')).toBe(key('a step line is gone: "Subagentexplorer: other"'));
  });

  it("differs for another check, another sentence, or another kind of row", () => {
    const step = key('a step line is gone: "DeleteFuzz/Two"');
    expect(key('a step line is gone: "AskWhich folder"')).not.toBe(step);
    expect(key('a user message is gone: "DeleteFuzz/Two"')).not.toBe(step);
    expect(key('a step line is gone: "DeleteFuzz/Two"', "oracle:reload")).not.toBe(step);
  });
});

describe("the rolling issue", () => {
  it("adds a finding once, and reads its key back", () => {
    const first = issueWith("", [found()]);
    expect(first.added).toBe(1);
    expect(knownKeys(first.body)).toEqual(new Set(["redraw|a step line is gone"]));
    const again = issueWith(first.body, [found()]);
    expect(again).toEqual({ body: first.body, added: 0 });
  });

  it("keeps the text of a run inside a code block, so it mentions nobody", () => {
    const { body } = issueWith("", [found()]);
    const outside = body.replace(/^(~{4,}).*\n[\s\S]*?\n\1$/gm, "");
    expect(outside).not.toContain("@Welcome");
    expect(body).toContain("npm run verify -- explore --replay");
    expect(body).toContain('{"mode":"fuzz","seed":7}');
  });

  it("stays under the size GitHub takes, and still remembers what it saw", () => {
    let body = "";
    for (let index = 0; index < 60; index += 1) {
      body = issueWith(body, [found({ key: `redraw|bug ${index}`, decisions: [`{"step":1,"text":"${"long ".repeat(600)}"}`] })]).body;
    }
    expect(body.length).toBeLessThanOrEqual(65_000);
    expect(knownKeys(body).size).toBe(60);
  });

  it("ignores a key spelled inside a finding's own text", () => {
    const { body } = issueWith("", [found({ message: "<!-- chaos:ZmFrZQ== -->" })]);
    expect(knownKeys(body).size).toBe(1);
  });
});

describe("the seeds of a night", () => {
  it("differs from day to day and between runs of one night", () => {
    const monday = nightSeeds(new Date("2026-03-02T01:00:00Z"), 4);
    const tuesday = nightSeeds(new Date("2026-03-03T01:00:00Z"), 4);
    expect(new Set([...monday, ...tuesday]).size).toBe(8);
    expect(monday.every((seed) => Number.isInteger(seed) && seed > 0)).toBe(true);
  });
});
