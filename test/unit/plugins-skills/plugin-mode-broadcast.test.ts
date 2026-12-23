import { describe, expect, it, vi } from "vitest";
import { FakeApp } from "../../helpers/fake-vault";
import AgenticChatPlugin from "../../../src/main";
import { ChatView } from "../../../src/ui/chat-view";
import { PluginService } from "../../../src/plugins/service";
import type { App } from "obsidian";

vi.mock("../../../src/llm/pricing-cache", () => ({
  initPricingCache: () => undefined,
}));

/** A loaded plugin with one open chat view whose mode refresh is counted. */
async function loadedPlugin(
  stored: Record<string, unknown> | null = null,
): Promise<{
  plugin: AgenticChatPlugin;
  refresh: ReturnType<typeof vi.fn>;
  repaint: ReturnType<typeof vi.fn>;
  saved: Record<string, unknown>[];
  streaming: { value: boolean };
  preparing: { value: boolean };
}> {
  const app = new FakeApp();
  const refresh = vi.fn();
  const repaint = vi.fn();
  const streaming = { value: false };
  const preparing = { value: false };
  const view = Object.assign(Object.create(ChatView.prototype), {
    refreshModeFromSettings: refresh,
    syncControls: repaint,
    isStreaming: () => streaming.value,
    isTurnInFlight: () => streaming.value || preparing.value,
  });
  const workspace = app.workspace as unknown as Record<string, unknown>;
  workspace.on = () => undefined;
  workspace.getLeavesOfType = () => [{ view }];
  (app.vault as unknown as { on: () => void }).on = () => undefined;
  (app as unknown as { secretStorage: unknown }).secretStorage = {
    getSecret: () => "",
    setSecret: () => undefined,
  };
  const PluginCtor = AgenticChatPlugin as unknown as new () => AgenticChatPlugin;
  const plugin = new PluginCtor();
  const target = plugin as unknown as Record<string, unknown>;
  target.app = app;
  target.manifest = { id: "agentic-chat", dir: ".obsidian/plugins/agentic-chat" };
  target.loadData = async () => stored;
  const saved: Record<string, unknown>[] = [];
  target.saveData = async (data: Record<string, unknown>) => {
    saved.push(structuredClone(data));
  };
  for (const method of ["registerView", "registerObsidianProtocolHandler", "addRibbonIcon", "addCommand", "addSettingTab", "registerEvent"]) {
    target[method] = () => undefined;
  }
  const service = new PluginService(app as unknown as App, () => plugin.settings, () => plugin.saveSettings());
  service.ensureMySkillsMaterialized = async () => false;
  target.pluginService = service;
  await plugin.onload();
  refresh.mockClear();
  repaint.mockClear();
  return { plugin, refresh, repaint, saved, streaming, preparing };
}

describe("newer settings format", () => {
  it("keeps a newer data.json untouched and refuses to save defaults over it", async () => {
    const { plugin, saved } = await loadedPlugin({ settingsVersion: 2, openrouterModel: "future/model" });

    expect(plugin.settings.openrouterModel).toBe("deepseek/deepseek-v4.1-flash");
    expect(saved).toEqual([]);
    await expect(plugin.saveSettings()).rejects.toThrow(/newer version/i);
  });
});

describe("runtime mode", () => {
  it("starts in Safe even when an old data.json stored a mode", async () => {
    const { plugin, saved } = await loadedPlugin({ mode: "yolo" });

    expect(plugin.mode).toBe("safe");
    expect(saved.length).toBeGreaterThan(0);
    expect("mode" in saved[0]).toBe(false);
  });

  it("never saves a switch to YOLO: a settings save writes no mode, and the next start is Safe", async () => {
    const { plugin, saved } = await loadedPlugin();
    const before = saved.length;
    expect(plugin.setMode("yolo")).toBe(true);
    await Promise.resolve();
    // The switch itself writes nothing with a mode in it.
    expect(saved.slice(before).every((data) => !("mode" in data))).toBe(true);

    await plugin.saveSettings();

    expect(saved.length).toBeGreaterThan(before);
    expect(saved.every((data) => !("mode" in data))).toBe(true);
    const restarted = await loadedPlugin(saved.at(-1));
    expect(restarted.plugin.mode).toBe("safe");
  });

  it("refreshes every open chat view and notifies listeners once on a mode change", async () => {
    const { plugin, refresh } = await loadedPlugin();
    const listener = vi.fn();
    plugin.onModeChange(listener);

    expect(plugin.setMode("yolo")).toBe(true);

    expect(plugin.mode).toBe("yolo");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("yolo");
  });

  it("does not refresh or notify when the mode already matches", async () => {
    const { plugin, refresh } = await loadedPlugin();
    const listener = vi.fn();
    plugin.onModeChange(listener);

    expect(plugin.setMode("safe")).toBe(false);

    expect(refresh).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  it("refuses a mode change while any view is streaming", async () => {
    const { plugin, refresh, streaming } = await loadedPlugin();
    streaming.value = true;

    expect(plugin.setMode("yolo")).toBe(false);

    expect(plugin.mode).toBe("safe");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refuses a mode change while any view has a turn preparing before streaming (A05-M1)", async () => {
    const { plugin, refresh, preparing } = await loadedPlugin();
    preparing.value = true;

    expect(plugin.setMode("yolo")).toBe(false);

    expect(plugin.mode).toBe("safe");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("stops notifying a listener after it unsubscribes", async () => {
    const { plugin } = await loadedPlugin();
    const listener = vi.fn();
    const unsubscribe = plugin.onModeChange(listener);
    unsubscribe();

    plugin.setMode("yolo");

    expect(listener).not.toHaveBeenCalled();
  });

  it("turning the Auto experiment off ends Auto, also during a turn, and tells every chat", async () => {
    const { plugin, refresh, streaming } = await loadedPlugin({ experiments: { "auto-mode": true } });
    const listener = vi.fn();
    plugin.onModeChange(listener);
    expect(plugin.setMode("auto")).toBe(true);
    streaming.value = true;

    plugin.settings.experiments["auto-mode"] = false;
    await plugin.saveSettings();

    expect(plugin.mode).toBe("safe");
    expect(listener).toHaveBeenLastCalledWith("safe");
    expect(refresh).toHaveBeenCalled();
  });

  it("turning the experiment off ends Auto even when the save fails: the setting is off from then on", async () => {
    const { plugin } = await loadedPlugin({ experiments: { "auto-mode": true } });
    plugin.setMode("auto");
    (plugin as unknown as { saveData: () => Promise<void> }).saveData = async () => {
      throw new Error("disk full");
    };
    const saving = plugin.settingsStore.update((settings) => void (settings.experiments["auto-mode"] = false));
    await expect(saving).rejects.toThrow("disk full");
    expect([plugin.settings.experiments["auto-mode"], plugin.mode]).toEqual([false, "safe"]);
  });

  it("refuses Auto while its experiment is off", async () => {
    const { plugin, refresh } = await loadedPlugin();
    expect(plugin.setMode("auto")).toBe(false);
    expect(plugin.mode).toBe("safe");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a settings save repaints the control and keeps 'Allow in this chat'", async () => {
    // refreshModeFromSettings also clears the chat grants in Safe, so a save must not call it.
    const { plugin, refresh, repaint } = await loadedPlugin();
    await plugin.saveSettings();
    expect(repaint).toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a chat view that fails to refresh does not lose a settings save or a mode change, and the next view still follows", async () => {
    const { plugin, refresh, repaint, saved } = await loadedPlugin({ experiments: { "auto-mode": true } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const view of [refresh, repaint]) {
      view.mockImplementation(() => {
        throw new Error("view is gone");
      });
    }
    const next = { refreshModeFromSettings: vi.fn(), syncControls: vi.fn() };
    const workspace = plugin.app.workspace as unknown as { getLeavesOfType: () => { view: unknown }[] };
    const [broken] = workspace.getLeavesOfType();
    workspace.getLeavesOfType = () => [broken, { view: Object.assign(Object.create(ChatView.prototype), next, { isTurnInFlight: () => false }) }];
    const before = saved.length;

    expect(plugin.setMode("auto")).toBe(true);
    await plugin.saveSettings();

    expect(plugin.mode).toBe("auto");
    expect(saved).toHaveLength(before + 1);
    expect([next.refreshModeFromSettings.mock.calls.length, next.syncControls.mock.calls.length]).toEqual([1, 1]);
  });

  it("a settings save keeps Auto while its experiment is on, and never writes the mode", async () => {
    const { plugin, saved } = await loadedPlugin({ experiments: { "auto-mode": true } });
    plugin.setMode("auto");
    await plugin.saveSettings();
    expect(plugin.mode).toBe("auto");
    expect(saved.every((data) => !("mode" in data))).toBe(true);
  });
});
