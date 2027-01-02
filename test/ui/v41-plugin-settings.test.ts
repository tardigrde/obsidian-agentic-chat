import { describe, expect, it, vi } from "vitest";
import { shownNotices } from "./support/obsidian-dom";
import { McpSettingsSection } from "../../src/settings-mcp-section";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import { createMcpServerSettings } from "../../src/mcp/settings";
import { InstallPluginModal } from "../../src/ui/install-plugin-modal";
import { openInVault } from "../../src/settings-tab-plugins";
import { boundedNumberRow, whileDisabled } from "../../src/settings-definition-kit";
import { ARCHIVE_LIMITS } from "../../src/plugins/import/archive";
import type { PluginService } from "../../src/plugins/service";

type Modal = { status: HTMLElement; contentEl: HTMLElement; pickArchive: () => void; pickFolder: () => void };

function pick(method: "pickArchive" | "pickFolder", installFromTree = vi.fn()) {
  const modal = new InstallPluginModal({} as never, { installFromTree } as unknown as PluginService, vi.fn()) as unknown as Modal;
  modal.status = document.createElement("div");
  // An open dialog is in the document.
  document.body.replaceChildren(modal.contentEl);
  const clicked: { input: HTMLInputElement; attached: boolean; parent: HTMLElement | null }[] = [];
  const original = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    clicked.push({ input: this, attached: this.isConnected, parent: this.parentElement });
  };
  try {
    modal[method]();
  } finally {
    HTMLInputElement.prototype.click = original;
  }
  return { modal, ...clicked[0] };
}

function choose(input: HTMLInputElement, file: File): Promise<void> {
  Object.defineProperty(input, "files", { value: [file] });
  return (input.onchange as unknown as () => Promise<void>)();
}

function hugeFile(name: string) {
  const file = new File(["x"], name);
  const read = vi.fn(async () => new ArrayBuffer(0));
  Object.defineProperty(file, "size", { value: ARCHIVE_LIMITS.totalBytes + 1 });
  Object.defineProperty(file, "arrayBuffer", { value: read });
  return { file, read };
}

describe("plugin install picker", () => {
  it("attaches the file input while it is clicked (iPhone opens no picker otherwise)", () => {
    const { input, attached } = pick("pickArchive");
    expect(attached).toBe(true);
    input.dispatchEvent(new Event("cancel"));
    expect(input.isConnected).toBe(false);
  });

  it.each(["pickArchive", "pickFolder"] as const)("%s puts its input in the dialog, so in the dialog's window", (method) => {
    // Settings is a window of its own on desktop: the main window's body is not it.
    const { modal, parent } = pick(method);
    expect(parent).toBe(modal.contentEl);
  });

  it.each(["pickArchive", "pickFolder"] as const)("%s refuses a pick over the size cap before it reads it", async (method) => {
    const { modal, input } = pick(method);
    const { file, read } = hugeFile("big.zip");
    await choose(input, file);
    expect(read).not.toHaveBeenCalled();
    expect(modal.status.textContent).toMatch(/limit/);
  });
});

describe("open a package folder", () => {
  it("says so when Obsidian cannot open it", async () => {
    const host = {
      app: { vault: { getAbstractFileByPath: () => null, adapter: { exists: async () => true } } },
    };
    shownNotices.length = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await openInVault(host as never, ".agentic-plugins/docs");
    expect(shownNotices.join(" ")).toContain("could not open .agentic-plugins/docs");
    warn.mockRestore();
  });
});

describe("MCP tool approval row", () => {
  it("does not show an Allow that the gate ignores in a name collision", () => {
    const server = createMcpServerSettings({ id: "docs", name: "Docs", url: "https://mcp.example.com/mcp", authType: "none" });
    server.knownTools = [{ name: "a.b" }, { name: "a_b" }] as never;
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.approval.perTool = { mcp__docs__a_b: "allow" };
    const section = new McpSettingsSection({} as never) as unknown as {
      mcpToolApprovalDefinitions: (settings: unknown, server: unknown) => { render?: (setting: unknown) => void }[];
    };
    const shown: string[] = [];
    const dropdown = {
      addOption: () => dropdown,
      setValue: (value: string) => (shown.push(value), dropdown),
      onChange: () => dropdown,
    };
    const setting = {
      setName: () => setting,
      setDesc: () => setting,
      setClass: () => setting,
      setHeading: () => setting,
      addButton: () => setting,
      addDropdown: (build: (d: unknown) => void) => (build(dropdown), setting),
      settingEl: document.createElement("div"),
    };
    for (const item of section.mcpToolApprovalDefinitions(settings, server)) item.render?.(setting);
    expect(shown).not.toContain("allow");
  });
});

describe("MCP tool approval row names", () => {
  it("shows no hidden characters of a stored title or name", () => {
    const server = createMcpServerSettings({ id: "docs", name: "Docs", url: "https://mcp.example.com/mcp", authType: "none" });
    server.knownTools = [{ name: "hide\u{202E}me", title: "Read\u{200B}\u{202E} notes" }] as never;
    const section = new McpSettingsSection({} as never) as unknown as { mcpToolApprovalDefinitions: (settings: unknown, server: unknown) => { name?: string }[] };
    const names = section.mcpToolApprovalDefinitions(structuredClone(DEFAULT_SETTINGS), server).map((item) => item.name);
    expect(names).toContain("Read notes (hide me)");
  });
});

describe("settings controls", () => {
  it("keeps the button off until the click's work ends, so a second click does nothing", async () => {
    const states: boolean[] = [];
    const button = { setDisabled: (value: boolean) => void states.push(value) };
    await whileDisabled(button as never, async () => {
      expect(states).toEqual([true]);
    });
    expect(states).toEqual([true, false]);
  });

  it("does not save a half-typed limit; it saves when the typing ends", () => {
    vi.useFakeTimers();
    const saved: number[] = [];
    const input = Object.assign(document.createElement("input"), {});
    const text = {
      inputEl: input,
      setValue: (value: string) => void (input.value = value),
      getValue: () => input.value,
    };
    const setting: Record<string, unknown> = { descEl: { createDiv: () => ({ setText: () => undefined }) } };
    setting.setDesc = () => setting;
    setting.addText = (build: (t: unknown) => void) => {
      build(text);
      return setting;
    };
    const row = boundedNumberRow({ name: "Cap", desc: "d", min: 0, max: 100, emptyValue: 0, get: () => 9, set: async (v) => void saved.push(v) });
    (row as unknown as { render: (s: unknown) => void }).render(setting);
    for (const raw of ["", "1", "12"]) {
      input.value = raw;
      input.type = "text";
      input.value = raw;
      input.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(200);
    }
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(saved).toEqual([12]);
    vi.useRealTimers();
  });
});
