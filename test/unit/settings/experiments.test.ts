import { describe, expect, it } from "vitest";
import { AUTO_MODE_CONFIRMED, experimentalToolNames, healExperiments, isExperimentStoredOn, setExperimentEnabled, type ExperimentDefinition } from "../../../src/experiments";
import { buildDoctorReport, type DoctorInput } from "../../../src/agent/doctor-report";
import { DEFAULT_SETTINGS, mergeSettings } from "../../../src/settings-schema";

const FIXTURE: ExperimentDefinition = { id: "codemode", label: "Scripts", description: "Run scripts.", issue: 597, tools: ["run_script"] };

describe("experiments: the stored value", () => {
  it("defaults to no experiment on", () => {
    expect(DEFAULT_SETTINGS.experiments).toEqual({});
    expect(isExperimentStoredOn(DEFAULT_SETTINGS, "codemode")).toBe(false);
  });

  it("keeps boolean entries, also unknown ids, and drops every other value on load", () => {
    const merged = mergeSettings({ experiments: { codemode: true, fromANewerBuild: false, typo: "yes", count: 1, nested: { a: true } } } as never);
    expect(merged.experiments).toEqual({ codemode: true, fromANewerBuild: false });
  });

  it("an experiments value that is not an object loads as no experiment on", () => {
    for (const stored of [null, "codemode", ["codemode"], 7]) {
      expect(mergeSettings({ experiments: stored } as never).experiments, JSON.stringify(stored)).toEqual({});
    }
  });

  it("never turns a prototype key into an entry", () => {
    const raw = JSON.parse('{"__proto__": true, "constructor": true, "codemode": true}') as unknown;
    const healed = healExperiments(raw);
    expect(Object.keys(healed)).toEqual(["codemode"]);
    expect(Object.getPrototypeOf(healed)).toBe(Object.prototype);
  });

  it("is on only for an own `true`", () => {
    expect(isExperimentStoredOn({ experiments: { codemode: true } }, "codemode")).toBe(true);
    expect(isExperimentStoredOn({ experiments: { codemode: false } }, "codemode")).toBe(false);
    expect(isExperimentStoredOn({ experiments: Object.create({ codemode: true }) as Record<string, boolean> }, "codemode")).toBe(false);
  });

  it("names the tools the experiments add", () => {
    expect([...experimentalToolNames([FIXTURE])]).toEqual(["run_script"]);
    expect(experimentalToolNames([]).size).toBe(0);
  });

  it("strips stale auto-mode-confirmed on load when auto-mode is not enabled", () => {
    expect(healExperiments({ "auto-mode": false, [AUTO_MODE_CONFIRMED]: true })).toEqual({ "auto-mode": false });
    expect(healExperiments({ [AUTO_MODE_CONFIRMED]: true })).toEqual({});
    expect(healExperiments({ "auto-mode": true, [AUTO_MODE_CONFIRMED]: true })).toEqual({ "auto-mode": true, [AUTO_MODE_CONFIRMED]: true });
  });

  it("resets the Auto consent confirmation when turning the Auto experiment off", () => {
    const settings = { experiments: { "auto-mode": true, [AUTO_MODE_CONFIRMED]: true, codemode: true } };
    setExperimentEnabled(settings, "codemode", false);
    expect(settings.experiments[AUTO_MODE_CONFIRMED]).toBe(true);
    setExperimentEnabled(settings, "auto-mode", false);
    expect(settings.experiments["auto-mode"]).toBe(false);
    expect(settings.experiments[AUTO_MODE_CONFIRMED]).toBeUndefined();
  });
});

describe("experiments in /doctor", () => {
  const input = (experimentsOn?: string[]): DoctorInput =>
    ({
      diagnostics: {
        provider: "openrouter",
        model: "m",
        mode: "safe",
        thinkingLevel: "default",
        approval: { perToolOverrides: 0 },
        state: { contextPercent: 0, totalTokens: 0, compactionCount: 0, lastError: null, canUndo: false },
        session: { messageCount: 0 },
        resources: { mcpServers: [], skillCount: 0 },
        tools: [],
        recentEvents: [],
        observability: { enabled: false },
      },
      plugins: [],
      pluginsFolder: ".agentic-plugins",
      catalog: { fetchedAt: 0, lastError: null, outdated: false },
      sessionCostUsd: 0,
      subagentCostUsd: 0,
      hasApiKey: true,
      builtinSkillNames: [],
      ...(experimentsOn ? { experimentsOn } : {}),
    }) as unknown as DoctorInput;

  it("lists the experiments that are on", () => {
    expect(buildDoctorReport(input(["Scripts (run_script)"])).essentials).toContainEqual(["Experimental", "Scripts (run_script)"]);
  });

  it("has no Experimental line when none is on", () => {
    const names = buildDoctorReport(input([])).essentials.map(([name]) => name);
    expect(names).not.toContain("Experimental");
  });
});
