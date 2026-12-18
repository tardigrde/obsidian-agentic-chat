import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import { renderItemsInto } from "../../src/settings-definition-kit";
import { pluginRowDefinition } from "../../src/settings-tab-plugins";
import type { SettingsTabHost } from "../../src/settings-tab-host";
import type { LoadedPlugin } from "../../src/plugins/loader";
import { shownNotices } from "./support/obsidian-dom";

function renderPluginRow() {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const plugin = {
    rootPath: ".agentic-plugins/demo",
    name: "demo",
    version: "1.0.0",
    enabled: true,
    manifestProblem: null,
    skills: [],
    skillReports: [],
    mcpValidation: null,
    mcpServers: [],
    reports: [],
    auditStatus: "ok",
  } satisfies LoadedPlugin;
  const removePackage = vi.fn(async () => true);
  const host = {
    app: {},
    plugin: { pluginService: { invalidate: vi.fn(), removePackage } },
    save: vi.fn(async () => undefined),
    invalidatePluginLoad: vi.fn(),
    redraw: vi.fn(),
  } as unknown as SettingsTabHost;
  const container = document.createElement("div");
  document.body.append(container);
  renderItemsInto(container, [pluginRowDefinition(settings, plugin, host)]);
  return { container, removePackage };
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

describe("plugin row Remove confirmation", () => {
  it("asks before removing a package and Cancel keeps it", async () => {
    const { container, removePackage } = renderPluginRow();
    buttonByText(container, "Remove")?.click();
    const modal = document.querySelector<HTMLElement>(".modal-container");
    expect(modal?.querySelector(".modal-title")?.textContent).toBe("Remove demo?");
    expect(modal?.querySelector(".modal-content")?.textContent).toContain(
      "This deletes its folder from the vault.",
    );
    expect(Array.from(modal?.querySelectorAll("button") ?? []).map((button) => button.textContent)).toEqual([
      "Cancel",
      "Remove",
    ]);
    expect(removePackage).not.toHaveBeenCalled();

    buttonByText(modal as ParentNode, "Cancel")?.click();
    await Promise.resolve();
    expect(removePackage).not.toHaveBeenCalled();
    expect(document.querySelector(".modal-container")).toBeNull();

    buttonByText(container, "Remove")?.click();
    const secondModal = document.querySelector<HTMLElement>(".modal-container");
    buttonByText(secondModal as ParentNode, "Remove")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removePackage).toHaveBeenCalledTimes(1);
    expect(removePackage).toHaveBeenCalledWith("demo", ".agentic-plugins/demo");
    expect(shownNotices).toContain('Removed agent plugin "demo".');
  });
});
