import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { boundedNumberRow } from "../../../src/settings-definition-kit";
import { modelsDefinitions } from "../../../src/settings-tab-models";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

/** A tiny stand-in for the Obsidian Setting: only what boundedNumberRow touches. */
function mountRow(options: { min: number; max: number; decimals?: boolean; emptyValue?: number; start: number }) {
  const saved: number[] = [];
  const note = { text: "", setText(value: string) { this.text = value; } };
  const input = {
    value: "",
    type: "",
    min: "",
    max: "",
    step: "",
    listeners: {} as Record<string, () => void>,
    addEventListener(name: string, fn: () => void) { this.listeners[name] = fn; },
  };
  const setting = {
    descEl: { createDiv: () => note },
    setDesc: () => setting,
    addText: (build: (text: unknown) => void) => {
      const text = {
        inputEl: input,
        setValue: (value: string) => { input.value = value; return text; },
        getValue: () => input.value,
      };
      build(text);
      return setting;
    },
  };
  const def = boundedNumberRow({
    name: "Row",
    desc: "d",
    min: options.min,
    max: options.max,
    decimals: options.decimals,
    emptyValue: options.emptyValue,
    get: () => options.start,
    set: async (value) => { saved.push(value); },
  });
  (def as unknown as { render: (s: unknown) => void }).render(setting);
  const type = (raw: string): void => {
    input.value = raw;
    input.listeners.change();
  };
  const inputOnly = (raw: string): void => {
    input.value = raw;
    input.listeners.input();
  };
  return { saved, note, input, type, inputOnly };
}

describe("boundedNumberRow (A7: a clamped number is never silent)", () => {
  it("clamps a value above the max, saves it, rewrites the field and says why", () => {
    const row = mountRow({ min: 0, max: 100_000_000, start: 0 });
    row.type("1000000000000000000000");
    expect(row.saved).toEqual([100_000_000]);
    expect(row.input.value).toBe("100000000");
    expect(row.note.text).toContain("outside 0 to 100,000,000");
  });

  it("keeps decimals for money rows and clamps a negative amount to 0 with a note", () => {
    const row = mountRow({ min: 0, max: 1_000_000, decimals: true, start: 0 });
    row.type("3.5");
    expect(row.saved).toEqual([3.5]);
    expect(row.note.text).toBe("");
    row.type("-1");
    expect(row.saved).toEqual([3.5, 0]);
    expect(row.input.value).toBe("0");
    expect(row.note.text).toContain("-1 is outside");
  });

  it("CH-140-4: typing saves the value even when the settings window closes without a blur", () => {
    const row = mountRow({ min: 0, max: 100, start: 0 });
    row.inputOnly("12");
    expect(row.saved).toEqual([12]);
    row.inputOnly("-5");
    expect(row.saved).toEqual([12, 0]);
  });

  it("rejects text, keeps the old value and tells the user what to enter", () => {
    const row = mountRow({ min: 0, max: 10, start: 4 });
    row.type("abc");
    expect(row.saved).toEqual([]);
    expect(row.input.value).toBe("4");
    expect(row.note.text).toBe("Enter a whole number from 0 to 10.");
  });
});

describe("boundedNumberRow emptyValue (clearing a field turns the limit off)", () => {
  it("saves 0 when the field is cleared, and still refuses an empty field without emptyValue", () => {
    const off = mountRow({ min: 0, max: 100, start: 7, emptyValue: 0 });
    off.type("");
    expect(off.saved).toEqual([0]);
    expect(off.input.value).toBe("0");
    expect(off.note.text).toBe("");
    const strict = mountRow({ min: 0, max: 100, start: 7 });
    strict.type("");
    expect(strict.saved).toEqual([]);
    expect(strict.input.value).toBe("7");
  });
});

describe("Models tab order (owner 2026-12-04)", () => {
  it("puts the network proxy group last, after the provider's own settings", () => {
    for (const provider of ["openrouter", "ollama", "openai-compatible"] as const) {
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.provider = provider;
      const host = { secretInputDef: () => ({ name: "key" }), app: {} as App, plugin: { settings }, editedProfileId: () => provider };
      const items = modelsDefinitions(settings, host as never) as Array<{ name?: string }>;
      const heading = items.findIndex((item) => item.name === "Network proxy (all profiles, advanced)");
      expect(heading, provider).toBeGreaterThan(0);
      expect(items.slice(heading + 1).map((item) => item.name)).toEqual(["HTTP proxy", "No proxy"]);
    }
  });
});
