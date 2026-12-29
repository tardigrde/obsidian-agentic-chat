import { describe, expect, it, vi } from "vitest";
import AgenticChatPlugin from "../../../src/main";
import { MemorySecretStore, ObsidianSecretStore } from "../../../src/secrets/secret-store";
import { profileSecretId } from "../../../src/secrets/secret-ids";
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

  it("drops stored gateway credentials when an external reload changes a profile or flat URL origin", async () => {
    const { plugin, target } = pluginWith({});
    const store = target.secretStore as MemorySecretStore;
    const oldSettings = structuredClone(DEFAULT_SETTINGS);
    oldSettings.openaiCompatibleBaseUrl = "https://gw-a.example/v1";
    oldSettings.openaiCompatibleApiKey = "sk-a";
    oldSettings.profiles["p-work"] = {
      name: "Work",
      provider: "openai-compatible",
      baseUrl: "https://work-a.example/v1",
      baseUrlCredentials: "u:p",
      apiFormat: "chat-completions",
      apiKey: "sk-work-a",
      model: "m1",
      contextWindow: 0,
      thinkingLevel: "default",
    };
    store.setSecret(oldSettings.openaiCompatibleApiKeySecretId || "openai-compatible-api-key", "sk-a");
    store.setSecret(profileSecretId("p-work", "api-key"), "sk-work-a");
    store.setSecret(profileSecretId("p-work", "base-url-credentials"), "u:p");
    plugin.settings = oldSettings;
    plugin.settingsStore.replace(oldSettings);

    const external = structuredClone(oldSettings);
    external.openaiCompatibleBaseUrl = "https://gw-b.example/v1";
    external.openaiCompatibleApiKey = "";
    (external.profiles["p-work"] as { baseUrl: string; apiKey: string; baseUrlCredentials: string }).baseUrl = "https://work-b.example/v1";
    (external.profiles["p-work"] as { apiKey: string }).apiKey = "";
    (external.profiles["p-work"] as { baseUrlCredentials: string }).baseUrlCredentials = "";
    target.loadData = async () => external;

    await plugin.onExternalSettingsChange();
    expect(plugin.settings.openaiCompatibleApiKey).toBe("");
    expect((plugin.settings.profiles["p-work"] as { apiKey: string }).apiKey).toBe("");
    expect((plugin.settings.profiles["p-work"] as { baseUrlCredentials: string }).baseUrlCredentials).toBe("");
    for (const kind of ["api-key", "base-url-credentials"] as const) expect(store.getSecret(profileSecretId("p-work", kind))).toBe("");
  });

  it.each([
    ["OpenRouter to a gateway", { provider: "openrouter", baseUrl: "" }, { provider: "openai-compatible", baseUrl: "https://other.example/v1" }, ""],
    ["a gateway to OpenRouter", { provider: "openai-compatible", baseUrl: "https://gw-a.example/v1" }, { provider: "openrouter", baseUrl: "" }, ""],
    ["another path on the same server", { provider: "openai-compatible", baseUrl: "https://gw-a.example/v1" }, { provider: "openai-compatible", baseUrl: "https://gw-a.example/v2" }, "sk-work"],
  ] as const)("a profile that moves from %s on an external reload keeps its key only for the same server", async (_name, before, after, key) => {
    const { plugin, target } = pluginWith({});
    const store = target.secretStore as MemorySecretStore;
    store.setSecret(profileSecretId("p-work", "api-key"), "sk-work");
    const profile = { name: "Work", baseUrlCredentials: "", apiFormat: "chat-completions", apiKey: "sk-work", model: "m1", contextWindow: 0, thinkingLevel: "default" } as const;
    const settingsWith = (server: typeof before | typeof after) => {
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.profiles["p-work"] = { ...profile, ...server };
      return settings;
    };
    plugin.settings = settingsWith(before);
    plugin.settingsStore.replace(plugin.settings);
    const stored = settingsWith(after);
    // data.json never holds a key.
    delete (stored.profiles["p-work"] as { apiKey?: string }).apiKey;
    target.loadData = async () => stored;
    await plugin.onExternalSettingsChange();
    expect((plugin.settings.profiles["p-work"] as { apiKey: string }).apiKey).toBe(key);
    expect(store.getSecret(profileSecretId("p-work", "api-key"))).toBe(key);
  });

  it("keeps plugin.settings and SettingsStore aligned if secret hydration throws on external reload, and updates tab on SettingsVersionError", async () => {
    const { plugin, target } = pluginWith({});
    const initial = structuredClone(DEFAULT_SETTINGS);
    initial.ollamaModel = "initial-model";
    plugin.settings = initial;
    plugin.settingsStore.replace(initial);

    const throwingStore = {
      getSecret: () => {
        throw new Error("keychain locked");
      },
      setSecret: () => undefined,
      deleteSecret: () => undefined,
    };
    target.secretStore = throwingStore;
    const external = structuredClone(DEFAULT_SETTINGS);
    external.ollamaModel = "external-model";
    target.loadData = async () => external;
    await plugin.onExternalSettingsChange();
    expect(plugin.settings).toBe(initial);
    expect(plugin.settingsStore.settings).toBe(initial);

    // SettingsVersionError refreshes the open settings tab too.
    const update = vi.fn();
    target.settingTab = { update };
    target.loadData = async () => ({ settingsVersion: 999 });
    await plugin.onExternalSettingsChange();
    expect(update).toHaveBeenCalledTimes(1);
  });

  describe("stored keys on an external reload", () => {
    const KEY_ID = DEFAULT_SETTINGS.openaiCompatibleApiKeySecretId;
    const gateway = (host: string) => ({ ...structuredClone(DEFAULT_SETTINGS), openaiCompatibleBaseUrl: `https://${host}/v1` });
    const reloadWith = async (plugin: AgenticChatPlugin, target: Record<string, unknown>, stored: unknown) => {
      target.loadData = async () => structuredClone(stored);
      await plugin.onExternalSettingsChange();
    };
    const pluginAt = (host: string) => {
      const { plugin, target } = pluginWith({});
      const store = target.secretStore as MemorySecretStore;
      store.setSecret(KEY_ID, "sk-a");
      plugin.settings = { ...gateway(host), openaiCompatibleApiKey: "sk-a" };
      plugin.settingsStore.replace(plugin.settings);
      return { plugin, target, store };
    };

    it("keeps the key when a file from a newer version comes and goes", async () => {
      const { plugin, target, store } = pluginAt("gw-a.example");
      await reloadWith(plugin, target, { settingsVersion: 999 });
      await reloadWith(plugin, target, gateway("gw-a.example"));
      expect(plugin.settings.openaiCompatibleApiKey).toBe("sk-a");
      expect(store.getSecret(KEY_ID)).toBe("sk-a");
    });

    it("still drops the key when the URL moved while a newer-version file was loaded", async () => {
      const { plugin, target } = pluginAt("gw-a.example");
      await reloadWith(plugin, target, { settingsVersion: 999 });
      await reloadWith(plugin, target, { settingsVersion: 999 });
      await reloadWith(plugin, target, gateway("gw-b.example"));
      expect(plugin.settings.openaiCompatibleApiKey).toBe("");
    });

    it("a legacy plaintext file brings its own key for its own server, and the stored key of the old server goes", async () => {
      const { plugin, target, store } = pluginAt("gw-a.example");
      const file = { ...gateway("gw-b.example"), openaiCompatibleApiKey: "sk-b" };
      // The same on each reload of that file, and as a start with it.
      for (let reload = 0; reload < 2; reload += 1) {
        await reloadWith(plugin, target, file);
        expect(plugin.settings.openaiCompatibleBaseUrl).toBe("https://gw-b.example/v1");
        expect(plugin.settings.openaiCompatibleApiKey).toBe("sk-b");
        expect(store.getSecret(KEY_ID)).toBe("sk-b");
      }
    });

    it("uses the file's own key also when secure storage refuses it, never the old one", async () => {
      const { plugin, target, store } = pluginAt("gw-a.example");
      store.setSecret = () => { throw new Error("keychain locked"); };
      await reloadWith(plugin, target, { ...gateway("gw-b.example"), openaiCompatibleApiKey: "sk-b" });
      expect(plugin.settings.openaiCompatibleApiKey).toBe("sk-b");
      expect(store.getSecret(KEY_ID)).toBe("");
    });

    it("loads a legacy plaintext file whose secret ID is malformed", async () => {
      const { plugin, target } = pluginAt("gw-a.example");
      await reloadWith(plugin, target, {
        ...gateway("gw-a.example"),
        ollamaModel: "external-model",
        openaiCompatibleApiKey: "sk-a",
        openaiCompatibleApiKeySecretId: "!!!",
      });
      expect(plugin.settings.ollamaModel).toBe("external-model");
      expect(plugin.settings.openaiCompatibleApiKey).toBe("sk-a");
    });
  });
});
