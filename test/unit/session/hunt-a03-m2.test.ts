import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { FakeAdapter } from "../../support/fake-adapter";

const DEFAULTS = { provider: "openrouter", modelId: "x/y", thinkingLevel: "off" as const };

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

describe("A03-M2: second leaf delete identity", () => {
  it("a second leaf must not append to a session the first leaf deleted", async () => {
    const adapter = new FakeAdapter();
    const registry = new SessionWriteRegistry();
    const data = adapter.asDataAdapter();
    const leaf1 = new ObsidianSessionManager(data, "sessions", "vault:test", registry);
    const leaf2 = new ObsidianSessionManager(data, "sessions", "vault:test", registry);
    const info = await leaf2.createSession(DEFAULTS);
    await leaf2.appendMessage(userMessage("hello"));

    // Leaf 1 deletes the conversation leaf 2 still shows (shared adapter+registry, as in main.ts).
    await leaf1.deleteSession(info.path);
    expect(adapter.files.has(info.path)).toBe(false);

    // The deleted file must never be recreated without a header.
    await expect(leaf2.appendMessage(userMessage("post-delete"))).rejects.toThrow(/Session changed/);
    expect(adapter.files.has(info.path)).toBe(false);
  });
});
