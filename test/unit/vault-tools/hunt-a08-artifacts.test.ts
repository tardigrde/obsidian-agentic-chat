import { describe, expect, it } from "vitest";
import { attempt, attemptAsync } from "../support/attempt";
import { ToolArtifactStore, type ToolArtifactMetadata, type ToolArtifactStoreLike } from "../../../src/artifacts/tool-artifact-store";
import { createArtifactTool } from "../../../src/artifacts/tool-artifact-tools";
import { SourceArtifactCache, sourceDedupKeys } from "../../../src/retrieval/source-ingest";
import { unwrapToolOutput } from "../../../src/tools/tool-output-wrapper";
import { FakeAdapter as MemoryAdapter } from "../../support/fake-adapter";

const DIR = ".obsidian/plugins/agentic-chat/artifacts";

function storeWith(text: string): ToolArtifactStoreLike {
  const metadata: ToolArtifactMetadata = {
    id: "artifact-1",
    label: "Test artifact",
    sourceToolName: "test-tool",
    contentType: "text/plain",
    createdAt: "2026-06-24T00:00:00.000Z",
    charLength: text.length,
  };
  return {
    async writeArtifact() {
      return metadata;
    },
    async readArtifact() {
      return { metadata, text };
    },
    async listArtifacts() {
      return [metadata];
    },
  };
}

describe("M24 cross-tab artifact index", () => {
  it("A08-M24: sees a peer store's artifact in list and dedupe after this store loaded its index", async () => {
    const adapter = new MemoryAdapter();
    const peer = new ToolArtifactStore(adapter.asDataAdapter(), DIR);
    const mine = new ToolArtifactStore(adapter.asDataAdapter(), DIR);

    // This tab uses its store first, so its in-memory index is now loaded.
    await expect(mine.listArtifacts()).resolves.toEqual([]);

    const written = await peer.writeArtifact({
      label: "peer",
      sourceToolName: "test",
      text: "peer text",
      dedupKey: "source:peer:1",
      sourceTextHash: "hash-1",
    });

    await expect(mine.listArtifacts()).resolves.toEqual([written]);
    await expect(mine.findArtifactByDedupKey("source:peer:1")).resolves.toMatchObject({ text: "peer text" });
  });
});

describe("M15 broken stored artifact", () => {
  it("A08-M15: re-imports fresh when the dedupe match's text file is missing", async () => {
    const adapter = new MemoryAdapter();
    const seedStore = new ToolArtifactStore(adapter.asDataAdapter(), DIR);
    const keys = await sourceDedupKeys("test:source", "hello artifact");
    const provenance = { dedupKey: keys.dedupKey, textHash: keys.textHash };
    const old = await seedStore.writeArtifact({
      label: "old",
      sourceToolName: "test",
      text: "old formatted text",
      dedupKey: keys.dedupKey,
      sourceTextHash: keys.textHash,
    });
    // The metadata survives; the text file is lost.
    adapter.files.delete(`${DIR}/${old.id}.txt`);

    const freshStore = new ToolArtifactStore(adapter.asDataAdapter(), DIR);
    const cache = new SourceArtifactCache<typeof provenance, { note: string }>();
    const outcome = await attemptAsync(() => cache.resolve(freshStore, {
      provenance,
      chunks: [],
      extraction: { note: "x" },
      citationLabel: "label",
      keys,
      artifactLabel: "label",
      sourceToolName: "test",
      contentType: "text/plain",
      sourceKind: "test",
      formatArtifactText: () => "fresh artifact text",
      parseProvenance: () => provenance,
    }));

    expect(outcome.error).toBeUndefined();
    const result = outcome.value as NonNullable<typeof outcome.value>;
    expect(result.duplicate).toBe(false);
    await expect(freshStore.readArtifact(result.metadata.id)).resolves.toMatchObject({ text: "fresh artifact text" });
  });
});

describe("M30 artifact search offsets", () => {
  it("A08-M30: reports offsets in the original text after İ characters", async () => {
    const tool = createArtifactTool(storeWith("İx İ target rest"));
    if (!tool) throw new Error("artifact tool missing");

    const result = await tool.execute("call-1", { action: "search", id: "artifact-1", query: "target" });
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";

    // "target" starts at character 5 of the original text.
    expect(text).toContain("offset 5, line 1");
  });
});

describe("A08-M38 artifact search cap", () => {
  it("marks the result as truncated when matches remain past the cap", async () => {
    const body = Array.from({ length: 25 }, () => "term").join(" ");
    const tool = createArtifactTool(storeWith(body));
    if (!tool) throw new Error("artifact tool missing");
    const result = await tool.execute("call-1", { action: "search", id: "artifact-1", query: "term" });
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toMatch(/Matches truncated|raise maxMatches/i);
    expect(result.details).toMatchObject({ truncated: true });
  });
});

describe("M33 artifact export over the wrapper budget", () => {
  it("A08-M33: returns the full requested JSON export, not a mid-string cut", async () => {
    const body = "a".repeat(60_000);
    const tool = createArtifactTool(storeWith(body));
    if (!tool) throw new Error("artifact tool missing");

    const result = await tool.execute("call-1", { action: "export", id: "artifact-1", format: "json", limit: 100_000 });
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    const read = attempt(() => JSON.parse(unwrapToolOutput(text)) as { text: string; truncated: boolean });
    expect(read.error).toBeUndefined();
    expect(read.value?.text).toBe(body);
    expect(read.value?.truncated).toBe(false);
    expect(result.details).toMatchObject({ returnedChars: 60_000 });
  });
});
