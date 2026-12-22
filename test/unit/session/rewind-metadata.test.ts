import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { parseSessionEntries } from "../../../src/session/jsonl";
import { ObsidianSessionManager, SessionWriteRegistry } from "../../../src/session/session-manager";
import { FakeAdapter } from "../../support/fake-adapter";

const reply = (model: string): AgentMessage =>
  ({ role: "assistant", content: [{ type: "text", text: model }], provider: "openrouter", model, stopReason: "stop", timestamp: 1 }) as unknown as AgentMessage;

describe("a rewind of a chat that never stored a model pick", () => {
  it("keeps following its replies instead of pinning the last one", async () => {
    const adapter = new FakeAdapter();
    const sm = new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "vault:test", new SessionWriteRegistry());
    const info = await sm.createSession({ provider: "openrouter", modelId: "x/y", thinkingLevel: "off" });
    // An old file: no model_change entry, only replies.
    const lines = (adapter.files.get(info.path) ?? "").trimEnd().split("\n").filter((line) => !line.includes('"model_change"') && !line.includes('"thinking_level_change"'));
    adapter.files.set(info.path, `${lines.join("\n")}\n`);
    await sm.loadSession(info.path);
    await sm.appendMessage(reply("first/model"));
    await sm.appendMessage(reply("last/model"));

    await sm.rewriteMessages([], { rewindTo: 1 });

    const entries = parseSessionEntries(adapter.files.get(info.path) ?? "");
    expect(entries.filter((entry) => entry.type === "model_change")).toHaveLength(0);
    expect(sm.buildSessionContext().model?.modelId).toBe("first/model");
  });
});
