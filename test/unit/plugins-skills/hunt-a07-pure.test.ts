import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { attempt } from "../support/attempt";
import { buildSkillInvocation, resolveSkillResourcePath } from "../../../src/skills/skills";
import { createSkillTool } from "../../../src/tools/skill-tool";
import { parseCommandArgs } from "../../../src/skills/command-args";
import { slugifyPluginName, validatePluginName } from "../../../src/plugins/manifest";
import { stepRowParts, summarizeSteps } from "../../../src/ui/activity-summary";
import { buildDoctorReport, type DoctorInput } from "../../../src/agent/doctor-report";
import { showAgentList } from "../../../src/ui/slash/agents";
import type { SlashContext } from "../../../src/ui/slash/context";
import type { Skill } from "../../../src/skills/skill-prompt";

describe("M12: a vault folder starting with ( is not built-in", () => {
  it.fails("A07-M12: resolves resources for a skill under a ( folder", () => {
    const skill: Skill = {
      name: "foo",
      description: "d",
      content: "c",
      filePath: "(Agent Plugins)/my-skills/foo/SKILL.md",
    };
    const resolved = attempt(() => resolveSkillResourcePath(skill, "references/api.md"));
    expect(resolved.error).toBeUndefined();
    expect(resolved.value).toBe("(Agent Plugins)/my-skills/foo/references/api.md");
  });

  it.fails("A07-M12: keeps the source file hint for a skill under a ( folder", async () => {
    const skill: Skill = {
      name: "foo",
      description: "d",
      content: "c",
      filePath: "(Agent Plugins)/my-skills/foo/SKILL.md",
    };
    const tool = createSkillTool({ vault: {} } as unknown as App, [skill]);
    const result = await tool.execute("call-1", { action: "read", name: "foo" });
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toContain("Source file: (Agent Plugins)/my-skills/foo/SKILL.md");
  });
});

describe("M18: an empty quoted argument keeps its position", () => {
  it.fails("A07-M18: parses \"\" as an empty first argument", () => {
    expect(parseCommandArgs('"" five')).toEqual(["", "five"]);
  });

  it.fails("A07-M18: buildSkillInvocation keeps $2 aligned after an empty $1", () => {
    const skill: Skill = { name: "Demo", description: "d", content: "Title: $1 / Body: $2", filePath: "Skills/demo/SKILL.md" };
    expect(buildSkillInvocation(skill, '"" five')).toContain("Title:  / Body: five");
  });
});

describe("M24: slug cut at a separator is not a generic plugin name", () => {
  it.fails("A07-M24: keeps the typed name prefix when slicing at 64", () => {
    const slug = slugifyPluginName(`${"a".repeat(63)} ${"b".repeat(10)}`);
    expect(slug).not.toBe("plugin");
    expect(validatePluginName(slug)).toBe(true);
    expect(slug.startsWith("a".repeat(63))).toBe(true);
  });
});

describe("M30: status/stop subagent calls are not dispatches", () => {
  it.fails("A07-M30: names the action and id on the row", () => {
    const parts = stepRowParts("subagent", JSON.stringify({ action: "stop", id: "sa-3" }));
    expect(parts.arg).toContain("sa-3");
    expect(parts.arg).toMatch(/stop/i);
  });

  it.fails("A07-M30: does not count a status call as running a subagent", () => {
    const summary = summarizeSteps([
      { name: "subagent", rawArgs: JSON.stringify({ agent: "explorer", task: "map" }), status: "done" },
      { name: "subagent", rawArgs: JSON.stringify({ action: "status" }), status: "done" },
    ]);
    expect(summary).toBe("Ran 1 subagent");
  });
});

describe("M33: /doctor reports a plugin with skipped skills as a problem", () => {
  it.fails("A07-M33: is not ok, and names the skipped skill with a fix", () => {
    const message = 'skills/foo/SKILL.md is missing a "description" frontmatter field. Skill skipped.';
    const input = {
      diagnostics: {
        session: { id: "s1", path: "sessions/s1.jsonl", name: "Plan", messageCount: 1 },
        provider: "ollama",
        model: "m",
        modelOverride: null,
        thinkingLevel: "off",
        mode: "safe",
        approval: { perToolOverrides: 0 },
        tools: ["read"],
        resources: { skillCount: 0, subagentCount: 0, hasInstructionsOverlay: false, lastReloadAt: null, mcpServers: [] },
        observability: { enabled: false, exportHealth: { failedExports: 0 } },
        state: { isStreaming: false, canUndo: false, lastError: null, contextPercent: 1, compactionCount: 0, totalTokens: 10 },
        recentEvents: [],
      },
      plugins: [
        {
          name: "partial-pkg",
          enabled: true,
          builtin: false,
          auditStatus: "partial",
          skills: [],
          skillReports: [{ severity: "error", message }],
          reports: [{ severity: "error", message }],
        },
      ],
      pluginsFolder: ".agentic-plugins",
      catalog: { fetchedAt: Date.now(), outdated: false, models: 0, lastError: null, failedAttempts: 0 },
      sessionCostUsd: 0,
      subagentCostUsd: 0,
      hasApiKey: true,
      builtinSkillNames: [],
      now: Date.now(),
    } as unknown as DoctorInput;
    const report = buildDoctorReport(input);
    expect(report.status).not.toBe("ok");
    expect(report.problems.some((p) => /foo|skipped/i.test(p.text) && p.fix.length > 0)).toBe(true);
  });
});

describe("M36: empty /agent picker does not point at retired settings", () => {
  it.fails("A07-M36: shows no retired control when no subagents are loaded", () => {
    const rows: string[][] = [];
    const ctx = {
      service: { getSubagents: () => [] },
      clearEmptyState: () => undefined,
      renderInfoMessage: (_title: string, info: Array<[string, string]>) => rows.push(...info.map((r) => [...r])),
    } as unknown as SlashContext;
    showAgentList(ctx);
    const text = rows.flat().join(" ");
    expect(text).not.toMatch(/subagents folder|Enable built-in subagents/i);
    // The picker still says something (a fix that only deletes the guidance leaves the user without a way forward).
    expect(text.trim().length).toBeGreaterThan(0);
  });
});
