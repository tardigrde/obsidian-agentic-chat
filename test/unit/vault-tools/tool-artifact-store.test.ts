import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { ToolArtifactStore } from "../../../src/artifacts/tool-artifact-store";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";

describe("ToolArtifactStore", () => {
  it("locates plugin artifacts from the plugin dir or vault config dir (#783)", () => {
    const app = { vault: { configDir: ".config" } } as unknown as App;
    const plugin = (manifest: { id: string; dir?: string }) => ({ manifest }) as never;
    expect(ToolArtifactStore.forPlugin(app, plugin({ id: "my-plugin" })).artifactPath("art-1")).toBe(
      ".config/plugins/my-plugin/artifacts/art-1.txt",
    );
    expect(ToolArtifactStore.forPlugin(app, plugin({ id: "my-plugin", dir: "Custom/Plugins/My" })).artifactPath("art-1")).toBe(
      "Custom/Plugins/My/artifacts/art-1.txt",
    );
  });

  it("returns the vault path of a valid artifact id from its own folder, and none for an invalid one (#783)", () => {
    const adapter = new MemoryAdapter();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts");
    expect(store.artifactPath("art-1")).toBe(".obsidian/plugins/agentic-chat/artifacts/art-1.txt");
    expect(store.artifactPath(" art-1 ")).toBe(".obsidian/plugins/agentic-chat/artifacts/art-1.txt");
    for (const id of ["bad/id", "..", "bad id", "", "   "]) expect(store.artifactPath(id)).toBeUndefined();
  });

  it("writes and reads plugin-managed artifacts through the DataAdapter", async () => {
    const adapter = new MemoryAdapter();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts");

    const metadata = await store.writeArtifact({
      label: "Team Docs: jira_search",
      sourceToolName: "mcp__team_docs__call_readonly_tool",
      text: "large result",
      contentType: "application/json",
    });
    const read = await store.readArtifact(metadata.id);

    expect(metadata).toMatchObject({
      label: "Team Docs: jira_search",
      sourceToolName: "mcp__team_docs__call_readonly_tool",
      contentType: "application/json",
      charLength: "large result".length,
    });
    expect(read).toEqual({ metadata, text: "large result" });
    expect(await adapter.exists(".obsidian/plugins/agentic-chat/artifacts")).toBe(true);
  });

  it("persists optional dedupe metadata and finds artifacts by dedupe key", async () => {
    const adapter = new MemoryAdapter();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts");

    const metadata = await store.writeArtifact({
      label: "Source: Research Doc",
      sourceToolName: "agentic-chat.source-import",
      text: "source text",
      contentType: "text/markdown",
      dedupKey: "source:https://example.com/research:abc123",
      sourceUrl: "https://example.com/research",
      sourceKind: "web",
      sourceTextHash: "abc123",
    });

    await expect(store.findArtifactByDedupKey("source:https://example.com/research:abc123")).resolves.toEqual({
      metadata,
      text: "source text",
    });
    await expect(store.findArtifactBySourceTextHash("abc123")).resolves.toEqual({
      metadata,
      text: "source text",
    });
    await expect(store.findArtifactByDedupKey("source:missing")).resolves.toBeNull();
    await expect(store.findArtifactBySourceTextHash("missing")).resolves.toBeNull();
    await expect(store.listArtifacts()).resolves.toEqual([metadata]);
  });

  it("cleans up expired, excess, and orphaned artifact files", async () => {
    const adapter = new MemoryAdapter();
    let now = Date.UTC(2026, 5, 24, 12, 0, 0);
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts", {
      maxArtifactAgeMs: 1_000,
      maxArtifactCount: 2,
      now: () => now,
    });

    const old = await store.writeArtifact({ label: "old", sourceToolName: "tool", text: "old" });
    now += 500;
    const firstKept = await store.writeArtifact({ label: "first", sourceToolName: "tool", text: "first" });
    now += 500;
    const secondKept = await store.writeArtifact({ label: "second", sourceToolName: "tool", text: "second" });
    await adapter.write(".obsidian/plugins/agentic-chat/artifacts/orphan.txt", "orphan");
    now += 1_500;

    await store.cleanupArtifacts();

    await expect(store.readArtifact(old.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(firstKept.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(secondKept.id)).rejects.toThrow(/Not found/);
    expect(await adapter.exists(".obsidian/plugins/agentic-chat/artifacts/orphan.txt")).toBe(false);
  });

  it("keeps only the newest artifacts when count retention is exceeded", async () => {
    const adapter = new MemoryAdapter();
    let now = Date.UTC(2026, 5, 24, 12, 0, 0);
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts", {
      maxArtifactAgeMs: 60_000,
      maxArtifactCount: 2,
      now: () => now,
    });

    const first = await store.writeArtifact({ label: "first", sourceToolName: "tool", text: "first" });
    now += 1_000;
    const second = await store.writeArtifact({ label: "second", sourceToolName: "tool", text: "second" });
    now += 1_000;
    const third = await store.writeArtifact({ label: "third", sourceToolName: "tool", text: "third" });

    await expect(store.readArtifact(first.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(second.id)).resolves.toMatchObject({ text: "second" });
    await expect(store.readArtifact(third.id)).resolves.toMatchObject({ text: "third" });
  });

  it("keeps pinned artifacts during routine cleanup until they are explicitly unpinned", async () => {
    const adapter = new MemoryAdapter();
    let now = Date.UTC(2026, 5, 24, 12, 0, 0);
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts", {
      maxArtifactAgeMs: 1_000,
      maxArtifactCount: 1,
      now: () => now,
    });

    const pinned = await store.writeArtifact({ label: "pinned", sourceToolName: "tool", text: "pinned", pinned: true });
    now += 100;
    const old = await store.writeArtifact({ label: "old", sourceToolName: "tool", text: "old" });
    now += 600;
    const newest = await store.writeArtifact({ label: "newest", sourceToolName: "tool", text: "newest" });
    now += 500;

    await store.cleanupArtifacts();

    await expect(store.readArtifact(pinned.id)).resolves.toMatchObject({ text: "pinned" });
    await expect(store.readArtifact(old.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(newest.id)).resolves.toMatchObject({ text: "newest" });
    await expect(store.listArtifacts()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: pinned.id, pinned: true })]),
    );

    await expect(store.pinArtifact(pinned.id, false)).resolves.toMatchObject({ id: pinned.id, pinned: false });
    await store.cleanupArtifacts();

    await expect(store.readArtifact(pinned.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(newest.id)).resolves.toMatchObject({ text: "newest" });
  });

  it("prunes oldest unpinned artifacts when total byte retention is exceeded", async () => {
    const adapter = new MemoryAdapter();
    let now = Date.UTC(2026, 5, 24, 12, 0, 0);
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts", {
      maxArtifactAgeMs: 60_000,
      maxArtifactCount: 10,
      maxTotalArtifactBytes: 14,
      now: () => now,
    });

    const pinned = await store.writeArtifact({
      label: "pinned",
      sourceToolName: "tool",
      text: "pinned-10!",
      pinned: true,
    });
    now += 1_000;
    const oldest = await store.writeArtifact({ label: "oldest", sourceToolName: "tool", text: "old!" });
    now += 1_000;
    const middle = await store.writeArtifact({ label: "middle", sourceToolName: "tool", text: "mid!" });
    now += 1_000;
    const newest = await store.writeArtifact({ label: "newest", sourceToolName: "tool", text: "new!" });

    await store.cleanupArtifacts();

    await expect(store.readArtifact(pinned.id)).resolves.toMatchObject({ text: "pinned-10!" });
    await expect(store.readArtifact(oldest.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(middle.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(newest.id)).resolves.toMatchObject({ text: "new!" });
  });

  it("keeps artifacts referenced by saved sessions during routine cleanup", async () => {
    const adapter = new MemoryAdapter();
    let now = Date.UTC(2026, 5, 24, 12, 0, 0);
    const referencedIds = new Set<string>();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts", {
      maxArtifactAgeMs: 1_000,
      maxArtifactCount: 1,
      maxTotalArtifactBytes: 14,
      referencedArtifactIds: async () => referencedIds,
      now: () => now,
    });

    const referenced = await store.writeArtifact({ label: "referenced", sourceToolName: "tool", text: "referenced!" });
    referencedIds.add(referenced.id);
    now += 100;
    const old = await store.writeArtifact({ label: "old", sourceToolName: "tool", text: "old" });
    now += 600;
    const newest = await store.writeArtifact({ label: "newest", sourceToolName: "tool", text: "new" });
    now += 500;

    await store.cleanupArtifacts();

    await expect(store.readArtifact(referenced.id)).resolves.toMatchObject({ text: "referenced!" });
    await expect(store.readArtifact(old.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(newest.id)).resolves.toMatchObject({ text: "new" });

    referencedIds.clear();
    await store.cleanupArtifacts();

    await expect(store.readArtifact(referenced.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(newest.id)).resolves.toMatchObject({ text: "new" });
  });

  it("records UTF-8 byte length separately from character length", async () => {
    const adapter = new MemoryAdapter();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts", {
      maxTotalArtifactBytes: 100,
    });

    const metadata = await store.writeArtifact({ label: "unicode", sourceToolName: "tool", text: "ééé" });
    const read = await store.readArtifact(metadata.id);

    expect(metadata).toMatchObject({ charLength: 3, byteLength: 6 });
    expect(read.metadata).toMatchObject({ charLength: 3, byteLength: 6 });
  });

  it("deletes a single artifact and clears all artifact files on demand", async () => {
    const adapter = new MemoryAdapter();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), ".obsidian/plugins/agentic-chat/artifacts");
    const first = await store.writeArtifact({ label: "first", sourceToolName: "tool", text: "first" });
    const second = await store.writeArtifact({ label: "second", sourceToolName: "tool", text: "second" });
    await adapter.write(".obsidian/plugins/agentic-chat/artifacts/orphan.txt", "orphan");

    await expect(store.deleteArtifact(first.id)).resolves.toBe(true);
    await expect(store.deleteArtifact(first.id)).resolves.toBe(false);
    await expect(store.readArtifact(first.id)).rejects.toThrow(/Not found/);
    await expect(store.readArtifact(second.id)).resolves.toMatchObject({ text: "second" });

    await expect(store.clearArtifacts()).resolves.toBe(1);
    await expect(store.listArtifacts()).resolves.toEqual([]);
    expect(await adapter.exists(".obsidian/plugins/agentic-chat/artifacts/orphan.txt")).toBe(false);
  });

  it("keeps adapter calls small across repeated writes and lookups", async () => {
    const adapter = new MemoryAdapter();
    let calls = 0;
    const tracked = new Proxy(adapter.asDataAdapter(), {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls += 1;
          return (value as (...inner: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const store = new ToolArtifactStore(tracked, ".obsidian/plugins/agentic-chat/artifacts", {
      maxArtifactCount: 200,
    });

    for (let index = 0; index < 10; index += 1) {
      await store.writeArtifact({
        label: `artifact ${index}`,
        sourceToolName: "tool",
        text: `text ${index}`,
        dedupKey: `dedupe-${index}`,
      });
    }
    for (let index = 0; index < 10; index += 1) {
      await expect(store.findArtifactByDedupKey(`dedupe-${index}`)).resolves.toMatchObject({
        text: `text ${index}`,
      });
    }
    const listed = await store.listArtifacts();

    expect(listed).toHaveLength(10);
    expect(calls).toBeLessThan(150);
  });
});

describe("two stores over one folder (one per chat tab)", () => {
  it("does not delete an artifact the other tab wrote after its index was built", async () => {
    const adapter = new MemoryAdapter();
    const dir = ".obsidian/plugins/agentic-chat/artifacts";
    const tabA = new ToolArtifactStore(adapter.asDataAdapter(), dir);
    const tabB = new ToolArtifactStore(adapter.asDataAdapter(), dir);
    await tabB.writeArtifact({ label: "b1", sourceToolName: "t", text: "from b", contentType: "text/plain" });

    const fromA = await tabA.writeArtifact({ label: "a1", sourceToolName: "t", text: "from a", contentType: "text/plain" });
    await tabB.writeArtifact({ label: "b2", sourceToolName: "t", text: "from b again", contentType: "text/plain" });

    expect(await tabA.readArtifact(fromA.id)).toMatchObject({ text: "from a" });
    expect((await tabB.listArtifacts()).map((artifact) => artifact.label).sort()).toEqual(["a1", "b1", "b2"]);
  });
});

describe("artifact prune races and byte-limit protection", () => {
  it("A09-M5: keeps the artifact it just returned when referenced artifacts fill the byte limit", async () => {
    const adapter = new MemoryAdapter();
    const dir = ".obsidian/plugins/agentic-chat/artifacts";
    let now = Date.UTC(2026, 0, 1);
    const referencedIds = new Set<string>();
    const store = new ToolArtifactStore(adapter.asDataAdapter(), dir, {
      maxArtifactAgeMs: 60_000,
      maxArtifactCount: 10,
      maxTotalArtifactBytes: 10,
      referencedArtifactIds: async () => referencedIds,
      now: () => now,
    });

    const referenced = await store.writeArtifact({ label: "ref", sourceToolName: "t", text: "0123456789" });
    referencedIds.add(referenced.id);
    now += 1_000;
    const fresh = await store.writeArtifact({ label: "fresh", sourceToolName: "t", text: "new!" });

    await expect(store.readArtifact(fresh.id)).resolves.toMatchObject({ text: "new!" });
    await expect(store.readArtifact(referenced.id)).resolves.toMatchObject({ text: "0123456789" });
  });

  it("A08-M12: two concurrent prunes of the same stale artifact both resolve", async () => {
    const adapter = new MemoryAdapter();
    const dir = ".obsidian/plugins/agentic-chat/artifacts";
    let now = Date.UTC(2026, 0, 1);
    const writer = new ToolArtifactStore(adapter.asDataAdapter(), dir, { now: () => now });
    const old = await writer.writeArtifact({ label: "old", sourceToolName: "t", text: "old" });
    now += 1_000;
    const options = { maxArtifactAgeMs: 1, maxArtifactCount: 0, now: () => now };
    const first = new ToolArtifactStore(adapter.asDataAdapter(), dir, options);
    const second = new ToolArtifactStore(adapter.asDataAdapter(), dir, options);

    await expect(Promise.all([first.pruneArtifacts(), second.pruneArtifacts()])).resolves.toBeDefined();
    await expect(writer.readArtifact(old.id)).rejects.toThrow(/Not found/);
  });
});
