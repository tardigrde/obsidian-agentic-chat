import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { AgenticChatSettingTab } from "../../../src/settings";
import { DEFAULT_SETTINGS, mergeSettings } from "../../../src/settings-schema";

/**
 * #595 schema-driven settings: the load (heal) and the settings tab (write gate)
 * apply one rule per field. Each case is a place where they disagreed.
 */

type Settings = typeof DEFAULT_SETTINGS;

function tabFor(settings: Settings): AgenticChatSettingTab {
  const plugin = {
    settings,
    settingsStore: {
      save: async () => undefined,
      update: async (mutator: (current: Settings) => boolean | void) => mutator(settings) !== false,
    },
    saveSettings: async () => undefined,
    pluginService: {
      hasCache: () => false,
      hasRetainedImportBackup: () => false,
      reload: async () => [],
      getLoaded: () => [],
      invalidate: () => undefined,
      listExternallyDeletedPlugins: async () => [],
    },
  };
  return new AgenticChatSettingTab({ vault: { configDir: ".obsidian" } } as unknown as App, plugin as never);
}

describe("load never widens access", () => {
  it("keeps an allowlist with only unknown tokens instead of loading it as empty (= every host)", () => {
    expect(mergeSettings({ web: { allowedHosts: "intranet/docs" } } as never).web.allowedHosts).toBe("intranet/docs");
  });

  it("still cleans a valid allowlist on load", () => {
    expect(mergeSettings({ web: { allowedHosts: " Example.com,  example.com *.Wiki.org" } } as never).web.allowedHosts).toBe(
      "example.com,*.wiki.org",
    );
  });
});

describe("a stored number follows the settings-tab range", () => {
  it("clamps a spend cap above the field's maximum, so the cap stays on", () => {
    expect(mergeSettings({ notifications: { costCapUsd: 5_000_000 } } as never).notifications.costCapUsd).toBe(1_000_000);
  });

  it("clamps a negative cap to 0 (the field's minimum)", () => {
    expect(mergeSettings({ notifications: { totalCapUsd: -3 } } as never).notifications.totalCapUsd).toBe(0);
  });

  it("clamps a context window above the field's maximum", () => {
    expect(mergeSettings({ openaiCompatibleContextWindow: 200_000_000 }).openaiCompatibleContextWindow).toBe(100_000_000);
  });

  it("rounds a sample rate written through the settings tab, as the load does", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    await tabFor(settings).setControlValue("observability.sampleRate", 50.6);
    expect(settings.observability.sampleRate).toBe(51);
  });

  it("clamps a spend cap written through the settings tab", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    await tabFor(settings).setControlValue("notifications.costCapUsd", -5);
    expect(settings.notifications.costCapUsd).toBe(0);
  });
});

describe("a stored value the settings tab refuses", () => {
  it("heals a plugins folder with an empty part to the default", () => {
    expect(mergeSettings({ plugins: { folder: "agents//plugins" } } as never).plugins.folder).toBe(DEFAULT_SETTINGS.plugins.folder);
  });

  it("heals an unknown mutating-tools policy to ask, which the dropdown can show", () => {
    expect(mergeSettings({ approval: { mutating: "sometimes", perTool: {} } } as never).approval.mutating).toBe("ask");
  });
});

describe("data a newer 1.x wrote", () => {
  it("keeps an unknown key of a plugin MCP server record", () => {
    const merged = mergeSettings({
      plugins: { mcpState: { docs: { enabled: true, approval: "ask", futureField: { on: 1 } } } },
    } as never);
    expect((merged.plugins.mcpState.docs as unknown as Record<string, unknown>).futureField).toEqual({ on: 1 });
  });
});

describe("a load never sends more off-device", () => {
  it("loads a corrupt observability sample rate as 0 (export nothing), not the default of every turn", () => {
    expect(mergeSettings({ observability: { enabled: true, sampleRate: "" } } as never).observability.sampleRate).toBe(0);
    expect(mergeSettings({ observability: { enabled: true, sampleRate: null } } as never).observability.sampleRate).toBe(0);
    expect(mergeSettings({ observability: { enabled: true } } as never).observability.sampleRate).toBe(100);
  });
});
