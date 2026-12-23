import { describe, expect, it } from "vitest";
import { addProfile, defaultProfileId } from "../../../src/profile-settings";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { profileDefinitions } from "../../../src/settings-tab-profiles";

/** The two profile dropdowns, with a save that ends when the test says so. */
function openProfileRows() {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const work = addProfile(settings, "openai-compatible");
  let shown = "";
  let drawnAfterSave = false;
  let saved = false;
  let endSave: () => void = () => {};
  const host = {
    app: {},
    plugin: {
      settings,
      settingsStore: {
        update: (edit: (live: typeof settings) => unknown) => {
          edit(settings);
          return new Promise<void>((resolve) => { endSave = () => { saved = true; resolve(); }; });
        },
      },
    },
    editedProfileId: () => shown || defaultProfileId(settings),
    showProfile: (id: string) => { shown = id; drawnAfterSave = saved; },
    redraw: () => { drawnAfterSave = saved; },
  };
  const change = (name: string): ((id: string) => unknown) => {
    let onChange: (id: string) => unknown = () => {};
    const dropdown = { addOption: () => dropdown, setValue: () => dropdown, onChange: (run: typeof onChange) => { onChange = run; return dropdown; } };
    const setting = { setDesc: () => setting, addDropdown: (build: (d: unknown) => void) => { build(dropdown); return setting; }, addButton: () => setting };
    const item = profileDefinitions(settings, host as never).find((row) => (row as { name?: string }).name === name);
    (item as unknown as { render: (s: unknown) => void }).render(setting);
    return onChange;
  };
  return { work, host, change, endSave: () => endSave(), drawnAfterSave: () => drawnAfterSave };
}

describe("Default profile in Settings → Models (#806 CI)", () => {
  it("shows the new default after the save", async () => {
    const rows = openProfileRows();
    const saving = rows.change("Default profile")("openai-compatible");
    rows.endSave();
    await saving;
    expect(rows.host.editedProfileId()).toBe("openai-compatible");
    expect(rows.drawnAfterSave()).toBe(true);
  });

  it.each(["another profile", "the profile already shown"])("keeps %s picked under Edit profile while the default was being saved", async (which) => {
    const rows = openProfileRows();
    if (which === "the profile already shown") rows.host.showProfile(rows.work);
    const saving = rows.change("Default profile")("openai-compatible");
    rows.change("Edit profile")(rows.work);
    rows.endSave();
    await saving;
    expect(rows.host.editedProfileId()).toBe(rows.work);
    expect(rows.drawnAfterSave()).toBe(true);
  });
});
