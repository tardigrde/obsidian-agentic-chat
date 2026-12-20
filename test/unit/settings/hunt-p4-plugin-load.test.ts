import { describe, expect, it, vi } from "vitest";
import AgenticChatPlugin from "../../../src/main";
import { MemorySecretStore, ObsidianSecretStore } from "../../../src/secrets/secret-store";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { FakeApp } from "../../helpers/fake-vault";

vi.mock("../../../src/llm/pricing-cache", () => ({ initPricingCache: () => undefined }));

function pluginWith(overrides: { loadData?: () => Promise<unknown>; saveData?: (data: unknown) => Promise<void> }) {
  const PluginCtor = AgenticChatPlugin as unknown as new () => AgenticChatPlugin;
  const plugin = new PluginCtor();
  const target = plugin as unknown as Record<string, unknown>;
  target.app = new FakeApp();
  target.secretStore = new MemorySecretStore();
  target.loadData = overrides.loadData ?? (async () => ({}));
  target.saveData = overrides.saveData ?? (async () => undefined);
  return { plugin, target };
}

describe("P4 settings load and external changes", () => {
  it("B9-1 / A12-M11: a failed load-time save does not stop the plugin loading", async () => {
    const { plugin } = pluginWith({
      saveData: async () => {
        throw new Error("data.json is read-only");
      },
    });
    await expect(plugin.loadSettings()).resolves.toBeUndefined();
    expect(plugin.settings).toBeDefined();
  });

  it("A12-M13: onExternalSettingsChange reloads the stored model instead of overwriting it", async () => {
    const PluginCtor = AgenticChatPlugin as unknown as new () => AgenticChatPlugin;
    const plugin = new PluginCtor();
    const target = plugin as unknown as Record<string, unknown>;
    const app = {
      vault: { configDir: ".obsidian" },
      secretStorage: { getSecret: () => "", setSecret: () => undefined },
    };
    target.app = app;
    target.secretStore = new ObsidianSecretStore(app as never);
    const oldSettings = structuredClone(DEFAULT_SETTINGS);
    oldSettings.ollamaModel = "old-model";
    plugin.settings = oldSettings;
    plugin.settingsStore.replace(oldSettings);
    const external = structuredClone(DEFAULT_SETTINGS);
    external.ollamaModel = "external-model";
    target.loadData = async () => external;
    target.saveData = async () => undefined;
    const hook = (plugin as unknown as { onExternalSettingsChange?: () => Promise<void> }).onExternalSettingsChange;
    expect(typeof hook).toBe("function");
    const update = vi.fn();
    target.settingTab = { update };
    await hook?.call(plugin);
    expect(plugin.settings.ollamaModel).toBe("external-model");
    // The open settings tab repaints, so an edit there goes to the new object (RW-14).
    expect(update).toHaveBeenCalled();
  });
});
