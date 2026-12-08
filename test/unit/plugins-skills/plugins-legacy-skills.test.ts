import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { collectLegacyVaultSkills } from "../../../src/plugins/import/migrate-legacy-skills";
import { FakeApp } from "../../helpers/fake-vault";

describe("legacy vault skills folder import", () => {
  it("imports only the configured folder, not a sibling whose name starts the same", async () => {
    const app = new FakeApp();
    await app.vault.create("skills/write/SKILL.md", "---\nname: write\n---\nWrite well.");
    await app.vault.create("skills/plain.md", "Plain skill.");
    await app.vault.create("skills-archive/old/SKILL.md", "---\nname: old\n---\nOld skill.");
    await app.vault.create("skills-archive/loose.md", "Loose.");

    const docs = await collectLegacyVaultSkills(app as unknown as App, ["skills"]);
    expect(docs.map((doc) => doc.source).sort()).toEqual(["skills/plain.md", "skills/write/SKILL.md"]);
  });
});
