import { describe, expect, it } from "vitest";
import { noticeInstallResult } from "../../src/ui/install-plugin-modal";
import { shownNotices } from "./support/obsidian-dom";

describe("plugin install notice", () => {
  it("shows skipped-skill warnings in the install notice", () => {
    noticeInstallResult({
      rootPath: ".agentic-plugins/bad",
      name: "bad",
      updated: false,
      skills: 0,
      mcpServers: 0,
      files: 1,
      warnings: ["skills/my.skill/SKILL.md: Skill name may contain only Unicode letters, numbers, and hyphens. Skill skipped."],
    });
    expect(shownNotices).toHaveLength(1);
    expect(shownNotices[0]).toContain('Installed plugin "bad"');
    expect(shownNotices[0]).toContain("skills/my.skill/SKILL.md");
    expect(shownNotices[0]).toContain("Skill skipped");
  });

  it("A11-M36: shows unsupported-entry warnings in the notice, not only a pointer", () => {
    noticeInstallResult({
      rootPath: ".agentic-plugins/demo",
      name: "demo",
      updated: false,
      skills: 1,
      mcpServers: 0,
      files: 3,
      warnings: ['MCP server "local": stdio servers cannot run inside Obsidian; skipped.'],
    });
    expect(shownNotices).toHaveLength(1);
    expect(shownNotices[0]).toContain("stdio");
  });

  it("shows all warnings when one is important and catches skipping/not-imported markers", () => {
    noticeInstallResult({
      rootPath: ".agentic-plugins/mixed",
      name: "mixed",
      updated: false,
      skills: 0,
      mcpServers: 0,
      files: 2,
      warnings: ["Skipping skills/foo: no SKILL.md at its root.", "mcp.json is not valid JSON; the file was not imported."],
    });
    expect(shownNotices).toHaveLength(1);
    expect(shownNotices[0]).toContain("Skipping skills/foo");
    expect(shownNotices[0]).toContain("not imported");
  });

  it("shows benign warnings on the success notice and points to the plugin reports", () => {
    noticeInstallResult({
      rootPath: ".agentic-plugins/two",
      name: "two",
      updated: false,
      skills: 1,
      mcpServers: 1,
      files: 4,
      warnings: ["Found 2 packages in this source; installed two."],
    });
    expect(shownNotices).toHaveLength(1);
    expect(shownNotices[0]).toContain('Installed plugin "two"');
    expect(shownNotices[0]).toContain("see Settings > Advanced > Agent plugins for reports");
    expect(shownNotices[0]).not.toContain("Found 2 packages");
  });
});
