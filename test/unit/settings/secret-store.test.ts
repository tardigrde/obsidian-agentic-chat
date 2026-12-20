import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { createMcpServerSettings, createMcpServerState } from "../../../src/mcp/settings";
import { DEFAULT_SETTINGS, mergeSettings, type AgenticChatSettings } from "../../../src/settings-schema";
import {
  SETTINGS_SECRET_SLOTS,
  hydrateSettingsSecrets,
  MemorySecretStore,
  normalizeSecretId,
  ObsidianSecretStore,
  settingsForStorage,
} from "../../../src/secrets/secret-store";
import { migrateLegacyPlaintextSecrets, withUnmigratedSecrets } from "../../../src/secrets/legacy-plaintext";
import { clearMcpSecretSlots } from "../../../src/settings-mcp-edits";
import { effectiveProxy } from "../../../src/network/proxy";
import { proxyConnectionUrl, splitProxyUserinfo } from "../../../src/utils/url";
import { AgenticChatSettingTab } from "../../../src/settings";

describe("secret storage migration", () => {
  it("keeps top-level secret handling in one registry, built from the settings schema", () => {
    // The 9 slots the hand-written list held before #595; the schema must yield the same set.
    expect(SETTINGS_SECRET_SLOTS.map((slot) => slot.valuePath.join(".")).sort()).toEqual([
      "openrouterApiKey",
      "openaiCompatibleApiKey",
      "web.searchApiKey",
      "observability.langfusePublicKey",
      "observability.langfuseSecretKey",
      "observability.authHeaderValue",
      "network.proxyCredentials",
      "mcp.proxyCredentials",
      "observability.proxyCredentials",
      "ollamaBaseUrlCredentials",
      "openaiCompatibleBaseUrlCredentials",
      "web.searxngUrlCredentials",
      "observability.endpointCredentials",
    ].sort());
    for (const slot of SETTINGS_SECRET_SLOTS) {
      expect(slot.secretIdPath.slice(0, -1), slot.valuePath.join(".")).toEqual(slot.valuePath.slice(0, -1));
      expect(slot.defaultSecretId, slot.valuePath.join(".")).toMatch(/^agentic-chat-/);
    }
  });

  it("moves plaintext credentials to the secret store and stores only references in data", () => {
    const state = createMcpServerState("docs", {
      enabled: true,
      authType: "bearer",
      authHeaderValue: "docs-secret",
    });
    state.oauth.clientSecret = "oauth-client-VALUE";
    state.oauth.accessToken = "oauth-access-VALUE";
    state.oauth.refreshToken = "oauth-refresh-VALUE";

    const store = new MemorySecretStore();
    // Legacy plaintext is not read by mergeSettings: it moves through the
    // explicit one-time migration, then hydration fills the runtime cache.
    const raw = {
      openrouterApiKey: "openrouter-secret",
      openaiCompatibleApiKey: "openai-secret",
      web: { searchApiKey: "search-secret" },
      observability: {
        langfusePublicKey: "pk-lf-public",
        langfuseSecretKey: "sk-lf-secret",
        authHeaderValue: "Bearer otel-token",
      },
      plugins: { mcpState: { docs: state } },
    };
    migrateLegacyPlaintextSecrets(raw, store);
    const settings = mergeSettings(raw as unknown as Partial<AgenticChatSettings>);
    hydrateSettingsSecrets(settings, store);

    const stored = settingsForStorage(settings, store);

    expect("openrouterApiKey" in stored).toBe(false);
    expect((stored.observability as unknown as Record<string, unknown>).langfusePublicKey).toBeUndefined();
    expect((stored.observability as unknown as Record<string, unknown>).langfuseSecretKey).toBeUndefined();
    expect((stored.observability as unknown as Record<string, unknown>).authHeaderValue).toBeUndefined();
    const storedState = stored.plugins.mcpState?.docs as unknown as Record<string, unknown>;
    expect(storedState.authHeaderValue).toBeUndefined();
    const storedOAuth = storedState.oauth as unknown as Record<string, unknown>;
    expect(storedOAuth.clientSecret).toBeUndefined();
    expect(storedOAuth.accessToken).toBeUndefined();
    expect(storedOAuth.refreshToken).toBeUndefined();
    // Persisted JSON must omit plaintext keys entirely (not even "").
    expect("openrouterApiKey" in stored).toBe(false);
    expect("openaiCompatibleApiKey" in stored).toBe(false);
    expect("searchApiKey" in stored.web).toBe(false);
    expect("langfusePublicKey" in stored.observability).toBe(false);
    expect("langfuseSecretKey" in stored.observability).toBe(false);
    expect("authHeaderValue" in stored.observability).toBe(false);
    expect("authHeaderValue" in storedState).toBe(false);
    expect("clientSecret" in storedOAuth).toBe(false);
    expect("accessToken" in storedOAuth).toBe(false);
    expect("refreshToken" in storedOAuth).toBe(false);

    expect(store.getSecret(stored.openrouterApiKeySecretId)).toBe("openrouter-secret");
    expect(store.getSecret(stored.openaiCompatibleApiKeySecretId)).toBe("openai-secret");
    expect(store.getSecret(stored.web.searchApiKeySecretId)).toBe("search-secret");
    expect(store.getSecret(stored.observability.langfusePublicKeySecretId)).toBe("pk-lf-public");
    expect(store.getSecret(stored.observability.langfuseSecretKeySecretId)).toBe("sk-lf-secret");
    expect(store.getSecret(stored.observability.authHeaderValueSecretId)).toBe("Bearer otel-token");
    expect(store.getSecret(storedState.authHeaderValueSecretId as string)).toBe("docs-secret");
    expect(store.getSecret(storedOAuth.clientSecretSecretId as string)).toBe("oauth-client-VALUE");
    expect(store.getSecret(storedOAuth.accessTokenSecretId as string)).toBe("oauth-access-VALUE");
    expect(store.getSecret(storedOAuth.refreshTokenSecretId as string)).toBe("oauth-refresh-VALUE");
  });

  it("hydrates runtime settings from secret references", () => {
    const settings = mergeSettings(null);
    const store = new MemorySecretStore();
    store.setSecret(settings.openrouterApiKeySecretId, "openrouter-secret");
    store.setSecret(settings.openaiCompatibleApiKeySecretId, "openai-secret");
    store.setSecret(settings.web.searchApiKeySecretId, "search-secret");
    store.setSecret(settings.observability.langfusePublicKeySecretId, "pk-lf-public");
    store.setSecret(settings.observability.langfuseSecretKeySecretId, "sk-lf-secret");
    store.setSecret(settings.observability.authHeaderValueSecretId, "Bearer otel-token");

    hydrateSettingsSecrets(settings, store);

    expect(settings.openrouterApiKey).toBe("openrouter-secret");
    expect(settings.openaiCompatibleApiKey).toBe("openai-secret");
    expect(settings.web.searchApiKey).toBe("search-secret");
    expect(settings.observability.langfusePublicKey).toBe("pk-lf-public");
    expect(settings.observability.langfuseSecretKey).toBe("sk-lf-secret");
    expect(settings.observability.authHeaderValue).toBe("Bearer otel-token");
  });

  it("round-trips legacy plaintext through omission back to hydrated runtime", () => {
    const stateEntry = createMcpServerState("plugin_docs_docs", { enabled: true, authType: "header" });
    stateEntry.authHeaderValue = "state-secret";
    const raw = {
      openrouterApiKey: "or-roundtrip",
      openaiCompatibleApiKey: "oai-roundtrip",
      web: { searchApiKey: "search-roundtrip" },
      observability: {
        langfusePublicKey: "pk-roundtrip",
        langfuseSecretKey: "sk-roundtrip",
        authHeaderValue: "Bearer otel-roundtrip",
      },
      plugins: { mcpState: { plugin_docs_docs: stateEntry } },
    };
    const store = new MemorySecretStore();
    migrateLegacyPlaintextSecrets(raw, store);
    const legacy = mergeSettings(raw as unknown as Partial<AgenticChatSettings>);
    hydrateSettingsSecrets(legacy, store);

    const stored = settingsForStorage(legacy, store);
    const json = JSON.stringify(stored);
    for (const secret of [
      "or-roundtrip",
      "oai-roundtrip",
      "search-roundtrip",
      "pk-roundtrip",
      "sk-roundtrip",
      "Bearer otel-roundtrip",
      "state-secret",
    ]) {
      expect(json).not.toContain(secret);
    }
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect("openrouterApiKey" in parsed).toBe(false);
    expect("openaiCompatibleApiKey" in parsed).toBe(false);

    // Second load: omitted keys heal to defaults, then hydrate restores from secretStorage.
    const reloaded = mergeSettings(JSON.parse(json) as Partial<typeof DEFAULT_SETTINGS>);
    expect(reloaded.openrouterApiKey).toBe("");
    expect(reloaded.openaiCompatibleApiKey).toBe("");
    expect(reloaded.web.searchApiKey).toBe("");
    expect(reloaded.observability.langfusePublicKey).toBe("");
    expect(reloaded.observability.langfuseSecretKey).toBe("");
    expect(reloaded.observability.authHeaderValue).toBe("");
    hydrateSettingsSecrets(reloaded, store);
    expect(reloaded.openrouterApiKey).toBe("or-roundtrip");
    expect(reloaded.openaiCompatibleApiKey).toBe("oai-roundtrip");
    expect(reloaded.web.searchApiKey).toBe("search-roundtrip");
    expect(reloaded.observability.langfusePublicKey).toBe("pk-roundtrip");
    expect(reloaded.observability.langfuseSecretKey).toBe("sk-roundtrip");
    expect(reloaded.observability.authHeaderValue).toBe("Bearer otel-roundtrip");
    expect(reloaded.plugins.mcpState["plugin_docs_docs"].authHeaderValue).toBe("state-secret");

    // Third save without re-entry must not wipe good secrets (skip-on-absent).
    const restorted = settingsForStorage(reloaded, store);
    const rejson = JSON.stringify(restorted);
    expect(rejson).not.toContain("or-roundtrip");
    const reloaded2 = mergeSettings(JSON.parse(rejson) as Partial<typeof DEFAULT_SETTINGS>);
    hydrateSettingsSecrets(reloaded2, store);
    expect(reloaded2.openrouterApiKey).toBe("or-roundtrip");
    expect(reloaded2.web.searchApiKey).toBe("search-roundtrip");
    expect(reloaded2.observability.langfuseSecretKey).toBe("sk-roundtrip");
    expect(reloaded2.plugins.mcpState["plugin_docs_docs"].authHeaderValue).toBe("state-secret");
  });

  it("does not read plaintext secrets from mergeSettings without the one-time migration", () => {
    const merged = mergeSettings({
      ...DEFAULT_SETTINGS,
      openrouterApiKey: "plain-or",
      openaiCompatibleApiKey: "plain-oai",
      web: { ...DEFAULT_SETTINGS.web, searchApiKey: "plain-search" },
      observability: {
        ...DEFAULT_SETTINGS.observability,
        langfusePublicKey: "plain-pk",
        langfuseSecretKey: "plain-sk",
        authHeaderValue: "plain-header",
      },
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        mcpState: {
          docs: {
            ...createMcpServerState("docs", { enabled: true }),
            authHeaderValue: "plain-mcp",
            oauth: { ...createMcpServerState("docs").oauth, accessToken: "plain-access" },
          },
        },
      },
    } as Partial<AgenticChatSettings>);
    expect(merged.openrouterApiKey).toBe("");
    expect(merged.openaiCompatibleApiKey).toBe("");
    expect(merged.web.searchApiKey).toBe("");
    expect(merged.observability.langfusePublicKey).toBe("");
    expect(merged.observability.langfuseSecretKey).toBe("");
    expect(merged.observability.authHeaderValue).toBe("");
    expect(merged.plugins.mcpState.docs.authHeaderValue).toBe("");
    expect(merged.plugins.mcpState.docs.oauth.accessToken).toBe("");
  });

  it("hydrates old empty-string format and coerces corrupt non-string plaintext", () => {
    const legacy = mergeSettings({
      ...DEFAULT_SETTINGS,
      openrouterApiKey: "",
      openaiCompatibleApiKey: 123 as unknown as string,
    });
    // Corrupt non-string input heals to "" instead of throwing on .trim().
    expect(legacy.openrouterApiKey).toBe("");
    expect(legacy.openaiCompatibleApiKey).toBe("");
    const store = new MemorySecretStore();
    store.setSecret(legacy.openrouterApiKeySecretId, "store-key");
    hydrateSettingsSecrets(legacy, store);
    expect(legacy.openrouterApiKey).toBe("store-key");
    // Empty store + empty format stays empty and saves without wiping.
    const emptyStore = new MemorySecretStore();
    const blank = mergeSettings({ ...DEFAULT_SETTINGS, openrouterApiKey: "" });
    hydrateSettingsSecrets(blank, emptyStore);
    expect(blank.openrouterApiKey).toBe("");
    const stored = settingsForStorage(blank, emptyStore);
    expect("openrouterApiKey" in stored).toBe(false);
    expect(emptyStore.getSecret(blank.openrouterApiKeySecretId)).toBe("");
  });
});

describe("legacy plaintext secret migration (#285)", () => {
  class ThrowingSecretStore extends MemorySecretStore {
    override setSecret(): void {
      throw new Error("secret storage unavailable");
    }
  }

  it("does not overwrite a newer value already in the secret store", () => {
    const store = new MemorySecretStore();
    store.setSecret("agentic-chat-openrouter-api-key", "NEW");
    const raw: Record<string, unknown> = { openrouterApiKey: "OLD" };

    migrateLegacyPlaintextSecrets(raw, store);

    expect(store.getSecret("agentic-chat-openrouter-api-key")).toBe("NEW");
    expect("openrouterApiKey" in raw).toBe(false);
  });

  it("repoints a malformed configured secret id at the fallback id so hydration finds the value", () => {
    const store = new MemorySecretStore();
    const raw: Record<string, unknown> = { openrouterApiKey: "legacy-key", openrouterApiKeySecretId: "!!!" };

    migrateLegacyPlaintextSecrets(raw, store);
    const settings = mergeSettings(raw as unknown as Partial<AgenticChatSettings>);
    hydrateSettingsSecrets(settings, store);

    expect(settings.openrouterApiKeySecretId).toBe("agentic-chat-openrouter-api-key");
    expect(settings.openrouterApiKey).toBe("legacy-key");
  });

  it("reports a failed write instead of throwing and keeps the value in memory only", () => {
    const store = new ThrowingSecretStore();
    const raw: Record<string, unknown> = { openrouterApiKey: "legacy-key" };

    let failures: ReturnType<typeof migrateLegacyPlaintextSecrets> = [];
    expect(() => {
      failures = migrateLegacyPlaintextSecrets(raw, store);
    }).not.toThrow();
    expect(failures).toHaveLength(1);
    expect(failures[0].secretId).toBe("agentic-chat-openrouter-api-key");
    expect(JSON.stringify(raw)).not.toContain("legacy-key");

    const settings = mergeSettings(raw as unknown as Partial<AgenticChatSettings>);
    hydrateSettingsSecrets(settings, withUnmigratedSecrets(store, failures));
    expect(settings.openrouterApiKey).toBe("legacy-key");
    // The save path still omits plaintext from data.json.
    expect(JSON.stringify(settingsForStorage(settings, new MemorySecretStore()))).not.toContain("legacy-key");
  });

  it("keeps no store error on a failed write: a store may echo the refused value (#493)", () => {
    const echoing = {
      getSecret: () => "",
      setSecret: (_id: string, value: string) => {
        throw new Error(`cannot store ${value}`);
      },
      deleteSecret: () => undefined,
    };
    const failures = migrateLegacyPlaintextSecrets({ openrouterApiKey: "legacy-key" }, echoing);
    expect(failures.map((failure) => failure.secretId)).toEqual(["agentic-chat-openrouter-api-key"]);
    // `value` stays: the session overlay serves it from memory. The store's error
    // does not, because a store may echo the value and callers log failures.
    expect(failures[0]).not.toHaveProperty("error");
    expect(Object.keys(failures[0]).sort()).toEqual(["secretId", "value"]);
  });

});

describe("secret slot parity pin", () => {
  it("persists the exact data.json shape and secret-store keys when every slot is set", () => {
    const settings = mergeSettings({
      plugins: {
        ...DEFAULT_SETTINGS.plugins,
        mcpState: {
          plugin_docs_docs: createMcpServerState("plugin_docs_docs", { enabled: true }),
        },
      },
    });
    settings.openrouterApiKey = "or-key";
    settings.openaiCompatibleApiKey = "oai-key";
    settings.web.searchApiKey = "search-key";
    settings.observability.langfusePublicKey = "lf-public";
    settings.observability.langfuseSecretKey = "lf-secret";
    settings.observability.authHeaderValue = "Bearer otel";
    settings.network.proxyUrl = "http://net:pw@proxy.example:3128/";
    settings.mcp.proxyUrl = "http://mcp:pw@proxy.example:3128/";
    settings.observability.proxyUrl = "http://otel:pw@proxy.example:3128/";
    const state = settings.plugins.mcpState.plugin_docs_docs;
    state.authHeaderValue = "state-header";
    state.oauth.clientSecret = "state-client-secret";
    state.oauth.accessToken = "state-access-token";
    state.oauth.refreshToken = "state-refresh-token";

    const store = new MemorySecretStore();
    const stored = settingsForStorage(settings, store);

    const expected = structuredClone(settings) as unknown as Record<string, unknown>;
    delete expected.openrouterApiKey;
    delete expected.openaiCompatibleApiKey;
    delete expected.ollamaBaseUrlCredentials;
    delete expected.openaiCompatibleBaseUrlCredentials;
    delete (expected.web as Record<string, unknown>).searchApiKey;
    delete (expected.web as Record<string, unknown>).searxngUrlCredentials;
    const expectedObservability = expected.observability as Record<string, unknown>;
    delete expectedObservability.langfusePublicKey;
    delete expectedObservability.langfuseSecretKey;
    delete expectedObservability.authHeaderValue;
    delete expectedObservability.endpointCredentials;
    for (const scope of ["network", "mcp", "observability"] as const) {
      const proxy = expected[scope] as Record<string, unknown>;
      proxy.proxyUrl = "http://proxy.example:3128/";
      delete proxy.proxyCredentials;
    }
    const expectedState = (expected.plugins as { mcpState: Record<string, Record<string, unknown>> }).mcpState
      .plugin_docs_docs;
    delete expectedState.authHeaderValue;
    delete (expectedState.oauth as Record<string, unknown>).clientSecret;
    delete (expectedState.oauth as Record<string, unknown>).accessToken;
    delete (expectedState.oauth as Record<string, unknown>).refreshToken;

    expect(stored).toEqual(expected);
    expect(Object.fromEntries([...store.secrets.entries()].sort(([a], [b]) => a.localeCompare(b)))).toEqual({
      "agentic-chat-langfuse-public-key": "lf-public",
      "agentic-chat-langfuse-secret-key": "lf-secret",
      "agentic-chat-mcp-plugin-docs-docs-auth-header-value": "state-header",
      "agentic-chat-mcp-plugin-docs-docs-oauth-access-token": "state-access-token",
      "agentic-chat-mcp-plugin-docs-docs-oauth-client-secret": "state-client-secret",
      "agentic-chat-mcp-plugin-docs-docs-oauth-refresh-token": "state-refresh-token",
      "agentic-chat-mcp-proxy-credentials": "mcp:pw",
      "agentic-chat-network-proxy-credentials": "net:pw",
      "agentic-chat-observability-auth-header-value": "Bearer otel",
      "agentic-chat-observability-proxy-credentials": "otel:pw",
      "agentic-chat-openai-compatible-api-key": "oai-key",
      "agentic-chat-openrouter-api-key": "or-key",
      "agentic-chat-web-search-api-key": "search-key",
    });
  });
});

describe("secrets under a pre-plugins long id", () => {
  it("copies a value found only under the old 120-char id to the current id", () => {
    const values = new Map<string, string>();
    const app = {
      secretStorage: {
        getSecret: (id: string) => values.get(id) ?? "",
        setSecret: (id: string, value: string) => {
          values.set(id, value);
        },
      },
    } as unknown as App;
    const id = `agentic-chat-mcp-${"x".repeat(80)}-auth-header-value`;
    const oldId = id.slice(0, 120);
    values.set(oldId, "fixture-not-a-real-token");

    expect(new ObsidianSecretStore(app).getSecret(id)).toBe("fixture-not-a-real-token");
    // After the copy, the current id holds it: a 2.0 that drops the old-id read keeps it.
    expect(values.get(normalizeSecretId(id))).toBe("fixture-not-a-real-token");
    expect(values.get(oldId), "the old copy stays, for a vault that syncs to an older version").toBe("fixture-not-a-real-token");
  });
});

describe("clearing MCP secret slots", () => {
  it("clears the normalized slot for a legacy id over 64 chars", () => {
    const values = new Map<string, string>();
    const app = {
      secretStorage: {
        getSecret: (id: string) => values.get(id) ?? "",
        setSecret: (id: string, value: string) => {
          values.set(id, value);
        },
      },
    } as unknown as App;
    const server = createMcpServerSettings({
      id: "legacy",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
    });
    const legacyId = `agentic-chat-mcp-${"x".repeat(80)}-auth-header-value`;
    server.authHeaderValueSecretId = legacyId;
    const normalized = normalizeSecretId(legacyId);
    new ObsidianSecretStore(app).setSecret(legacyId, "token");
    expect(values.get(normalized)).toBe("token");

    clearMcpSecretSlots(app, server);

    expect(values.get(normalized) ?? "").toBe("");
  });
});

describe("proxy credentials in secret storage (#471)", () => {
  const SCOPES = ["network", "mcp", "observability"] as const;

  /** The order of `loadSettings` in src/main.ts: migrate, merge, hydrate, then the save every load ends with. */
  function load(stored: Record<string, unknown>, store: MemorySecretStore) {
    migrateLegacyPlaintextSecrets(stored, store);
    const settings = mergeSettings(stored as Partial<AgenticChatSettings>);
    hydrateSettingsSecrets(settings, store);
    const persisted = JSON.parse(JSON.stringify(settingsForStorage(settings, store))) as Record<string, unknown>;
    return { settings, persisted };
  }

  function dialedUrl(settings: AgenticChatSettings, scope: (typeof SCOPES)[number]): string {
    return proxyConnectionUrl(scope === "network" ? settings.network : effectiveProxy(settings[scope], settings.network));
  }

  it.each(SCOPES)("moves user:pass@ out of a stored %s.proxyUrl on load and dials with it", (scope) => {
    const store = new MemorySecretStore();
    const { settings, persisted } = load({ [scope]: { proxyUrl: "http://u:p@proxy.example:3128" } }, store);

    const persistedProxy = persisted[scope] as Record<string, unknown>;
    expect(persistedProxy.proxyUrl).toBe("http://proxy.example:3128/");
    expect("proxyCredentials" in persistedProxy).toBe(false);
    expect(JSON.stringify(persisted)).not.toContain("u:p");
    expect(store.getSecret(`agentic-chat-${scope}-proxy-credentials`)).toBe("u:p");
    expect(settings[scope].proxyUrl).toBe("http://proxy.example:3128/");
    expect(dialedUrl(settings, scope)).toBe("http://u:p@proxy.example:3128/");
  });

  it("is idempotent: a second load of the rewritten data changes nothing", () => {
    const store = new MemorySecretStore();
    const first = load(
      {
        network: { proxyUrl: "http://u:p@proxy.example:3128" },
        mcp: { proxyUrl: "http://mu:mp@mcp-proxy.example:3128" },
        observability: { proxyUrl: "http://ou:op@otel-proxy.example:3128" },
      },
      store,
    );
    const secrets = new Map(store.secrets);
    const second = load(structuredClone(first.persisted), store);

    expect(second.persisted).toEqual(first.persisted);
    expect(second.settings).toEqual(first.settings);
    expect(store.secrets).toEqual(secrets);
    for (const scope of SCOPES) expect(dialedUrl(second.settings, scope)).toBe(dialedUrl(first.settings, scope));
  });

  it("never writes credentials typed in the settings UI to data.json", async () => {
    const store = new MemorySecretStore();
    const settings = structuredClone(DEFAULT_SETTINGS);
    const written: string[] = [];
    const plugin = {
      settings,
      settingsStore: {
        update: async (mutator: (current: AgenticChatSettings) => boolean | void) => {
          mutator(settings);
          written.push(JSON.stringify(settingsForStorage(settings, store)));
          return true;
        },
      },
      pluginService: { reload: async () => [], getLoaded: () => [], hasCache: () => false },
    };
    const tab = new AgenticChatSettingTab({} as App, plugin as never);

    for (const scope of SCOPES) await tab.setControlValue(`${scope}.proxyUrl`, "http://u:p@proxy.example:3128");

    expect(written).toHaveLength(3);
    for (const json of written) expect(json).not.toContain("u:p");
    for (const scope of SCOPES) {
      expect(settings[scope].proxyUrl).toBe("http://proxy.example:3128");
      expect(store.getSecret(`agentic-chat-${scope}-proxy-credentials`)).toBe("u:p");
      expect(dialedUrl(settings, scope)).toBe("http://u:p@proxy.example:3128");
    }
  });

  it.each(["http:/u:p@proxy.example:3128", "http:u:p@proxy.example:3128", "http:\\\\u:p@proxy.example:3128"])(
    "moves credentials out of the parser-accepted form %s",
    (typed) => {
      const store = new MemorySecretStore();
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.network.proxyUrl = typed;

      const persisted = JSON.stringify(settingsForStorage(settings, store));

      expect(persisted).not.toContain("u:p");
      expect(settings.network.proxyUrl).toBe("http://proxy.example:3128/");
      expect(store.getSecret("agentic-chat-network-proxy-credentials")).toBe("u:p");
      expect(proxyConnectionUrl(settings.network)).toBe("http://u:p@proxy.example:3128/");
    },
  );

  it.each([
    ["http://proxy.example\\path@other.example", "http://proxy.example\\path@other.example", ""],
    ["http://u:p@proxy.example\\path@other.example", "http://proxy.example\\path@other.example", "u:p"],
    ["http://proxy.example/a@b?c=d@e", "http://proxy.example/a@b?c=d@e", ""],
  ])("splits %s at the authority the URL parser sees", (typed, url, userinfo) => {
    expect(splitProxyUserinfo(typed)).toEqual({ url, userinfo });
    expect(new URL(splitProxyUserinfo(typed).url).host).toBe("proxy.example");
  });

  it("dials stored credentials with a retyped single-slash URL", () => {
    expect(proxyConnectionUrl({ proxyUrl: "http:/proxy.example:3128", noProxy: "", proxyCredentials: "u%40c:p%3Aw" })).toBe(
      "http://u%40c:p%3Aw@proxy.example:3128/",
    );
  });

  it("moves credentials out of a URL with surrounding whitespace", () => {
    const store = new MemorySecretStore();
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.mcp.proxyUrl = "  http://u:p@proxy.example:3128 \n";

    const persisted = JSON.stringify(settingsForStorage(settings, store));

    expect(persisted).not.toContain("u:p");
    expect(settings.mcp.proxyUrl).toBe("http://proxy.example:3128");
    expect(store.getSecret("agentic-chat-mcp-proxy-credentials")).toBe("u:p");
  });

  it("keeps stored credentials for a new URL without userinfo and forgets them when the URL is cleared", () => {
    const store = new MemorySecretStore();
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.network.proxyUrl = "http://u:p@proxy.example:3128";
    settingsForStorage(settings, store);

    settings.network.proxyUrl = "http://other.example:8080";
    settingsForStorage(settings, store);
    expect(store.getSecret("agentic-chat-network-proxy-credentials")).toBe("u:p");
    expect(proxyConnectionUrl(settings.network)).toBe("http://u:p@other.example:8080");

    settings.network.proxyUrl = "";
    settingsForStorage(settings, store);
    expect(store.getSecret("agentic-chat-network-proxy-credentials")).toBe("");
    expect(settings.network.proxyCredentials).toBe("");
  });
});
