import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { buildPromptContext } from "../../../src/ui/context-builder";
import { FakeApp } from "../../helpers/fake-vault";

function app(): FakeApp & App {
  return new FakeApp() as FakeApp & App;
}

describe("buildPromptContext filename collisions (M15, M30)", () => {
  it("A01-M15: sends a real file whose name starts with folder: as a file, not a folder (M15)", async () => {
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

  it("A01-M30: sends a real file whose name contains # in full, not as a heading ref (M30)", async () => {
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

  it("A01-M15: a real file wins over the folder: prefix with its own spelling healed", async () => {
    const fake = app();
    await fake.vault.create("folder:Cafe\u{301}.md".normalize("NFC"), "composed body");
    const context = await buildPromptContext({
      app: fake,
      activeNotePath: null,
      attachments: ["folder:Cafe\u{301}.md"],
      isPathIgnored: () => false,
    });
    expect(context).toContain("composed body");
  });

  it("A01-M30: a #-name typed in another Unicode spelling still finds the real file", async () => {
    const fake = app();
    await fake.vault.createFolder("Notes");
    await fake.vault.create("Notes/C# Cafe\u{301}.md".normalize("NFC"), "csharp cafe body");
    const context = await buildPromptContext({
      app: fake,
      activeNotePath: null,
      attachments: ["Notes/C# Cafe\u{301}.md"],
      isPathIgnored: () => false,
    });
    expect(context).toContain("csharp cafe body");
  });

  it("A01-M30: a real file whose name contains ^ is that file, not a block ref", async () => {
    const fake = app();
    await fake.vault.createFolder("Notes");
    await fake.vault.create("Notes/A^B.md", "caret file body");
    const context = await buildPromptContext({
      app: fake,
      activeNotePath: null,
      attachments: ["Notes/A^B.md"],
      isPathIgnored: () => false,
    });
    expect(context).toContain("caret file body");
  });

  it("a heading ref still works when no file has that exact name", async () => {
    const fake = app();
    await fake.vault.create("Guide.md", "# Intro\nintro text\n# Other\nother text");
    const context = await buildPromptContext({
      app: fake,
      activeNotePath: null,
      attachments: ["Guide.md#Intro"],
      isPathIgnored: () => false,
    });
    expect(context).toContain("intro text");
    expect(context).not.toContain("other text");
  });
});
