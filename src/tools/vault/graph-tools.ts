import type { App, TFile } from "obsidian";
import { binaryKindByExtension, binaryWriteError, looksBinary } from "../../vault/binary-file";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { refusal, type PrecheckableTool } from "../precheck";
import { splitFrontmatter } from "../../vault/frontmatter";
import type { IgnoreMatcher } from "../../vault/ignore";
import { truncateToolOutput } from "../../vault/truncate";
import { withScriptData } from "../result";
import { SetPropertiesParameters, vaultToolDefinition } from "../vault-tool-definitions";
import { getVisibleVaultFile, normalizeMutablePath, textResult, untrustedTextResult } from "./shared";

type ToolResult = AgentToolResult<Record<string, unknown>>;

/** Map a note's inbound and outbound links, and the links that have no note (`vault_inspect` action `local_graph`). */
export function inspectLocalGraph(app: App, isIgnored: IgnoreMatcher, notePath: string): Promise<ToolResult> {
  const { path, file } = getVisibleVaultFile(app, isIgnored, notePath);
  // No backlink data at all means the metadata cache has not resolved the file
  // yet (a fresh start), not that the note has no links.
  const backlinks = getBacklinkSources(app, file);
  const indexing = backlinks === null;
  const inbound = (backlinks ?? []).filter((entry) => !isIgnored(entry.path));
  const outbound = getOutboundLinks(app, file.path).filter((entry) => !isIgnored(entry.path));
  const none = indexing ? "  (none yet: Obsidian may still be indexing this vault)" : "  (none)";
  const inboundLines = inbound.length === 0 ? [none] : inbound.map((entry) => `  ${entry.path}`);
  const outboundLines = outbound.length === 0 ? [none] : outbound.map((entry) => `  ${entry.path}`);
  const unresolved = getUnresolvedLinks(app, file.path).filter((link) => !isIgnored(link) && !isIgnored(`${link}.md`));
  const unresolvedLines = unresolved.length === 0 ? [none] : unresolved.map((link) => `  ${link}`);
  const text = [
    `Inbound (${inbound.length}):`, ...inboundLines,
    `Outbound (${outbound.length}):`, ...outboundLines,
    `Unresolved (${unresolved.length}):`, ...unresolvedLines,
  ].join("\n");
  const links = { inbound: inbound.map((entry) => entry.path), outbound: outbound.map((entry) => entry.path), unresolved };
  // An unresolved link is text from the note, not a file name of this vault.
  return Promise.resolve(withScriptData(untrustedTextResult(truncateToolOutput(text), { path, ...links }, "vault_inspect"), {
    path,
    paths: [...new Set([...links.inbound, ...links.outbound])],
    ...links,
    ...(indexing ? { indexing: true } : {}),
  }));
}

/** Read a note's frontmatter as structured data (`vault_inspect` action `properties`). */
export async function inspectProperties(app: App, isIgnored: IgnoreMatcher, notePath: string): Promise<ToolResult> {
  const { path, file } = getVisibleVaultFile(app, isIgnored, notePath);
  const frontmatter = await readFrontmatter(app, file);
  const keys = Object.keys(frontmatter);
  const text = keys.length === 0 ? "(no frontmatter properties)" : JSON.stringify(frontmatter, null, 2);
  // A script gets the values themselves; the text is cut at a size limit.
  return withScriptData(untrustedTextResult(truncateToolOutput(text), { path, keys }, "vault_inspect"), { path, paths: [path], properties: frontmatter });
}

export function createSetPropertiesTool(
  app: App,
  isIgnored: IgnoreMatcher,
  pluginsFolder?: string,
): PrecheckableTool<typeof SetPropertiesParameters> {
  /** The checks that need no write: a visible note outside the plugins folder. */
  const target = (raw: string) => {
    normalizeMutablePath(isIgnored, pluginsFolder, raw);
    const found = getVisibleVaultFile(app, isIgnored, raw);
    const kind = binaryKindByExtension(found.file.path);
    if (kind) throw binaryWriteError(found.file.path, kind);
    return found;
  };
  /** `target`, and its content is text: a binary file under a text name is refused too. */
  const textTarget = async (raw: string) => {
    const found = target(raw);
    if (looksBinary(await app.vault.cachedRead(found.file))) throw binaryWriteError(found.path, null);
    return found;
  };
  return {
    ...vaultToolDefinition("set_properties"),
    precheck: async (args) => {
      const { path: raw, properties } = (args ?? {}) as { path?: unknown; properties?: unknown };
      if (typeof raw !== "string") return null;
      let noChange: string | null = null;
      const refused = await refusal(async () => {
        const { path, file } = await textTarget(raw);
        const unchanged = properties && typeof properties === "object" && hasProperties(await app.vault.cachedRead(file), properties as Record<string, unknown>);
        if (unchanged) noChange = `No change: ${path} already has these properties.`;
      });
      return refused ?? noChange;
    },
    execute: async (_id, params) => {
      const { path, file } = await textTarget(params.path);
      const set: string[] = [];
      const deleted: string[] = [];
      await app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(params.properties)) {
          if (value === null) {
            delete frontmatter[key];
            deleted.push(key);
          } else {
            // defineProperty, not assignment: `frontmatter["__proto__"] = v`
            // hits the prototype setter and silently stores nothing.
            Object.defineProperty(frontmatter, key, { value, writable: true, enumerable: true, configurable: true });
            set.push(key);
          }
        }
      });
      const parts: string[] = [];
      if (set.length > 0) parts.push(`set ${set.join(", ")}`);
      if (deleted.length > 0) parts.push(`deleted ${deleted.join(", ")}`);
      return textResult(`Updated frontmatter of ${path}: ${parts.join("; ") || "no changes"}.`, {
        path,
        set,
        deleted,
      });
    },
  };
}

/**
 * Obsidian's backlink API (`metadataCache.getBacklinksForFile`) is undocumented
 * in the public typings: it returns a structure whose `.data` maps each source
 * path to an array of link references. Newer builds expose `.data` as a Map.
 */
interface BacklinkResult {
  data?: Record<string, unknown[]> | Map<string, unknown[]>;
}

interface MetadataCacheWithBacklinks {
  getBacklinksForFile?: (file: TFile) => BacklinkResult | undefined;
}

/** Resolve inbound links to `file`, returning each source path and its ref count; null when the cache has no data yet. */
function getBacklinkSources(app: App, file: TFile): Array<{ path: string; count: number }> | null {
  const cache = app.metadataCache as unknown as MetadataCacheWithBacklinks;
  const result = cache.getBacklinksForFile?.(file);
  const data = result?.data;
  if (!data) return null;
  const entries: Array<[string, unknown[]]> =
    data instanceof Map ? [...data.entries()] : Object.entries(data);
  return entries
    .map(([sourcePath, refs]) => ({ path: sourcePath, count: Array.isArray(refs) ? refs.length : 0 }))
    .filter((entry) => entry.path !== file.path)
    .sort((left, right) => left.path.localeCompare(right.path));
}

/** Resolve outbound links from `sourcePath`, returning each target path and its link count. */
function getOutboundLinks(app: App, sourcePath: string): Array<{ path: string; count: number }> {
  const targets = app.metadataCache.resolvedLinks[sourcePath] ?? {};
  return Object.entries(targets)
    .map(([targetPath, count]) => ({ path: targetPath, count: typeof count === "number" ? count : 0 }))
    .filter((entry) => entry.path !== sourcePath)
    .sort((left, right) => left.path.localeCompare(right.path));
}

/** The link targets in `sourcePath` that no file matches, as the note writes them. */
function getUnresolvedLinks(app: App, sourcePath: string): string[] {
  return Object.keys(app.metadataCache.unresolvedLinks[sourcePath] ?? {}).sort((left, right) => left.localeCompare(right));
}

/**
 * Read a note's frontmatter as structured data. Prefers the metadata cache;
 * falls back to parsing the file's leading YAML block when the cache is empty
 * (e.g. the file was just written, or in non-Obsidian test runtimes).
 */
async function readFrontmatter(app: App, file: TFile): Promise<Record<string, unknown>> {
  const cached = app.metadataCache.getFileCache(file)?.frontmatter;
  if (cached) {
    const { position: _position, ...rest } = cached as Record<string, unknown>;
    return rest;
  }
  const content = await app.vault.cachedRead(file);
  return parseFrontmatterBlock(content);
}

/**
 * Whether a note has exactly these values already (`null`: the property is not there).
 * A value of another type or in another order counts as a change, and so does a note
 * whose properties cannot be read: the tool itself then says what is wrong.
 */
function hasProperties(content: string, wanted: Record<string, unknown>): boolean {
  const { data, parseProblem } = splitFrontmatter(content, { flavor: "yaml", objectOnly: true, reportParseProblem: true });
  if (parseProblem) return false;
  return Object.entries(wanted).every(([key, value]) =>
    value === null ? !Object.keys(data).includes(key) : JSON.stringify(data[key]) === JSON.stringify(value));
}

/** Parse the leading `---` YAML block of a note into structured data. */
function parseFrontmatterBlock(content: string): Record<string, unknown> {
  return splitFrontmatter(content, {
    flavor: "yaml",
    objectOnly: true,
    reportParseProblem: false,
  }).data;
}
