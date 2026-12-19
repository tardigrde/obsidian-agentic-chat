import { describe, expect, it, vi } from "vitest";
import { secretInputDef } from "../../../src/settings-definition-kit";
import { McpSettingsSection } from "../../../src/settings-mcp-section";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

/**
 * A11-M17: typing in an MCP auth field saved AND redrew the whole tab on each
 * keystroke, so focus was lost after one character. The value still saves on
 * each keystroke (closing the settings keeps it); the redraw waits for blur or Enter.
 */
function fakeTextSetting() {
  const input = new EventTarget() as EventTarget & { type: string; value: string };
  input.type = "";
  input.value = "";
  let onChange: ((value: string) => unknown) | undefined;
  const text = {
    inputEl: input,
    setPlaceholder() {
      return text;
    },
    setValue() {
      return text;
    },
    onChange(callback: (value: string) => unknown) {
      onChange = callback;
      return text;
    },
  };
  const button = {
    setButtonText() {
      return button;
    },
    setDisabled() {
      return button;
    },
    onClick() {
      return button;
    },
  };
  const setting = {
    setDesc() {
      return setting;
    },
    addText(callback: (component: typeof text) => void) {
      callback(text);
      return setting;
    },
    addButton(callback: (component: typeof button) => void) {
      callback(button);
      return setting;
    },
  };
  return {
    setting,
    async type(value: string) {
      for (let end = 1; end <= value.length; end += 1) {
        input.value = value.slice(0, end);
        await onChange?.(input.value);
      }
    },
    commit() {
      input.dispatchEvent(new Event("change"));
    },
  };
}

describe("secret input redraw (A11-M17)", () => {
  it("saves on each keystroke but redraws only when the field is committed", async () => {
    const onSet = vi.fn(async () => undefined);
    const onCommit = vi.fn();
    const field = fakeTextSetting();
    secretInputDef(
      { name: "Auth value", desc: "", placeholder: "", hasValue: () => false, onSet, onForget: async () => undefined, onCommit },
      vi.fn(),
    ).render?.(field.setting as never, {} as never);
    await field.type("tok");
    expect(onSet).toHaveBeenLastCalledWith("tok");
    expect(onCommit).not.toHaveBeenCalled();
    field.commit();
    await settle();
    expect(onCommit).toHaveBeenCalledTimes(1);
    field.commit();
    await settle();
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("still commits when the field loses focus while the save runs (PR #746 review)", async () => {
    let finishSave: () => void = () => undefined;
    const onSet = vi.fn(() => new Promise<void>((resolve) => (finishSave = resolve)));
    const onCommit = vi.fn();
    const field = fakeTextSetting();
    secretInputDef(
      { name: "Auth value", desc: "", placeholder: "", hasValue: () => false, onSet, onForget: async () => undefined, onCommit },
      vi.fn(),
    ).render?.(field.setting as never, {} as never);
    const typing = field.type("t");
    field.commit();
    await settle();
    expect(onCommit).not.toHaveBeenCalled();
    finishSave();
    await typing;
    await settle();
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});

describe("secret input after a failed save (PR #746 review)", () => {
  it("does not commit, so the field does not show a value as stored", async () => {
    const onSet = vi.fn(async () => {
      throw new Error("secret store refused");
    });
    const onCommit = vi.fn();
    const field = fakeTextSetting();
    secretInputDef(
      { name: "Auth value", desc: "", placeholder: "", hasValue: () => false, onSet, onForget: async () => undefined, onCommit },
      vi.fn(),
    ).render?.(field.setting as never, {} as never);
    await field.type("t").catch(() => undefined);
    field.commit();
    await settle();
    expect(onCommit).not.toHaveBeenCalled();
  });
});

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("MCP header auth fields (A11-M17)", () => {
  function section() {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const host = {
      app: {},
      plugin: { pluginService: { getLoaded: () => [] }, settings },
      save: vi.fn(async () => undefined),
      getControlValue: () => undefined,
      setControlValue: vi.fn(async () => undefined),
      redraw: vi.fn(),
      ensurePluginsLoaded: vi.fn(),
      invalidatePluginLoad: vi.fn(),
    };
    const server = { name: "Demo", authType: "header", authHeaderName: "", authHeaderValue: "", oauth: {} };
    const items = (new McpSettingsSection(host as never) as unknown as {
      mcpAuthenticationDefinitions(value: unknown): Array<{ name?: string; render?: (setting: unknown, context: unknown) => void }>;
    }).mcpAuthenticationDefinitions(server);
    return { host, server, items };
  }

  for (const [name, value] of [["Auth header", "X-API-Key"], ["Auth value", "secret"]] as const) {
    it(`keeps focus while typing in "${name}": no redraw until blur or Enter`, async () => {
      const { host, items } = section();
      const item = items.find((entry) => entry.name === name);
      expect(item).toBeDefined();
      const field = fakeTextSetting();
      item?.render?.(field.setting, {});
      await field.type(value);
      expect(host.save).toHaveBeenCalled();
      expect(host.redraw).not.toHaveBeenCalled();
      field.commit();
      await settle();
      expect(host.redraw).toHaveBeenCalledTimes(1);
    });
  }
});
