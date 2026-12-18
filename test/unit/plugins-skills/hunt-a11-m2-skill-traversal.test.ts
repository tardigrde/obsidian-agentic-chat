import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { convertToAgentPlugin } from "../../../src/plugins/import/convert";
import { installPackage, type PackageWriter } from "../../../src/plugins/import/install";
import { sniffSource } from "../../../src/plugins/import/sniff";
import { PluginService } from "../../../src/plugins/service";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { FakeApp } from "../../helpers/fake-vault";

const ENC = new TextEncoder();

describe("M2 skill-name traversal", () => {
  it("A11-M2: keeps every install write inside the plugins folder", async () => {
    const tree = new Map<string, Uint8Array>([
      ["SKILL.md", ENC.encode("---\nname: ../../../evil\ndescription: x\n---\nBody\n")],
      ["bin.dat", new Uint8Array([0, 1, 2, 3])],
    ]);
    const sniffed = sniffSource(tree);
    expect(sniffed.kind).toBe("package");
    if (sniffed.kind !== "package") return;
    const converted = convertToAgentPlugin(tree, sniffed.candidates[0]);
    const writes: string[] = [];
    const writer: PackageWriter = {
      ensureFolder: async () => undefined,
      writeFile: async (path) => {
        writes.push(path);
      },
      removeFolder: async () => true,
      folderExists: async () => false,
      renameFolder: async () => undefined,
    };
    await installPackage(writer, { converted, pluginsFolder: ".agentic-plugins" });
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((p) => !p.split("/").includes(".."))).toBe(true);
    expect(writes.every((p) => p.startsWith(".agentic-plugins/.importing-"))).toBe(true);
  });

  it("A11-M2: keeps a valid NFD skill directory that the loader normalizes with NFKC", async () => {
    const dir = "cafe\u0301";
    const tree = new Map<string, Uint8Array>([
      [`skills/${dir}/SKILL.md`, ENC.encode(`---\nname: ${dir}\ndescription: x\n---\nBody\n`)],
    ]);
    const sniffed = sniffSource(tree);
    expect(sniffed.kind).toBe("package");
    if (sniffed.kind !== "package") return;
    const converted = convertToAgentPlugin(tree, sniffed.candidates[0]);
    const writes: string[] = [];
    const writer: PackageWriter = {
      ensureFolder: async () => undefined,
      writeFile: async (path) => {
        writes.push(path);
      },
      removeFolder: async () => true,
      folderExists: async () => false,
      renameFolder: async () => undefined,
    };
    const result = await installPackage(writer, { converted, pluginsFolder: ".agentic-plugins" });
    expect(result.skills).toBe(1);
    expect(result.warnings).toEqual([]);
    expect(writes.some((p) => p.endsWith(`/skills/${dir}/SKILL.md`))).toBe(true);
  });

  it("A11-M2: refuses a package whose skills are all invalid before writing", async () => {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    const settings = structuredClone(DEFAULT_SETTINGS);
    const service = new PluginService(app as unknown as App, () => settings, () => undefined);
    const tree = new Map<string, Uint8Array>([
      ["SKILL.md", ENC.encode("---\nname: ../../../evil\ndescription: x\n---\nBody\n")],
      ["bin.dat", new Uint8Array([0, 1, 2, 3])],
    ]);
    await expect(service.installFromTree(tree, "test")).rejects.toThrow(/No installable skills/);
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/evil")).toBeNull();
  });
});
