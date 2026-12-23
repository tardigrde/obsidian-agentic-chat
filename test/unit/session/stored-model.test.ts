import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../../src/session/jsonl";
import { StoredModelReader, getStoredModelSelection } from "../../../src/session/stored-model";
import { resolveChatModel } from "../../../src/agent/chat-model";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { FakeAdapter } from "../../support/fake-adapter";

const header = { type: "session", id: "s1", timestamp: "2026-12-21T00:00:00.000Z", cwd: "", version: 3 } as unknown as SessionEntry;
const change = (id: string, parentId: string | null, modelId: string): SessionEntry =>
  ({ type: "model_change", id, parentId, timestamp: "2026-12-21T00:00:01.000Z", provider: "openrouter", modelId }) as SessionEntry;

describe("StoredModelReader (#782)", () => {
  it("reuses the last answer until an append or a leaf move changes the branch", () => {
    const reader = new StoredModelReader();
    const getStoredModelSelection = (e: SessionEntry[], leaf: string) => reader.read(e, leaf);
    const entries: SessionEntry[] = [header, change("a", null, "model-a")];
    const first = getStoredModelSelection(entries, "a");
    expect(first.model?.modelId).toBe("model-a");
    expect(getStoredModelSelection(entries, "a")).toBe(first);

    entries.push(change("b", "a", "model-b"));
    expect(getStoredModelSelection(entries, "b").model?.modelId).toBe("model-b");
    // A rewind moves the leaf back: the older choice is the stored one again.
    expect(getStoredModelSelection(entries, "a").model?.modelId).toBe("model-a");
  });
});

describe("per-chat model edge cases (#782 review)", () => {
  it("an old session with only assistant replies stores no model, so it follows the current default", () => {
    const reply = {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-12-21T00:00:02.000Z",
      message: { role: "assistant", provider: "openrouter", model: "old/model", content: [], timestamp: 0 },
    } as unknown as SessionEntry;
    const stored = getStoredModelSelection([header, reply], "m1");
    expect(stored.model).toBeNull();
    const settings = { ...DEFAULT_SETTINGS, provider: "openrouter" as const, openrouterApiKey: "k", openrouterModel: "new/default" };
    expect(resolveChatModel(settings, stored).modelId).toBe("new/default");
    // A model_change on the branch is the chat's own model again.
    expect(getStoredModelSelection([header, change("c", null, "picked/model"), { ...reply, parentId: "c" } as SessionEntry], "m1").model?.modelId).toBe("picked/model");
  });

  it("a chat on the default profile without a key is not lost: the send asks for the key", () => {
    const settings = { ...DEFAULT_SETTINGS, provider: "openrouter" as const, openrouterApiKey: "", openrouterModel: "default/model" };
    const resolved = resolveChatModel(settings, { model: { provider: "openrouter", modelId: "default/model" } });
    expect(resolved).toEqual({ profileId: "openrouter", provider: "openrouter", modelId: "default/model", thinkingLevel: settings.thinkingLevel });
    const other = resolveChatModel(settings, { model: { provider: "openrouter", modelId: "other/model" } });
    expect(other.modelId).toBe("other/model");
    expect(other.lost).toBeUndefined();
  });

  it("a rewrite does not invent an effort for a session that never stored one", async () => {
    const adapter = new FakeAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.createSession({ provider: "openrouter", modelId: "x/y", thinkingLevel: "low" });
    const path = info.path;
    const kept = (adapter.files.get(path) ?? "").split("\n").filter((line) => !line.includes('"thinking_level_change"')).join("\n");
    adapter.files.set(path, kept);
    await sm.loadSession(path);
    await sm.rewriteMessages([{ role: "user", content: "hi", timestamp: 1 } as never]);
    const entries = parseSessionEntries(adapter.files.get(path) ?? "");
    expect(entries.some((entry) => entry.type === "thinking_level_change")).toBe(false);
    expect(getStoredModelSelection(entries).thinkingLevel).toBeUndefined();
  });
});

describe("effort of a chat with a stored model and no stored effort (#806 review)", () => {
  it("follows its own profile, not the default profile", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      thinkingLevel: "low" as const,
      defaultProfile: "work",
      profiles: {
        work: { name: "Work", provider: "openai-compatible" as const, baseUrl: "https://w.example/v1", baseUrlCredentials: "", apiFormat: "chat-completions" as const, apiKey: "k", model: "m", contextWindow: 0, thinkingLevel: "high" as const },
      },
    };
    expect(resolveChatModel(settings, { model: { provider: "ollama", modelId: "llama-x" } }).thinkingLevel).toBe("low");
    expect(resolveChatModel(settings, null).thinkingLevel).toBe("high");
  });
});
