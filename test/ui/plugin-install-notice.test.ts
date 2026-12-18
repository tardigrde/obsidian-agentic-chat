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
});
