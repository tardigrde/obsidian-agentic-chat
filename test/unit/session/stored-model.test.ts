import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../../src/session/jsonl";
import { StoredModelReader } from "../../../src/session/stored-model";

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
