import { privatePathMessage } from "../../vault/private-rules";
import type { App, TFile } from "obsidian";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { IgnoreMatcher } from "../../vault/ignore";
import { normalizeVaultPath, pluginsFolderHit } from "../../vault/path";
import { pluginsFolderMessage } from "../../vault/private-rules";
import { findVaultFile, pathSuggestion } from "../../vault/path-lookup";
import type { ReadMemo } from "../../vault/read-memo";
import { truncateToolOutput } from "../../vault/truncate";
import { toolResult, untrustedToolResult } from "../result";

/** Largest file a vault scan will read into memory; larger files are skipped and counted. */
export const MAX_SEARCH_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Read a vault file only after its size is known to fit. One bound for every
 * scan/import path, so a huge log or archive is never buffered first.
 */
export async function readBounded<T>(options: {
  maxBytes: number;
  size?: number;
  stat?: () => Promise<number | undefined>;
  read: () => Promise<T>;
}): Promise<{ ok: true; value: T } | { ok: false; size?: number }> {
  const size = typeof options.size === "number" ? options.size : await options.stat?.();
  if (typeof size === "number" && Number.isFinite(size) && size > options.maxBytes) {
    return { ok: false, size };
  }
  return { ok: true, value: await options.read() };
}

export const TEXT_EXTENSIONS = new Set([
  "md", "txt", "json", "jsonl", "csv", "tsv", "yaml", "yml",
  "css", "js", "ts", "tsx", "jsx", "html", "xml",
]);

/**
 * Preview snapshots for `write`, keyed by path + proposed content. One store
 * per agent service, shared by the parent and child tool instances: a child's
 * precheck runs on the parent controller's tools while the child executes its
 * own instance, so the snapshot must outlive both.
 */
export type WritePreviewStore = Map<string, string | null>;

export interface VaultToolFactoryContext {
  app: App;
  isIgnored: IgnoreMatcher;
  memo?: ReadMemo;
  /** The configured plugins folder; the default one is protected either way. */
  pluginsFolder?: string;
  /** Shared `write` preview snapshots; a fresh map per tool instance when omitted. */
  previews?: WritePreviewStore;
}

export function normalizeVisibleVaultPath(isIgnored: IgnoreMatcher, path: string): string {
  const normalized = normalizeVaultPath(path);
  assertVisible(isIgnored, normalized);
  return normalized;
}

/**
 * A path a tool may change: visible, not the vault root (an empty path after
 * normalizing `.`, `@`, `./`), and not part of a plugins folder.
 */
export function normalizeMutablePath(isIgnored: IgnoreMatcher, pluginsFolder: string | undefined, path: string): string {
  const normalized = normalizeVisibleVaultPath(isIgnored, path);
  if (!normalized) throw new Error("Path is empty: name a file or folder inside the vault.");
  const folder = pluginsFolderHit(normalized, pluginsFolder);
  if (folder) throw new Error(pluginsFolderMessage(folder));
  return normalized;
}

export function getVisibleVaultFile(app: App, isIgnored: IgnoreMatcher, path: string): { path: string; file: TFile } {
  const normalized = normalizeVisibleVaultPath(isIgnored, path);
  const file = getVaultFile(app, normalized, isIgnored);
  // Canonical path: callers invalidate memo entries and report the file
  // under the path Obsidian indexed, not the spelling the model supplied.
  return { path: file.path, file };
}

export function getVaultFile(app: App, path: string, isIgnored: IgnoreMatcher): TFile {
  // Exact path first; NFC drift resolves only when a single file matches.
  const file = findVaultFile(app, path);
  if (file) return file;
  const base = `File not found: ${path}`;
  const suggestion = pathSuggestion(app, path, isIgnored);
  throw new Error(suggestion ? `${base}\nDid you mean "${suggestion}"?` : base);
}

/**
 * Reject access to a private path with an honest message (U4 #11, owner
 * decision): "not found" made the model conclude a folder was empty and
 * invited guessing. The model learns it is private, not what it holds.
 */
export function assertVisible(isIgnored: IgnoreMatcher, path: string): void {
  if (isIgnored(path)) throw new Error(privatePathMessage(path, isIgnored));
}

/** Strip edge slashes from adapter entries (loader parity: trimEdges). */
export function trimSlashes(entry: string): string {
  let start = 0;
  let end = entry.length;
  while (start < end && entry[start] === "/") start += 1;
  while (end > start && entry[end - 1] === "/") end -= 1;
  return entry.slice(start, end);
}

export function textResult(text: string, details: Record<string, unknown>): AgentToolResult<Record<string, unknown>> {
  return toolResult(truncateToolOutput(text), details);
}

export function untrustedTextResult(
  text: string,
  details: Record<string, unknown>,
  toolName?: string,
): AgentToolResult<Record<string, unknown>> {
  return untrustedToolResult(text, details, toolName);
}
