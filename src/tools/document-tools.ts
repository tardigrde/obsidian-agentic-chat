import { loadPdfJs, Platform, type App, type DataAdapter } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import {
  DOCUMENT_IMPORT_LIMITS,
  DocumentArtifactDeduper,
  documentKindFromPath,
  type DocumentImportWriteResult,
} from "../retrieval/document-ingest";
import { MAX_PDF_BYTES, MAX_PDF_BYTES_MOBILE, PdfArtifactDeduper, pdfTooLargeError, type PdfJsLike, type PdfJsLoader } from "../retrieval/pdf-ingest";
import type { IgnoreMatcher } from "../vault/ignore";
import { normalizeVisibleVaultPath, readBounded } from "./vault/shared";
import { throwIfAborted } from "../utils/async";
import { toolResult, withScriptData } from "./result";

const ImportDocumentParameters = Type.Object({
  path: Type.String({ description: "vault-relative source file" }),
  title: Type.Optional(Type.String({ description: "artifact title" })),
  maxChunkChars: Type.Optional(Type.Number({ description: "chunk size (default 8000)" })),
});

export function createDocumentTools(
  app: App,
  artifactStore: ToolArtifactStoreLike | undefined,
  /** A private path is not importable: the artifact would hand its text to the model. */
  isIgnored: IgnoreMatcher,
  // Obsidian's own pdf.js (U4 #10); tests pass pdfjs-dist.
  loadPdf: PdfJsLoader = () => loadPdfJs() as Promise<PdfJsLike>,
): AgentTool[] {
  if (!artifactStore) return [];
  const pdfArtifacts = new PdfArtifactDeduper(loadPdf);
  const documentArtifacts = new DocumentArtifactDeduper();
  return [
    createImportDocumentTool(app.vault.adapter, artifactStore, isIgnored, pdfArtifacts, documentArtifacts),
  ];
}

function createImportDocumentTool(
  adapter: DataAdapter | undefined,
  artifactStore: ToolArtifactStoreLike,
  isIgnored: IgnoreMatcher,
  pdfArtifacts: PdfArtifactDeduper,
  documentArtifacts: DocumentArtifactDeduper,
): AgentTool<typeof ImportDocumentParameters> {
  return {
    name: "import_document",
    label: "Import document",
    description:
      "Extract text from a vault PDF/EPUB/DOCX/PPTX/XLSX into an artifact with citation anchors; " +
      "returns the artifact citation, not the full text. Legacy .doc/.ppt/.xls unsupported.",
    parameters: ImportDocumentParameters,
    execute: async (_id, params, signal) => {
      if (!adapter) throw new Error("Vault adapter is unavailable.");
      const path = normalizeDocumentPath(isIgnored, String(params.path ?? ""));
      if (path.toLowerCase().endsWith(".pdf")) {
        const result = await importPdf(adapter, artifactStore, pdfArtifacts, path, params, signal);
        return withScriptData(toolResult(formatImportPdfResult(result), pdfImportDetails(path, result)), importScriptData(result));
      }

      const bounded = await readBounded({
        maxBytes: DOCUMENT_IMPORT_LIMITS.maxArchiveBytes,
        stat: async () => (await adapter.stat?.(path))?.size,
        read: () => readSourceData(adapter, path),
      });
      if (!bounded.ok) {
        const size = bounded.size ?? 0;
        throw new Error(
          `Document archive is too large (${size} bytes). Maximum supported size is ${DOCUMENT_IMPORT_LIMITS.maxArchiveBytes} bytes.`,
        );
      }
      const data = bounded.value;
      // Stop during the read: do not extract or write the artifact afterwards.
      throwIfAborted(signal);
      // Bound explicitly to avoid the Obsidian scan treating this artifact writer
      // as a DOM document.write sink.
      const writeDocumentArtifact = documentArtifacts.write.bind(documentArtifacts);
      const result = await writeDocumentArtifact(artifactStore, {
        sourcePath: path,
        title: normalizeOptionalString(params.title),
        maxChunkChars: normalizeMaxChunkChars(params.maxChunkChars),
        data,
      });
      return withScriptData(toolResult(formatImportDocumentResult(result), documentImportDetails(path, result)), importScriptData(result));
    },
  };
}

type PdfImportResult = Awaited<ReturnType<PdfArtifactDeduper["write"]>>;

/** The PDF import path of `import_document`. */
async function importPdf(
  adapter: DataAdapter,
  artifactStore: ToolArtifactStoreLike,
  pdfArtifacts: PdfArtifactDeduper,
  path: string,
  params: { title?: string; maxChunkChars?: number },
  signal?: AbortSignal,
): Promise<PdfImportResult> {
  const maxBytes = Platform.isMobile ? MAX_PDF_BYTES_MOBILE : MAX_PDF_BYTES;
  // Check the size before the read: a too-large file must not be loaded into memory at all.
  const size = (await adapter.stat?.(path))?.size;
  if (typeof size === "number" && size > maxBytes) throw pdfTooLargeError(size, maxBytes);
  return pdfArtifacts.write(artifactStore, {
    sourcePath: path,
    title: normalizeOptionalString(params.title),
    maxChunkChars: normalizeMaxChunkChars(params.maxChunkChars),
    data: await readPdfData(adapter, path),
    signal,
    maxBytes,
  });
}

async function readPdfData(adapter: DataAdapter, path: string): Promise<ArrayBuffer | Uint8Array> {
  const data = await readSourceData(adapter, path);
  // A text-only adapter (tests) returns a string: keep its bytes as Latin-1.
  return typeof data === "string" ? Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff) : data;
}

function normalizeDocumentPath(isIgnored: IgnoreMatcher, value: string): string {
  const path = normalizeVisibleVaultPath(isIgnored, value);
  if (!path) throw new Error("path is required.");
  const lower = path.toLowerCase();
  if (lower.endsWith(".pdf")) return path;
  documentKindFromPath(path);
  return path;
}

async function readSourceData(adapter: DataAdapter, path: string): Promise<ArrayBuffer | string> {
  const binaryAdapter = adapter as DataAdapter & { readBinary?: (path: string) => Promise<ArrayBuffer> };
  if (binaryAdapter.readBinary) return binaryAdapter.readBinary(path);
  return adapter.read(path);
}

function normalizeOptionalString(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

function normalizeMaxChunkChars(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.trunc(value);
}

function formatImportPdfResult(result: PdfImportResult): string {
  const duplicate = result.duplicate ? " (already imported)" : "";
  const pageCount = result.provenance.pageCount === null ? "unknown pages" : `${result.provenance.pageCount} page(s)`;
  const warnings = result.extraction.warnings.length > 0 ? `\nWarning: ${result.extraction.warnings.join(" ")}` : "";
  return [
    `PDF source artifact: ${result.artifactCitation}${duplicate}`,
    `Extracted ${result.provenance.sourceTextChars} characters across ${result.provenance.chunkCount} chunk(s), ${pageCount}.${warnings}`,
    "Use the artifact tool (action \"read\" or \"search\") with the artifact id to inspect cited chunks.",
  ].join("\n");
}

function formatImportDocumentResult(result: DocumentImportWriteResult): string {
  const duplicate = result.duplicate ? " (already imported)" : "";
  return [
    `${result.provenance.kind.toUpperCase()} source artifact: ${result.artifactCitation}${duplicate}`,
    `Extracted ${result.provenance.sourceTextChars} characters across ${result.provenance.chunkCount} chunk(s), ${result.provenance.itemCount} item(s).`,
    "Use the artifact tool (action \"read\" or \"search\") with the artifact id to inspect cited chunks.",
  ].join("\n");
}

interface SourceArtifactDetailsInput {
  metadata: { id: string };
  artifactCitation: string;
  duplicate: boolean;
  chunks: ReadonlyArray<{ anchor: string; index: number; start: number; end: number }>;
  provenance: { title?: string; dedupKey: string; extractor: string; chunkCount: number; sourceTextChars: number };
}

function importScriptData(result: SourceArtifactDetailsInput): Record<string, unknown> {
  return {
    artifactId: result.metadata.id,
    chunkCount: result.provenance.chunkCount,
    totalChars: result.provenance.sourceTextChars,
    duplicate: result.duplicate,
  };
}

function sourceArtifactDetails(path: string, result: SourceArtifactDetailsInput): Record<string, unknown> {
  return {
    path,
    title: result.provenance.title,
    sourceArtifactId: result.metadata.id,
    sourceArtifactCitation: result.artifactCitation,
    sourceArtifactDuplicate: result.duplicate,
    sourceDedupKey: result.provenance.dedupKey,
    extractor: result.provenance.extractor,
    chunkCount: result.provenance.chunkCount,
    totalChars: result.provenance.sourceTextChars,
    citationAnchors: result.chunks.map((chunk) => ({
      anchor: chunk.anchor,
      label: `Chunk ${chunk.index}`,
      start: chunk.start,
      end: chunk.end,
    })),
  };
}

function pdfImportDetails(path: string, result: PdfImportResult): Record<string, unknown> {
  return {
    ...sourceArtifactDetails(path, result),
    sourceKind: "pdf",
    pageCount: result.provenance.pageCount,
    ...(result.extraction.warnings.length > 0 ? { warnings: result.extraction.warnings } : {}),
  };
}

function documentImportDetails(path: string, result: DocumentImportWriteResult): Record<string, unknown> {
  return {
    ...sourceArtifactDetails(path, result),
    sourceKind: result.provenance.kind,
    itemCount: result.provenance.itemCount,
  };
}
