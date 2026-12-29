import { describe, expect, it, vi } from "vitest";
import {
  addProfile,
  apiKeyForGateway,
  apiKeyForProfile,
  defaultProfileId,
  deleteProfile,
  listProfiles,
  profileModelConfig,
  renameProfile,
  resolveProfile,
  setDefaultProfile,
  setProfileThinkingLevel,
  updateProfile,
} from "../../../src/profile-settings";
import type { ModelProfile } from "../../../src/profiles";
import { clearProfileSecrets, hydrateSettingsSecrets, settingsForStorage } from "../../../src/secrets/secret-store";
import { mergeSettings, type AgenticChatSettings } from "../../../src/settings-schema";
import { SettingsStore } from "../../../src/settings-store";

class MemorySecrets {
  readonly values = new Map<string, string>();
  getSecret(id: string): string { return this.values.get(id) ?? ""; }
  setSecret(id: string, value: string): void { this.values.set(id, value); }
  deleteSecret(id: string): void { this.values.delete(id); }
}

const customOf = (settings: AgenticChatSettings, id: string): ModelProfile => settings.profiles[id] as ModelProfile;

describe("profile compatibility contract fixtures", () => {
  it("preserves unknown future enum, approval, and profile values across profile edits and storage saves", () => {
    const raw = {
      settingsVersion: 1,
      provider: "openrouter",
      thinkingLevel: "ultra-future",
      futureTopLevel: { flag: true },
      approval: {
        perTool: { future_tool: "always" },
        perMcpTool: { srv: { future_mcp: "ask" } },
      },
      profiles: {
        "p-custom": {
          name: "Custom",
          provider: "openai-compatible",
          baseUrl: "https://gw.example/v1",
          model: "m1",
          thinkingLevel: "ultra-profile-future",
          futureProfileKey: 42,
        },
        "p-future-provider": {
          name: "Future",
          provider: "anthropic-direct",
          model: "future-1",
          extra: { nested: "kept" },
        },
      },
    };
    const settings = mergeSettings(raw as unknown as Partial<AgenticChatSettings>);
    // Healed in memory to safe values, unknown provider excluded from active list.
    expect(settings.thinkingLevel).toBe("default");
    expect(customOf(settings, "p-custom").thinkingLevel).toBe("default");
    expect(listProfiles(settings).map((p) => p.id)).not.toContain("p-future-provider");

    // Edit an unrelated profile and save.
    expect(renameProfile(settings, "ollama", "Home Ollama")).toBe(true);
    const stored = settingsForStorage(settings, new MemorySecrets() as never) as Record<string, unknown>;

    expect(stored.thinkingLevel).toBe("ultra-future");
    expect(stored.futureTopLevel).toEqual({ flag: true });
    expect((stored.approval as Record<string, unknown>).perTool).toMatchObject({ future_tool: "always" });
    expect((stored.approval as Record<string, unknown>).perMcpTool).toMatchObject({ srv: { future_mcp: "ask" } });
    const storedProfiles = stored.profiles as Record<string, Record<string, unknown>>;
    expect(storedProfiles["p-custom"]).toMatchObject({
      thinkingLevel: "ultra-profile-future",
      futureProfileKey: 42,
    });
    expect(storedProfiles["p-future-provider"]).toEqual(raw.profiles["p-future-provider"]);
  });

  it("inherits flat thinkingLevel for an untouched starting profile until overridden per profile", () => {
    const settings = mergeSettings({ provider: "openrouter", thinkingLevel: "medium" });
    // Untouched starting profile inherits flat effort.
    expect(profileModelConfig(settings, "openrouter")).toBeDefined();
    expect(resolveProfile(settings, "openrouter")?.thinkingLevel).toBe("medium");
    expect(resolveProfile(settings, "ollama")?.thinkingLevel).toBe("medium");
    expect(settings.thinkingLevel).toBe("medium");

    // Explicit per-profile override on a non-default starting profile leaves flat effort alone.
    expect(setProfileThinkingLevel(settings, "ollama", "low")).toBe(true);
    expect(resolveProfile(settings, "ollama")?.thinkingLevel).toBe("low");
    expect(settings.thinkingLevel).toBe("medium");

    // Explicit override on the active starting provider updates both the profile entry and flat effort.
    expect(setProfileThinkingLevel(settings, "openrouter", "high")).toBe(true);
    expect(resolveProfile(settings, "openrouter")?.thinkingLevel).toBe("high");
    expect(settings.thinkingLevel).toBe("high");
    expect((settings.profiles.openrouter as { thinkingLevel?: string }).thinkingLevel).toBe("high");
  });

  it("isolates secrets and URL userinfo per profile on the same host", () => {
    const secrets = new MemorySecrets();
    const settings = mergeSettings({
      provider: "openai-compatible",
      openaiCompatibleBaseUrl: "https://gw.example/v1",
      openaiCompatibleModel: "base-m",
    });
    settings.openaiCompatibleApiKey = "sk-starting";

    const id = addProfile(settings, "openai-compatible");
    Object.assign(customOf(settings, id), {
      name: "Second GW",
      baseUrl: "https://alice:pw@gw.example/v1",
      apiKey: "sk-custom",
      model: "custom-m",
    });

    const stored = settingsForStorage(settings, secrets as never);
    expect(JSON.stringify(stored)).not.toMatch(/sk-starting|sk-custom|alice:pw/);

    const reloaded = mergeSettings(JSON.parse(JSON.stringify(stored)) as Partial<AgenticChatSettings>);
    hydrateSettingsSecrets(reloaded, secrets as never);

    expect(apiKeyForProfile(reloaded, "openai-compatible")).toBe("sk-starting");
    expect(apiKeyForProfile(reloaded, id)).toBe("sk-custom");
    expect(apiKeyForGateway(reloaded, "openai-compatible", "https://gw.example/v1", "openai-compatible")).toBe("sk-starting");
    expect(apiKeyForGateway(reloaded, "openai-compatible", "https://gw.example/v1", id)).toBe("sk-custom");
    expect(customOf(reloaded, id)).toMatchObject({ baseUrl: "https://gw.example/v1", baseUrlCredentials: "alice:pw" });

    // Deleting custom profile clears only its secrets, leaving the starting profile intact.
    expect(deleteProfile(reloaded, id)).toBe(true);
    clearProfileSecrets(id, secrets as never);
    expect(apiKeyForProfile(reloaded, "openai-compatible")).toBe("sk-starting");
    expect(apiKeyForProfile(reloaded, id)).toBeUndefined();
  });

  it("keeps flat non-secret fields on starting-profile tombstone delete and keeps one fallback on all-deleted", () => {
    const settings = mergeSettings({
      provider: "openrouter",
      openrouterModel: "anthropic/claude-sonnet-4",
      ollamaModel: "qwen2.5-coder",
    });
    settings.openrouterApiKey = "sk-or-secret";
    expect(setDefaultProfile(settings, "ollama")).toBe(true);
    expect(deleteProfile(settings, "openrouter")).toBe(true);

    // Flat model stays for 1.x downgrade safety; secret is cleared; profile hidden.
    expect(settings.openrouterModel).toBe("anthropic/claude-sonnet-4");
    expect(settings.openrouterApiKey).toBe("");
    expect(listProfiles(settings).map((p) => p.id)).not.toContain("openrouter");
    expect(setDefaultProfile(settings, "openrouter")).toBe(false);

    // All starting profiles tombstoned (e.g. conflicting two-device sync) falls back to settings.provider.
    const allDeleted = mergeSettings({
      provider: "ollama",
      profiles: {
        openrouter: { deleted: true },
        ollama: { deleted: true },
        "openai-compatible": { deleted: true },
      },
    });
    expect(listProfiles(allDeleted).map((p) => p.id)).toEqual(["ollama"]);
    expect(defaultProfileId(allDeleted)).toBe("ollama");
  });

  it("honors SettingsStore.replace live-reload semantics and notifies subscribers", async () => {
    const saved: AgenticChatSettings[] = [];
    const initial = mergeSettings({ provider: "openrouter", openrouterModel: "m-initial" });
    const store = new SettingsStore(initial, async (s) => { saved.push(s); });
    const listener = vi.fn();
    store.onChange(listener);

    const reloaded = mergeSettings({ provider: "ollama", ollamaModel: "m-reloaded" });
    store.replace(reloaded, { notify: true });
    expect(store.settings).toBe(reloaded);
    expect(listener).toHaveBeenCalledWith(reloaded);

    await store.update((live) => renameProfile(live, "ollama", "Reloaded Ollama"));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toBe(reloaded);
    expect((saved[0].profiles.ollama as { name?: string }).name).toBe("Reloaded Ollama");
  });

  it("reads and updates both starting and custom profiles through the unified resolveProfile/updateProfile API", () => {
    const settings = mergeSettings({ provider: "openrouter", thinkingLevel: "medium" });
    expect(resolveProfile(settings, "openrouter")).toMatchObject({
      id: "openrouter",
      provider: "openrouter",
      isStarting: true,
      isDefault: true,
      thinkingLevel: "medium",
    });

    expect(updateProfile(settings, "openrouter", { model: "openai/gpt-5", apiKey: "sk-or-1" })).toBe(true);
    expect(settings.openrouterModel).toBe("openai/gpt-5");
    expect(settings.openrouterApiKey).toBe("sk-or-1");

    const id = addProfile(settings, "openai-compatible");
    expect(updateProfile(settings, id, { baseUrl: "https://gw.example/v1", apiFormat: "responses", model: "m-custom", contextWindow: 128_000, thinkingLevel: "high" })).toBe(true);
    expect(resolveProfile(settings, id)).toMatchObject({
      id,
      provider: "openai-compatible",
      isStarting: false,
      isDefault: false,
      baseUrl: "https://gw.example/v1",
      apiFormat: "responses",
      model: "m-custom",
      contextWindow: 128_000,
      thinkingLevel: "high",
    });
    // Flat starting openai-compatible keys remain untouched.
    expect(settings.openaiCompatibleModel).not.toBe("m-custom");
    expect(updateProfile(settings, "non-existent", { model: "x" })).toBe(false);
    expect(resolveProfile(settings, "non-existent")).toBeUndefined();
  });

  it("reserves the canonical starting Ollama label on reload, clears custom URL creds when empty, and does not resurrect overwritten effort", () => {
    // Naming a custom profile "Ollama" must not silently rename on reload since starting Ollama is "Ollama (local)".
    const settings = mergeSettings({
      provider: "ollama",
      profiles: {
        "p-custom": {
          name: "Ollama",
          provider: "ollama",
          baseUrl: "https://user:pass@ollama.example",
          apiFormat: "chat-completions",
          model: "llama3",
          contextWindow: 0,
          thinkingLevel: "ultra-future",
        },
      },
    } as never);
    expect(resolveProfile(settings, "p-custom")?.name).toBe("Ollama");

    // Explicit effort edits invalidate preserved future enum values (unknown -> high -> default must save "default").
    expect(setProfileThinkingLevel(settings, "p-custom", "high")).toBe(true);
    expect(setProfileThinkingLevel(settings, "p-custom", "default")).toBe(true);
    const secrets = new MemorySecrets();
    // Clearing custom profile baseUrl clears stored baseUrlCredentials on save.
    updateProfile(settings, "p-custom", { baseUrlCredentials: "user:pass", baseUrl: "" });
    const stored = settingsForStorage(settings, secrets as never) as unknown as { profiles: Record<string, { thinkingLevel?: string }> };
    expect(stored.profiles["p-custom"].thinkingLevel).toBe("default");
    expect(customOf(settings, "p-custom").baseUrlCredentials).toBe("");
  });
});
