import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { createSkillTool } from "../../../src/tools/skill-tool";
import { SELF_KNOWLEDGE_SKILL, DEEP_RESEARCH_SKILL } from "../../../src/skills/builtin-skills";
import { FakeApp } from "../../helpers/fake-vault";
import { createPrivateMatcher } from "../../../src/vault/private-rules";

const noApp = { vault: {} } as unknown as App;

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find((c) => c.type === "text")?.text ?? "";
}

describe("skill tool: action read", () => {
  const skills = [SELF_KNOWLEDGE_SKILL, DEEP_RESEARCH_SKILL];
  const tool = createSkillTool(noApp, skills);

  it("declares action as an optional schema enum, so a wrong action fails validation before execution", () => {
    const schema = tool.parameters as unknown as { required?: string[]; properties: Record<string, { enum?: string[] }> };
    expect(schema.properties.action?.enum).toEqual(["read", "read_file"]);
    expect(schema.required).toEqual(["name"]);
  });

  it("returns the full skill content for a matching name", async () => {
    const text = textOf(await tool.execute("call-1", { action: "read", name: "self-knowledge" }));
    expect(text).toContain("Self-knowledge");
    expect(text).toContain("Tools inventory");
    expect(text).toContain("Doomloop guard");
  });

  it("returns the full skill content for deep-research", async () => {
    const text = textOf(await tool.execute("call-2", { action: "read", name: "deep-research" }));
    expect(text).toContain("Deep research");
    expect(text).toContain("subagent");
  });

  it("throws for an unknown skill name", async () => {
    await expect(tool.execute("call-3", { action: "read", name: "nonexistent" })).rejects.toThrow("No skill named");
  });

  it("throws for an unknown action", async () => {
    await expect(tool.execute("call-3", { action: "load" as never, name: "self-knowledge" })).rejects.toThrow(
      "action must be read or read_file",
    );
  });

  it("includes frontmatter and a copy hint so its output is not used for lossy copies", async () => {
    const vaultSkill = {
      name: "gemini-image",
      description: "Generate images with Gemini.",
      content: "# Gemini\nBody here.",
      filePath: ".agentic-plugins/gemini-image/skills/gemini-image/SKILL.md",
    };
    const vaultTool = createSkillTool(noApp, [vaultSkill]);
    const text = textOf(await vaultTool.execute("call-4", { action: "read", name: "gemini-image" }));
    expect(text).toContain("name: gemini-image");
    expect(text).toContain('description: "Generate images with Gemini."');
    expect(text).toContain(".agentic-plugins/gemini-image/skills/gemini-image/SKILL.md");
    expect(text).toMatch(/use read .*byte-exact copy/i);
  });
});

describe("skill tool: action read_file", () => {
  const skillPath = ".agentic-plugins/notes/skills/notes";
  const skill = {
    name: "notes",
    description: "Note helpers.",
    content: "# Notes",
    filePath: `${skillPath}/SKILL.md`,
  };

  async function appWithFiles(): Promise<App> {
    const app = new FakeApp();
    await app.vault.createFolder(`${skillPath}/references`);
    await app.vault.create(`${skillPath}/references/api.md`, "line one\nline two\nline three");
    await app.vault.createFolder(`${skillPath}/assets`);
    await app.vault.createBinary(`${skillPath}/assets/logo.png`, new Uint8Array([1, 2, 3]).buffer);
    return app as unknown as App;
  }

  it("reads a file inside the skill folder with a line window", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    const result = await tool.execute("call-1", {
      action: "read_file",
      name: "notes",
      path: "references/api.md",
      offset: 2,
      limit: 1,
    });
    expect(textOf(result)).toContain("line two");
    expect(textOf(result)).not.toContain("line three");
    expect(result.details).toMatchObject({ path: `${skillPath}/references/api.md`, skill: "notes", startLine: 2 });
  });

  it("requires a path", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    await expect(tool.execute("call-2", { action: "read_file", name: "notes" })).rejects.toThrow(
      'path is required for action "read_file"',
    );
  });

  it("refuses a path that escapes the skill folder", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    await expect(
      tool.execute("call-3", { action: "read_file", name: "notes", path: "../../../secret.md" }),
    ).rejects.toThrow();
  });

  it("returns a path hint, not bytes, for a binary asset", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    const result = await tool.execute("call-4", { action: "read_file", name: "notes", path: "assets/logo.png" });
    expect(textOf(result)).toContain("Binary file at");
    expect(result.details).toMatchObject({ binary: true, skill: "notes" });
  });

  it("A07-M31: a missing binary asset fails as not found, not a 0-byte success", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    await expect(tool.execute("call-5", { action: "read_file", name: "notes", path: "assets/missing.png" })).rejects.toThrow(/not found/i);
  });
});

describe("skill tool: private rules (U5 deep check)", () => {
  const skillPath = "Private/skills/notes";
  const skill = { name: "notes", description: "Note helpers.", content: "# Notes", filePath: `${skillPath}/SKILL.md` };
  const isPrivate = createPrivateMatcher("Private/");

  async function appWithFiles(): Promise<App> {
    const app = new FakeApp();
    await app.vault.createFolder(`${skillPath}/references`);
    await app.vault.create(`${skillPath}/references/api.md`, "secret line");
    return app as unknown as App;
  }

  it("refuses read_file on a private file inside the skill folder", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill], isPrivate);
    await expect(
      tool.execute("call-1", { action: "read_file", name: "notes", path: "references/api.md" }),
    ).rejects.toThrow(/is private/);
  });

  it("refuses read on a skill whose SKILL.md is private", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill], isPrivate);
    await expect(tool.execute("call-2", { action: "read", name: "notes" })).rejects.toThrow(/is private/);
  });
});

describe("skill tool: a folder whose name starts with '(' (review of #429)", () => {
  it("still applies the private rules to a skill under '(Private)/'", async () => {
    const skill = { name: "notes", description: "Notes.", content: "# Notes", filePath: "(Private)/skills/notes/SKILL.md" };
    const tool = createSkillTool(noApp, [skill], createPrivateMatcher("(Private)/"));
    await expect(tool.execute("call-1", { action: "read", name: "notes" })).rejects.toThrow(/is private/);
  });
});

describe("skill tool: one read, with an optional path", () => {
  const skillPath = ".agentic-plugins/notes/skills/notes";
  const skill = { name: "notes", description: "Note helpers.", content: "# Notes body", filePath: `${skillPath}/SKILL.md` };

  async function appWithFiles(): Promise<App> {
    const app = new FakeApp();
    await app.vault.createFolder(`${skillPath}/references`);
    await app.vault.create(`${skillPath}/references/api.md`, "line one\nline two\nline three");
    return app as unknown as App;
  }

  it("a name alone reads the skill's instructions, with no action", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    expect(textOf(await tool.execute("c1", { name: "notes" }))).toContain("Notes body");
  });

  it("a name and a path read a file inside the skill folder, with no action", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    const result = await tool.execute("c2", { name: "notes", path: "references/api.md", offset: 2, limit: 1 });
    expect(textOf(result)).toContain("line two");
    expect(textOf(result)).not.toContain("line three");
  });

  it("the old read_file action with a path still reads the file", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    const result = await tool.execute("c3", { action: "read_file", name: "notes", path: "references/api.md" });
    expect(textOf(result)).toContain("line one");
  });

  it("the old read action with a path now reads the file instead of ignoring the path", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill]);
    const result = await tool.execute("c4", { action: "read", name: "notes", path: "references/api.md" });
    expect(textOf(result)).toContain("line two");
  });

  it("a private file inside the skill folder stays unreadable through the merged call", async () => {
    const tool = createSkillTool(await appWithFiles(), [skill], createPrivateMatcher(`${skillPath}/references`));
    await expect(tool.execute("c5", { name: "notes", path: "references/api.md" })).rejects.toThrow(/is private/);
  });
});

describe("skill tool: a huge body (A07-M15)", () => {
  it("is cut like a vault read and says so", async () => {
    const huge = { name: "huge", description: "d", content: `${"a".repeat(60_000)}TAIL`, filePath: "Skills/huge/SKILL.md" };
    const text = textOf(await createSkillTool(noApp, [huge]).execute("call", { action: "read", name: "huge" }));
    expect(text).not.toContain("TAIL");
    expect(text).toContain("[Output truncated at 50000 characters.]");
  });
});
