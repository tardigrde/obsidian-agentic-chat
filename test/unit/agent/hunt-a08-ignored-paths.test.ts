import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { AgentRuntimeResourceState } from "../../../src/agent/runtime-resource-state";
import { ReadMemo } from "../../../src/vault/read-memo";
import { fakeAdapter } from "../../support/fake-adapter";

describe("M6 ignored paths after a settings save", () => {
  it.fails("A08-M6: hides a newly ignored path without waiting for a turn-start reload", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.ignoredGlobs = "";
    const app = {
      vault: {
        configDir: ".obsidian",
        getFileByPath: () => null,
        getFiles: () => [],
        adapter: fakeAdapter({}),
      },
    } as unknown as App;
    const state = new AgentRuntimeResourceState({
      app,
      getSettings: () => settings,
      readMemo: new ReadMemo(),
      webFetch: async () => ({ status: 200, text: "", headers: {} }) as never,
      plugins: { peekLoaded: () => [] } as never,
    });

    await state.reload();
    expect(state.isPathIgnored("Private/secret.md")).toBe(false);

    // The settings tab mutates this live object and saves it; nothing
    // reloads runtime resources at save time. The next prompt context is
    // built from isPathIgnored before the turn-start reload runs.
    settings.ignoredGlobs = "Private/**";

    expect(state.isPathIgnored("Private/secret.md")).toBe(true);
  });
});
