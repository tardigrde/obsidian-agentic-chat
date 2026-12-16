import { describe, expect, it } from "vitest";
import { createMcpServerState } from "../../../src/mcp/settings";
import { DEFAULT_SETTINGS, mergeSettings } from "../../../src/settings-schema";
import {
  MemorySecretStore,
  hydrateSettingsSecrets,
  legacySecretId,
  settingsForStorage,
} from "../../../src/secrets/secret-store";

describe("M10 Forget secret with a long MCP id", () => {
  it.fails("A09-M10: stays forgotten after a reload when only the legacy long id held the value", () => {
    const serverId = "plugin_xxxxxxxxxxxx_context7_1"; // secret id passes 64 chars
    const longSecretId = `agentic-chat-mcp-${serverId}-oauth-client-secret`;
    expect(longSecretId.length).toBeGreaterThan(64);

    const state = createMcpServerState(serverId);
    state.oauth.clientSecretSecretId = longSecretId;
    state.oauth.clientSecret = "";

    const store = new MemorySecretStore();
    // Pre-plugins copy lived under the unhashed long id.
    store.secrets.set(legacySecretId(longSecretId), "old-client-secret");

    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.plugins.mcpState = { [serverId]: state };
    hydrateSettingsSecrets(settings, store);
    expect(settings.plugins.mcpState[serverId].oauth.clientSecret).toBe("old-client-secret");

    // Forget: the settings row clears the value and saves (settingsForStorage).
    settings.plugins.mcpState[serverId].oauth.clientSecret = "";
    const stored = settingsForStorage(settings, store);

    const reloaded = mergeSettings(JSON.parse(JSON.stringify(stored)));
    hydrateSettingsSecrets(reloaded, store);
    expect(reloaded.plugins.mcpState[serverId].oauth.clientSecret).toBe("");
  });
});
