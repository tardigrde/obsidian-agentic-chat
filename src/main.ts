import { deprecated } from "./deprecations";
import {
  Platform,
  Plugin,
  TFile,
  TFolder,
  WorkspaceLeaf,
  type Editor,
  type MarkdownFileInfo,
  type MarkdownView,
  type Menu,
  type TAbstractFile,
} from "obsidian";
import { VIEW_TYPE_AGENT_CHAT } from "./constants";
import { apiKeyForGateway } from "./profile-settings";
import { AgenticChatSettingTab } from "./settings";
import {
  type AgenticChatSettings,
  DEFAULT_SETTINGS,
  mergeSettings,
  retiredSettingsNotices,
  settingsLoadProblems,
  SettingsVersionError,
} from "./settings-schema";
import { AgentService, type ToolApprovalRequest } from "./agent/agent-service";
import type { UserApprovalChoice } from "./agent/tool-call-controller";
import type { AskUserHandler } from "./tools/ask-user-tool";
import { e2eAgentWiring, installE2ECodemodeProbe } from "./agent/e2e-stream";
import { ToolArtifactStore } from "./artifacts/tool-artifact-store";
import {
  MCP_OAUTH_OBSIDIAN_PROTOCOL_ACTION,
  McpOAuthObsidianCallbackBridge,
  type McpOAuthCallbackReceiver,
} from "./mcp/oauth";
import { ObsidianSessionManager, SessionWriteRegistry } from "./session/session-manager";
import { initPricingCache } from "./llm/pricing-cache";
import { configureCapabilityProbe } from "./llm/capability-store";
import { createDynamicProxiedBinaryFetcher, createDynamicProxiedFetcher, createProxiedFetcher } from "./mcp/fetcher";
import { createObsidianBinaryFetcher, createObsidianFetcher } from "./tools/web-fetch";
import { createImportBytesFetcher } from "./plugins/import/url-source";
import { shouldCollapseLeftSidebar } from "./ui/chat-placement";
import { ChatView } from "./ui/chat-view";
import { selectedLines, type LineRange } from "./ui/context-attachments";
import {
  ObsidianSecretStore,
  clearChangedOriginSecrets,
  MemorySecretStore,
  hydrateSettingsSecrets,
  settingsForStorage,
} from "./secrets/secret-store";
import { migrateLegacyPlaintextSecrets, withUnmigratedSecrets } from "./secrets/legacy-plaintext";
import { retainedBackupNotice } from "./plugins/import-sweep";
import { PluginService } from "./plugins/service";
import { isExperimentOn } from "./experiments-availability";
import type { AgentMode } from "./agent/modes";
import { RuntimeMode } from "./runtime-mode";
import { SettingsStore } from "./settings-store";
import { showErrorNotice, showNotice } from "./ui/notifications";

declare const __AGENTIC_CHAT_ENABLE_E2E_STREAM__: boolean;

interface EditorSelectionSnapshot {
  text: string;
  lines: LineRange;
}

function readSelection(editor: Editor): EditorSelectionSnapshot | null {
  const text = editor.getSelection().trim();
  if (!text) return null;
  return { text, lines: selectedLines(editor.getCursor("from"), editor.getCursor("to")) };
}

export default class AgenticChatPlugin extends Plugin {
  /** The same object the settings store owns; both change only through the store. */
  settings: AgenticChatSettings = DEFAULT_SETTINGS;
  /** Session posture shared by every chat view. Runtime only: never saved. */
  private readonly runtimeMode = new RuntimeMode({
    isBusy: () => this.isAnyViewInFlight(),
    isAutoOn: () => isExperimentOn(this.settings, "auto-mode"),
    views: () => this.chatViews(),
  });
  /** False when data.json belongs to a newer build; saves must not overwrite it. */
  private settingsWritable = true;
  /** The last settings this build could read. A newer-version file puts defaults in `settings`; those say nothing about a moved URL. */
  private settingsBeforeNewerVersion: AgenticChatSettings | undefined;
  private secretStore!: ObsidianSecretStore;
  private settingTab?: AgenticChatSettingTab;
  /** Aborted on unload: a waiting OAuth sign-in ends and frees its port. */
  readonly unloading = new AbortController();
  private readonly sessionWriteRegistry = new SessionWriteRegistry();
  private readonly mcpOAuthCallbacks = new McpOAuthObsidianCallbackBridge();
  readonly settingsStore = new SettingsStore(
    DEFAULT_SETTINGS,
    (settings) => this.persistSettings(settings),
    () => this.runtimeMode.settingsChanged(),
  );
  readonly pluginService = new PluginService(
    this.app,
    () => this.settings,
    () => this.saveSettings(),
    () =>
      createImportBytesFetcher(
        createDynamicProxiedBinaryFetcher(() => this.settings.network, createObsidianBinaryFetcher()),
      ),
  );

  onunload(): void {
    this.unloading.abort();
  }

  async onload(): Promise<void> {
    this.secretStore = new ObsidianSecretStore(this.app);
    await this.loadSettings();
    // Recover an interrupted package install before any turn can load plugins:
    // a retained backup must own the settings readers use.
    try {
      await this.pluginService.sweepImportStages();
      const kept = this.pluginService.retainedImportBackupNames();
      if (kept.length > 0) showNotice(retainedBackupNotice(this.settings.plugins.folder, kept), 0);
    } catch (error: unknown) {
      console.warn("Agentic chat: could not sweep interrupted plugin imports", error);
    }
    initPricingCache(this.app, this, () =>
      createDynamicProxiedFetcher(() => this.settings.network, createObsidianFetcher()),
    );
    installE2ECodemodeProbe({ enabled: typeof __AGENTIC_CHAT_ENABLE_E2E_STREAM__ !== "undefined" && __AGENTIC_CHAT_ENABLE_E2E_STREAM__ });
    // Ask the user's own gateway what the model can do (levels, context), in the background.
    configureCapabilityProbe({
      fetcher: () => (this.settings.network.proxyUrl ? createProxiedFetcher(this.settings.network) : createObsidianFetcher()),
      apiKey: (provider, baseUrl, profileId) => apiKeyForGateway(this.settings, provider, baseUrl, profileId),
      proxyUrl: () => this.settings.network.proxyUrl ?? "",
      adapter: this.app.vault.adapter,
      path: `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/capabilities-cache.json`,
    });

    // Materialize the user's empty skill collection on first load (only when
    // absent; never overwrites edits). Built-in skills are served from the
    // plugin code and never copied to the vault (U4 #12): an upgrade always
    // ships their current text, and a vault skill of the same name overrides.
    // Fire-and-forget: failures must not block plugin startup.
    void (async () => {
      try {
        await this.pluginService.ensureMySkillsMaterialized();
      } catch (error: unknown) {
        console.warn("Agentic chat: could not materialize the user skill collection", error);
      }
    })();

    this.registerView(VIEW_TYPE_AGENT_CHAT, (leaf) => new ChatView(leaf, this));
    this.registerObsidianProtocolHandler(MCP_OAUTH_OBSIDIAN_PROTOCOL_ACTION, (params) => {
      if (!this.mcpOAuthCallbacks.handleProtocolCallback(params)) {
        showErrorNotice("Agentic Chat MCP OAuth: no sign-in flow is waiting for this callback.");
      }
    });

    this.addRibbonIcon("messages-square", "Open agentic chat", () => void this.activateView());

    this.addCommand({
      id: "open-chat",
      name: "Open chat",
      callback: () => void this.activateView(),
    });

    this.addCommand({
      id: "new-conversation",
      name: "New conversation",
      callback: () => void this.runOnActiveView((view) => view.startNewConversation()),
    });

    this.addCommand({
      id: "send-to-chat",
      name: "Send selection or note to chat",
      editorCallback: (editor, info) => this.sendEditorToChat(editor, info),
    });

    this.registerContextMenus();
    this.settingTab = new AgenticChatSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // Vault edits touching the plugins folder invalidate the plugin cache so
    // the settings tab and /doctor re-scan on the next render instead of
    // showing a stale tree (external sync, hand-edited manifests).
    const invalidateFor = (file: { path: string }) => this.pluginService.invalidateFor(file.path);
    this.registerEvent(this.app.vault.on("modify", invalidateFor));
    this.registerEvent(this.app.vault.on("create", invalidateFor));
    this.registerEvent(this.app.vault.on("delete", invalidateFor));
    this.registerEvent(this.app.vault.on("rename", invalidateFor));
  }

  /**
   * Build a fresh agent service backed by its own session manager. The chat view
   * creates one per tab so multiple conversations can run independently in a leaf.
   */
  createAgentService(options: {
    askUser?: AskUserHandler;
    confirmToolCall?: (request: ToolApprovalRequest, signal?: AbortSignal) => Promise<UserApprovalChoice>;
  } = {}): AgentService {
    const sessionManager = ObsidianSessionManager.forPlugin(this.app, this, this.sessionWriteRegistry);
    return new AgentService({
      app: this.app,
      getSettings: () => this.settings,
      getMode: () => this.mode,
      sessionManager,
      confirmToolCall: options.confirmToolCall ?? ((request) => this.denyWithoutChatView(request)),
      askUser: options.askUser,
      ...e2eAgentWiring({ enabled: __AGENTIC_CHAT_ENABLE_E2E_STREAM__ }),
      saveSettings: () => this.saveSettings(),
      pluginService: this.pluginService,
      artifactStore: ToolArtifactStore.forPlugin(this.app, this, {
        referencedArtifactIds: () => sessionManager.listReferencedArtifactIds(),
      }),
    });
  }

  createMcpOAuthCallbackReceiver(): McpOAuthCallbackReceiver {
    return this.mcpOAuthCallbacks.createReceiver();
  }

  /** Reveal the chat view, then run `fn` against it (commands act on the active view). */
  private async runOnActiveView(fn: (view: ChatView) => void | Promise<void>): Promise<void> {
    await this.activateView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_AGENT_CHAT)[0];
    if (leaf?.view instanceof ChatView) await fn(leaf.view);
  }

  private registerContextMenus(): void {
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        this.addEditorSelectionMenuItem(menu, editor, info);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        this.addVaultEntryMenuItem(menu, [file]);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("files-menu", (menu, files) => {
        this.addVaultEntryMenuItem(menu, files);
      }),
    );
  }

  private addEditorSelectionMenuItem(
    menu: Menu,
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo,
  ): void {
    // Captured when the menu opens: a lost selection must not send the whole note.
    const selection = readSelection(editor);
    if (!selection) return;
    const sourcePath = info.file?.path;
    menu.addItem((item) =>
      item
        .setTitle("Send selection to Agentic Chat")
        .setIcon("messages-square")
        .onClick(() => this.attachSelectionToChat(selection, sourcePath)),
    );
  }

  /** Put the selection, or the note when nothing is selected, into the composer. Nothing is sent. */
  private sendEditorToChat(editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
    const file = info.file;
    // Read the editor now: revealing the chat moves the focus.
    const selection = readSelection(editor);
    if (selection) {
      this.attachSelectionToChat(selection, file?.path);
    } else if (file) {
      void this.runOnActiveView((view) => view.attachVaultEntryFromMenu(file));
    }
  }

  private addVaultEntryMenuItem(menu: Menu, files: TAbstractFile[]): void {
    const entries = files.filter((file): file is TFile | TFolder => file instanceof TFile || file instanceof TFolder);
    if (entries.length === 0) return;
    menu.addItem((item) =>
      item
        .setTitle(entries.length === 1 ? "Send to Agentic Chat" : "Send files to Agentic Chat")
        .setIcon("messages-square")
        .onClick(
          () =>
            void this.runOnActiveView((view) => {
              for (const entry of entries) view.attachVaultEntryFromMenu(entry);
            }),
        ),
    );
  }

  private attachSelectionToChat(selection: EditorSelectionSnapshot, sourcePath?: string): void {
    void this.runOnActiveView((view) => view.attachSelectionFromMenu(selection.text, sourcePath, selection.lines));
  }

  /**
   * Approvals render inline in the chat tab that asked. A service built
   * without a chat view has no place to ask, so the call is denied.
   */
  private async denyWithoutChatView(request: ToolApprovalRequest): Promise<UserApprovalChoice> {
    return { approved: false, remember: false, reason: `No chat view is open to approve "${request.label}".` };
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_AGENT_CHAT);
    let leaf: WorkspaceLeaf | null = existing[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE_AGENT_CHAT, active: true });
    }
    // A narrow desktop window cannot hold both sidebars: make room for the chat.
    if (shouldCollapseLeftSidebar(window.innerWidth, Platform.isMobile, workspace.leftSplit.collapsed)) {
      workspace.leftSplit.collapse();
    }
    await workspace.revealLeaf(leaf);
    workspace.setActiveLeaf(leaf, { focus: true });
  }

  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as Partial<AgenticChatSettings> | null;
    // Capture legacy skills/templates folder settings BEFORE the first save
    // rewrites data.json in the new schema (mergeSettings drops those keys),
    // so the one-time migration below can preserve the user's skills.
    const legacySkillFolders = legacySkillFolderPaths(stored);
    // Move any pre-secretStorage plaintext credentials into the secret store
    // once, before mergeSettings reads the persisted shape. The legacy keys are
    // deleted from the stored object, so no plaintext fallback reaches runtime
    // settings and the next save cannot write them back to data.json. A value
    // the store refuses stays in memory for this session only.
    const unmigrated = migrateLegacyPlaintextSecrets(stored, this.secretStore);
    if (unmigrated.length > 0) {
      console.warn("Agentic chat: could not move legacy secrets to secure storage", unmigrated.map((f) => f.secretId));
      showErrorNotice("Could not move your API key to secure storage; it is kept in memory for this session");
    }
    // Read what THIS data.json still carries before mergeSettings drops it, so
    // the user learns which retired settings changed behaviour on upgrade.
    const retiredNotices = retiredSettingsNotices(stored);
    try {
      this.settings = mergeSettings(stored);
    } catch (error) {
      if (!(error instanceof SettingsVersionError)) throw error;
      // The format is newer than this build. Run on defaults in memory, but do
      // not save: the user's file must survive to be opened by the newer build.
      this.settings = structuredClone(DEFAULT_SETTINGS);
      this.settingsStore.replace(this.settings);
      this.settingsWritable = false;
      showErrorNotice(error.message);
      console.warn(`Agentic chat: ${error.message}`);
      return;
    }
    this.settingsStore.replace(this.settings);
    hydrateSettingsSecrets(this.settings, withUnmigratedSecrets(this.secretStore, unmigrated));
    // A stored value the settings tab would refuse is kept when its default would
    // widen access (an allowlist, ignored paths) or switch a gateway: say so.
    const loadProblems = settingsLoadProblems(this.settings, this.app.vault.configDir);
    if (loadProblems.length > 0) {
      showNotice(
        `Agentic Chat: these settings were kept as stored, but the settings tab would refuse them. Fix them in Settings → Agentic Chat. ${loadProblems.join(" ")}`,
        0,
      );
    }
    if (legacySkillFolders.length > 0) {
      deprecated("skills-legacy-folders");
      // Run the migration before persisting the new schema: if it fails we
      // skip the save, so data.json keeps the legacy keys and the migration
      // retries on the next load instead of permanently losing the user's
      // skills. Bounded one-time cost, only for configured legacy folders.
      const migrated = await this.tryMigrateLegacySkillFolders(legacySkillFolders);
      if (!migrated) return;
    }
    try {
      await this.saveSettings();
    } catch {
      // The store already refused a write or data.json is unwritable; a failing
      // save must not block load, and no secret value is logged (#493).
      console.warn(
        unmigrated.length === 0
          ? "Agentic chat: could not save settings on load"
          : "Agentic chat: could not save settings after secret migration failure",
      );
    }
    // Shown once: the save above rewrites data.json without the retired keys.
    if (retiredNotices.length > 0) {
      showNotice(`Agentic Chat: ${retiredNotices.join(" ")}`, 0);
    }
  }

  /**
   * Obsidian calls this when data.json changes outside the plugin (vault
   * Sync, another device, a hand edit). Reload the external values in memory
   * instead of letting the next save overwrite them.
   */
  async onExternalSettingsChange(): Promise<void> {
    try {
      const stored = (await this.loadData()) as Partial<AgenticChatSettings> | null;
      const previous = this.settingsWritable ? this.settings : this.settingsBeforeNewerVersion;
      // A file of an old version can hold a key in plain text. That key belongs
      // to the URL next to it, so it moves in only after the clear below.
      const file = structuredClone(stored);
      // First on a scratch store: mergeSettings copies the secret IDs that this repairs.
      migrateLegacyPlaintextSecrets(stored, new MemorySecretStore());
      let next: AgenticChatSettings;
      try {
        next = mergeSettings(stored);
      } catch (error) {
        if (!(error instanceof SettingsVersionError)) throw error;
        this.settingsBeforeNewerVersion = previous;
        this.settings = structuredClone(DEFAULT_SETTINGS);
        this.settingsStore.replace(this.settings, { notify: true });
        this.settingsWritable = false;
        this.settingTab?.update();
        this.runtimeMode.settingsChanged();
        showErrorNotice(error.message);
        console.warn(`Agentic chat: ${error.message}`);
        return;
      }
      if (previous) clearChangedOriginSecrets(previous, next, this.secretStore);
      const unmigrated = migrateLegacyPlaintextSecrets(file, this.secretStore);
      hydrateSettingsSecrets(next, withUnmigratedSecrets(this.secretStore, unmigrated));
      this.settingsWritable = true;
      this.settingsBeforeNewerVersion = undefined;
      this.settings = next;
      this.settingsStore.replace(next, { notify: true });
      // The open tab holds rows built on the old object; an edit there would not be saved (RW-14).
      this.settingTab?.update();
      this.runtimeMode.settingsChanged();
    } catch (error: unknown) {
      console.warn("Agentic chat: could not reload externally changed settings", error);
    }
  }

  /** Best-effort one-time migration of pre-plugins skills folders. Returns false when it failed and should be retried. */
  private async tryMigrateLegacySkillFolders(folders: string[]): Promise<boolean> {
    try {
      const created = await this.pluginService.materializeLegacySkills(folders);
      if (created) {
        showNotice(
          "Agentic Chat: migrated your Skills/Templates folders into an editable 'legacy-skills' plugin package.",
        );
      }
      return true;
    } catch (error) {
      console.warn("Agentic chat: could not migrate legacy skills folders", error);
      return false;
    }
  }

  async saveSettings(): Promise<void> {
    await this.settingsStore.save();
  }

  private async persistSettings(settings: AgenticChatSettings): Promise<void> {
    if (!this.settingsWritable) {
      throw new Error("Settings were written by a newer version of Agentic Chat; update the plugin to change them.");
    }
    await this.saveData(settingsForStorage(settings, this.secretStore));
  }

  /** The shared runtime mode, read by every chat view and every agent service. */
  get mode(): AgentMode {
    return this.runtimeMode.current;
  }

  /** One runtime posture for every view. False means no change landed. */
  setMode(target: AgentMode): boolean {
    return this.runtimeMode.set(target);
  }

  /** Subscribe to runtime mode changes. Returns an unsubscribe function. */
  onModeChange(listener: (mode: AgentMode) => void): () => void {
    return this.runtimeMode.onChange(listener);
  }

  private chatViews(): ChatView[] {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE_AGENT_CHAT).flatMap((leaf) => (leaf.view instanceof ChatView ? [leaf.view] : []));
  }

  /** Whether any chat view has a turn preparing or running — the mode transition gate. */
  isAnyViewInFlight(): boolean {
    return this.chatViews().some((view) => view.isTurnInFlight());
  }
}

/** Raw legacy skills/templates folder values from pre-plugins stored settings. */
function legacySkillFolderPaths(stored: Partial<AgenticChatSettings> | null | undefined): string[] {
  if (!stored || typeof stored !== "object") return [];
  const raw = stored as unknown as Record<string, unknown>;
  const folders: string[] = [];
  for (const key of ["skillsFolder", "templatesFolder"]) {
    const value = raw[key];
    if (typeof value === "string" && value.trim()) folders.push(value.trim());
  }
  return folders;
}
