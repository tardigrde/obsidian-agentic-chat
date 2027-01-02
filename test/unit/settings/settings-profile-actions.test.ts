import { afterEach, describe, expect, it, vi } from "vitest";
import { addProfile, defaultProfileId, listProfiles, resolveProfile, setProfileThinkingLevel, updateProfile, type ProfilePatch } from "../../../src/profile-settings";
import type { ModelProfile } from "../../../src/profiles";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { openAICompatibleDefinitions } from "../../../src/settings-tab-models";
import { profileDefinitions } from "../../../src/settings-tab-profiles";

const modals = vi.hoisted(() => ({ pick: undefined as undefined | ((provider: string) => void) }));
vi.mock("../../../src/ui/choice-modal", () => ({
  ChoiceModal: class {
    constructor(_app: unknown, _title: unknown, _choices: unknown, pick: (provider: string) => void) { modals.pick = pick; }
    setCloseCallback(): void {}
    open(): void {}
  },
}));
vi.mock("../../../src/ui/confirm-modal", () => ({ confirmWithModal: async () => true }));

/** The settings page with a save that ends when the test says so. */
function open() {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const work = addProfile(settings, "openai-compatible");
  let shown = work;
  const saves: Array<() => void> = [];
  const update = (edit: (live: typeof settings) => unknown) => {
    if (edit(settings) === false) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => saves.push(() => resolve(true)));
  };
  const host = {
    app: { secretStorage: { getSecret: () => "", setSecret: () => {} } },
    plugin: { register: () => undefined, settings, settingsStore: { update } },
    editedProfileId: () => shown,
    showProfile: (id: string) => { shown = id; },
    redraw: () => {},
    updateProfile: async (patch: ProfilePatch, id = shown) => {
      updateProfile(settings, id, patch);
    },
    setControlValue: async (_key: string, value: number) => { (settings.profiles[shown] as ModelProfile).contextWindow = value; },
    getControlValue: () => 0,
    secretInputDef: () => ({ name: "key" }),
  };
  return { settings, work, host, endSaves: () => saves.splice(0).forEach((end) => end()) };
}

function buttons(page: ReturnType<typeof open>, row: string) {
  const clicks = new Map<string, () => unknown>();
  const button = () => {
    let text = "";
    const self = { setButtonText: (value: string) => { text = value; return self; }, setDestructive: () => self, setDisabled: () => self, onClick: (run: () => unknown) => { clicks.set(text, run); return self; } };
    return self;
  };
  const dropdown = { addOption: () => dropdown, setValue: () => dropdown, onChange: () => dropdown };
  const setting = { setDesc: () => setting, addDropdown: (build: (d: unknown) => void) => { build(dropdown); return setting; }, addButton: (build: (b: unknown) => void) => { build(button()); return setting; } };
  const item = profileDefinitions(page.settings, page.host as never).find((entry) => (entry as { name?: string }).name === row);
  (item as unknown as { render: (s: unknown) => void }).render(setting);
  return clicks;
}

const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

describe("a profile picked while a save runs stays shown (#806 review)", () => {
  it.each(["Duplicate", "Add profile", "Delete"])("%s", async (action) => {
    const page = open();
    buttons(page, action === "Add profile" ? "Profile" : "Copy or delete").get(action)?.();
    if (action === "Add profile") modals.pick?.("ollama");
    await settle();
    // The new or fallback profile is shown at once; the user then picks another one.
    expect(page.host.editedProfileId()).not.toBe(page.work);
    page.host.showProfile("openrouter");
    page.endSaves();
    await settle();
    expect(page.host.editedProfileId()).toBe("openrouter");
    if (action === "Delete") expect(listProfiles(page.settings).map((profile) => profile.id)).not.toContain(page.work);
    else expect(listProfiles(page.settings).length).toBe(5);
    expect(defaultProfileId(page.settings)).toBe("openrouter");
  });
});

describe("a number typed for one profile (#806 review)", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("is saved to that profile when the shown profile changes before the save", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const page = open();
    const other = addProfile(page.settings, "openai-compatible");
    const events = new Map<string, () => void>();
    let value = "";
    const text = { inputEl: { addEventListener: (name: string, run: () => void) => events.set(name, run) }, setValue: () => text, getValue: () => value };
    const setting = { setDesc: () => setting, descEl: { createDiv: () => ({ setText: () => {} }) }, addText: (build: (t: unknown) => void) => { build(text); return setting; } };
    const item = openAICompatibleDefinitions(() => resolveProfile(page.settings, page.host.editedProfileId())!, page.host as never).find((entry) => (entry as { name?: string }).name === "Context window (tokens)");
    (item as unknown as { render: (s: unknown) => void }).render(setting);

    value = "64000";
    events.get("input")?.();
    page.host.showProfile(other);
    await vi.advanceTimersByTimeAsync(1500);
    expect((page.settings.profiles[page.work] as ModelProfile).contextWindow).toBe(64000);
    expect((page.settings.profiles[other] as ModelProfile).contextWindow).toBe(0);
  });
});

describe("Effort row appears uniformly on starting and custom profiles", () => {
  it("shows Effort for every starting profile and stores each starting profile's Effort independently", () => {
    const page = open();
    for (const id of ["openrouter", "ollama", "openai-compatible", page.work]) {
      page.host.showProfile(id);
      const names = profileDefinitions(page.settings, page.host as never).map((entry) => (entry as { name?: string }).name);
      expect(names, id).toContain("Effort");
    }
    expect(setProfileThinkingLevel(page.settings, "ollama", "low")).toBe(true);
    expect(setProfileThinkingLevel(page.settings, "openrouter", "high")).toBe(true);
    expect(resolveProfile(page.settings, "ollama")?.thinkingLevel).toBe("low");
    expect(resolveProfile(page.settings, "openrouter")?.thinkingLevel).toBe("high");
    expect(resolveProfile(page.settings, "openai-compatible")?.thinkingLevel).toBe("high");
    expect(setProfileThinkingLevel(page.settings, "openai-compatible", "minimal")).toBe(true);
    expect(resolveProfile(page.settings, "openai-compatible")?.thinkingLevel).toBe("minimal");
    expect(resolveProfile(page.settings, "openrouter")?.thinkingLevel).toBe("high");
  });
});
