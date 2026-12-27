import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { coverageBySource, leastCovered, ranOffsets, wrapperShift } from "../../scripts/chaos/coverage";
import { coverageStalled, scoreboard, type RunMetrics } from "../../scripts/chaos/metrics";

const source = `
export function used() { return 1; }
export function idle() { return 2; }
export class Box { async open() { return used(); } static make() { return new Box(); } }
`;
const { code, map } = transformSync(source, { sourcefile: "../src/ui/box.ts", sourcemap: "external", loader: "ts", format: "esm" });
/** Where V8 says a function starts: at its name for a method, after Obsidian's wrapper text. */
const at = (text: string, wrapper = 0): number => code.indexOf(text) + wrapper;

describe("chaos code coverage", () => {
  it("reads only the plugin's functions that ran", () => {
    const fn = (startOffset: number, count: number) => ({ ranges: [{ startOffset, count }] });
    const coverage = { result: [{ url: "app://obsidian.md/app.js", functions: [fn(1, 1)] }, { url: "plugin:agentic-chat", functions: [fn(5, 1), fn(9, 0)] }] };
    expect(ranOffsets(coverage)).toEqual([5]);
  });

  it("counts functions per source file, through the wrapper Obsidian adds", () => {
    const ran = [at("function used", 60), at("open()", 60)];
    expect(wrapperShift([at("function used", 60), at("function idle", 60)], new Set([at("function used"), at("function idle")]))).toBe(60);
    const coverage = coverageBySource(ran, code, JSON.parse(map) as never);
    expect(coverage).toMatchObject({ run: 2, total: 4, files: [{ file: "src/ui/box.ts", run: 2, total: 4 }] });
    // Real Obsidian always adds its wrapper, so the positions must survive the shift.
    expect(coverage.ran).toHaveLength(2);
    // No wrapper here: two offsets alone would fit more than one shift.
    expect(coverageBySource([at("function used"), at("open()")], code, JSON.parse(map) as never).ran).toEqual(["src/ui/box.ts:1:7", "src/ui/box.ts:3:19"]);
  });

  it("names the files with the most code that never ran", () => {
    const files = [
      { file: "a", run: 1, total: 2 },
      { file: "b", run: 0, total: 9 },
    ];
    expect(leastCovered({ run: 1, total: 11, files }, 1)).toEqual([files[1]]);
  });
});

describe("chaos scoreboard", () => {
  it("says when a run stopped reaching new code", () => {
    const curve = (...runs: number[]) => runs.map((run, index) => ({ step: index * 20, run }));
    expect(coverageStalled(curve(900, 905))).toBe(false);
    expect(coverageStalled(curve(900, 1_100, 1_200))).toBe(false);
    expect(coverageStalled(curve(900, 902, 904))).toBe(true);
  });

  it("shows speed, reach, and findings per source", () => {
    const metrics: RunMetrics = {
      steps: 40, failedSteps: 2, seconds: 60, stepsPerMinute: 40, modelSeconds: 20, appSeconds: 40, modelCalls: 10, stepsPerModelCall: 4,
      controlsSeen: 50, controlsUsed: 25, commandsUsed: ["a"], slashUsed: [], code: { run: 10, total: 40, least: [{ file: "src/a.ts", run: 0, total: 9 }], curve: [] },
      findings: { "oracle:reload": 1 },
    };
    const text = scoreboard(metrics);
    for (const part of ["40 (2 failed)", "25 of 50 seen", "10 of 40 functions in src/ (25%)", "oracle:reload 1", "`src/a.ts`: 0 of 9"]) expect(text).toContain(part);
  });
});
