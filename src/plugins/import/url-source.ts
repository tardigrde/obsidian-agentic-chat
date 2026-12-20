import {
  ARCHIVE_LIMITS,
  extractArchive,
  looksGzip,
  looksZip,
  type ArchiveKind,
  type FileTree,
} from "./archive";
import { reRootTree } from "./shared";
import { noticeSafeUrl } from "../../utils/url";
import { throwIfAborted, withTimeout } from "../../utils/async";

/** Cap on a single import download; extraction limits apply after this check. */
const MAX_DOWNLOAD_BYTES = ARCHIVE_LIMITS.totalBytes;
/** Bound one download attempt; the modal also aborts on close. */
const IMPORT_DOWNLOAD_TIMEOUT_MS = 120_000;

class ImportTimeoutError extends Error {
  constructor(url: string, timeoutMs: number) {
    super(`Timed out downloading ${noticeSafeUrl(url)} after ${timeoutMs} ms.`);
  }
}

/**
 * Where an importable package lives, per the accepted URL grammar:
 *   - `owner/repo`                    (GitHub shorthand, default branch)
 *   - https://github.com/owner/repo   (repository snapshot)
 *   - https://github.com/owner/repo/tree/<ref>[/path...]
 *   - https://github.com/owner/repo/blob/<ref>/<path...>
 *   - https://github.com/owner/repo/raw/<ref>/<path...>
 *   - https://raw.githubusercontent.com/owner/repo/<ref>/<path...>
 *   - https://github.com/owner/repo/archive/<...>.zip|.tar.gz
 *   - https://codeload.github.com/owner/repo/{zip,tar.gz}/<ref>
 *   - any http(s) URL ending in .zip/.tar.gz/.tgz
 * Anything else is rejected with an explicit reason, never silently misread.
 */
export type ParsedImportSource =
  | { kind: "github"; owner: string; repo: string; ref?: string; path?: string; remainder?: string; mode?: "tree" | "blob" | "raw" }
  | { kind: "archive-url"; url: string; kindHint?: ArchiveKind };

type ParseResult = { parsed: ParsedImportSource } | { error: string };

export function parseImportSource(input: string): ParseResult {
  const trimmed = input.trim();
  if (!trimmed) return { error: "Enter a GitHub URL or repository shorthand (owner/repo)." };

  const queryAt = trimmed.search(/[?#]/);
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(queryAt === -1 ? trimmed : trimmed.slice(0, queryAt));
  if (shorthand) {
    return {
      parsed: { kind: "github", owner: shorthand[1], repo: shorthand[2] },
    };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { error: `"${trimmed}" is not a valid URL. Use https://github.com/owner/repo or owner/repo.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `Only http(s) URLs can be imported, got "${url.protocol}" for ${trimmed}.` };
  }

  const host = url.hostname.toLowerCase();
  if (host === "github.com") return parseGithubUrl(url, trimmed);
  if (host === "raw.githubusercontent.com") return parseRawGithubUrl(url, trimmed);
  if (host === "codeload.github.com") return parseCodeloadUrl(url, trimmed);

  const hint = archiveKindFromPath(url.pathname);
  if (hint) return { parsed: { kind: "archive-url", url: url.toString(), kindHint: hint } };

  const hostLabel = host || "(no host)";
  return {
    error:
      `"${hostLabel}" is not a supported source. Import from GitHub (owner/repo or a ` +
      `github.com URL) or from a direct http(s) link to a .zip/.tar.gz/.tgz archive.`,
  };
}

/** github.com repository, /tree, /blob, /raw, /archive, and direct archive links. */
function parseGithubUrl(url: URL, trimmed: string): ParseResult {
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    return { error: `A GitHub URL must include at least owner and repository (${trimmed}).` };
  }
  const owner = segments[0];
  const repo = segments[1];
  const rest = segments.slice(2);
  if (rest.length === 0) return { parsed: { kind: "github", owner, repo } };
  const mode = rest[0];
  // Direct archive links (e.g. /releases/download/v1.0/pkg.zip) are valid
  // import sources even though they are not /tree /blob /raw /archive.
  if (mode !== "tree" && mode !== "blob" && mode !== "raw") {
    const hint = archiveKindFromPath(url.pathname);
    if (hint) return { parsed: { kind: "archive-url", url: url.toString(), kindHint: hint } };
  }
  const refAndPath = rest.slice(1).join("/");
  if (mode === "tree") return githubTreeSource(owner, repo, refAndPath);
  if (mode === "blob" || mode === "raw") return githubFileSource(owner, repo, mode, refAndPath, trimmed);
  if (mode === "archive") {
    return archiveHintFromUrl(url.toString()) ?? {
      error: `GitHub archive URLs must end in .zip, .tar.gz, or .tgz (${trimmed}).`,
    };
  }
  return {
    error: `Unknown GitHub URL shape "${mode}" in ${trimmed}. Supported: owner/repo, /tree/<ref>[/path], /blob/<ref>/<path>, /archive/<...>.zip|.tar.gz, and direct archive links.`,
  };
}

/**
 * A /tree/<ref>[/path] source. Branches and tags may contain slashes, so the
 * full remainder is kept for ref/path candidate resolution at download time.
 */
function githubTreeSource(owner: string, repo: string, refAndPath: string): ParseResult {
  if (!refAndPath) return { parsed: { kind: "github", owner, repo } };
  const [ref, ...pathParts] = refAndPath.split("/");
  return {
    parsed: {
      kind: "github",
      owner,
      repo,
      ref,
      path: pathParts.join("/") || undefined,
      remainder: refAndPath,
      mode: "tree",
    },
  };
}

/** A /blob or /raw single-file source; both require a ref and a file path. */
function githubFileSource(
  owner: string,
  repo: string,
  mode: "blob" | "raw",
  refAndPath: string,
  trimmed: string,
): ParseResult {
  const [ref, ...pathParts] = refAndPath.split("/");
  if (!ref || pathParts.length === 0) {
    return { error: `GitHub "${mode}" URLs must include a ref and a file path (${trimmed}).` };
  }
  return {
    parsed: { kind: "github", owner, repo, ref, path: pathParts.join("/"), remainder: refAndPath, mode },
  };
}

function parseRawGithubUrl(url: URL, trimmed: string): ParseResult {
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 4) {
    return {
      error: `raw.githubusercontent.com URLs must be owner/repo/<ref>/<path...> (${trimmed}).`,
    };
  }
  const [owner, repo, ...rest] = segments;
  return {
    parsed: { kind: "github", owner, repo, ref: rest[0], path: rest.slice(1).join("/"), remainder: rest.join("/") },
  };
}

function parseCodeloadUrl(url: URL, trimmed: string): ParseResult {
  const [owner, repo, kind, ref, ...rest] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || !kind || !ref || rest.length > 0) {
    return { error: `codeload.github.com URLs must be owner/repo/{zip|tar.gz}/<ref> (${trimmed}).` };
  }
  if (kind !== "zip" && kind !== "tar.gz") {
    return { error: `Unknown codeload archive kind "${kind}"; expected zip or tar.gz (${trimmed}).` };
  }
  return { parsed: { kind: "archive-url", url: url.toString(), kindHint: kind } };
}

function archiveHintFromUrl(url: string): { parsed: { kind: "archive-url"; url: string; kindHint?: ArchiveKind } } | null {
  const parsed = new URL(url);
  const hint = archiveKindFromPath(parsed.pathname);
  return hint ? { parsed: { kind: "archive-url", url, kindHint: hint } } : null;
}

function archiveKindFromPath(pathname: string): ArchiveKind | undefined {
  if (/\.zip$/i.test(pathname)) return "zip";
  if (/\.(tar\.gz|tgz)$/i.test(pathname)) return "tar.gz";
  return undefined;
}

/** Fetcher used by URL imports; production wraps Obsidian's requestUrl via {@link createImportBytesFetcher}. */
export interface ImportBytesFetcher {
  fetchBytes(
    url: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; bytes: Uint8Array | undefined; contentType: string | undefined }>;
}

/** Structural match for `WebBinaryFetcher`, keeping `plugins/` free of a `tools/` import edge. */
export type BinaryHttpFetcher = (
  request: {
    url: string;
    method?: "GET" | "POST";
    headers?: Record<string, string>;
  },
  signal?: AbortSignal,
) => Promise<{
  status: number;
  bytes: ArrayBuffer;
  headers: Record<string, string>;
  errorText?: string;
}>;

function assertDeclaredWithinLimit(url: string, headers: Record<string, string>): void {
  const declared = Number.parseInt(headers["content-length"] ?? "", 10);
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `Refusing to download ${url}: server declares ${declared} bytes, over the ${MAX_DOWNLOAD_BYTES} byte limit.`,
    );
  }
}

/** Byte fetcher over a shared binary HTTP fetcher with download size enforcement. */
export function createImportBytesFetcher(
  binaryFetcher: BinaryHttpFetcher,
  options?: { timeoutMs?: number },
): ImportBytesFetcher {
  const timeoutMs = options?.timeoutMs ?? IMPORT_DOWNLOAD_TIMEOUT_MS;
  return {
    fetchBytes: async (url: string, signal?: AbortSignal) => {
      const controller = new AbortController();
      const onExternalAbort = (): void => controller.abort();
      signal?.addEventListener("abort", onExternalAbort, { once: true });
      try {
        throwIfAborted(signal);
        const timed = async <T>(makeRequest: () => Promise<T>): Promise<T> => {
          throwIfAborted(controller.signal);
          return await withTimeout(makeRequest(), timeoutMs, () => {
            controller.abort();
            return new ImportTimeoutError(url, timeoutMs);
          }, controller.signal);
        };
        const response = await timed(() => binaryFetcher({ url, method: "GET" }, controller.signal));
        if (response.status === 0) {
          throw new Error(response.errorText || `Failed to download ${url}.`);
        }
        const headers = response.headers ?? {};
        assertDeclaredWithinLimit(url, headers);
        const bytes = response.bytes.byteLength > 0 ? new Uint8Array(response.bytes) : undefined;
        if (bytes && bytes.length > MAX_DOWNLOAD_BYTES) {
          throw new Error(`Refusing to use ${url}: ${bytes.length} bytes exceeds the ${MAX_DOWNLOAD_BYTES} byte limit.`);
        }
        const contentType = headers["content-type"];
        return {
          status: response.status,
          bytes,
          contentType,
        };
      } catch (error) {
        if (error instanceof ImportTimeoutError) throw error;
        if (controller.signal.aborted && !signal?.aborted) {
          throw new ImportTimeoutError(url, timeoutMs);
        }
        throw error;
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

export interface ResolvedSource {
  /** File tree with any single top-level wrapper directory stripped. */
  tree: FileTree;
  /** Human label for the installed package ("github:owner/repo", the URL, ...). */
  label: string;
}

/**
 * Turn a parsed source into a file tree. GitHub repo/tree sources download a
 * codeload tarball; file sources fetch one raw file via raw.githubusercontent.com.
 */
export async function resolveImportSource(
  parsed: ParsedImportSource,
  fetcher: ImportBytesFetcher,
  signal?: AbortSignal,
): Promise<ResolvedSource> {
  if (parsed.kind === "archive-url") {
    const response = await fetcher.fetchBytes(parsed.url, signal);
    assertSuccess(response, parsed.url);
    const bytes = response.bytes;
    if (!bytes || bytes.length === 0) {
      throw new Error(`Could not download ${parsed.url} (HTTP ${response.status ?? 0}).`);
    }
    return { tree: extractArchives(bytes, parsed.kindHint), label: parsed.url };
  }

  const { owner, repo } = parsed;
  if (parsed.path && parsed.mode !== "tree") {
    // raw.githubusercontent.com/<owner>/<repo>/<ref>/<path> resolves the ref by
    // the longest matching branch/tag prefix server-side, so the ref/path split
    // does not affect the fetched URL — a single fetch suffices.
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${parsed.remainder ?? `${parsed.ref}/${parsed.path}`}`;
    const response = await fetcher.fetchBytes(rawUrl, signal);
    assertSuccess(response, rawUrl);
    const bytes = response.bytes;
    if (!bytes || bytes.length === 0) {
      throw new Error(`Could not download ${rawUrl} (HTTP ${response.status ?? 0}).`);
    }
    const relPath = parsed.path.split("/").pop() ?? "SKILL.md";
    const tree: FileTree = new Map([[relPath, bytes]]);
    return { tree, label: `github:${owner}/${repo}` };
  }

  // Repository snapshot (optionally under a subfolder): download the codeload
  // tarball for the longest matching ref, falling back to shorter refs so
  // branch/tag names containing slashes (e.g. /tree/feature/foo/skills) are
  // not misparsed into a 404.
  const tarballCandidates = refPathCandidates(parsed.remainder ?? parsed.ref ?? "HEAD");
  let lastStatus: number | undefined;
  for (const candidate of tarballCandidates) {
    const tarballUrl = `https://codeload.github.com/${owner}/${repo}/tar.gz/${candidate.ref}`;
    const response = await fetcher.fetchBytes(tarballUrl, signal);
    lastStatus = response.status;
    if (response.status !== undefined && (response.status < 200 || response.status >= 300)) continue;
    const bytes = response.bytes;
    if (!bytes || bytes.length === 0) continue;
    let tree = extractArchive(bytes, "tar.gz");
    tree = stripSingleTopLevelDir(tree);
    if (candidate.path) tree = reRootTree(tree, candidate.path);
    return { tree, label: `github:${owner}/${repo}` };
  }
  throw new Error(`Could not download a snapshot of ${owner}/${repo} (HTTP ${lastStatus ?? 0}).`);
}

/**
 * All (ref, path) splits of a GitHub tree remainder, ordered by the longest
 * ref first to match GitHub's own longest-prefix resolution (branches and
 * tags may contain slashes, e.g. feature/foo).
 */
function refPathCandidates(remainder: string): Array<{ ref: string; path?: string }> {
  const parts = remainder.split("/").filter(Boolean);
  const candidates: Array<{ ref: string; path?: string }> = [];
  for (let refLen = parts.length; refLen >= 1; refLen -= 1) {
    const path = parts.slice(refLen).join("/") || undefined;
    candidates.push({ ref: parts.slice(0, refLen).join("/"), path });
  }
  return candidates;
}

/** Reject non-2xx HTTP answers (404 pages would otherwise install as content). */
function assertSuccess(response: { status?: number }, url: string): void {
  if (response.status !== undefined && (response.status < 200 || response.status >= 300)) {
    throw new Error(`Could not download ${url} (HTTP ${response.status}).`);
  }
}

/** Strip the single leading directory (owner-repo-<sha>) GitHub archives add. */
export function stripSingleTopLevelDir(tree: FileTree): FileTree {
  const first = [...tree.keys()][0];
  const slash = first ? first.indexOf("/") : -1;
  if (slash === -1) return tree;
  const top = first.slice(0, slash);
  const stripped: FileTree = new Map();
  for (const [path, bytes] of tree) {
    if (path === top) continue;
    if (path.startsWith(`${top}/`)) stripped.set(path.slice(slash + 1), bytes);
    else return tree;
  }
  return stripped;
}

/** Extract with kind detection (zip magic / gzip magic) when the URL was ambiguous. */
function extractArchives(bytes: Uint8Array, hint?: ArchiveKind): FileTree {
  if (hint === "zip" || (!hint && looksZip(bytes))) return extractArchive(bytes, "zip");
  if (hint === "tar.gz" || looksGzip(bytes)) return extractArchive(bytes, "tar.gz");
  throw new Error("The downloaded file is not a ZIP or tar.gz archive.");
}