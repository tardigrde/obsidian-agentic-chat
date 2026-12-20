import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { InstallPluginModal } from "../../src/ui/install-plugin-modal";
import type { PluginService } from "../../src/plugins/service";

const ENC = new TextEncoder();
const tree = new Map<string, Uint8Array>(
  Object.entries({
    "marketplace.json": JSON.stringify({
      name: "demo-market",
      plugins: [{ name: "docs", source: "./docs" }],
    }),
    "docs/.claude-plugin/plugin.json": JSON.stringify({ name: "docs", version: "1.0.0", description: "D" }),
    "docs/skills/docs/SKILL.md": "---\nname: docs\ndescription: D\n---\n# D\n",
  }).map(([path, text]) => [path, ENC.encode(text)]),
);

describe("A11-M23: a URL marketplace catalog shows the pick list", () => {
  it("renders marketplace picks instead of failing with 'not a plugin package'", async () => {
    const modal = new InstallPluginModal({} as App, {} as PluginService, vi.fn());
    const content = document.createElement("div");
    const status = document.createElement("div");
    Object.assign(modal as unknown as Record<string, unknown>, { contentEl: content, status });
    const service = {
      resolveImportTree: async () => ({ tree, label: "https://example.com/repo" }),
      installFromTree: async () => {
        throw new Error("should not install the catalog itself");
      },
    };
    Object.assign(modal as unknown as Record<string, unknown>, { pluginService: service });

    await (modal as unknown as { installFromUrl: (url: string) => Promise<void> }).installFromUrl("https://example.com/repo");

    expect(content.textContent).toContain("Marketplace \"demo-market\"");
    expect(status.textContent).not.toMatch(/not a plugin package/);
  });
});
