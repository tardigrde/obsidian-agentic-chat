import { TFile, TFolder, type App } from "obsidian";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { IgnoreMatcher } from "../../vault/ignore";
import { normalizeFolderPath } from "../../vault/path";
import { privatePathMessage } from "../../vault/private-rules";
import { findVaultEntry, pathSuggestion } from "../../vault/path-lookup";
import { throwIfAborted } from "../../utils/async";
import { assertValidPattern, formatGrepMatches, grepContent, matchesFindPattern, type GrepMatch } from "../../vault/search";
import { MAX_SEARCH_FILE_BYTES, TEXT_EXTENSIONS, readBounded, untrustedTextResult } from "./shared";
import { withScriptData } from "../result";

type SearchKind = "both" | "files" | "content";

export interface VaultSearchParams {
  query: string;
  kind?: string;
  path?: string;
  caseSensitive?: boolean;
  regex?: boolean;
  maxResults?: number;
  maxMatches?: number;
  signal?: AbortSignal;
}

/** Search vault file names and text (`vault_inspect` action `search`). Ignored paths stay hidden. */
export async function searchVault(
  app: App,
  isIgnored: IgnoreMatcher,
  params: VaultSearchParams,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const query = params.query.trim();
  if (!query) throw new Error("search: provide a non-empty query.");
  throwIfAborted(params.signal);
  assertValidPattern(query, { regex: params.regex, caseSensitive: params.caseSensitive });

  const kind = normalizeSearchKind(params.kind);
  const rootPath = params.path ? normalizeFolderPath(params.path) : "";
  if (rootPath) assertSearchRoot(app, rootPath, isIgnored);
  const includeFiles = kind === "both" || kind === "files";
  const includeContent = kind === "both" || kind === "content";

  const fileResults = includeFiles
    ? findVaultFiles(app, isIgnored, query, rootPath, normalizeSearchCap(params.maxResults), {
        regex: params.regex,
        caseSensitive: params.caseSensitive,
      })
    : emptyFileSearch();
  const contentResults = includeContent
    ? await searchVaultContent(app, isIgnored, query, rootPath, {
        caseSensitive: params.caseSensitive,
        regex: params.regex,
        maxMatches: normalizeSearchCap(params.maxMatches),
        signal: params.signal,
      })
    : emptyContentSearch();

  const result = untrustedTextResult(formatSearchResults({ kind, fileResults, contentResults }), {
    query,
    kind,
    path: rootPath,
    fileCount: fileResults.count,
    fileTruncated: fileResults.truncated,
    contentCount: contentResults.matches.length,
    contentTruncated: contentResults.truncated,
    ...(contentResults.skipped > 0 ? { contentSkipped: contentResults.skipped } : {}),
  }, "vault_inspect");
  return withScriptData(result, {
    paths: [...new Set([...fileResults.matches, ...contentResults.matches.map((match) => match.path)])],
    files: fileResults.matches,
    matches: contentResults.matches.map((match) => ({ path: match.path, line: match.lineNumber, text: match.line, ...(match.zone ? { zone: match.zone } : {}) })),
    truncated: fileResults.truncated || contentResults.truncated,
    ...(contentResults.skipped > 0 ? { skipped: contentResults.skipped } : {}),
  });
}

const MAX_SEARCH_CAP = 1000;
const CONTENT_SEARCH_EXTENSIONS = [...TEXT_EXTENSIONS].sort((left, right) => left.localeCompare(right)).map((extension) => `.${extension}`).join(", ");

/** One cap rule for both search kinds: undefined is 100, NaN is 0, else clamped to [0, 1000]. */
function normalizeSearchCap(value: number | undefined): number {
  if (value === undefined) return 100;
  if (Number.isNaN(value)) return 0;
  return Math.min(Math.max(0, Math.trunc(value)), MAX_SEARCH_CAP);
}

/** What to tell the model when a cap cut the results: at the maximum, raising it does nothing. */
function moreHint(cap: "maxResults" | "maxMatches", shown: number): string {
  if (shown >= MAX_SEARCH_CAP) return "narrow the query";
  return cap === "maxResults" ? "raise maxResults for more" : "raise maxMatches or narrow the query";
}

function normalizeSearchKind(kind: string | undefined): SearchKind {
  if (kind === undefined || kind === "" || kind === "both") return "both";
  if (kind === "files" || kind === "content") return kind;
  throw new Error('search: kind must be "both", "files", or "content".');
}

/**
 * A search root is a folder or one note. A private path is blocked before any
 * lookup, so the answer does not tell whether it exists (like listFolder).
 */
function assertSearchRoot(app: App, path: string, isIgnored: IgnoreMatcher): void {
  if (isIgnored(path)) throw new Error(privatePathMessage(path, isIgnored));
  const entry = findVaultEntry(app, path);
  if (entry instanceof TFile || entry instanceof TFolder) return;
  const base = `Folder not found: ${path}`;
  const suggestion = pathSuggestion(app, path, isIgnored);
  throw new Error(suggestion ? `${base}\nDid you mean "${suggestion}"?` : base);
}

/** Whether `path` is `rootPath` or under it. NFC, so a macOS NFD spelling still matches. */
function isInScope(path: string, rootPath: string): boolean {
  if (!rootPath) return true;
  const target = path.normalize("NFC");
  const root = rootPath.normalize("NFC");
  return target === root || target.startsWith(`${root}/`);
}

function findVaultFiles(
  app: App,
  isIgnored: IgnoreMatcher,
  query: string,
  rootPath: string,
  maxResults: number,
  options: { regex?: boolean; caseSensitive?: boolean } = {},
): { matches: string[]; count: number; truncated: boolean } {
  const matches = app.vault
    .getFiles()
    .map((file) => file.path)
    .filter((path) => !isIgnored(path))
    .filter((path) => isInScope(path, rootPath))
    .filter((path) => matchesFindPattern(path, query, options))
    .sort((left, right) => left.localeCompare(right));
  const visible = matches.slice(0, maxResults);
  return { matches: visible, count: matches.length, truncated: matches.length > visible.length };
}

async function searchVaultContent(
  app: App,
  isIgnored: IgnoreMatcher,
  query: string,
  rootPath: string,
  options: { caseSensitive?: boolean; regex?: boolean; maxMatches: number; signal?: AbortSignal },
): Promise<{ matches: GrepMatch[]; truncated: boolean; skipped: number }> {
  const matches: GrepMatch[] = [];
  let skipped = 0;
  // Look for one match past the cap: hitting the cap exactly is not truncation.
  const limit = options.maxMatches;
  const wanted = limit + 1;
  for (const file of getSearchableFiles(app, rootPath, isIgnored)) {
    throwIfAborted(options.signal);
    let content: string;
    try {
      const bounded = await readBounded({
        maxBytes: MAX_SEARCH_FILE_BYTES,
        size: file.stat?.size,
        read: () => app.vault.cachedRead(file),
      });
      if (!bounded.ok) {
        skipped += 1;
        continue;
      }
      content = bounded.value;
    } catch {
      // A file can vanish (sync/external delete) between listing and reading:
      // skip it instead of failing the whole scan.
      skipped += 1;
      continue;
    }
    throwIfAborted(options.signal);
    matches.push(
      ...grepContent(file.path, content, query, {
        caseSensitive: options.caseSensitive,
        regex: options.regex,
        maxMatches: wanted - matches.length,
      }),
    );
    if (matches.length >= wanted) break;
  }
  return { matches: matches.slice(0, limit), truncated: matches.length > limit, skipped };
}

function emptyFileSearch(): { matches: string[]; count: number; truncated: boolean } {
  return { matches: [], count: 0, truncated: false };
}

function emptyContentSearch(): { matches: GrepMatch[]; truncated: boolean; skipped: number } {
  return { matches: [], truncated: false, skipped: 0 };
}

function formatSearchResults(options: {
  kind: SearchKind;
  fileResults: { matches: string[]; count: number; truncated: boolean };
  contentResults: { matches: GrepMatch[]; truncated: boolean; skipped: number };
}): string {
  const sections: string[] = [];
  if (options.kind === "both" || options.kind === "files") {
    const fileText = options.fileResults.matches.length === 0
      ? (options.fileResults.truncated ? "[File results truncated.]" : "No file name matches.")
      : options.fileResults.matches.join("\n") + (options.fileResults.truncated ? "\n\n[File results truncated.]" : "");
    sections.push(
      [
        `File name matches (${options.fileResults.count}, ${
          options.fileResults.truncated
            ? `first ${options.fileResults.matches.length} shown; ${moreHint("maxResults", options.fileResults.matches.length)}`
            : "all shown"
        }):`,
        fileText,
      ].join("\n"),
    );
  }
  if (options.kind === "both" || options.kind === "content") {
    sections.push(
      [
        options.contentResults.truncated
          ? `Content matches (first ${options.contentResults.matches.length} shown; more exist: ${moreHint("maxMatches", options.contentResults.matches.length)}):`
          : `Content matches (${options.contentResults.matches.length}, all shown):`,
        `${formatGrepMatches(options.contentResults.matches, options.contentResults.truncated)}${
          options.contentResults.skipped > 0 ? `\n\n[Skipped ${options.contentResults.skipped} unreadable file(s).]` : ""
        }\n\n[Content search covers only: ${CONTENT_SEARCH_EXTENSIONS}]`,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

function getSearchableFiles(app: App, rootPath: string, isIgnored: IgnoreMatcher): TFile[] {
  return app.vault
    .getFiles()
    .filter((file) => TEXT_EXTENSIONS.has(file.extension.toLowerCase()))
    .filter((file) => !isIgnored(file.path))
    .filter((file) => isInScope(file.path, rootPath))
    .sort((left, right) => left.path.localeCompare(right.path));
}
