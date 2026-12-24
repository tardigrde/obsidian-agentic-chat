import { describe, expect, it } from "vitest";
import { createMcpServerState } from "../../../src/mcp/settings";
import { configuredSecretValues } from "../../../src/settings-secrets";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";
import { SETTINGS_SECRET_SLOTS } from "../../../src/secrets/secret-store";

/** #768: the diagnostics tool cuts secrets by value, so this list must hold every one. */
describe("configuredSecretValues", () => {
  it("lists the value of every secret slot in the settings", () => {
    const settings = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
    const expected = SETTINGS_SECRET_SLOTS.map((slot, index) => {
      const holder = slot.valuePath.slice(0, -1).reduce<Record<string, unknown>>((value, key) => value[key] as Record<string, unknown>, settings as unknown as Record<string, unknown>);
      holder[slot.valuePath[slot.valuePath.length - 1]] = `slot-secret-${index}`;
      return `slot-secret-${index}`;
    });
    expect(expected.length).toBeGreaterThan(5);
    expect(configuredSecretValues(settings)).toEqual(expect.arrayContaining(expected));
  });

  it("lists profile keys, MCP headers and tokens, and the bare part of a pair", () => {
    const settings = structuredClone(DEFAULT_SETTINGS) as AgenticChatSettings;
    const state = createMcpServerState("docs");
    state.authHeaderValue = "Bearer header-tok";
    state.oauth = { ...state.oauth, clientSecret: "client-sec", accessToken: "access-tok", refreshToken: "refresh-tok" };
    settings.plugins = { ...settings.plugins, mcpState: { docs: state } };
    settings.profiles = { "p-1": { ...profile(), apiKey: "profile-key", baseUrlCredentials: "ann:hunter22" } };
    const values = configuredSecretValues(settings);
    expect(values).toEqual(
      expect.arrayContaining(["Bearer header-tok", "header-tok", "client-sec", "access-tok", "refresh-tok", "profile-key", "ann:hunter22", "hunter22"]),
    );
    expect(values).toEqual([...values].sort((left, right) => right.length - left.length));
  });
});

function profile(): AgenticChatSettings["profiles"][string] & object {
  return { name: "Work", provider: "openrouter", baseUrl: "", model: "m" } as never;
}
