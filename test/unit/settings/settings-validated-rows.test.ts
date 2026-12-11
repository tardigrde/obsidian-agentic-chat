import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { normalizeWrite } from "../../../src/settings-engine";
import { DEFAULT_SETTINGS, settingsField } from "../../../src/settings-schema";
import { ignoredFileDefinitions } from "../../../src/settings-tab-ignored-files";
import { McpSettingsSection } from "../../../src/settings-mcp-section";
import { notificationDefinitions } from "../../../src/settings-tab-agent";
import { modelsDefinitions } from "../../../src/settings-tab-models";
import { webDefinitions } from "../../../src/settings-tab-web";

type Item = { name?: string; render?: (setting: unknown) => void };

/** Renders one settings row into a minimal fake Setting and lets a test type into its field. */
function mount(items: unknown[], name: string) {
  const item = (items as Item[]).find((candidate) => candidate.name === name);
  expect(item, `row ${name}`).toBeDefined();
  expect(typeof item?.render, `${name} is a custom row that can show a note`).toBe("function");
  const note = { text: "", setText(value: string) { this.text = value; } };
  const listeners: Record<string, () => void> = {};
  let onChange: ((value: string) => unknown) | undefined;
  const input = {
    value: "",
    rows: 0,
    addEventListener: (event: string, fn: () => void) => { listeners[event] = fn; },
    addClass: () => undefined,
    setAttribute: () => undefined,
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
    redraw: () => undefined,
    secretInputDef: () => ({ name: "key" }),
  };
  return { host: host as never, saves };
}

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

  it("Ignored paths keeps its 6-line field (1.0.2 had it; a 2-line box is hard to edit on a phone)", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const { host } = hostFor(settings);
    const row = mount(ignoredFileDefinitions(settings, host), "Ignored paths");
    expect(row.input.rows).toBe(6);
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
    expect(names).toContain("Provider data policy");
    expect(names).not.toContain("Privacy");
  });
});
