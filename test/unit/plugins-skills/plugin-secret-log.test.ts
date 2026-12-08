import { afterEach, describe, expect, it, vi } from "vitest";
import AgenticChatPlugin from "../../../src/main";
import { ObsidianSecretStore } from "../../../src/secrets/secret-store";
import { FakeApp } from "../../helpers/fake-vault";

vi.mock("../../../src/llm/pricing-cache", () => ({
  initPricingCache: () => undefined,
}));

const LEGACY_KEY = "legacy-key-must-not-be-logged";

/** A plugin whose secret store refuses every write and echoes the value in its error (#493). */
function pluginWithEchoingStore(): AgenticChatPlugin {
  const app = new FakeApp();
  (app as unknown as { secretStorage: unknown }).secretStorage = {
    getSecret: () => "",
    setSecret: (_id: string, value: string) => {
      throw new Error(`cannot store ${value}`);
    },
  };
  const PluginCtor = AgenticChatPlugin as unknown as new () => AgenticChatPlugin;
  const plugin = new PluginCtor();
  const target = plugin as unknown as Record<string, unknown>;
  target.app = app;
  target.secretStore = new ObsidianSecretStore(app as never);
  target.loadData = async () => ({ openrouterApiKey: LEGACY_KEY });
  target.saveData = async () => undefined;
  return plugin;
}

describe("a legacy secret the store refuses (#493)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never reaches the console, not even through the error of the save that follows", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await pluginWithEchoingStore().loadSettings();

    const logged = [warn, error, log].flatMap((spy) => spy.mock.calls.flat()).map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ""}` : String(arg)));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain(LEGACY_KEY);
    expect(logged.join("\n")).toContain("agentic-chat-openrouter-api-key");
  });
});
