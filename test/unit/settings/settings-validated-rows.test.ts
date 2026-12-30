import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { AgenticChatSettingTab } from "../../../src/settings";
import { normalizeWrite } from "../../../src/settings-engine";
import { DEFAULT_SETTINGS, settingsField } from "../../../src/settings-schema";
import { ignoredFileDefinitions } from "../../../src/settings-tab-ignored-files";
import { McpSettingsSection } from "../../../src/settings-mcp-section";
import { notificationDefinitions } from "../../../src/settings-tab-agent";
import { modelsDefinitions, ollamaDefinitions } from "../../../src/settings-tab-models";
import { observabilityDefinitions, webDefinitions } from "../../../src/settings-tab-web";

type Item = { name?: string; render?: (setting: unknown) => void };

/** Renders one settings row into a minimal fake Setting and lets a test type into its field. */
function mount(items: unknown[], name: string) {
  const item = (items as Item[]).find((candidate) => candidate.name === name);
  expect(item, `row ${name}`).toBeDefined();
  expect(typeof item?.render, `${name} is a custom row that can show a note`).toBe("function");
  const note = { text: "", setText(value: string) { this.text = value; } };
  const listeners: Record<string, () => void> = {};
  let onChange: ((value: string) => unknown) | undefined;
  const attrs: Record<string, string> = {};
  const input = {
    value: "",
    rows: 0,
    addEventListener: (event: string, fn: () => void) => { listeners[event] = fn; },
    addClass: () => undefined,
    setAttribute: (name: string, value: string) => { attrs[name] = value; },
    removeAttribute: () => undefined,
  };
  const text = {
    inputEl: input,
    setPlaceholder: () => text,
    setDisabled: () => text,
    setValue: (value: string) => { input.value = value; return text; },
    getValue: () => input.value,
    onChange: (fn: (value: string) => unknown) => { onChange = fn; return text; },
  };
  const setting = {
    descEl: { createDiv: () => note },
    setDesc: () => setting,
    addText: (build: (t: unknown) => void) => { build(text); return setting; },
    addTextArea: (build: (t: unknown) => void) => { build(text); return setting; },
    addButton: () => setting,
  };
  item?.render?.(setting);
  return {
    note,
    input,
    attrs,
    type: (value: string) => {
      input.value = value;
      listeners.input?.();
      void onChange?.(value);
    },
    commit: (value: string) => {
      input.value = value;
      listeners.change?.();
    },
  };
}

function read(root: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], root);
}

function write(root: unknown, key: string, value: unknown): void {
  const parts = key.split(".");
  const parent = read(root, parts.slice(0, -1).join(".") || "") as Record<string, unknown>;
  (parts.length === 1 ? (root as Record<string, unknown>) : parent)[parts[parts.length - 1]] = value;
}

function hostFor(settings: typeof DEFAULT_SETTINGS) {
  const saves: number[] = [];
  const host = {
    app: { vault: { configDir: ".obsidian" } } as unknown as App,
    plugin: { settings },
    save: async () => { saves.push(1); },
    getControlValue: (key: string) => read(settings, key),
    // The real gate rule: a row writes only what the schema field accepts.
    setControlValue: async (key: string, value: unknown) => {
      const field = settingsField(key);
      if (field) write(settings, key, normalizeWrite(field, value, read(settings, key), { configDir: ".obsidian" }));
    },
    editedProfileId: () => settings.provider,
    redraw: () => undefined,
    secretInputDef: () => ({ name: "key" }),
  };
  return { host: host as never, saves };
}

describe("URL rows with stored credentials save on blur, not per keystroke (RW-13 review note)", () => {
  const rows: Array<[name: string, key: string, render: (settings: typeof DEFAULT_SETTINGS, host: never) => unknown[]]> = [
    ["Ollama server URL", "ollamaBaseUrl", (_settings, host) => ollamaDefinitions(host)],
    ["SearXNG instance URL", "web.searxngUrl", (settings, host) => webDefinitions(settings, host)],
    ["OTLP traces endpoint", "observability.endpoint", (settings, host) => observabilityDefinitions(settings, host)],
  ];
  for (const [name, key, render] of rows) {
    it(`${name}: a half-typed URL is not written, so it cannot forget the stored credentials`, async () => {
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.web.enabled = true;
      settings.web.searchProvider = "searxng";
      settings.observability.enabled = true;
      settings.observability.backend = "otlp" as never;
      const before = read(settings, key);
      const { host } = hostFor(settings);
      const row = mount(render(settings, host), name);

      row.type("http://o");
      await Promise.resolve();
      expect(read(settings, key)).toBe(before);

      row.commit("http://old.example:8080");
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(read(settings, key)).toBe("http://old.example:8080");
    });
  }
});

describe("typed values that cannot be used are rejected with a note (not healed later)", () => {
  it("Allowed hosts: a bad host never turns the allowlist into 'allow any host'", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.web.enabled = true;
    settings.web.allowedHosts = "example.com";
    const { host } = hostFor(settings);
    const row = mount(webDefinitions(settings, host), "Allowed hosts");
    row.type("example.com:8080");
    expect(row.note.text).toContain("is not a host name");
    expect(settings.web.allowedHosts).toBe("example.com");
  });

  it("Ignored paths: a rule the matcher would drop is not saved, so nothing private looks protected", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.ignoredGlobs = "Private/";
    const { host } = hostFor(settings);
    const row = mount(ignoredFileDefinitions(settings, host), "Ignored paths");
    row.type(`${"a".repeat(201)}/`);
    expect(row.note.text).toContain("the limit is 200");
    expect(settings.ignoredGlobs).toBe("Private/");
  });

  it("A12-M26: code-like fields turn off phone autocapitalize, autocorrect and spellcheck", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const { host } = hostFor(settings);
    const row = mount(ignoredFileDefinitions(settings, host), "Ignored paths");
    expect(row.attrs).toMatchObject({ autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
  });

  it("Ignored paths keeps its 6-line field (1.0.2 had it; a 2-line box is hard to edit on a phone)", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const { host } = hostFor(settings);
    const row = mount(ignoredFileDefinitions(settings, host), "Ignored paths");
    expect(row.input.rows).toBe(6);
  });

  it("Base URL: the API format does not flip on a keystroke mid-typing, and a pasted /responses URL sets it on blur", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.provider = "openai-compatible";
    settings.openaiCompatibleBaseUrl = "https://gw.example/v1";
    settings.openaiCompatibleApiFormat = "chat-completions";
    const plugin = {
      settings,
      settingsStore: {
        save: async () => undefined,
        update: async (mutator: (current: typeof settings) => boolean | void) => mutator(settings) !== false,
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
    const tab = new AgenticChatSettingTab({ vault: { configDir: ".obsidian" } } as unknown as App, plugin as never);
    const host = {
      app: { vault: { configDir: ".obsidian" } },
      plugin,
      editedProfileId: () => settings.provider,
      save: async () => undefined,
      getControlValue: (key: string) => tab.getControlValue(key),
      setControlValue: (key: string, value: unknown) => tab.setControlValue(key, value),
      redraw: () => undefined,
      refresh: () => undefined,
      ensurePluginsLoaded: () => undefined,
      invalidatePluginLoad: () => undefined,
      externallyDeletedPlugins: () => [],
      setExternallyDeletedPlugins: () => undefined,
      secretInputDef: () => ({ name: "key" }),
    };
    const row = mount(modelsDefinitions(settings, host as never), "Base URL");
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    // Typing passes through ".../responses" on the way to ".../responses2": the
    // value must not save (and the format must not flip) until blur.
    row.type("https://gw.example/responses");
    await flush();
    expect(settings.openaiCompatibleBaseUrl).toBe("https://gw.example/v1");
    expect(settings.openaiCompatibleApiFormat).toBe("chat-completions");

    row.type("https://gw.example/responses2");
    row.commit("https://gw.example/responses2");
    await flush();
    expect(settings.openaiCompatibleBaseUrl).toBe("https://gw.example/responses2");
    expect(settings.openaiCompatibleApiFormat).toBe("chat-completions");

    // A pasted /responses endpoint still sets the format, now on blur (#587).
    row.commit("https://gw.example/responses");
    await flush();
    expect(settings.openaiCompatibleApiFormat).toBe("responses");
  });

  it("HTTP proxy: the Models row is a custom row, so it can name an unsupported scheme", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const { host } = hostFor(settings);
    const items = modelsDefinitions(settings, host);
    const row = mount(items, "HTTP proxy");
    row.type("socks5://proxy:1080");
    expect(row.note.text).toContain("Only http:// proxies are supported");
  });

  it("the spend cap rows each write their own setting (the all-conversations cap is not the per-conversation one)", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const { host } = hostFor(settings);
    mount(notificationDefinitions(settings, host), "Spend cap, all conversations (USD)").commit("12.5");
    await Promise.resolve();
    expect(settings.notifications.totalCapUsd).toBe(12.5);
    expect(settings.notifications.costCapUsd).toBe(DEFAULT_SETTINGS.notifications.costCapUsd);
  });

  it("MCP tool lists keep their 3-line field", () => {
    const section = new McpSettingsSection({} as never) as unknown as {
      toolGlobRow: (server: unknown, key: string, name: string, desc: string, placeholder: string) => unknown;
    };
    const server = { enabledTools: [], disabledTools: [] };
    const row = mount([section.toolGlobRow(server, "enabledTools", "Enabled tools (allowlist)", "d", "p")], "Enabled tools (allowlist)");
    expect(row.input.rows).toBe(3);
  });
});

describe("Models tab headings", () => {
  it('names the OpenRouter data-policy block "Provider data policy", not "Privacy" (that clashed with Ignored paths)', () => {
    const settings = { ...DEFAULT_SETTINGS, provider: "openrouter" as const };
    const { host } = hostFor(settings);
    const names = (modelsDefinitions(settings, host) as Item[]).map((item) => item.name);
    expect(names).toContain("Provider data policy (all OpenRouter profiles)");
    expect(names).not.toContain("Privacy");
  });

  it("groups the rows of new chats, of one profile, and of all profiles, and each title says whose they are", () => {
    const groups = (provider: "openrouter" | "openai-compatible") => {
      const settings = { ...DEFAULT_SETTINGS, provider };
      const names = (modelsDefinitions(settings, hostFor(settings).host) as Item[]).map((item) => item.name ?? "");
      return names.filter((name) => ["New chats", "Default profile", "Manage profiles", "Profile", "Copy or delete", "Model"].includes(name) || name.includes("(all "));
    };
    const own = ["New chats", "Default profile", "Manage profiles", "Profile", "Copy or delete", "Model"];
    expect(groups("openrouter")).toEqual([...own, "Provider data policy (all OpenRouter profiles)", "Network proxy (all profiles, advanced)"]);
    expect(groups("openai-compatible")).toEqual([...own, "Network proxy (all profiles, advanced)"]);
  });
});
