import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { PluginService } from "../../../src/plugins/service";
import { materializeLegacySkills } from "../../../src/plugins/materialize";
import { PluginVault } from "../../../src/plugins/plugin-vault";
import { FakeApp } from "../../helpers/fake-vault";

function freshSettings(): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
    approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
  };
}

describe("P4 plugin records", () => {
  it("A07-M8: retries an interrupted legacy-skills migration and writes plugin.json", async () => {
    const fake = new FakeApp();
    const app = fake as unknown as App;
    await fake.vault.create("skills/my-skill/SKILL.md", "---\nname: My Skill\ndescription: Legacy skill\n---\n# Body\n");
    await fake.vault.create(
      ".agentic-plugins/legacy-skills/skills/my-skill/SKILL.md",
      '---\nname: "my-skill"\ndescription: "Legacy skill"\n---\n\n# Body\n',
    );
    const vault = new PluginVault(app, () => DEFAULT_SETTINGS.plugins.folder);
    const created = await materializeLegacySkills(vault, ["skills"]);
    expect(created).toBe(true);
    expect(fake.vault.contentOf(".agentic-plugins/legacy-skills/plugin.json")).toBeTruthy();
  });

  it("A12-M8: a package change during a scan is not overwritten by that scan", async () => {
    const fake = new FakeApp();
    await fake.vault.createFolder(".agentic-plugins");
    const current = freshSettings();
    const service = new PluginService(fake as unknown as App, () => current, () => undefined);
    await service.scaffoldSkill({ name: "alpha", description: "d", body: "# a" });
    await service.reload();
    expect(service.peekLoaded()?.map((p) => p.name)).toContain("alpha");

    const adapter = fake.vault.adapter as unknown as {
      list(path: string): Promise<{ folders: string[]; files: string[] }>;
    };
    const original = adapter.list.bind(adapter);
    let calls = 0;
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    adapter.list = async (path: string) => {
      const result = await original(path);
      if (path === ".agentic-plugins") {
        calls += 1;
        if (calls === 3) {
          entered();
          await gate;
        }
      }
      return result;
    };

    const reloading = service.reload();
    await enteredPromise;
    await service.scaffoldSkill({ name: "beta", description: "d", body: "# b" });
    release();
    await reloading;

    const cached = service.peekLoaded();
    expect(cached === null || cached.map((p) => p.name).includes("beta")).toBe(true);
  });
});
