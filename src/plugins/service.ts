import { reconcileMovedMcpServers } from "../mcp/server-state";
import { type App } from "obsidian";
import { type AgenticChatSettings } from "../settings-schema";
import { normalizeMcpServerId } from "../mcp/settings";
import type { FileTree } from "./import/archive";
import { convertToAgentPlugin } from "./import/convert";
import { installPackage, type InstallResult } from "./import/install";
import { sniffSource, type SniffedCandidate } from "./import/sniff";
import {
  parseImportSource,
  resolveImportSource,
  type ImportBytesFetcher,
} from "./import/url-source";
import { loadPlugins, mcpServerFromPluginEntry, packageFolder, type LoadedPlugin } from "./loader";
import { withBuiltinPackage } from "./builtin-package";
import { USER_SKILLS_PACKAGE, validatePluginManifest } from "./manifest";
import { sweepImportStages } from "./import-sweep";
import {
  materializeLegacySkills,
  materializeMySkills,
  scaffoldSkillPackage,
  writeMcpServerPackage,
  type McpServerPackage,
} from "./materialize";
import { PluginVault, decodeUtf8 } from "./plugin-vault";
import {
  enableGeneratedMcpServer,
  forgetPluginPackage,
  pruneOrphanPluginSettings,
  recordImportedMcpState,
  recordPluginEnabledByDefault,
  recordPluginSource,
} from "./plugin-settings-records";
import { showNotice } from "../ui/notifications";

export { FIRST_PARTY_PACKAGE_NAMES, USER_SKILLS_PACKAGE } from "./manifest";

/** Packages with no enable record at all: they start disabled after the upgrade. */
export function pluginsWithoutEnabledRecord(
  plugins: readonly LoadedPlugin[],
  enabled: Readonly<Record<string, boolean>>,
): string[] {
  return plugins
    // The builtins row is on by default, so a missing record is no news.
    .filter((plugin) => !plugin.builtin && !Object.prototype.hasOwnProperty.call(enabled, plugin.name))
    .map((plugin) => plugin.name);
}

/** One notice naming the packages that need an explicit enable. */
export function defaultOffPluginsNotice(names: readonly string[]): string {
  if (names.length === 0) return "";
  return (
    `Agent plugin packages found in the vault start off: ${names.join(", ")}. ` +
    "Turn them on in Settings > Advanced > Agent plugins."
  );
}

/**
 * The one plugin catalog players share: the runtime builds skills and MCP tools
 * from this list, and an install or vault edit invalidates it.
 */
export interface PluginCatalog {
  /**
   * The cached list, or null when no scan is cached. Read-only: it never runs
   * the reload, which prunes plugin settings and saves. The runtime scans the
   * folder itself when this is null.
   */
  peekLoaded(): LoadedPlugin[] | null;
  /** True when a retained import backup owns plugin state; runtime must not persist MCP moves. */
  hasRetainedImportBackup?(): boolean;
  /** Returns an unsubscribe function. */
  onInvalidated(listener: () => void): () => void;
}

export type GenerateMcpPackageResult = McpServerPackage;

/**
 * Owns the Agent Plugins catalog: the cached scan, its invalidation
 * listeners, and the order of every operation that changes the plugins folder.
 *
 * - Vault I/O, confined to the plugins folder: {@link PluginVault}.
 * - Crash recovery of interrupted installs: `sweepImportStages`.
 * - Packages the plugin writes itself: `materialize.ts`.
 * - Plugin-owned settings: `plugin-settings-records.ts`.
 *
 * Install transactions and the recovery sweep share one lock, so a sweep never
 * deletes a stage an install is using. Reloads are single-flight. Every
 * operation that changes a package invalidates the cache once it has landed.
 */
export class PluginService {
  private cache: LoadedPlugin[] | null = null;
  /** Bumped by invalidate(); a scan that started before an invalidation must not overwrite the cache. */
  private invalidationVersion = 0;
  /** Single-flight: concurrent reloads must not run import recovery twice. */
  private reloadInFlight: Promise<LoadedPlugin[]> | null = null;
  /** Serializes install transactions with the recovery sweep. */
  private maintenance: Promise<void> = Promise.resolve();
  private retainedImportBackups = new Set<string>();
  private readonly invalidationListeners = new Set<() => void>();
  /** Packages already named in the default-off notice; reloads must not repeat it. */
  private readonly notifiedDefaultOff = new Set<string>();
  private readonly vault: PluginVault;

  constructor(
    private readonly app: App,
    private readonly getSettings: () => AgenticChatSettings,
    private readonly saveSettings?: () => void | Promise<void>,
    private readonly defaultImportBytesFetcher?: () => ImportBytesFetcher,
  ) {
    this.vault = new PluginVault(app, () => this.getSettings().plugins.folder);
  }

  /** Load (or reuse the cache of) the plugin packages. */
  async load(): Promise<LoadedPlugin[]> {
    if (this.cache) return this.cache;
    return this.reload();
  }

  /** Recompute the plugin packages from the vault, dropping the cache. */
  async reload(): Promise<LoadedPlugin[]> {
    if (this.reloadInFlight) return this.reloadInFlight;
    const run = this.performReload();
    this.reloadInFlight = run;
    try {
      return await run;
    } finally {
      if (this.reloadInFlight === run) this.reloadInFlight = null;
    }
  }

  private async performReload(): Promise<LoadedPlugin[]> {
    const version = this.invalidationVersion;
    const settings = this.getSettings();
    await this.sweepImportStages();
    const plugins = withBuiltinPackage(
      await loadPlugins(this.app, {
        folder: settings.plugins.folder,
        enabledPlugins: settings.plugins.enabled,
      }),
      settings.plugins.enabled,
    );
    if (this.invalidationVersion !== version) {
      // A package changed while the scan ran: keep the cache invalid so the
      // next load rescans, and do not prune/save from the stale list.
      this.invalidate();
      return plugins;
    }
    this.cache = plugins;
    // A retained backup still owns the state keys of its package only; other
    // packages prune and reconcile normally (A11-M26).
    const pruned = pruneOrphanPluginSettings(settings, plugins, this.retainedImportBackups);
    const moved = reconcileMovedMcpServers(settings, plugins.flatMap((plugin) => plugin.mcpServers));
    if (pruned || moved) await this.saveSettings?.();
    this.notifyDefaultOff(plugins, settings.plugins.enabled);
    return plugins;
  }

  /**
   * Existing users had packages with no enable record, which now default off.
   * Name them once per service instance; an explicit `false` is the user's own
   * choice and stays quiet.
   */
  private notifyDefaultOff(plugins: readonly LoadedPlugin[], enabled: Readonly<Record<string, boolean>>): void {
    const unseen = pluginsWithoutEnabledRecord(plugins, enabled).filter((name) => !this.notifiedDefaultOff.has(name));
    for (const name of unseen) this.notifiedDefaultOff.add(name);
    const message = defaultOffPluginsNotice(unseen);
    if (message) showNotice(message);
  }

  /** True when the last sweep kept an import backup for manual recovery. */
  retainedImportBackupNames(): string[] {
    return [...this.retainedImportBackups];
  }

  hasRetainedImportBackup(): boolean {
    return this.retainedImportBackups.size > 0;
  }

  getLoaded(): LoadedPlugin[] {
    return this.cache ?? [];
  }

  peekLoaded(): LoadedPlugin[] | null {
    return this.cache;
  }

  /** True while the cache holds a scanned plugin list (valid or empty). */
  hasCache(): boolean {
    return this.cache !== null;
  }

  invalidate(): void {
    this.invalidationVersion += 1;
    this.cache = null;
    this.notifyInvalidated();
  }

  /**
   * Drop the cache when a vault path inside the plugins folder changed.
   * Returns true when the cache was invalidated for that path.
   */
  invalidateFor(path: string): boolean {
    if (!this.vault.isAtOrBelow(path)) return false;
    this.invalidate();
    return true;
  }

  /** Subscribe to invalidations so a runtime can rebuild plugin-derived tools. */
  onInvalidated(listener: () => void): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  private notifyInvalidated(): void {
    for (const listener of [...this.invalidationListeners]) {
      try {
        listener();
      } catch (error) {
        console.warn("Agentic chat: plugin invalidation listener failed", error);
      }
    }
  }

  /** List cached plugins whose folders are missing on disk. */
  async listExternallyDeletedPlugins(): Promise<LoadedPlugin[]> {
    if (!this.cache || this.cache.length === 0) return [];
    const deleted: LoadedPlugin[] = [];
    for (const plugin of this.cache) {
      if (plugin.builtin) continue; // served from code: no folder to lose
      try {
        const exists = await this.app.vault.adapter.exists(plugin.rootPath);
        if (!exists) deleted.push(plugin);
      } catch {
        // exists failed (permissions / transient IO) — don't treat as deleted, keep plugin visible.
        continue;
      }
    }
    return deleted;
  }

  /** Serialize installs and the recovery sweep; a rejected operation does not block the next. */
  private runExclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.maintenance.then(op, op);
    this.maintenance = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Recover from interrupted installs; see `sweepImportStages`. */
  async sweepImportStages(): Promise<void> {
    return this.runExclusive(async () => {
      // Startup sweeps before the settings tab exists, so remember the outcome
      // here rather than only in reload().
      this.retainedImportBackups = new Set(await sweepImportStages(this.vault));
    });
  }

  /**
   * Write a real Agent Plugins package for a single remote MCP server, so
   * users never have to hand-author files. MCP-only plugins are valid (§6.2).
   */
  async generateMcpServerPackage(input: { serverName: string; url: string }): Promise<GenerateMcpPackageResult> {
    const serverKey = normalizeMcpServerId(input.serverName) || "mcp";
    const written = await writeMcpServerPackage(this.vault, { ...input, serverKey });
    // The vault file tree may not reflect brand-new folders immediately (or
    // at all on some platforms), so don't wait for a reload to expose the
    // server: ensure a client-owned entry exists in the state map keyed by the
    // stable id the loader will derive on its next scan.
    const derived = mcpServerFromPluginEntry(written.pluginName, written.rootPath, {
      key: serverKey,
      transport: "streamable-http",
      url: input.url,
      headers: {},
      problems: [],
    });
    enableGeneratedMcpServer(this.getSettings(), derived, written.pluginName, packageFolder(written.rootPath));
    recordPluginEnabledByDefault(this.getSettings(), written.pluginName);
    await this.saveSettings?.();
    this.invalidate();
    return written;
  }

  /**
   * Full install pipeline from a user-supplied source string: parse the URL
   * grammar, download + extract, sniff the package layout, convert to Agent
   * Plugins, then write into the plugins folder. Throws with a user-readable
   * message on every failure shape.
   */
  async resolveImportTree(
    input: string,
    fetcher: ImportBytesFetcher | undefined = this.defaultImportBytesFetcher?.(),
    signal?: AbortSignal,
  ): Promise<{ tree: FileTree; label: string }> {
    if (!fetcher) throw new Error("No import bytes fetcher configured.");
    const parsed = parseImportSource(input);
    if ("error" in parsed) throw new Error(parsed.error);
    const resolved = await resolveImportSource(parsed.parsed, fetcher, signal);
    return { tree: resolved.tree, label: resolved.label };
  }

  async installFromSource(
    input: string,
    fetcher: ImportBytesFetcher | undefined = this.defaultImportBytesFetcher?.(),
    signal?: AbortSignal,
  ): Promise<InstallResult> {
    const resolved = await this.resolveImportTree(input, fetcher, signal);
    return this.installFromTree(resolved.tree, resolved.label);
  }

  /**
   * Install a source tree already in hand (folder picker, marketplace pick,
   * or resolved URL). Sniffs the layout and installs the first package found.
   */
  async installFromTree(tree: FileTree, label: string): Promise<InstallResult> {
    const sniffed = sniffSource(tree);
    if (sniffed.kind !== "package" || sniffed.candidates.length === 0) {
      if (sniffed.kind === "nothing") throw new Error(sniffed.error);
      throw new Error("This source is a marketplace catalog, not a plugin package. Pick a specific plugin folder instead.");
    }
    const candidate = sniffed.candidates[0];
    const converted = convertToAgentPlugin(tree, candidate);
    if (!converted.name || !converted.name.trim()) {
      throw new Error("Could not determine a package name from this source.");
    }
    if (sniffed.candidates.length > 1) {
      converted.warnings.push(
        `Found ${sniffed.candidates.length} packages in this source; installed ${converted.name}.`,
      );
    }
    // Native manifests and mcp.json are installed verbatim, so validate them
    // before they are written: a bad manifest must fail the import, not land
    // in the vault and only be rejected by the loader on the next scan.
    const { nativeManifest, nativeMcpJson } = readNativePackageFiles(tree, candidate, converted.native);
    const result = await this.runExclusive(() =>
      installPackage(this.vault.writer(), {
        converted,
        pluginsFolder: this.vault.folder(),
        ...(nativeManifest ? { nativeManifest } : {}),
        ...(nativeMcpJson ? { nativeMcpJson } : {}),
      }),
    );
    const settings = this.getSettings();
    recordPluginSource(settings, result.name, label);
    // The source label is always new, so the install always saves once.
    recordImportedMcpState(settings, result.name, converted.mcpEntries, packageFolder(result.rootPath));
    recordPluginEnabledByDefault(settings, result.name);
    await this.saveSettings?.();
    this.invalidate();
    return result;
  }

  /** True when a package with this exact name is already installed. */
  async packageExists(name: string): Promise<boolean> {
    return this.vault.writer().folderExists(`${this.vault.folder()}/${name}`);
  }

  /**
   * Scaffold a single-skill package from the New skill wizard: a spec-valid
   * plugin.json + skills/<name>/SKILL.md, installed through the same writer.
   */
  async scaffoldSkill(
    input: { name: string; description: string; body: string },
    options: { source?: string; allowOverwrite?: boolean } = {},
  ): Promise<InstallResult> {
    const converted = scaffoldSkillPackage(input);
    // Fail closed on collision: the writer replaces same-named packages in
    // place (unrecoverable, no undo), so the caller must opt into overwrite
    // explicitly after the user confirmed it.
    if (!options.allowOverwrite && (await this.packageExists(converted.name))) {
      throw new Error(
        `A plugin named "${converted.name}" already exists. Pick another name, or confirm the replacement first.`,
      );
    }
    const result = await this.runExclusive(() =>
      installPackage(this.vault.writer(), { converted, pluginsFolder: this.vault.folder() }),
    );
    const settings = this.getSettings();
    recordPluginSource(settings, result.name, options.source ?? "New skill wizard");
    recordPluginEnabledByDefault(settings, result.name);
    await this.saveSettings?.();
    this.invalidate();
    return result;
  }

  /**
   * Remove a package and prune its plugin-sourced MCP records. The vault
   * folder is derived from `rootPath` (the loader's reported package path),
   * not the manifest name: a folder may legitimately differ from the name.
   * Returns true when the folder existed on disk and was removed, false when
   * it was already absent (externally deleted).
   */
  async removePackage(name: string, rootPath: string): Promise<boolean> {
    // Determine server ids to prune before the folder is gone (cache miss → read mcp.json).
    const cached =
      this.cache?.find((p) => p.rootPath === rootPath) ?? this.cache?.find((p) => p.name === name) ?? null;
    const serverIds = await this.serverIdsForPackage(name, rootPath);
    const existed = await this.vault.writer().removeFolder(rootPath);
    forgetPluginPackage(this.getSettings(), name, rootPath, serverIds, cached?.manifestName);
    await this.saveSettings?.();
    this.invalidate();
    return existed;
  }

  /** Server ids owned by a package, from the cache when loaded, else from its on-disk mcp.json. */
  private async serverIdsForPackage(name: string, rootPath: string): Promise<string[]> {
    const cached =
      this.cache?.find((p) => p.rootPath === rootPath) ?? this.cache?.find((p) => p.name === name) ?? null;
    if (cached) {
      return [...new Set([...cached.mcpServers.map((server) => server.id), ...(cached.ownedMcpIds ?? [])])];
    }
    return this.vault.readMcpServerIds(name, rootPath);
  }

  /** Materialize the user's `my-skills` package; only creates missing files. */
  async ensureMySkillsMaterialized(): Promise<boolean> {
    const created = await materializeMySkills(this.vault);
    if (created) {
      recordPluginEnabledByDefault(this.getSettings(), USER_SKILLS_PACKAGE);
      await this.saveSettings?.();
      this.invalidate();
    }
    return created;
  }

  /** One-time migration of legacy skills/templates folders into a `legacy-skills` package. */
  async materializeLegacySkills(folders: string[]): Promise<boolean> {
    const created = await materializeLegacySkills(this.vault, folders);
    if (created) {
      recordPluginEnabledByDefault(this.getSettings(), "legacy-skills");
      await this.saveSettings?.();
      this.invalidate();
    }
    return created;
  }
}

/**
 * Verbatim native-package files, validated before they are written. A bad
 * manifest fails the import instead of landing in the vault and being
 * rejected by the loader on the next scan.
 */
function readNativePackageFiles(
  tree: FileTree,
  candidate: SniffedCandidate,
  native: boolean,
): { nativeManifest?: string; nativeMcpJson?: string } {
  if (!native) return {};
  const manifestPath = candidate.manifestPath ?? (candidate.root ? `${candidate.root}/plugin.json` : "plugin.json");
  const manifestBytes = tree.get(manifestPath);
  if (!manifestBytes) throw new Error("The native plugin package has no plugin.json to install.");
  const nativeManifest = decodeUtf8(manifestBytes);
  const validation = validatePluginManifest(nativeManifest);
  if (validation.fatal) {
    throw new Error(`The plugin package's plugin.json is invalid: ${validation.fatal}`);
  }
  const mcpBytes = tree.get(`${candidate.root ? `${candidate.root}/` : ""}mcp.json`);
  return mcpBytes ? { nativeManifest, nativeMcpJson: decodeUtf8(mcpBytes) } : { nativeManifest };
}
