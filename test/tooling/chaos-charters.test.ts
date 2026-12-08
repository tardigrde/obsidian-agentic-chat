import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_CHARTERS } from "../../scripts/chaos/explorer-core";

const dir = path.resolve(".agents/skills/app/charters");
const names = readdirSync(dir)
  .filter((file) => file.endsWith(".md"))
  .map((file) => file.slice(0, -3))
  .sort();

describe("explore charters", () => {
  it("ships one charter per journey and risk", () => {
    for (const name of [
      "broad",
      "composer",
      "layout",
      "notes-approvals",
      "sessions",
      "settings",
      "commands-skills",
      "subagents-context",
      "mcp",
      "failure-paths",
      "mobile",
    ]) {
      expect(names, `charter ${name}`).toContain(name);
    }
  });

  it("keeps the built-in broad charter equal to its file", () => {
    expect(BUILTIN_CHARTERS.broad).toBe(readFileSync(path.join(dir, "broad.md"), "utf8").trim());
  });

  it("gives every charter a usable body and a one-line doc entry", () => {
    const skill = readFileSync(path.resolve(".agents/skills/app/SKILL.md"), "utf8");
    for (const name of names) {
      const body = readFileSync(path.join(dir, `${name}.md`), "utf8").trim();
      expect(body.length, name).toBeGreaterThan(200);
      expect(existsSync(path.join(dir, `${name}.md`))).toBe(true);
      expect(skill, `SKILL.md lists ${name}`).toContain(`\`${name}\``);
    }
  });
});
