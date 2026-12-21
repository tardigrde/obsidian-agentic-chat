// Adapted from lhr0909/pi-obsidian (Simon Liang), MIT License.
// https://github.com/lhr0909/pi-obsidian
import type { App, Plugin } from "obsidian";
import { DEFAULT_PLUGINS_FOLDER, PLUGIN_ID } from "../constants";
import { errorMessage } from "../utils/errors";

/** A Windows drive root (`C:`, `C:/...`). Obsidian file names cannot hold `:`. */
const WINDOWS_DRIVE = /^[a-z]:(\/|$)/i;

export interface VaultPathOptions {
  /** Permit paths inside this plugin's own folder (used for session storage). */
  allowPluginInternals?: boolean;
}

/**
 * Normalize a model-supplied path to a safe, vault-relative path.
 * Rejects absolute paths and `..` escapes so a tool can never reach outside
 * the vault, and (by default) blocks the plugin's own internals.
 */
export function normalizeVaultPath(input: string, options: VaultPathOptions = {}): string {
  const withoutAt = stripLeadingAt(input.trim());
  const withForwardSlashes = withoutAt.replaceAll("\\", "/");

  // `/x`, `\\server\share` (now `//server/share`), and drive paths like `C:\x`.
  if (withForwardSlashes.startsWith("/") || WINDOWS_DRIVE.test(withForwardSlashes)) {
    throw new Error("Path must be vault-relative, not absolute.");
  }

  const normalized = collapsePathSegments(withForwardSlashes);
  if (!options.allowPluginInternals && isPluginInternalPath(normalized)) {
    throw new Error(`Path points inside the ${PLUGIN_ID} plugin internals.`);
  }
  return normalized;
}

/**
 * Spellings of the vault root a model tries for a folder (U5 #11): `/` was
 * rejected as absolute, and the model had to retry with `.`. Only the bare
 * root is accepted; `/Inbox` is still an absolute path and still fails.
 */
const ROOT_FOLDER_ALIASES = new Set(["/", "./", "@/", "@"]);

export function normalizeFolderPath(input: string, options: VaultPathOptions = {}): string {
  if (ROOT_FOLDER_ALIASES.has((input || "").trim())) return "";
  const normalized = normalizeVaultPath(input || "", options);
  return normalized === "." ? "" : normalized;
}

/** The vault-relative folder that holds this plugin's artifacts. */
export function pluginArtifactDir(app: Pick<App, "vault">, plugin: Pick<Plugin, "manifest">): string {
  const pluginDir = plugin.manifest.dir ?? `${app.vault.configDir}/plugins/${plugin.manifest.id}`;
  return normalizeFolderPath(`${pluginDir}/artifacts`, { allowPluginInternals: true });
}

/** The vault-relative file that holds one artifact's text (#783). */
export function pluginArtifactPath(app: Pick<App, "vault">, plugin: Pick<Plugin, "manifest">, id: string): string {
  return `${pluginArtifactDir(app, plugin)}/${id.trim()}.txt`;
}

/**
 * The canonical spelling of a vault path for rule matching (ignore and private
 * rules): slashes forward, empty and `.` segments gone, a leading slash gone,
 * NFC, and no trailing dot or space on a segment (Windows). It never throws: a `..` segment is dropped, not resolved. Callers should
 * already have run {@link normalizeVaultPath}; the matchers also see raw paths
 * (defense in depth). Case is kept; the matchers compare case-insensitively.
 */
/** `text` without the characters of `chars` at its end. A loop, not a regex: no backtracking. */
export function trimTrailing(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

export function canonicalVaultPath(path: string): string {
  const segments: string[] = [];
  for (const raw of path.replaceAll("\\", "/").split("/")) {
    if (!raw || raw === "." || raw === "..") continue;
    // Windows drops a trailing dot or space of each segment, so `Private./x.md` is `Private/x.md`.
    // Rules are matched against the real name; a segment of only dots and spaces is no name at all.
    const segment = trimTrailing(raw, ". ");
    if (segment) segments.push(segment);
  }
  return segments.join("/").normalize("NFC");
}

/**
 * Normalize a lookup key for retrieval matching: case-insensitive, slash
 * separated, and without a leading slash. It deliberately keeps trailing and
 * `.`/`..` segments because note links may contain them. Do not use it for
 * file access; use {@link normalizeVaultPath} for that.
 */
export function normalizeLookupPath(path: string): string {
  return path.trim().replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+/g, "/").toLowerCase();
}

/**
 * The one plugins-folder write rule: the folder that holds `path`, or null.
 * Package files steer the agent (skills, MCP servers), so no agent tool changes
 * them. The default folder is protected even when the setting points elsewhere
 * or a caller passes nothing. Case-insensitive, for macOS and Windows.
 */
export function pluginsFolderHit(path: string, configured?: string): string | null {
  const target = path.normalize("NFC").toLowerCase();
  for (const folder of [DEFAULT_PLUGINS_FOLDER, configured ?? ""]) {
    const root = folder.normalize("NFC").trim().replace(/^\/+|\/+$/g, "");
    const lowered = root.toLowerCase();
    if (lowered && (target === lowered || target.startsWith(`${lowered}/`))) return root;
  }
  return null;
}

export function getParentPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

function stripLeadingAt(input: string): string {
  if (input === "@") return "";
  return input.startsWith("@/") ? input.slice(2) : input;
}

function collapsePathSegments(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new Error("Path must not contain '..' segments.");
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function isPluginInternalPath(spelling: string): boolean {
  // Case-folded: on macOS and Windows `Plugins/Agentic-Chat` is the same folder.
  const path = spelling.toLowerCase();
  // Block the plugin's own internals regardless of the vault's configured configDir
  // (default `.obsidian` or a custom dir). Match only exact segment `plugins/<id>`
  // to avoid false positives on sibling dirs like `plugins/agentic-chat-extra`.
  if (path === `plugins/${PLUGIN_ID}` || path.startsWith(`plugins/${PLUGIN_ID}/`)) return true;
  const needle = `/plugins/${PLUGIN_ID}`;
  if (path === needle.slice(1)) return true;
  if (path.endsWith(needle)) return true;
  if (path.includes(`${needle}/`)) return true;
  return false;
}

/** The vault path arguments each file tool takes. Other tools' `path` is their own business. */
const TOOL_PATH_ARGS: Readonly<Record<string, readonly string[]>> = {
  read: ["path"],
  write: ["path"],
  edit: ["path"],
  delete: ["path"],
  rename: ["path", "newPath"],
  set_properties: ["path"],
  vault_inspect: ["path"],
  import_document: ["path"],
  download_file: ["path"],
};

/** Tools whose `path` is optional (a vault_inspect action may name no path). */
const OPTIONAL_PATH_TOOLS: ReadonlySet<string> = new Set(["vault_inspect"]);

/**
 * The vault paths a call names in `path` and `newPath`, normalized, in that
 * order. A value that is missing, blank, or refused by `normalizeVaultPath` is
 * left out: the tool reports it on its own, and the gate has nothing to check.
 */
export function normalizedPathArgs(args: unknown): string[] {
  const record = (args ?? {}) as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of ["path", "newPath"]) {
    const raw = record[key];
    if (typeof raw !== "string") continue;
    try {
      const path = normalizeVaultPath(raw);
      if (path) paths.push(path);
    } catch {
      continue;
    }
  }
  return paths;
}

/**
 * Why a file tool's path argument is not allowed, or null. The tool gate
 * refuses such a call before any approval card, and the card checks again.
 */
export function disallowedToolPath(toolName: string, args: unknown): string | null {
  const record = args as Record<string, unknown> | undefined;
  for (const key of Object.prototype.hasOwnProperty.call(TOOL_PATH_ARGS, toolName) ? TOOL_PATH_ARGS[toolName] : []) {
    const value = record?.[key];
    if (OPTIONAL_PATH_TOOLS.has(toolName) && value === undefined) continue;
    try {
      // vault_inspect list accepts the root as "/", "." or "" (normalizeFolderPath).
      if (toolName === "vault_inspect") {
        if (typeof value !== "string") return "The path is empty.";
        normalizeFolderPath(value);
        continue;
      }
      if (typeof value !== "string" || !normalizeVaultPath(value)) return "The path is empty.";
    } catch (error) {
      return errorMessage(error);
    }
  }
  return null;
}
