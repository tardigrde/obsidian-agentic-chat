import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../src/settings-schema";
import { PluginService } from "../../src/plugins/service";
import { InstallPluginModal } from "../../src/ui/install-plugin-modal";
import { FakeApp } from "../helpers/fake-vault";

function settings(): AgenticChatSettings {
  return {
    ...DEFAULT_SETTINGS,
    plugins: { ...DEFAULT_SETTINGS.plugins, enabled: {}, sources: {}, mcpState: {} },
    approval: { ...DEFAULT_SETTINGS.approval, perTool: {} },
  };
}
function pickerFile(relative: string, text: string): File {
  const file = new File([text], relative.split("/").pop() ?? relative);
  Object.defineProperty(file, "webkitRelativePath", { value: relative });
  return file;
}

describe("M22: vault-folder picker installs a Claude folder picked from disk", () => {
  it.fails("A11-M22: installs the skill inside a picked Claude plugin folder", async () => {
    const app = new FakeApp();
    await app.vault.createFolder(".agentic-plugins");
    const current = settings();
    const service = new PluginService(app as unknown as App, () => current, () => undefined);
    const installed = vi.fn();
    const modal = new InstallPluginModal(app as unknown as App, service, installed);
    // onOpen needs the full Obsidian Setting surface; the picker only needs a status element.
    (modal as unknown as { status: HTMLElement }).status = document.createElement("div");

    const captured: HTMLInputElement[] = [];
    const originalClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      captured.push(this);
    };
    try {
      (modal as unknown as { pickFolder: () => void }).pickFolder();
    } finally {
      HTMLInputElement.prototype.click = originalClick;
    }
    expect(captured.length).toBe(1);
    const input = captured[0] as HTMLInputElement & { files: FileList | File[] };
    // Shape a browser directory picker produces: paths include the picked top folder.
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [
        pickerFile(
          "my-claude/.claude-plugin/plugin.json",
          JSON.stringify({ name: "docs-helper", version: "1.0.0", description: "D" }),
        ),
        pickerFile("my-claude/skills/docs-helper/SKILL.md", "---\nname: docs-helper\ndescription: D\n---\n# Docs\n"),
      ],
    });
    await (input.onchange as unknown as () => Promise<void>).call(input);

    expect(installed).toHaveBeenCalledTimes(1);
    expect(installed.mock.calls[0]?.[0]).toMatchObject({ name: "docs-helper", skills: 1 });
  });
});
