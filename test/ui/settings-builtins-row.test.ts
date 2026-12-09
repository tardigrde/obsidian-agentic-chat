import { describe, expect, it, vi } from "vitest";
import { withBuiltinPackage } from "../../src/plugins/builtin-package";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import { renderItemsInto } from "../../src/settings-definition-kit";
import { pluginRowDefinition } from "../../src/settings-tab-plugins";
import type { SettingsTabHost } from "../../src/settings-tab-host";

// #580 N3: the builtins row must count only the skills offered under the current web setting.
function rowText(webEnabled: boolean): string {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.web.enabled = webEnabled;
  const plugin = withBuiltinPackage([], settings.plugins.enabled).find((entry) => entry.name === "builtins");
  if (!plugin) throw new Error("builtins row missing");
  const host = {
    app: {},
    plugin: { pluginService: { invalidate: vi.fn() } },
    save: async () => {},
    invalidatePluginLoad: () => {},
  } as unknown as SettingsTabHost;
  const container = document.createElement("div");
  document.body.append(container);
  renderItemsInto(container, [pluginRowDefinition(settings, plugin, host)]);
  return container.textContent ?? "";
}

describe("builtins plugin row (#580 N3)", () => {
  it("counts only the offered skills while web access is off", () => {
    expect(rowText(false)).toContain("2 skills");
  });

  it("counts every built-in skill while web access is on", () => {
    expect(rowText(true)).toContain("3 skills");
  });
});
