import { describe, expect, it } from "vitest";
import type { App, DataAdapter } from "obsidian";
import { createDocumentTools } from "../../../src/tools/document-tools";
import { DOCUMENT_IMPORT_LIMITS } from "../../../src/retrieval/document-ingest";
import { noopArtifactStore } from "../../support/fake-adapter";

/** M8: a non-PDF file over the archive cap must be refused by stat, before any read (as the PDF branch does). */

describe("M8 non-PDF import size precheck", () => {
  it("refuses an over-cap EPUB by stat without reading its bytes", async () => {
    let reads = 0;
    const adapter = {
      stat: async () => ({ type: "file", ctime: 0, mtime: 0, size: DOCUMENT_IMPORT_LIMITS.maxArchiveBytes + 1 }),
      readBinary: async () => {
        reads += 1;
        return new ArrayBuffer(8);
      },
      read: async () => {
        reads += 1;
        return "not a zip";
      },
    } as unknown as DataAdapter;
    const [tool] = createDocumentTools({ vault: { adapter } } as unknown as App, noopArtifactStore, () => false);

    await expect(tool.execute("call-1", { path: "Book.epub" })).rejects.toThrow(/too large/i);
    expect(reads).toBe(0);
  });
});
