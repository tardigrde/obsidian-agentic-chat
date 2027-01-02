import { describe, expect, it, vi } from "vitest";
import { resolveProfile } from "../../../src/profile-settings";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { openRouterDefinitions } from "../../../src/settings-tab-models";

const picked = vi.hoisted(() => ({ choose: undefined as undefined | ((model: { id: string }) => void), opened: 0 }));
vi.mock("../../../src/ui/model-suggest-modal", () => ({
  ModelSuggestModal: class {
    constructor(_app: unknown, _models: unknown, onChoose: (model: { id: string }) => void) {
      picked.choose = onChoose;
    }
    setCloseCallback(): void {}
    open(): void {
      picked.opened += 1;
    }
  },
}));
vi.mock("../../../src/llm/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/llm/models")>()),
  listOpenRouterModels: async () => [{ id: "picked/model", supportsTools: true }],
}));

describe("Browse in Settings → Models (#806 review)", () => {
  it("does not save the pick to another profile chosen while the list was open", async () => {
    let edited = "openrouter";
    const setControlValue = vi.fn(async () => {});
    const live = { ...DEFAULT_SETTINGS, openrouterApiKey: "k" };
    const host = { app: {}, plugin: { settings: live, register: () => {} }, editedProfileId: () => edited, setControlValue, redraw: () => {}, secretInputDef: () => ({ name: "key" }) };
    const definitions = openRouterDefinitions(() => resolveProfile(live, "openrouter")!, host as never);
    let click: () => Promise<void> = async () => {};
    const button = { setButtonText: () => button, setDisabled: () => button, onClick: (run: () => Promise<void>) => { click = run; return button; } };
    const text = { setPlaceholder: () => text, setValue: () => text, onChange: () => text };
    const setting = {
      setDesc: () => setting,
      addText: (build: (t: unknown) => void) => { build(text); return setting; },
      addButton: (build: (b: unknown) => void) => { build(button); return setting; },
    };
    (definitions.find((item) => (item as { name?: string }).name === "Model") as unknown as { render: (s: unknown) => void }).render(setting);

    await click();
    picked.choose?.({ id: "picked/model" });
    expect(setControlValue).toHaveBeenCalledTimes(1);

    await click();
    expect(picked.opened).toBe(2);
    edited = "ollama";
    picked.choose?.({ id: "picked/model" });
    expect(setControlValue).toHaveBeenCalledTimes(1);
  });
});
