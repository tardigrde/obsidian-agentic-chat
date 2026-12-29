import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { mergeSettings, DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import {
  addProfile,
  apiKeyForGateway,
  apiKeyForModel,
  apiKeyForProfile,
  defaultProfileId,
  deleteProfile,
  duplicateProfile,
  listProfiles,
  profileByName,
  profileModelConfig,
  profileNameProblem,
  renameProfile,
  setDefaultProfile,
} from "../../../src/profile-settings";
import type { ModelProfile } from "../../../src/profiles";
import { NO_API_KEY_PLACEHOLDER } from "../../../src/constants";
import { buildModel } from "../../../src/llm/models";
import { clearProfileSecrets, hydrateSettingsSecrets, settingsForStorage } from "../../../src/secrets/secret-store";
import { AgenticChatSettingTab } from "../../../src/settings";

class MemorySecrets {
  readonly values = new Map<string, string>();
  getSecret(id: string): string { return this.values.get(id) ?? ""; }
  setSecret(id: string, value: string): void { this.values.set(id, value); }
  deleteSecret(id: string): void { this.values.delete(id); }
}

function fresh(stored: Record<string, unknown> = {}): AgenticChatSettings {
  return mergeSettings(stored as Partial<AgenticChatSettings>);
}

const custom = (settings: AgenticChatSettings, id: string): ModelProfile => settings.profiles[id] as ModelProfile;

describe("profiles after an update (#673)", () => {
  it("an old data.json shows its three setups as profiles, with the used provider as the default", () => {
    const settings = fresh({ settingsVersion: 1, provider: "openai-compatible", openaiCompatibleBaseUrl: "https://gw.example/v1", openaiCompatibleModel: "m", ollamaModel: "llama-x" });
    expect(listProfiles(settings).map((profile) => [profile.id, profile.isDefault])).toEqual([
      ["openrouter", false],
      ["ollama", false],
      ["openai-compatible", true],
    ]);
    expect(profileModelConfig(settings, "openai-compatible")).toMatchObject({ provider: "openai-compatible", modelId: "m", openaiCompatibleBaseUrl: "https://gw.example/v1" });
    expect(profileModelConfig(settings, "ollama")).toMatchObject({ provider: "ollama", modelId: "llama-x" });
  });

  it("keeps the original setups in their old keys when profiles are added, so an older version still works", () => {
    const settings = fresh({ provider: "ollama", ollamaModel: "llama-x" });
    const id = addProfile(settings, "openai-compatible");
    custom(settings, id).model = "other";
    setDefaultProfile(settings, id);
    expect(settings.provider).toBe("ollama");
    expect(settings.ollamaModel).toBe("llama-x");
    expect(settings.openaiCompatibleModel).toBe(DEFAULT_SETTINGS.openaiCompatibleModel);
  });

  it("keeps a profile of an unknown kind on disk and does not offer it", () => {
    const future = { name: "Next", provider: "some-new-provider", extra: { a: 1 } };
    const settings = fresh({ profiles: { "p-next": future } });
    expect(listProfiles(settings).map((profile) => profile.id)).not.toContain("p-next");
    expect(settingsForStorage(settings, new MemorySecrets() as never).profiles).toMatchObject({ "p-next": future });
  });

  it("a default that is gone falls back to a profile that exists, and one profile always stays", () => {
    expect(defaultProfileId(fresh({ provider: "ollama", defaultProfile: "p-gone" }))).toBe("ollama");
    const none = fresh({ provider: "ollama", profiles: { openrouter: { deleted: true }, ollama: { deleted: true }, "openai-compatible": { deleted: true } } });
    expect(listProfiles(none).map((profile) => profile.id)).toEqual(["ollama"]);
  });
});

describe("profile keys (#673)", () => {
  it("are never written to data.json, come back after a reload, and are gone after a delete", () => {
    const secrets = new MemorySecrets();
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    custom(settings, id).apiKey = "sk-very-secret";
    custom(settings, id).baseUrl = "https://user:pass@gw.example/v1";
    const stored = settingsForStorage(settings, secrets as never);
    expect(JSON.stringify(stored)).not.toMatch(/sk-very-secret|user:pass/);

    const reloaded = fresh(JSON.parse(JSON.stringify(stored)) as Record<string, unknown>);
    hydrateSettingsSecrets(reloaded, secrets as never);
    expect(apiKeyForProfile(reloaded, id)).toBe("sk-very-secret");
    expect(custom(reloaded, id)).toMatchObject({ baseUrl: "https://gw.example/v1", baseUrlCredentials: "user:pass" });

    expect(deleteProfile(reloaded, id)).toBe(true);
    clearProfileSecrets(id, secrets as never);
    settingsForStorage(reloaded, secrets as never);
    expect([...secrets.values.values()].join()).not.toMatch(/sk-very-secret|user:pass/);
  });

  it("are not copied to a duplicate; everything else is", () => {
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { name: "Work", apiKey: "k", baseUrl: "https://gw.example/v1", baseUrlCredentials: "u:p", model: "m", contextWindow: 9000, apiFormat: "responses", thinkingLevel: "high" });
    const copy = duplicateProfile(settings, id) as string;
    expect(custom(settings, copy)).toEqual({ ...custom(settings, id), name: "Work copy", apiKey: "", baseUrlCredentials: "" });
    // A copy of a starting profile is its own profile too.
    settings.openrouterApiKey = "or-key";
    const second = duplicateProfile(settings, "openrouter") as string;
    expect(custom(settings, second)).toMatchObject({ name: "OpenRouter copy", provider: "openrouter", apiKey: "", model: settings.openrouterModel });
    custom(settings, second).model = "changed/model";
    expect(settings.openrouterModel).toBe(DEFAULT_SETTINGS.openrouterModel);
  });

  it("are refused for a model that points at another server than its profile", () => {
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { apiKey: "k", baseUrl: "https://gw.example/v1", model: "m" });
    const model = buildModel(profileModelConfig(settings, id)!);
    expect(apiKeyForModel(settings, model)).toBe("k");
    custom(settings, id).baseUrl = "https://other.example/v1";
    expect(apiKeyForModel(settings, model)).toBeUndefined();
    delete settings.profiles[id];
    expect(apiKeyForModel(settings, model)).toBeUndefined();
  });
});

describe("editing profiles (#673)", () => {
  it("names stay unique and readable; a starting profile can be renamed too", () => {
    const settings = fresh();
    const first = addProfile(settings, "ollama");
    const second = addProfile(settings, "ollama");
    expect([custom(settings, first).name, custom(settings, second).name]).toEqual(["New profile", "New profile 2"]);
    expect(profileNameProblem(settings, second, "  new PROFILE ")).toContain("Another profile");
    expect(profileNameProblem(settings, second, "  ")).toContain("Enter a name");
    expect(renameProfile(settings, second, "NEW profile")).toBe(false);
    expect(renameProfile(settings, "ollama", " Laptop ")).toBe(true);
    expect(profileByName(settings, "laptop")?.id).toBe("ollama");
    // A renamed profile frees its old name only from itself.
    expect(renameProfile(settings, "ollama", "laptop")).toBe(true);
  });

  it("exactly one profile is the default, and it cannot be deleted", () => {
    const settings = fresh({ provider: "openrouter" });
    const id = addProfile(settings, "ollama");
    expect(setDefaultProfile(settings, id)).toBe(true);
    expect(listProfiles(settings).filter((profile) => profile.isDefault).map((profile) => profile.id)).toEqual([id]);
    expect(deleteProfile(settings, id)).toBe(false);
    settings.openrouterApiKey = "or-key";
    expect(deleteProfile(settings, "openrouter")).toBe(true);
    expect(settings.openrouterApiKey).toBe("");
    expect(listProfiles(settings).map((profile) => profile.id)).not.toContain("openrouter");
    expect(setDefaultProfile(settings, "openrouter")).toBe(false);
  });
});

describe("the settings rows edit only the shown profile (#673)", () => {
  function tabFor(settings: AgenticChatSettings) {
    const plugin = {
      settings,
      settingsStore: {
        save: async () => undefined,
        update: async (mutator: (current: AgenticChatSettings) => boolean | void) => mutator(settings) !== false,
      },
      pluginService: { hasCache: () => true, reload: async () => [], getLoaded: () => [], listExternallyDeletedPlugins: async () => [] },
    };
    const tab = new AgenticChatSettingTab({} as App, plugin as never);
    (tab as unknown as { update: () => void }).update = () => undefined;
    const show = (id: string) => (tab as unknown as { host: { showProfile(id: string): void } }).host.showProfile(id);
    return { tab, show };
  }

  it("reads and writes a custom profile through the provider keys, and leaves the starting one alone", async () => {
    const settings = fresh({ provider: "openai-compatible", openaiCompatibleBaseUrl: "https://home.example/v1", openaiCompatibleModel: "home" });
    const id = addProfile(settings, "openai-compatible");
    custom(settings, id).baseUrlCredentials = "u:p";
    custom(settings, id).baseUrl = "https://work.example/v1";
    const { tab, show } = tabFor(settings);
    expect(tab.getControlValue("openaiCompatibleModel")).toBe("home");

    show(id);
    expect(tab.getControlValue("openaiCompatibleBaseUrl")).toBe("https://work.example/v1");
    await tab.setControlValue("openaiCompatibleModel", " work-model ");
    await tab.setControlValue("openaiCompatibleContextWindow", 64_000);
    // A new server forgets the old one's credentials, and a pasted endpoint sets the format, as for the first setup.
    await tab.setControlValue("openaiCompatibleBaseUrl", "https://new.example/v1/responses");
    expect(custom(settings, id)).toMatchObject({ model: "work-model", contextWindow: 64_000, baseUrl: "https://new.example/v1/responses", baseUrlCredentials: "", apiFormat: "responses" });
    expect(settings).toMatchObject({ openaiCompatibleModel: "home", openaiCompatibleBaseUrl: "https://home.example/v1", openaiCompatibleApiFormat: "chat-completions", openaiCompatibleContextWindow: 0 });

    // A global key stays global whatever profile is shown.
    await tab.setControlValue("network.noProxy", "localhost");
    expect(settings.network.noProxy).toBe("localhost");
  });

  it("shows the default profile again when the shown one is deleted", () => {
    const settings = fresh({ provider: "ollama", ollamaModel: "llama-x" });
    const id = addProfile(settings, "ollama");
    const { tab, show } = tabFor(settings);
    show(id);
    expect(tab.getControlValue("ollamaModel")).toBe("");
    delete settings.profiles[id];
    expect(tab.getControlValue("ollamaModel")).toBe("llama-x");
  });
});

describe("which key a request gets (#806 review)", () => {
  it("a new path on the same host does not get the profile's new key for a request to the old path", () => {
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { baseUrl: "https://gw.example/api/v1", apiKey: "old-key", model: "m" });
    const running = buildModel(profileModelConfig(settings, id)!);
    expect(apiKeyForModel(settings, running)).toBe("old-key");
    Object.assign(custom(settings, id), { baseUrl: "https://gw.example/v1", apiKey: "new-key" });
    expect(apiKeyForModel(settings, running)).toBeUndefined();
    expect(apiKeyForModel(settings, buildModel(profileModelConfig(settings, id)!))).toBe("new-key");
  });

  it("a trailing slash or a changed URL sign-in is still the same server", () => {
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { baseUrl: "https://gw.example/v1", apiKey: "k", model: "m" });
    const running = buildModel(profileModelConfig(settings, id)!);
    Object.assign(custom(settings, id), { baseUrl: "https://gw.example/v1/", baseUrlCredentials: "user:pass" });
    expect(apiKeyForModel(settings, running)).toBe("k");
  });

  it("a background question uses the real key when a keyless profile has the same local URL", () => {
    const url = "http://localhost:4000/v1";
    const settings = fresh({ openaiCompatibleBaseUrl: url });
    expect(apiKeyForGateway(settings, "openai-compatible", url)).toBe(NO_API_KEY_PLACEHOLDER);
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { baseUrl: url, apiKey: "real-key" });
    expect(apiKeyForGateway(settings, "openai-compatible", url)).toBe("real-key");
  });

  it("a background question for a profile uses that profile's key, not another one on the same URL", () => {
    const url = "https://gw.example/v1";
    const settings = fresh({ openaiCompatibleBaseUrl: url });
    settings.openaiCompatibleApiKey = "old-key";
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { baseUrl: url, apiKey: "work-key" });
    expect(apiKeyForGateway(settings, "openai-compatible", url, id)).toBe("work-key");
    expect(apiKeyForGateway(settings, "openai-compatible", url, "openai-compatible")).toBe("old-key");
    expect(apiKeyForGateway(settings, "openai-compatible", "https://other.example/v1", id)).toBeUndefined();
    custom(settings, id).apiKey = "";
    expect(apiKeyForGateway(settings, "openai-compatible", url, id)).toBeUndefined();
  });
});

describe("profile URLs (#806 review)", () => {
  it("another spelling of the same server keeps the key", () => {
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    Object.assign(custom(settings, id), { baseUrl: "https://gw.example/v1", apiKey: "k", model: "m" });
    for (const baseUrl of ["https://gw.example:443/v1", "https://GW.Example/v1", "https://gw.example./v1", "https://gw.example/v1/"]) {
      expect(apiKeyForModel(settings, { profileId: id, provider: "openai-compatible", baseUrl }), baseUrl).toBe("k");
    }
    for (const baseUrl of ["http://gw.example/v1", "https://gw.example:8443/v1", "https://gw.example/V1"]) {
      expect(apiKeyForModel(settings, { profileId: id, provider: "openai-compatible", baseUrl }), baseUrl).toBeUndefined();
    }
  });

  it("a copy does not take a user and password that sit in the URL", () => {
    const settings = fresh();
    const id = addProfile(settings, "openai-compatible");
    custom(settings, id).baseUrl = "https://user:pass@gw.example/v1";
    const copy = duplicateProfile(settings, id) as string;
    expect(custom(settings, copy).baseUrl).toBe("https://gw.example/v1");
  });

  it("preserves unknown newer-build thinkingLevel on custom profiles across load and save", () => {
    const stored = {
      profiles: {
        "p-future": {
          name: "Future",
          provider: "openai-compatible",
          baseUrl: "https://gw.example/v1",
          apiFormat: "chat-completions",
          model: "future-model",
          contextWindow: 0,
          thinkingLevel: "ultra-future",
        },
      },
    };
    const loaded = mergeSettings(stored as never);
    expect((loaded.profiles["p-future"] as { thinkingLevel: string }).thinkingLevel).toBe("default");
    const saved = settingsForStorage(loaded, new MemorySecrets());
    expect((saved.profiles["p-future"] as { thinkingLevel: string }).thinkingLevel).toBe("ultra-future");
  });

  it("deduplicates colliding custom profile names in healProfiles so profileByName resolves each", () => {
    const loaded = mergeSettings({
      profiles: {
        "p-one": { name: "Work", provider: "openai-compatible", baseUrl: "https://a.example/v1", model: "m1" },
        "p-two": { name: "work", provider: "openai-compatible", baseUrl: "https://b.example/v1", model: "m2" },
      },
    } as never);
    const first = profileByName(loaded, "Work");
    const second = profileByName(loaded, "work 2");
    expect(first?.id).toBe("p-one");
    expect(second?.id).toBe("p-two");
  });
});
