import { describe, expect, it, vi } from "vitest";
import type { App, SettingControl } from "obsidian";
import { AgenticChatSettingTab } from "../../../src/settings";
import { SettingsStore } from "../../../src/settings-store";
import { normalizeWrite } from "../../../src/settings-engine";
import { PROVIDERS, DEFAULT_SETTINGS, settingsField } from "../../../src/settings-schema";

type Settings = typeof DEFAULT_SETTINGS;

function makeHarness(mutate?: (settings: Settings) => void) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  mutate?.(settings);
  const plugin = {
    settings,
    settingsStore: {
      save: async () => undefined,
      update: async (mutator: (current: Settings) => boolean | void) => {
        if (mutator(settings) === false) return false;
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
  return { tab: new AgenticChatSettingTab({} as App, plugin as never), settings };
}

function enableEverything(settings: Settings): void {
  settings.web.enabled = true;
  settings.mcp.enabled = true;
  settings.observability.enabled = true;
  settings.web.searchProvider = "searxng";
}

function collectControls(node: unknown, out: Map<string, SettingControl>): void {
  if (!node || typeof node !== "object") return;
  const item = node as { control?: SettingControl; items?: unknown[] };
  if (item.control?.key) out.set(item.control.key, item.control);
  for (const child of item.items ?? []) collectControls(child, out);
}

/** Every declarative control the tab can show, across provider and OTLP variants. */
function allControls(): SettingControl[] {
  const controls = new Map<string, SettingControl>();
  for (const provider of PROVIDERS) {
    for (const backend of ["langfuse", "otlp"] as const) {
      const { tab } = makeHarness((settings) => {
        enableEverything(settings);
        settings.provider = provider;
        settings.observability.backend = backend;
      });
      for (const page of tab.getSettingDefinitions()) collectControls(page, controls);
    }
  }
  return [...controls.values()];
}

function read(settings: Settings, key: string): unknown {
  return key.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown>)[part], settings);
}

const MALFORMED: Record<string, unknown[]> = {
  toggle: ["yes", 1, null, undefined],
  dropdown: ["bogus", 42, null, undefined, ""],
  text: [42, null, undefined, { url: "x" }, true],
  slider: [Number.NaN, "5", null, Number.POSITIVE_INFINITY, -1e9, 1e9],
  number: [Number.NaN, "5", null, Number.NEGATIVE_INFINITY, -1e9, 1e9],
};

describe("setControlValue normalization (#286)", () => {
  const controls = allControls();

  it("finds the declarative controls the issue names", () => {
    const keys = controls.map((control) => control.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "provider",
        "observability.backend",
        "observability.payloadMode",
        "observability.authHeaderName",
        "web.searchProvider",
        "observability.sampleRate",
      ]),
    );
    expect(controls.length).toBeGreaterThan(15);
  });

  for (const control of controls) {
    it(`never stores a malformed ${control.type} value for ${control.key}`, async () => {
      const malformed = MALFORMED[control.type];
      expect(malformed, `no malformed fixture for control type ${control.type}`).toBeDefined();
      for (const value of malformed) {
        const { tab, settings } = makeHarness(enableEverything);
        const before = read(settings, control.key);
        await tab.setControlValue(control.key, value);
        const after = read(settings, control.key);
        expect(typeof after, `${control.key} <- ${String(value)}`).toBe(typeof before);
        if (control.type === "dropdown") {
          expect(Object.keys(control.options)).toContain(after);
          expect(after).toBe(before);
        }
        if (control.type === "slider" || control.type === "number") {
          expect(Number.isFinite(after)).toBe(true);
          const min = control.min ?? Number.NEGATIVE_INFINITY;
          const max = control.max ?? Number.POSITIVE_INFINITY;
          expect(after as number).toBeGreaterThanOrEqual(min);
          expect(after as number).toBeLessThanOrEqual(max);
          if (typeof value !== "number" || Number.isNaN(value)) expect(after).toBe(before);
        }
        if (control.type === "toggle" || control.type === "text") expect(after).toBe(before);
      }
    });
  }

  it("stores observability.proxyUrl in canonical form", async () => {
    const { tab, settings } = makeHarness();
    await tab.setControlValue("observability.proxyUrl", " http://p:8080 \n");
    await tab.setControlValue("observability.noProxy", "\tlocalhost,127.0.0.1  ");
    expect(settings.observability.proxyUrl).toBe("http://p:8080/");
    expect(settings.observability.noProxy).toBe("localhost,127.0.0.1");
  });

  it("ignores an unknown provider id", async () => {
    const { tab, settings } = makeHarness();
    const before = settings.provider;
    await tab.setControlValue("provider", "bogus");
    expect(settings.provider).toBe(before);
    await tab.setControlValue("provider", "ollama");
    expect(settings.provider).toBe("ollama");
  });

  it("clamps numbers to the control range", async () => {
    const { tab, settings } = makeHarness();
    await tab.setControlValue("observability.sampleRate", -3);
    expect(settings.observability.sampleRate).toBe(0);
    await tab.setControlValue("observability.sampleRate", 250);
    expect(settings.observability.sampleRate).toBe(100);
  });

  it("guards rows the current settings hide and keeps the live settings object", async () => {
    const { tab, settings } = makeHarness();
    const plugin = (tab as unknown as { plugin: { settings: Settings } }).plugin;
    expect(settings.web.enabled).toBe(false);
    await tab.setControlValue("web.searchProvider", "bogus");
    expect(plugin.settings).toBe(settings);
    expect(settings.web.searchProvider).toBe(DEFAULT_SETTINGS.web.searchProvider);
  });

  it("indexes OTLP-only rows while the default backend hides them", async () => {
    const { tab, settings } = makeHarness();
    expect(settings.observability.backend).toBe("langfuse");
    await tab.setControlValue("observability.authHeaderName", "  X-OTel-Token \n");
    expect(settings.observability.authHeaderName).toBe("X-OTel-Token");
  });

  it("normalizeWrite is a pure per-field rule", () => {
    const provider = settingsField("provider")!;
    const sampleRate = settingsField("observability.sampleRate")!;
    const model = settingsField("ollamaModel")!;
    expect(normalizeWrite(provider, "bogus", "ollama")).toBe("ollama");
    expect(normalizeWrite(provider, "openrouter", "ollama")).toBe("openrouter");
    expect(normalizeWrite(sampleRate, 900, 3)).toBe(100);
    expect(normalizeWrite(sampleRate, Number.NaN, 3)).toBe(3);
    expect(normalizeWrite(model, "  v \n", "")).toBe("v");
    expect(normalizeWrite(model, 4, "s")).toBe("s");
  });

  it("builds every rendered control from its schema field: same options and the same range", () => {
    for (const control of controls) {
      const field = settingsField(control.key);
      expect(field, `${control.key} has a schema field`).toBeDefined();
      if (control.type === "dropdown") {
        expect(field?.kind).toBe("enum");
        expect(Object.keys(control.options)).toEqual(field?.kind === "enum" ? [...field.values] : []);
      }
      if (control.type === "slider" || control.type === "number") {
        expect(field?.kind).toBe("number");
        if (field?.kind === "number") expect([control.min, control.max]).toEqual([field.min, field.max]);
      }
      if (control.type === "toggle") expect(field?.kind).toBe("bool");
      if (control.type === "text") expect(field?.kind).toBe("text");
    }
  });

  it("never writes a key the schema does not know", async () => {
    const { tab, settings } = makeHarness();
    await tab.setControlValue("approval.perTool", { write: "allow" });
    await tab.setControlValue("notAKey", "x");
    expect(settings.approval.perTool).toEqual({});
    expect(settings).not.toHaveProperty("notAKey");
  });

  it("does not persist when a write changes nothing, but still persists a needed format switch", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const persist = vi.fn(async () => undefined);
    const plugin = {
      settings,
      settingsStore: new SettingsStore(settings, persist),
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
    const tab = new AgenticChatSettingTab({} as App, plugin as never);

    await tab.setControlValue("openrouterModel", settings.openrouterModel);
    await tab.setControlValue("provider", "bogus");
    expect(persist).not.toHaveBeenCalled();

    // An unchanged URL whose stored format disagrees (hand-edited data.json)
    // must still save the switch.
    settings.openaiCompatibleBaseUrl = "https://gw.example/responses";
    settings.openaiCompatibleApiFormat = "chat-completions";
    await tab.setControlValue("openaiCompatibleBaseUrl", settings.openaiCompatibleBaseUrl);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(settings.openaiCompatibleApiFormat).toBe("responses");
  });

  it("keeps the empty base URL fallback", async () => {
    const { tab, settings } = makeHarness();
    await tab.setControlValue("openaiCompatibleBaseUrl", "   ");
    expect(settings.openaiCompatibleBaseUrl).toBe(DEFAULT_SETTINGS.openaiCompatibleBaseUrl);
  });
});
