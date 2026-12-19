import { $, browser, expect } from "@wdio/globals";
import { describe, it } from "mocha";
import { expectUserSees } from "../support/visible";

const PLUGIN_ID = "agentic-chat";
const SECRET_IDS = {
  openrouter: "agentic-chat-openrouter-api-key",
  openaiCompatible: "agentic-chat-openai-compatible-api-key",
  webSearch: "agentic-chat-web-search-api-key",
  langfusePublic: "agentic-chat-langfuse-public-key",
  langfuseSecret: "agentic-chat-langfuse-secret-key",
  obsAuth: "agentic-chat-observability-auth-header-value",
  mcpAuth: "agentic-chat-mcp-docs-auth-header-value",
  mcpClientSecret: "agentic-chat-mcp-docs-oauth-client-secret",
  mcpAccessToken: "agentic-chat-mcp-docs-oauth-access-token",
  mcpRefreshToken: "agentic-chat-mcp-docs-oauth-refresh-token",
} as const;

const LEGACY_SETTINGS = {
  provider: "openai-compatible",
  openrouterApiKey: "legacy-openrouter-key",
  openaiCompatibleBaseUrl: "https://legacy-gateway.example/api",
  openaiCompatibleApiKey: "legacy-openai-compatible-key",
  openaiCompatibleModel: "legacy/model",
  mode: "retired-mode",
  approval: {
    mutating: "ask",
    perTool: { write: "allow" },
    workingDirs: "Notes",
  },
  web: {
    enabled: true,
    searchProvider: "searxng",
    searchApiKey: "legacy-web-key",
    searxngUrl: "https://search.example.com",
    maxResults: 8,
    fetchCharLimit: 15_000,
  },
  mcp: {
    enabled: true,
    proxyUrl: "http://proxy.example.com:8080/",
    noProxy: "LOCALHOST, localhost, *.example.com",
    servers: [
      {
        id: "docs",
        name: "Docs MCP",
        url: "https://docs.example.com/mcp",
        enabled: true,
        authType: "bearer",
        authHeaderValue: "legacy-mcp-token",
        approval: "allow",
        knownTools: [{ name: "search", title: "Search docs", readOnlyHint: true }],
        oauth: {
          clientId: "legacy-client",
          clientSecret: "legacy-client-secret",
          accessToken: "legacy-access-token",
          refreshToken: "legacy-refresh-token",
          expiresAt: 123,
          scope: "docs.read",
        },
      },
    ],
  },
  observability: {
    enabled: true,
    backend: "langfuse",
    endpoint: "https://langfuse.example.com",
    sampleRate: 50,
    payloadMode: "redacted-previews",
    langfusePublicKey: "legacy-lf-public",
    langfuseSecretKey: "legacy-lf-secret",
    authHeaderValue: "Bearer legacy-otel",
  },
};

interface MigrationState {
  settings: {
    provider: string;
    openrouterApiKey: string;
    openaiCompatibleBaseUrl: string;
    openaiCompatibleApiKey: string;
    openaiCompatibleModel: string;
    approval: { perTool: Record<string, string> };
    web: { enabled: boolean; searchProvider: string; searchApiKey: string; searxngUrl: string };
    observability: {
      enabled: boolean;
      backend: string;
      endpoint: string;
      sampleRate: number;
      payloadMode: string;
      langfusePublicKey: string;
      langfuseSecretKey: string;
      authHeaderValue: string;
    };
    mcp: {
      enabled: boolean;
      proxyUrl: string;
      noProxy: string;
    };
  };
  stored: Record<string, unknown>;
  secrets: Record<string, string>;
}

async function installLegacyDataAndReloadPlugin(data: unknown = LEGACY_SETTINGS): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, payload) => {
      const pluginApi = (app as unknown as {
        plugins?: {
          disablePluginAndSave?: (id: string) => Promise<void>;
          enablePluginAndSave?: (id: string) => Promise<void>;
        };
        secretStorage?: { setSecret?: (id: string, value: string) => void };
      }).plugins;
      if (!pluginApi?.disablePluginAndSave || !pluginApi.enablePluginAndSave) {
        throw new Error("Obsidian plugin API not available");
      }

      await pluginApi.disablePluginAndSave(payload.pluginId);
      for (const id of payload.secretIds) app.secretStorage?.setSecret?.(id, "");

      const pluginDir = `${app.vault.configDir}/plugins/${payload.pluginId}`;
      if (!(await app.vault.adapter.exists(pluginDir))) await app.vault.adapter.mkdir(pluginDir);
      await app.vault.adapter.write(`${pluginDir}/data.json`, payload.dataJson);
      await pluginApi.enablePluginAndSave(payload.pluginId);
    },
    {
      pluginId: PLUGIN_ID,
      secretIds: Object.values(SECRET_IDS),
      dataJson: JSON.stringify(data, null, 2),
    },
  );
}

async function readMigrationState(): Promise<MigrationState> {
  return await browser.executeObsidian(
    async ({ app }, payload) => {
      const plugin = (app as unknown as {
        plugins?: { plugins?: Record<string, { settings?: unknown }> };
        secretStorage?: { getSecret?: (id: string) => string | null | undefined };
      }).plugins?.plugins?.[payload.pluginId];
      if (!plugin) throw new Error("agentic-chat plugin not found after reload");

      const storedRaw = await app.vault.adapter.read(`${app.vault.configDir}/plugins/${payload.pluginId}/data.json`);
      const secrets = Object.fromEntries(
        payload.secretIds.map((id) => [id, app.secretStorage?.getSecret?.(id) ?? ""]),
      );
      return {
        settings: JSON.parse(JSON.stringify(plugin.settings)),
        stored: JSON.parse(storedRaw) as Record<string, unknown>,
        secrets,
      } satisfies MigrationState;
    },
    { pluginId: PLUGIN_ID, secretIds: Object.values(SECRET_IDS) },
  );
}

function objectAt(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const next = value[key];
  if (!next || typeof next !== "object" || Array.isArray(next)) throw new Error(`${key} was not an object`);
  return next as Record<string, unknown>;
}

/** The migration rewrite on enable is async; poll until data.json drops plaintext keys. */
async function waitForMigratedStorage(): Promise<void> {
  await browser.waitUntil(
    async () =>
      await browser.executeObsidian(async ({ app }, pluginId) => {
        const raw = await app.vault.adapter.read(`${app.vault.configDir}/plugins/${pluginId}/data.json`);
        const stored = JSON.parse(raw) as Record<string, unknown>;
        return !("openrouterApiKey" in stored) && !("openaiCompatibleApiKey" in stored);
      }, PLUGIN_ID),
    { timeout: 10_000, timeoutMsg: "migrated data.json was not rewritten without plaintext keys" },
  );
}

describe("agentic-chat settings migration", function () {
  it("loads existing data.json, heals legacy fields, and migrates plaintext secrets", async function () {
    await installLegacyDataAndReloadPlugin();
    await waitForMigratedStorage();
    const state = await readMigrationState();

    expect(state.settings.provider).toBe("openai-compatible");
    expect(state.settings.openrouterApiKey).toBe("legacy-openrouter-key");
    expect(state.settings.openaiCompatibleBaseUrl).toBe("https://legacy-gateway.example/api");
    expect(state.settings.openaiCompatibleApiKey).toBe("legacy-openai-compatible-key");
    expect(state.settings.openaiCompatibleModel).toBe("legacy/model");
    expect("mode" in state.settings).toBe(false);
    // The retired global policy is dropped (ADR 0017); the per-tool row stays.
    expect(state.settings.approval).toEqual({ perTool: { write: "allow" }, perMcpTool: {}, confirmYolo: true });
    // The legacy approval.workingDirs value ("Notes") is dropped, not carried.
    expect("workingDirs" in state.settings.approval).toBe(false);
    expect(state.settings.web).toMatchObject({
      enabled: true,
      searchProvider: "searxng",
      searchApiKey: "legacy-web-key",
      searxngUrl: "https://search.example.com",
    });
    expect("maxResults" in state.settings.web).toBe(false);
    expect("fetchCharLimit" in state.settings.web).toBe(false);
    expect(state.settings.observability).toMatchObject({
      enabled: true,
      backend: "langfuse",
      endpoint: "https://langfuse.example.com",
      sampleRate: 50,
      payloadMode: "redacted-previews",
      langfusePublicKey: "legacy-lf-public",
      langfuseSecretKey: "legacy-lf-secret",
      authHeaderValue: "Bearer legacy-otel",
    });

    // A legacy user server is not migrated into a package; its secret must not
    // be copied into storage either.
    expect(state.settings.mcp.enabled).toBe(true);
    expect(state.settings.mcp.proxyUrl).toBe("http://proxy.example.com:8080/");
    expect(state.settings.mcp.noProxy).toBe("localhost,*.example.com");
    expect("servers" in state.settings.mcp).toBe(false);

    expect(state.secrets[SECRET_IDS.openrouter]).toBe("legacy-openrouter-key");
    expect(state.secrets[SECRET_IDS.openaiCompatible]).toBe("legacy-openai-compatible-key");
    expect(state.secrets[SECRET_IDS.webSearch]).toBe("legacy-web-key");
    expect(state.secrets[SECRET_IDS.langfusePublic]).toBe("legacy-lf-public");
    expect(state.secrets[SECRET_IDS.langfuseSecret]).toBe("legacy-lf-secret");
    expect(state.secrets[SECRET_IDS.obsAuth]).toBe("Bearer legacy-otel");
    expect(state.secrets[SECRET_IDS.mcpAuth]).toBe("");
    expect(state.secrets[SECRET_IDS.mcpClientSecret]).toBe("");
    expect(state.secrets[SECRET_IDS.mcpAccessToken]).toBe("");
    expect(state.secrets[SECRET_IDS.mcpRefreshToken]).toBe("");

    expect(state.stored.openrouterApiKey).toBeUndefined();
    expect(state.stored.openaiCompatibleApiKey).toBeUndefined();
    expect(objectAt(state.stored, "web").searchApiKey).toBeUndefined();
    expect("openrouterApiKey" in state.stored).toBe(false);
    expect("openaiCompatibleApiKey" in state.stored).toBe(false);
    expect("searchApiKey" in objectAt(state.stored, "web")).toBe(false);
    const storedApproval = objectAt(state.stored, "approval");
    expect(storedApproval.workingDirs).toBeUndefined();
    expect("workingDirs" in storedApproval).toBe(false);
    expect("mutating" in storedApproval).toBe(false);
    const storedObs = objectAt(state.stored, "observability");
    expect(storedObs.langfusePublicKey).toBeUndefined();
    expect(storedObs.langfuseSecretKey).toBeUndefined();
    expect(storedObs.authHeaderValue).toBeUndefined();
    expect("langfusePublicKey" in storedObs).toBe(false);
    expect("langfuseSecretKey" in storedObs).toBe(false);
    expect("authHeaderValue" in storedObs).toBe(false);
    const storedMcp = objectAt(state.stored, "mcp");
    expect("servers" in storedMcp).toBe(false);
    expect(JSON.stringify(state.stored)).not.toContain("legacy-mcp-token");
    expect(JSON.stringify(state.stored)).not.toContain("legacy-client-secret");

    await browser.executeObsidianCommand("agentic-chat:open-chat");
    await $('[data-ac="view"]').waitForExist();
  });

  // #595: a stored allowlist the load cannot read used to load as empty, which
  // allows every public host. It now stays as stored, and a notice names it.
  it("keeps an allowlist it cannot read and tells the user, instead of allowing every host", async function () {
    await installLegacyDataAndReloadPlugin({ web: { enabled: true, allowedHosts: "intranet/docs" } });
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const notice = [...document.querySelectorAll<HTMLElement>(".notice")].find((element) =>
            element.textContent?.includes('Allowed hosts: "intranet/docs" is not a host name'),
          );
          if (notice) notice.dataset.e2e = "settings-load-problem";
          return Boolean(notice);
        }),
      { timeout: 10_000, timeoutMsg: "no notice names the allowlist the load kept" },
    );
    await expectUserSees('[data-e2e="settings-load-problem"]');
    const state = await readMigrationState();
    expect((state.settings as unknown as { web: { allowedHosts: string } }).web.allowedHosts).toBe("intranet/docs");
    await $('[data-e2e="settings-load-problem"]').click();
  });

  // ADR 0017: the global "Before mutating tools" policy is retired.
  it("asks again after a stored global allow, and says once how to allow a tool on purpose", async function () {
    await installLegacyDataAndReloadPlugin({ approval: { mutating: "allow", perTool: {} } });
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const notice = [...document.querySelectorAll<HTMLElement>(".notice")].find((element) =>
            element.textContent?.includes('"Allow automatically" for vault changes was removed.'),
          );
          if (notice) notice.dataset.e2e = "global-allow-retired";
          return Boolean(notice);
        }),
      { timeout: 10_000, timeoutMsg: "no notice says the global allow was removed" },
    );
    await expectUserSees('[data-e2e="global-allow-retired"]');
    const state = await readMigrationState();
    expect(state.settings.approval).toEqual({ perTool: {}, perMcpTool: {}, confirmYolo: true });
    expect("mutating" in objectAt(state.stored, "approval")).toBe(false);
    await $('[data-e2e="global-allow-retired"]').click();
  });

  it("turns a stored global deny into Deny rows that the settings show", async function () {
    await installLegacyDataAndReloadPlugin({ approval: { mutating: "deny", perTool: { edit: "allow" } } });
    await browser.waitUntil(
      async () => {
        const stored = (await readMigrationState()).stored;
        return !("mutating" in objectAt(stored, "approval"));
      },
      { timeout: 10_000, timeoutMsg: "data.json still holds the global policy" },
    );
    const state = await readMigrationState();
    expect(state.settings.approval.perTool).toMatchObject({ write: "deny", delete: "deny", rename: "deny", edit: "allow" });
    expect(objectAt(state.stored, "approval").perTool).toMatchObject({ write: "deny", edit: "allow" });
  });
});
