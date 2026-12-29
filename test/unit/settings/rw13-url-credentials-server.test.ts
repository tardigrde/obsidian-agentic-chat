import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { AgenticChatSettingTab } from "../../../src/settings";
import { MemorySecretStore, settingsForStorage } from "../../../src/secrets/secret-store";
import { applyOpenAICompatiblePreset, OPENAI_COMPATIBLE_PRESETS } from "../../../src/settings-tab-models";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { showNotice } from "../../../src/ui/notifications";
import { urlWithUserinfo } from "../../../src/utils/url";

vi.mock("../../../src/ui/notifications", async (original) => ({ ...(await original<object>()), showNotice: vi.fn() }));

type Settings = typeof DEFAULT_SETTINGS;
const PW = "rw13-pw";

/** A settings tab whose save runs the real move to secret storage. */
function harness() {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const store = new MemorySecretStore();
  const save = () => settingsForStorage(settings, store);
  const plugin = {
    settings,
    settingsStore: {
      save: async () => void save(),
      update: async (mutator: (current: Settings) => boolean | void) => {
        if (mutator(settings) === false) return false;
        save();
        return true;
      },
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
  return { tab: new AgenticChatSettingTab({} as App, plugin as never), settings, store };
}

describe("RW-13: stored URL credentials stay with their server", () => {
  const cases: Array<[key: string, url: (s: Settings) => string, creds: (s: Settings) => string]> = [
    ["ollamaBaseUrl", (s) => s.ollamaBaseUrl, (s) => s.ollamaBaseUrlCredentials],
    ["openaiCompatibleBaseUrl", (s) => s.openaiCompatibleBaseUrl, (s) => s.openaiCompatibleBaseUrlCredentials],
    ["web.searxngUrl", (s) => s.web.searxngUrl, (s) => s.web.searxngUrlCredentials],
    ["observability.endpoint", (s) => s.observability.endpoint, (s) => s.observability.endpointCredentials],
    ["network.proxyUrl", (s) => s.network.proxyUrl, (s) => s.network.proxyCredentials ?? ""],
  ];

  for (const [key, url, creds] of cases) {
    it(`${key}: a new server forgets the stored user:pass; a new path keeps it`, async () => {
      const { tab, settings } = harness();
      await tab.setControlValue(key, `http://u:${PW}@old.example:8080/v1`);
      expect(creds(settings)).toBe(`u:${PW}`);
      expect(url(settings)).not.toContain(PW);

      // Same server, other path: the credentials still apply.
      await tab.setControlValue(key, "http://old.example:8080/v2");
      expect(creds(settings)).toBe(`u:${PW}`);

      // Another server: the old credentials must not go there.
      await tab.setControlValue(key, "http://new.example:8080/v2");
      expect(creds(settings)).toBe("");
      expect(urlWithUserinfo(url(settings), creds(settings))).not.toContain(PW);
    });
  }

  it("a preset on another server forgets the stored gateway credentials and API key", async () => {
    const { tab, settings } = harness();
    await tab.setControlValue("openaiCompatibleBaseUrl", `https://u:${PW}@private-gateway.example/v1`);
    settings.openaiCompatibleApiKey = "sk-private-key";
    expect(settings.openaiCompatibleBaseUrlCredentials).toBe(`u:${PW}`);

    applyOpenAICompatiblePreset(settings, OPENAI_COMPATIBLE_PRESETS[0].id);

    expect(settings.openaiCompatibleBaseUrlCredentials).toBe("");
    expect(settings.openaiCompatibleApiKey).toBe("");
  });

  it("changing openaiCompatibleBaseUrl to another origin clears its API key, while same origin or initial entry keeps it", async () => {
    const { tab, settings } = harness();
    settings.openaiCompatibleBaseUrl = "";
    settings.openaiCompatibleApiKey = "sk-first-key";
    // Initial URL from empty keeps the key just entered.
    await tab.setControlValue("openaiCompatibleBaseUrl", "https://old.example/v1");
    expect(settings.openaiCompatibleApiKey).toBe("sk-first-key");

    // Same origin, different path keeps the key.
    await tab.setControlValue("openaiCompatibleBaseUrl", "https://old.example/v2");
    expect(settings.openaiCompatibleApiKey).toBe("sk-first-key");

    expect(showNotice).not.toHaveBeenCalled();

    // Switching to another origin clears the old key, and says so.
    await tab.setControlValue("openaiCompatibleBaseUrl", "https://other.example/v1");
    expect(settings.openaiCompatibleApiKey).toBe("");
    expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("The API key was removed"), expect.any(Number));

    // With no key there is nothing to tell.
    await tab.setControlValue("openaiCompatibleBaseUrl", "https://third.example/v1");
    expect(showNotice).toHaveBeenCalledTimes(1);
  });
});
