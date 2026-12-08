import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import AgenticChatPlugin from "../../src/main";
import { MemorySecretStore } from "../../src/secrets/secret-store";
import type { AgenticChatSettings } from "../../src/settings-schema";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../src/session/session-manager";
import { FakeApp } from "../helpers/fake-vault";
import { checkSessionSurvivesWrite } from "../helpers/session-survival";
import { FakeAdapter as MemoryAdapter } from "../support/fake-adapter";

/**
 * Upgrade lane (#290): load the data.json and session JSONL that each released
 * version wrote (captured with `npm run capture:release-fixtures -- <tag>`)
 * through HEAD's load path. Catches silent behavior changes (#284) and lost
 * secrets (#285) on upgrade.
 *
 * Settings go through the plugin's own `loadSettings` (not a copy of it), so a
 * change to the load order in src/main.ts is tested here too.
 */

const notices = vi.hoisted(() => [] as string[]);
vi.mock("../../src/ui/notifications", async (original) => ({
  ...(await original<typeof import("../../src/ui/notifications")>()),
  showNotice: (message: string) => {
    notices.push(message);
  },
  showErrorNotice: (message: string) => {
    notices.push(`error: ${message}`);
  },
}));
vi.mock("../../src/llm/pricing-cache", () => ({ initPricingCache: () => undefined }));

const RELEASES_DIR = path.join("test", "fixtures", "releases");
const releases = existsSync(RELEASES_DIR) ? readdirSync(RELEASES_DIR).sort() : [];

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

interface Loaded {
  settings: AgenticChatSettings;
  notices: string[];
  /** What the load wrote back to data.json; undefined when it did not save. */
  saved: Record<string, unknown> | undefined;
}

/** HEAD's real `loadSettings` over a stored data.json and a secret store. */
async function loadWithPlugin(stored: Record<string, unknown>, store: MemorySecretStore): Promise<Loaded> {
  notices.length = 0;
  const PluginCtor = AgenticChatPlugin as unknown as new () => AgenticChatPlugin;
  const plugin = new PluginCtor();
  const target = plugin as unknown as Record<string, unknown>;
  let saved: Record<string, unknown> | undefined;
  target.app = new FakeApp();
  target.secretStore = store;
  target.loadData = async () => structuredClone(stored);
  target.saveData = async (data: unknown) => {
    saved = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  };
  await plugin.loadSettings();
  return { settings: plugin.settings, notices: [...notices], saved };
}

describe("upgrade fixtures", () => {
  it("has at least one captured release", () => {
    expect(releases.length).toBeGreaterThan(0);
  });

  describe.each(releases)("from %s", (release) => {
    const dir = path.join(RELEASES_DIR, release);

    function freshStore(): MemorySecretStore {
      const store = new MemorySecretStore();
      for (const [id, value] of Object.entries(readJson(path.join(dir, "secrets.json")))) {
        if (typeof value === "string" && value) store.setSecret(id, value);
      }
      return store;
    }

    it("loads data.json without losing a secret or a retired-setting notice", async () => {
      const stored = readJson(path.join(dir, "data.json"));
      const approval = (stored.approval ?? {}) as Record<string, unknown>;
      const { notices, settings, saved } = await loadWithPlugin(stored, freshStore());

      expect(notices.filter((notice) => notice.startsWith("error:"))).toEqual([]);
      // The load saves the new shape at once, and never writes a secret into data.json.
      expect(saved).toBeDefined();
      expect(JSON.stringify(saved)).not.toContain("fixture-not-a-real-key");
      // Settings retired after this release are dropped, never carried forward.
      for (const key of [
        "temperature",
        "maxTokens",
        "maxNetworkRetries",
        "requestTimeoutMs",
        "systemPrompt",
        "maxParallelSubagents",
      ] as const) {
        expect(key in settings).toBe(false);
      }
      expect("thresholdPercent" in settings.compaction).toBe(false);
      expect("maxResults" in settings.web).toBe(false);
      expect("fetchCharLimit" in settings.web).toBe(false);
      if (typeof stored.systemPrompt === "string" && stored.systemPrompt !== "") {
        expect(notices.join("\n")).toContain("System prompt setting was removed");
      }
      // Every secret the release stored still reaches runtime settings.
      expect(settings.openrouterApiKey).toBe("fixture-not-a-real-key");
      // Retired settings the release persisted are reported, never dropped silently.
      if ("workingDirs" in approval) {
        expect(notices.join("\n")).toContain("Working directories were removed");
      }
      if (["plan", "ask", "agent"].includes(String(stored.mode))) {
        expect(notices.join("\n")).toContain("mode was removed");
      }
      // Mode is runtime-only now; a stored mode never round-trips.
      expect("mode" in settings).toBe(false);
    });

    it("is stable after the first save: a second load has no notices, the same settings, and the same file", async () => {
      const store = freshStore();
      const first = await loadWithPlugin(readJson(path.join(dir, "data.json")), store);
      const second = await loadWithPlugin(first.saved ?? {}, store);

      expect(second.notices).toEqual([]);
      expect(second.settings).toEqual(first.settings);
      expect(second.saved).toEqual(first.saved);
    });

    it("replays the captured session through HEAD's session manager", async () => {
      // The capture spec writes exactly this conversation; assert it literally,
      // not with the parser under test.
      const file = "fixture.jsonl";
      const content = readFileSync(path.join(dir, "sessions", file), "utf8");
      const adapter = new MemoryAdapter();
      await adapter.mkdir("sessions");
      await adapter.write(`sessions/${file}`, content);
      const manager = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:fixture", new SessionWriteRegistry());

      const listed = await manager.listSessions();
      expect(listed.map((info) => info.path)).toContain(`sessions/${file}`);
      await manager.loadSession(`sessions/${file}`);
      const context = manager.buildSessionContext();
      expect(context.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
      expect(JSON.stringify(context.messages[0])).toContain("Summarize Projects/plan.md");
      expect(JSON.stringify(context.messages[3])).toContain("The plan is to ship.");
      expect(context.model).toEqual({ provider: "openrouter", modelId: "anthropic/claude-sonnet-4" });
      expect(context.thinkingLevel).toBe("low");
    });

    it("keeps every entry the release wrote after HEAD appends to the session and rewinds it", async () => {
      const report = await checkSessionSurvivesWrite(readFileSync(path.join(dir, "sessions", "fixture.jsonl"), "utf8"));
      expect(report.messages).toBeGreaterThan(0);
      expect(report.lost).toEqual([]);
      expect(report.transcriptKept).toBe(true);
    });
  });
});

/**
 * Real sessions (owner 2026-12-07): two of the owner's sessions from
 * 1.0.0-rc.12, structure only (`scripts/lib/sanitize-session.mjs`: every text
 * replaced). They hold what a capture spec does not write: a compaction, file
 * checkpoints, diagnostics, subagent and MCP calls, hundreds of entries.
 */
const REAL_DIR = path.join("test", "fixtures", "real-sessions");
const realSessions = existsSync(REAL_DIR) ? readdirSync(REAL_DIR).filter((file) => file.endsWith(".jsonl")).sort() : [];

describe("real sessions (structure only)", () => {
  it("has the compacted and the every-entry-type session", () => {
    expect(realSessions).toEqual(["compacted.jsonl", "every-entry-type.jsonl"]);
  });

  it.each(realSessions)("%s loads, and HEAD keeps every entry after it appends and rewinds", async (file) => {
    const report = await checkSessionSurvivesWrite(readFileSync(path.join(REAL_DIR, file), "utf8"));
    expect(report.types.compaction).toBe(1);
    expect(report.messages).toBeGreaterThan(5);
    expect(report.lost).toEqual([]);
    expect(report.transcriptKept).toBe(true);
  });
});
