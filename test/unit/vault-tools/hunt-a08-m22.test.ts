import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import type { ToolArtifactStoreLike } from "../../../src/artifacts/tool-artifact-store";
import { createDocumentTools } from "../../../src/tools/document-tools";
import type { PdfJsLike } from "../../../src/retrieval/pdf-ingest";
import { FakeAdapter } from "../../support/fake-adapter";

// M22: extraction already computes the exact cut warning ("the rest is
// dropped with a warning", pdf-ingest MAX_PDF_TEXT_CHARS / MAX_PDF_PAGES).
// The import result must carry it instead of reporting a complete import.
function memoryStore(): ToolArtifactStoreLike {
  const artifacts = new Map<string, { metadata: never; text: string }>();
  let n = 0;
  return {
    async writeArtifact(input) {
      n += 1;
      const metadata = {
        id: `artifact-${n}`,
        label: input.label,
        sourceToolName: input.sourceToolName,
        contentType: input.contentType ?? "text/plain",
        createdAt: "2026-06-26T08:00:00.000Z",
        charLength: input.text.length,
        dedupKey: input.dedupKey,
        sourceKind: input.sourceKind,
        sourceTextHash: input.sourceTextHash,
      };
      artifacts.set(metadata.id, { metadata: metadata as never, text: input.text });
      return metadata;
    },
    async readArtifact(id) {
      const found = artifacts.get(id);
      if (!found) throw new Error("not found");
      return found as never;
    },
    async findArtifactByDedupKey() {
      return null;
    },
    async findArtifactBySourceTextHash() {
      return null;
    },
  } as ToolArtifactStoreLike;
}

describe("M22 truncated PDF import is reported as truncated", () => {
  it("import result names the page cap cut", async () => {
    const adapter = new FakeAdapter();
    adapter.seed("Research/long.pdf", "%PDF-1.7\n% fake bytes");
    const fakePdf: PdfJsLike = {
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 2_500,
          getPage: async () => ({
            getTextContent: async () => ({ items: [{ str: "Page text.", hasEOL: true }] }),
          }),
          destroy: async () => {},
        }),
      }),
    };
    const [tool] = createDocumentTools(
      { vault: { adapter: adapter.asDataAdapter() } } as unknown as App,
      memoryStore(),
      () => false,
      async () => fakePdf,
    );

    const result = await tool.execute("call-1", { path: "Research/long.pdf" });
    const first = result.content[0];
    expect(first?.type).toBe("text");
    const text = first?.type === "text" ? first.text : "";
    expect(text).toContain("first 2,000 of 2,500 pages");
  });
});
