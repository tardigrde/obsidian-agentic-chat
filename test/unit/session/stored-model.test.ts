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
  it("shows no fallback when the stored model is the default itself", () => {
    const settings = { ...DEFAULT_SETTINGS, provider: "openrouter" as const, openrouterApiKey: "", openrouterModel: "default/model" };
    const resolved = resolveChatModel(settings, { model: { provider: "openrouter", modelId: "default/model" } });
    expect(resolved).toEqual({ provider: "openrouter", modelId: "default/model", thinkingLevel: settings.thinkingLevel });
    const other = resolveChatModel(settings, { model: { provider: "openrouter", modelId: "other/model" } });
    expect(other.fallback).toEqual({ provider: "openrouter", modelId: "other/model" });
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
