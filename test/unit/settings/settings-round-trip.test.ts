import { describe, expect, it } from "vitest";
import { setPerToolApproval } from "../../../src/agent/approval";
import { recordSpend } from "../../../src/agent/spend-ledger";
import { createMcpServerState } from "../../../src/mcp/settings";
import { recordPluginEnabledByDefault, recordPluginSource } from "../../../src/plugins/plugin-settings-records";
import { hydrateSettingsSecrets, MemorySecretStore, settingsForStorage } from "../../../src/secrets/secret-store";
import { forEachField, healField, normalizeWrite } from "../../../src/settings-engine";
import { type AgenticChatSettings, mergeSettings } from "../../../src/settings-schema";
import { type FieldSpec, SETTINGS_SPEC } from "../../../src/settings-spec";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";

/**
 * #595 D-5: whatever the settings tab and the program writers put in the
 * settings survives a save and a load. Only the field's own heal may change a
 * value (a canonical URL form), a plaintext secret never reaches data.json, and
 * a second save and load changes nothing.
 */

const SECRET = "SECRET-MARKER-7f3a";

/** A small seeded generator, so a failure names a seed that reproduces it. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const VALUES: unknown[] = [
  true, false, 0, 3, 12.5, 50.6, 100, 999_999, 5_000_000, -2, "", " x ", "ollama", "openai-compatible", "responses",
  "deny", "allow", "brave", "searxng", "otlp", "redacted-previews", "low", "max", "http://proxy.local:3128",
  "localhost,10.0.0.0", "https://otel.example/v1/traces/", "example.com, *.wiki.org",
  "Private/\n#secret", "agents/plugins/", "qwen2.5-coder", "http://localhost:1234/v1/responses",
];

const writable: Array<{ key: string; field: FieldSpec }> = [];
forEachField(SETTINGS_SPEC, (path, field) => {
  if (field.kind === "bool" || field.kind === "enum" || field.kind === "number" || field.kind === "text") writable.push({ key: path.join("."), field });
});

function read(root: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], root);
}

function write(root: unknown, path: readonly string[], value: unknown): void {
  (read(root, path.slice(0, -1)) as Record<string, unknown>)[path[path.length - 1]] = value;
}

function saveAndLoad(settings: AgenticChatSettings, store: MemorySecretStore): { data: string; loaded: AgenticChatSettings } {
  const data = JSON.stringify(settingsForStorage(settings, store));
  const loaded = mergeSettings(JSON.parse(data));
  hydrateSettingsSecrets(loaded, store);
  return { data, loaded };
}

/** Settings as a user and the plugin could make them: gate writes plus program writers. */
function randomSettings(next: () => number): AgenticChatSettings {
  const settings = mergeSettings({});
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  for (let step = 0; step < 25; step += 1) {
    const { key, field } = pick(writable);
    const path = key.split(".");
    // Only a proxy URL may carry user:pass@ (#471): the save moves it to secret storage.
    const value = key.endsWith(".proxyUrl") && next() < 0.5 ? ` http://u:${SECRET}@proxy.local:3128 ` : pick(VALUES);
    write(settings, path, normalizeWrite(field, value, read(settings, path), { configDir: ".obsidian" }));
  }
  setPerToolApproval(settings.approval, pick(TOOL_CATALOG).name, pick(["allow", "ask", "deny", "default"] as const));
  recordPluginSource(settings, "docs-pack", "github:owner/docs-pack");
  if (next() < 0.5) recordPluginEnabledByDefault(settings, "docs-pack");
  settings.plugins.mcpState.docs = createMcpServerState("docs", {
    enabled: next() < 0.5,
    authType: "bearer",
    authHeaderValue: `${SECRET}-mcp`,
    approval: pick(["allow", "ask", "deny"] as const),
  });
  recordSpend(settings.spendLedger, Math.round(next() * 500) / 100, new Date(Date.UTC(2026, 11, 1 + Math.floor(next() * 9))));
  settings.openrouterApiKey = `${SECRET}-or`;
  if (next() < 0.5) settings.web.searchApiKey = `${SECRET}-web`;
  return settings;
}

describe("settings survive a save and a load", () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    it(`seed ${seed}`, () => {
      const settings = randomSettings(rng(seed));
      const store = new MemorySecretStore();
      const { data, loaded } = saveAndLoad(settings, store);

      const leak = /"([^"]+)":"[^"]*SECRET-MARKER[^"]*"/.exec(data);
      expect(leak?.[1], "a plaintext secret reached data.json").toBeUndefined();
      // The save path loses nothing: a load of what it wrote equals a load of
      // the live settings (the save moved proxy userinfo out of the URL first).
      const direct = mergeSettings(structuredClone(settings));
      hydrateSettingsSecrets(direct, store);
      expect(loaded).toEqual(direct);
      // And the load changes a value only by that field's own heal.
      forEachField(SETTINGS_SPEC, (path, field) => {
        if (field.kind === "secret" || field.kind === "map") return;
        expect(read(loaded, path), path.join(".")).toEqual(healField(field, read(settings, path), settings as never));
      });

      const again = saveAndLoad(structuredClone(loaded), store);
      expect(again.loaded, "a second save and load changed a value").toEqual(loaded);
    });
  }
});
