import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { buildPromptContext } from "../../../src/ui/context-builder";
import { FakeApp } from "../../helpers/fake-vault";

function app(): FakeApp & App {
  return new FakeApp() as FakeApp & App;
}

describe("buildPromptContext filename collisions (M15, M30)", () => {
  it.fails("A01-M15: sends a real file whose name starts with folder: as a file, not a folder (M15)", async () => {
    const fake = app();
    await fake.vault.create("folder:plain.md", "plain file body");

    const context = await buildPromptContext({
      app: fake,
      activeNotePath: null,
      attachments: ["folder:plain.md"],
      isPathIgnored: () => false,
    });

    expect(context).toContain("plain file body");
  });

  it.fails("A01-M30: sends a real file whose name contains # in full, not as a heading ref (M30)", async () => {
    const fake = app();
    await fake.vault.createFolder("Notes");
    await fake.vault.create("Notes/C# Guide.md", "csharp guide body");

    const context = await buildPromptContext({
      app: fake,
      activeNotePath: null,
      attachments: ["Notes/C# Guide.md"],
      isPathIgnored: () => false,
    });

    expect(context).toContain("csharp guide body");
  });
});
