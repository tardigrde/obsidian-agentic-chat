import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { AgenticChatSettingTab } from "../../../src/settings";
import { healField, normalizeWrite } from "../../../src/settings-engine";
import { DEFAULT_SETTINGS, mergeSettings, settingsField, settingsLoadProblems } from "../../../src/settings-schema";
import { healMcpServerState } from "../../../src/mcp/settings";
import { isHostAllowedByAllowlist } from "../../../src/tools/web-allowlist";

/**
 * #595 schema-driven settings: the load (heal) and the settings tab (write gate)
 * apply one rule per field. Each case is a place where they disagreed.
 */

type Settings = typeof DEFAULT_SETTINGS;

function tabFor(settings: Settings): AgenticChatSettingTab {
  const plugin = {
    settings,
    settingsStore: {
      save: async () => undefined,
      update: async (mutator: (current: Settings) => boolean | void) => mutator(settings) !== false,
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
  return new AgenticChatSettingTab({ vault: { configDir: ".obsidian" } } as unknown as App, plugin as never);
}

describe("load never widens access", () => {
  it("keeps an allowlist with only unknown tokens instead of loading it as empty (= every host)", () => {
    expect(mergeSettings({ web: { allowedHosts: "intranet/docs" } } as never).web.allowedHosts).toBe("intranet/docs");
  });

  it("still cleans a valid allowlist on load", () => {
    expect(mergeSettings({ web: { allowedHosts: " Example.com,  example.com *.Wiki.org" } } as never).web.allowedHosts).toBe(
      "example.com,*.wiki.org",
    );
  });
});

describe("a stored number follows the settings-tab range", () => {
  it("clamps a spend cap above the field's maximum, so the cap stays on", () => {
    expect(mergeSettings({ notifications: { costCapUsd: 5_000_000 } } as never).notifications.costCapUsd).toBe(1_000_000);
  });

  it("clamps a negative cap to 0 (the field's minimum)", () => {
    expect(mergeSettings({ notifications: { totalCapUsd: -3 } } as never).notifications.totalCapUsd).toBe(0);
  });

  it("clamps a context window above the field's maximum", () => {
    expect(mergeSettings({ openaiCompatibleContextWindow: 200_000_000 }).openaiCompatibleContextWindow).toBe(100_000_000);
  });

  it("rounds a sample rate written through the settings tab, as the load does", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    await tabFor(settings).setControlValue("observability.sampleRate", 50.6);
    expect(settings.observability.sampleRate).toBe(51);
  });

  it("clamps a spend cap written through the settings tab", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    await tabFor(settings).setControlValue("notifications.costCapUsd", -5);
    expect(settings.notifications.costCapUsd).toBe(0);
  });
});

describe("data a newer 1.x wrote survives the load", () => {
  it("keeps unknown keys nested in an MCP oauth record and knownTools items", () => {
    const healed = healMcpServerState(
      {
        enabled: true,
        oauth: { clientId: "cid", futureField: "keep-me" },
        knownTools: [{ name: "search", title: "S", readOnlyHint: true, newFlag: true }],
        futureTop: 1,
      } as never,
      "docs",
    );
    expect((healed.oauth as unknown as Record<string, unknown>).futureField).toBe("keep-me");
    expect((healed.knownTools[0] as unknown as Record<string, unknown>).newFlag).toBe(true);

    const merged = mergeSettings({
      plugins: {
        mcpState: {
          docs: {
            enabled: true,
            oauth: { clientId: "cid", newClaim: "keep" },
            knownTools: [{ name: "search", title: "S", readOnlyHint: false, newFlag: true }],
            topFuture: 1,
          },
        },
      },
    } as never);
    const docs = merged.plugins.mcpState.docs as unknown as Record<string, unknown>;
    const oauth = docs.oauth as Record<string, unknown>;
    const tool = (docs.knownTools as Array<Record<string, unknown>>)[0];
    expect(oauth.newClaim).toBe("keep");
    expect(tool?.newFlag).toBe(true);
    expect(docs.topFuture).toBe(1);
  });
});

describe("the write gate stores the canonical form", () => {
  it("applies the field normalize to a cleared noProxy, so it stores the form the load heal stores", () => {
    const field = settingsField("network.noProxy")!;
    // The load heal turns "" into the default bypass list; the write must store that same value.
    expect(normalizeWrite(field, "", DEFAULT_SETTINGS.network.noProxy)).toBe(healField(field, "", {}));
  });

  it("stores the normalize form for noProxy through the settings tab", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    await tabFor(settings).setControlValue("network.noProxy", "EXAMPLE.com, example.com");
    const healed = mergeSettings({ network: { noProxy: "EXAMPLE.com, example.com" } } as never).network.noProxy;
    expect(settings.network.noProxy).toBe(healed);
  });
});

describe("a stored value the settings tab refuses", () => {
  it("heals a plugins folder with an empty part to the default", () => {
    expect(mergeSettings({ plugins: { folder: "agents//plugins" } } as never).plugins.folder).toBe(DEFAULT_SETTINGS.plugins.folder);
  });
});

describe("data a newer 1.x wrote", () => {
  it("keeps an unknown key of a plugin MCP server record", () => {
    const merged = mergeSettings({
      plugins: { mcpState: { docs: { enabled: true, approval: "ask", futureField: { on: 1 } } } },
    } as never);
    expect((merged.plugins.mcpState.docs as unknown as Record<string, unknown>).futureField).toEqual({ on: 1 });
  });
});

describe("a load never sends more off-device", () => {
  it("loads a corrupt observability sample rate as 0 (export nothing), not the default of every turn", () => {
    expect(mergeSettings({ observability: { enabled: true, sampleRate: "" } } as never).observability.sampleRate).toBe(0);
    expect(mergeSettings({ observability: { enabled: true, sampleRate: null } } as never).observability.sampleRate).toBe(0);
    expect(mergeSettings({ observability: { enabled: true } } as never).observability.sampleRate).toBe(100);
  });
});

describe("a stored value that is not text, or a list with no host (review of #639)", () => {
  const allows = (allowlist: string, host: string) => isHostAllowedByAllowlist(host, allowlist);

  it("never loads a non-text allowlist as empty (every host), and the start notice names it", () => {
    for (const raw of [null, {}, [], 5, { hosts: "a.com" }]) {
      const merged = mergeSettings({ web: { enabled: true, allowedHosts: raw } } as never);
      expect(allows(merged.web.allowedHosts, "evil.example"), JSON.stringify(raw)).toBe(false);
      expect(settingsLoadProblems(merged).join("\n"), JSON.stringify(raw)).toMatch(/Allowed hosts/);
    }
  });

  it("reads a stored list of host names as the allowlist", () => {
    const merged = mergeSettings({ web: { allowedHosts: ["Corp.example.com", "*.wiki.org"] } } as never);
    expect(merged.web.allowedHosts).toBe("corp.example.com,*.wiki.org");
    expect(settingsLoadProblems(merged)).toEqual([]);
  });

  it("names non-text ignored paths and a non-text base URL in the start notice", () => {
    const merged = mergeSettings({ ignoredGlobs: null, openaiCompatibleBaseUrl: { url: "https://g.example/v1" } } as never);
    const notice = settingsLoadProblems(merged).join("\n");
    expect(notice).toMatch(/Ignored paths/);
    expect(notice).toMatch(/base URL/i);
    expect(merged.openaiCompatibleBaseUrl).not.toBe(DEFAULT_SETTINGS.openaiCompatibleBaseUrl);
  });

  it("refuses an allowlist with no host name, so a reload cannot turn it into every host", async () => {
    for (const raw of [",", " , ", ",,\n"]) {
      const merged = mergeSettings({ web: { enabled: true, allowedHosts: raw } } as never);
      expect(allows(merged.web.allowedHosts, "evil.example"), JSON.stringify(raw)).toBe(false);
      expect(settingsLoadProblems(merged).join("\n")).toMatch(/Allowed hosts/);
    }
    const settings = mergeSettings({ web: { allowedHosts: "a.example" } } as never);
    await tabFor(settings).setControlValue("web.allowedHosts", ",");
    expect(settings.web.allowedHosts).toBe("a.example");
  });
});
