import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { createDocumentTools } from "../../../src/tools/document-tools";
import type { ToolArtifactStoreLike, ToolArtifactWriteInput } from "../../../src/artifacts/tool-artifact-store";

// Minimal DOMParser for the DOCX text extraction path used here.
class FakeDoc {
  constructor(private readonly markup: string) {}
  querySelectorAll(): Array<{ remove: () => void }> {
    return [];
  }
  getElementsByTagName(): Array<{ localName: string; textContent: string }> {
    return [...this.markup.matchAll(/<w:t>([^<]*)<\/w:t>/g)].map((match) => ({
      localName: "t",
      textContent: match[1] ?? "",
    }));
  }
  get body(): { textContent: string } {
    return { textContent: this.markup.replace(/<[^>]+>/g, " ") };
  }
}
(globalThis as unknown as { DOMParser: unknown }).DOMParser = class {
  parseFromString(markup: string) {
    return new FakeDoc(markup);
  }
};

function writeUint16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >> 8) & 0xff;
}
function writeUint32(bytes: Uint8Array, offset: number, value: number): void {
  writeUint16(bytes, offset, value & 0xffff);
  writeUint16(bytes, offset + 2, (value >> 16) & 0xffff);
}
function zipFixture(entries: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(value);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    writeUint32(local, 0, 0x04034b50);
    writeUint16(local, 4, 20);
    writeUint32(local, 18, data.length);
    writeUint32(local, 22, data.length);
    writeUint16(local, 26, nameBytes.length);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);
    const central = new Uint8Array(46 + nameBytes.length);
    writeUint32(central, 0, 0x02014b50);
    writeUint16(central, 4, 20);
    writeUint16(central, 6, 20);
    writeUint32(central, 20, data.length);
    writeUint32(central, 24, data.length);
    writeUint16(central, 28, nameBytes.length);
    writeUint32(central, 42, offset);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, entry) => sum + entry.length, 0);
  const eocd = new Uint8Array(22);
  writeUint32(eocd, 0, 0x06054b50);
  writeUint16(eocd, 8, locals.length);
  writeUint16(eocd, 10, locals.length);
  writeUint32(eocd, 12, centralSize);
  writeUint32(eocd, 16, offset);
  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
function binaryString(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
}

describe("M9 non-PDF import respects Stop", () => {
  it.fails("A08-M9: aborts instead of extracting and writing after Stop during the read", async () => {
    const zip = zipFixture({ "word/document.xml": "<root><w:t>Stopped import text.</w:t></root>" });
    let release!: () => void;
    let markRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      markRead = resolve;
    });
    const adapter = {
      read: async () => {
        markRead();
        await gate;
        return binaryString(zip);
      },
      stat: async () => ({ type: "file" as const, ctime: 0, mtime: 0, size: zip.length }),
    };
    const writes: ToolArtifactWriteInput[] = [];
    const store: ToolArtifactStoreLike = {
      async writeArtifact(input) {
        writes.push(input);
        return {
          id: "artifact-1",
          label: input.label,
          sourceToolName: input.sourceToolName,
          contentType: input.contentType ?? "text/plain",
          createdAt: "2026-06-24T00:00:00.000Z",
          charLength: input.text.length,
        };
      },
      async readArtifact() {
        throw new Error("not found");
      },
      async findArtifactByDedupKey() {
        return null;
      },
      async findArtifactBySourceTextHash() {
        return null;
      },
    };
    const app = { vault: { adapter } } as unknown as App;
    const tools = createDocumentTools(app, store, () => false);
    const tool = tools.find((candidate) => candidate.name === "import_document");
    if (!tool) throw new Error("import_document tool missing");

    const controller = new AbortController();
    const execution = (tool.execute as (...args: unknown[]) => Promise<unknown>)(
      "call-1",
      { path: "Docs/notes.docx" },
      controller.signal,
    );
    await readStarted;
    controller.abort();
    release();

    await expect(execution).rejects.toThrow(/stopped|abort/i);
    expect(writes).toHaveLength(0);
  });
});
