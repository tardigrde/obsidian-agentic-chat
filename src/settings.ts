import {
  App,
  PluginSettingTab,
  type SettingDefinitionGroup,
  type SettingDefinitionItem,
  type SettingDefinitionPage,
  type SettingDefinitionRender,
} from "obsidian";
import type { AgenticChatHost } from "./plugin-host";
import { createMcpServerState } from "./mcp/settings";
import { reconcileMovedMcpServers } from "./mcp/server-state";
import { apiFormatFromBaseUrl, type ProviderId } from "./llm/models";
import { packageFolder, type LoadedPlugin } from "./plugins/loader";
import { clearPreservedSetting, normalizeWrite } from "./settings-engine";
import { secretInputDef } from "./settings-definition-kit";
import { McpSettingsSection } from "./settings-mcp-section";
import { agentDefinitions, approvalDefinitions, experimentalDefinitions, notificationDefinitions } from "./settings-tab-agent";
import { EXPERIMENTS } from "./experiments";
import type { SettingsTabHost } from "./settings-tab-host";
import {
  defaultProfileId,
  hasProfile,
  resolveProfile,
  updateProfile,
  type ProfilePatch,
} from "./profile-settings";
import { isProfileSetupKey, profilePatchForSetupKey, readProfileSetupField } from "./profile-setup-keys";
import { modelsDefinitions } from "./settings-tab-models";
import { pluginDefinitions } from "./settings-tab-plugins";
import { ignoredFileDefinitions } from "./settings-tab-ignored-files";
import { observabilityDefinitions, webDefinitions } from "./settings-tab-web";
import { settingsField, type AgenticChatSettings } from "./settings-schema";
import { sameUrlOrigin } from "./utils/url";
import { showNotice } from "./ui/notifications";
import { SETTINGS_TABS, type SettingsSectionId, type SettingsTabId } from "./settings-tabs";

export {
  applyOpenAICompatiblePreset,
  OPENAI_COMPATIBLE_PRESETS,
  openAICompatiblePresetForBaseUrl,
  type OpenAICompatiblePreset,
} from "./settings-tab-models";

/** First heading of each section, so the declarative group keeps the old visible order. */
const SECTION_HEADINGS: Record<SettingsSectionId, string> = {
  models: "Provider",
  agent: "Agent",
  approval: "Approval gates",
  web: "Web access",
  mcp: "MCP tools",
  observability: "Observability export",
  notifications: "Spend limits",
  plugins: "Agent plugins",
  "ignored-files": "Ignored files",
  experimental: "Experimental",
};

export class AgenticChatSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: AgenticChatHost,
  ) {
    super(app, plugin);
    this.host = {
      app,
      plugin,
      save: () => this.save(),
      getControlValue: (key) => this.getControlValue(key),
      setControlValue: (key, value) => this.setControlValue(key, value),
      editedProfileId: () => this.editedProfileId(),
      showProfile: (id) => {
        this.shownProfile = id;
        this.redraw();
      },
      updateProfile: async (patch, id = this.editedProfileId()) => {
        const keyRemoved = patch.baseUrl !== undefined && patch.apiKey === "" && Boolean(resolveProfile(this.plugin.settings, id)?.apiKey);
        await this.plugin.settingsStore.update((settings) => updateProfile(settings, id, patch));
        if (keyRemoved) showNotice("The API key was removed, because it belongs to the previous server. Enter the key of the new server.", 10_000);
      },
      redraw: () => this.redraw(),
      refresh: () => this.refresh(),
      ensurePluginsLoaded: () => this.ensurePluginsLoaded(),
      invalidatePluginLoad: () => {
        this.pluginsLoadedOnce = false;
      },
      externallyDeletedPlugins: () => this.externallyDeletedPlugins,
      setExternallyDeletedPlugins: (plugins) => {
        this.externallyDeletedPlugins = plugins;
      },
      secretInputDef: (options) => this.secretInputDef(options),
    };
  }

  private readonly host: SettingsTabHost;
  /** The profile picked under "Manage profiles"; empty or gone means the default one. */
  private shownProfile = "";

  private editedProfileId(): string {
    const settings = this.plugin.settings;
    return hasProfile(settings, this.shownProfile) ? this.shownProfile : defaultProfileId(settings);
  }

  private async save(): Promise<void> {
    await this.plugin.settingsStore.save();
  }

  private refresh(): void {
    void this.save().then(() => this.redraw());
  }

  /** Re-evaluate definitions and repaint the open page. 1.13 replacement for display(). */
  private redraw(): void {
    this.update();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const settings = this.plugin.settings;
    return this.tabs.map((tab) => {
      const page: SettingDefinitionPage & { id: string } = {
        type: "page",
        id: tab.id,
        name: tab.label,
        // The Experimental section shows only when this build has an experiment.
        items: tab.sections
          .filter((section) => section !== "experimental" || EXPERIMENTS.length > 0)
          .map((section) => this.sectionDefinition(tab.id, section, settings)),
      };
      return page;
    });
  }

  /** A provider key (server, key, model) reads and writes the profile being edited; every other key is global. */
  getControlValue(key: string): unknown {
    const settings = this.plugin.settings;
    if (isProfileSetupKey(key)) return readProfileSetupField(settings, this.editedProfileId(), key);
    let value: unknown = settings;
    for (const part of key.split(".")) {
      if (!value || typeof value !== "object") return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    return value;
  }

  private async setProfileControlValue(
    key: string,
    previous: unknown,
    next: unknown,
    clearUrlCredentials: boolean,
    bound: { provider: ProviderId; patch: ProfilePatch },
  ): Promise<{ formatSwitched: boolean; keyCleared: boolean; credentialsCleared: boolean }> {
    const patch = { ...bound.patch };
    if (clearUrlCredentials) patch.baseUrlCredentials = "";
    const editedId = this.editedProfileId();
    const current = resolveProfile(this.plugin.settings, editedId);
    const targetId = current?.provider === bound.provider ? editedId : bound.provider;
    const targetProfile = targetId === editedId ? current : resolveProfile(this.plugin.settings, targetId);
    const credentialsCleared = clearUrlCredentials && Boolean(targetProfile?.baseUrlCredentials);
    let formatSwitched = false;
    let keyCleared = false;
    if (key === "openaiCompatibleBaseUrl" && typeof next === "string") {
      // An API key belongs to its server: switching to another origin clears it so the next request never sends it there.
      if (typeof previous === "string" && previous.trim() !== "" && !sameUrlOrigin(previous, next) && targetProfile?.apiKey) {
        patch.apiKey = "";
        keyCleared = true;
      }
      const format = apiFormatFromBaseUrl(next);
      if (format && format !== targetProfile?.apiFormat) {
        patch.apiFormat = format;
        formatSwitched = true;
      }
    }
    await this.host.updateProfile(patch, targetId);
    return { formatSwitched, keyCleared, credentialsCleared };
  }

  /**
   * The one write path for a settings row (#286, #595). The settings schema
   * (settings-spec.ts) checks the value: a wrong type, an unknown option, or
   * text its check refuses keeps the stored value; numbers are rounded and
   * clamped; text is trimmed. A key the schema does not know is not written.
   */
  async setControlValue(key: string, value: unknown): Promise<void> {
    const field = settingsField(key);
    if (!field) {
      console.warn(`Agentic chat: no settings field for ${key}`);
      return;
    }
    const previous = this.getControlValue(key);
    const next = normalizeWrite(field, value, previous, this.fieldContext());
    const credentialsKey = urlCredentialsKey(key);
    // A pasted `/responses` or `/chat/completions` endpoint names its format
    // (#587): switch it in the same write, and redraw so the API format
    // dropdown shows the switch. Only a real switch redraws, so typing the
    // rest of a URL never rebuilds the tab under the cursor.
    let formatSwitched = false;
    let keyCleared = false;
    let credentialsCleared = false;
    // Stored URL credentials belong to one server: a new server forgets them (RW-13).
    let clearUrlCredentials = false;
    if (credentialsKey && typeof previous === "string" && typeof next === "string" && !sameUrlOrigin(previous, next)) {
      clearUrlCredentials = true;
    }
    const bound = profilePatchForSetupKey(key, next);
    if (bound) {
      ({ formatSwitched, keyCleared, credentialsCleared } = await this.setProfileControlValue(key, previous, next, clearUrlCredentials, bound));
    } else {
      await this.plugin.settingsStore.update((settings) => {
        this.writeControlValue(settings, key, next);
        if (clearUrlCredentials && credentialsKey) {
          credentialsCleared = Boolean(this.getControlValue(credentialsKey));
          this.writeControlValue(settings, credentialsKey, "");
        }
      });
    }
    // A field marked `redraw` shows or hides rows; a proxy URL save moves its
    // user:pass@ to secret storage and shows the "credentials are stored" note (#471).
    if (formatSwitched || keyCleared || credentialsCleared || ("redraw" in field && field.redraw)) this.redraw();
  }

  /** The vault config folder for checks that need it (ignored paths). Absent in a bare test harness. */
  private fieldContext(): { configDir?: string } {
    const app = this.app as App | undefined;
    return { configDir: app?.vault?.configDir };
  }

  private writeControlValue(settings: AgenticChatSettings, key: string, value: unknown): void {
    const parts = key.split(".");
    let target = settings as unknown as Record<string, unknown>;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const next = target[parts[index]];
      if (!next || typeof next !== "object") return;
      target = next as Record<string, unknown>;
    }
    target[parts[parts.length - 1]] = value;
    clearPreservedSetting(settings, parts);
  }

  private sectionDefinition(
    tabId: SettingsTabId,
    section: SettingsSectionId,
    settings: AgenticChatSettings,
  ): SettingDefinitionGroup {
    const items: SettingDefinitionItem[] = [this.sectionMarker(tabId, section)];
    switch (section) {
      case "models":
        items.push(...modelsDefinitions(settings, this.host));
        break;
      case "agent":
        items.push(...agentDefinitions(settings, this.host));
        break;
      case "approval":
        items.push(...approvalDefinitions(settings, this.host));
        break;
      case "web":
        items.push(...webDefinitions(settings, this.host));
        break;
      case "mcp":
        items.push(...this.mcpSection.definitions(settings));
        break;
      case "observability":
        items.push(...observabilityDefinitions(settings, this.host));
        break;
      case "notifications":
        items.push(...notificationDefinitions(settings, this.host));
        break;
      case "plugins":
        items.push(...pluginDefinitions(settings, this.host));
        break;
      case "ignored-files":
        items.push(...ignoredFileDefinitions(settings, this.host));
        break;
      case "experimental":
        items.push(...experimentalDefinitions(settings, this.host));
        break;
    }
    return {
      type: "group",
      id: section,
      heading: SECTION_HEADINGS[section],
      cls: "agentic-chat-settings-section",
      items,
    } as SettingDefinitionGroup & { id: string };
  }

  private get mcpSection(): McpSettingsSection {
    this.mcpSectionInstance ??= new McpSettingsSection({
      app: this.app,
      plugin: this.plugin,
      save: () => this.save(),
      getControlValue: (key) => this.getControlValue(key),
      setControlValue: (key, value) => this.setControlValue(key, value),
      redraw: () => this.redraw(),
      ensurePluginsLoaded: () => this.ensurePluginsLoaded(),
      invalidatePluginLoad: () => {
        this.pluginsLoadedOnce = false;
      },
    });
    return this.mcpSectionInstance;
  }

  private secretInputDef(options: Parameters<typeof secretInputDef>[0]): SettingDefinitionRender {
    return secretInputDef(options, () => this.redraw());
  }

  /**
   * Keeps the section/tab DOM handles the e2e helpers and the narrow-width
   * assertions use. The declarative renderer owns the wrappers, so stamp them
   * from the first row of each section instead of rendering a competing tree.
   */
  private sectionMarker(tabId: SettingsTabId, section: SettingsSectionId): SettingDefinitionRender {
    return {
      name: "",
      searchable: false,
      render: (setting) => {
        setting.settingEl.addClass("agentic-chat-settings-section-marker");
        const groupEl = setting.settingEl.closest(".setting-group");
        if (groupEl?.instanceOf(HTMLElement)) groupEl.dataset.settingsSection = section;
        const pageEl = setting.settingEl.closest(".setting-page-content");
        if (pageEl?.instanceOf(HTMLElement)) {
          pageEl.addClass("agentic-chat-settings-tabbody");
          pageEl.dataset.settingsTab = tabId;
        }
      },
    };
  }

  readonly tabs = SETTINGS_TABS;
  private pluginsLoadedOnce = false;
  private mcpSectionInstance: McpSettingsSection | undefined;
  private externallyDeletedPlugins: LoadedPlugin[] = [];
  private externalDeleteCheckRunning = false;
  private lastExternalDeleteCheck = 0;

  /** Trigger an async plugin load once; redraw when it lands so rows appear. */
  private ensurePluginsLoaded(): void {
    if (this.pluginsLoadedOnce && this.plugin.pluginService.hasCache()) {
      // Dot-folders deleted externally don't fire vault.delete; poll the adapter so
      // Agent plugins doesn't show a stale cache until the user clicks Remove.
      const now = Date.now();
      if (this.externalDeleteCheckRunning) return;
      if (now - this.lastExternalDeleteCheck < 2000) return;
      this.externalDeleteCheckRunning = true;
      this.lastExternalDeleteCheck = now;
      void this.plugin.pluginService
        .listExternallyDeletedPlugins()
        .then((deleted) => {
          if (deleted.length > 0) {
            this.externallyDeletedPlugins = deleted;
            // Keep transient until dismissed; auto-prune orphan settings via reload on next display.
            this.pluginsLoadedOnce = false;
            this.ensurePluginsLoaded();
          }
        })
        .catch(() => {})
        .finally(() => {
          this.externalDeleteCheckRunning = false;
        });
      return;
    }
    this.pluginsLoadedOnce = true;
    void this.plugin.pluginService
      .reload()
      .then((plugins) => {
        const mutated = this.reconcileLoadedPlugins(plugins);
        if (mutated) void this.save();
        // Transient prune does not count as settings mutation (reconcile handles split)
        if (this.externallyDeletedPlugins.length > 0) this.redraw();
        return plugins;
      })
      .catch((error: unknown) => {
        console.warn("Agentic chat: could not load agent plugins", error);
      })
      .then(() => this.redraw());
  }

  private reconcileLoadedPlugins(plugins: LoadedPlugin[]): boolean {
    // S10: shape lives in mcp.json; ensure every derived plugin server has a
    // client-owned entry in settings.plugins.mcpState (enabled/approval/auth).
    // Server shape lives in plugin packages; only client state is settings-owned.
    const pluginServers = plugins.flatMap((plugin) => plugin.mcpServers);
    let mutated = false;
    for (const plugin of plugins) {
      const folder = packageFolder(plugin.rootPath);
      for (const server of plugin.mcpServers) {
        const existing = this.plugin.settings.plugins.mcpState[server.id];
        if (!existing) {
          this.plugin.settings.plugins.mcpState[server.id] = createMcpServerState(server.id, {
            enabled: server.enabled,
            approval: server.approval,
            lastUrl: server.url,
            pluginName: plugin.name,
            ...(folder ? { pluginFolder: folder } : {}),
          });
          mutated = true;
        } else {
          if (!existing.pluginName) {
            existing.pluginName = plugin.name;
            mutated = true;
          }
          if (folder && !existing.pluginFolder) {
            existing.pluginFolder = folder;
            mutated = true;
          }
        }
      }
    }
    mutated = reconcileMovedMcpServers(this.plugin.settings, pluginServers) || mutated;
    // Orphaned mcpState (and its per-tool approvals) is pruned by
    // PluginService.reload(); this tab only creates entries and heals URLs, so
    // one prune path owns the guard.
    // Prune transient deleted cache entries that have reappeared (recreated outside)
    const alivePaths = new Set(plugins.map((plugin) => plugin.rootPath));
    this.externallyDeletedPlugins = this.externallyDeletedPlugins.filter((plugin) => !alivePaths.has(plugin.rootPath));
    return mutated;
  }
}

/** The secret field that holds the `user:pass@` moved out of URL field `key`, if any. */
function urlCredentialsKey(key: string): string | undefined {
  const parts = key.split(".");
  const last = parts.pop() ?? "";
  const name = last === "proxyUrl" ? "proxyCredentials" : `${last}Credentials`;
  const candidate = [...parts, name].join(".");
  const field = settingsField(candidate);
  return field && field.kind === "secret" ? candidate : undefined;
}
