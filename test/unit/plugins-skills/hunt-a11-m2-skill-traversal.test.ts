import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { convertToAgentPlugin } from "../../../src/plugins/import/convert";
import { installPackage, type PackageWriter } from "../../../src/plugins/import/install";
import { sniffSource } from "../../../src/plugins/import/sniff";
import { PluginService } from "../../../src/plugins/service";
import { AGENT_PLUGINS_MCP_SCHEMA_ID, AGENT_PLUGINS_SCHEMA_ID } from "../../../src/plugins/manifest";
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

  it("A11-M2: installs the MCP server when every declared skill is invalid", async () => {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    const settings = structuredClone(DEFAULT_SETTINGS);
    const service = new PluginService(app as unknown as App, () => settings, () => undefined);
    const tree = new Map<string, Uint8Array>([
      ["plugin.json", ENC.encode(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "bad-skills" }))],
      [
        "mcp.json",
        ENC.encode(
          JSON.stringify({
            $schema: AGENT_PLUGINS_MCP_SCHEMA_ID,
            mcpServers: { files: { type: "streamable-http", url: "https://mcp.example.com/mcp" } },
          }),
        ),
      ],
      ["skills/Bad Name/SKILL.md", ENC.encode("---\nname: Bad Name\ndescription: x\n---\nBody\n")],
    ]);
    const result = await service.installFromTree(tree, "test");
    expect(result.skills).toBe(0);
    expect(result.mcpServers).toBe(1);
    expect(result.warnings).toEqual([
      expect.stringContaining("skills/Bad Name/SKILL.md: Skill name must be lowercase. Skill skipped."),
    ]);
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/bad-skills/plugin.json")).not.toBeNull();
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/bad-skills/mcp.json")).not.toBeNull();
    expect(app.vault.getAbstractFileByPath(".agentic-plugins/bad-skills/skills/Bad Name/SKILL.md")).toBeNull();
  });
});
