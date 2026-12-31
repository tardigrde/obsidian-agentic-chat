import type { App } from "obsidian";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { formatSkillsForSystemPrompt, type Skill } from "../skills/skill-prompt";
import type { ContextLoadParts } from "./readouts";
import type { AgenticChatSettings } from "../settings-schema";
import type { WebFetcher } from "../tools/web-fetch";
import type { AskUserHandler } from "../tools/ask-user-tool";
import type { ReadMemo } from "../vault/read-memo";
import type { WritePreviewStore } from "../tools/vault/shared";
import type { PrivateMatcher } from "../vault/private-rules";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import type { Subagent } from "./subagents";
import type { PluginCatalog } from "../plugins/service";
import {
  EMPTY_AGENT_RUNTIME_RESOURCES,
  buildAgentParentTools,
  composeAgentSystemPrompt,
  loadAgentRuntimeResources,
  type AgentParentTools,
  type AgentRuntimeResources,
} from "./runtime-resources";
import { LoadedToolSet, isDeferredToolName, partitionTools } from "./tool-loading";
import { DEFAULT_MODE, type AgentMode } from "./modes";
import { isToolDenied } from "./approval-policy";
import { SKILL_TOOL_NAME } from "../tools/skill-tool";
import { configuredSecretValues } from "../settings-secrets";
import { collectDoctorInput, type DoctorSource } from "./doctor-input";
import { doctorReportForModel } from "./doctor-for-model";
import type { ScriptGate } from "../codemode/run-script-tool";
import { RUN_SCRIPT_TOOL_NAME } from "../codemode/scriptable-tools";

export interface AgentRuntimeResourceStateOptions {
  app: App;
  getSettings: () => AgenticChatSettings;
  readMemo: ReadMemo;
  /** Shared `write` preview snapshots for every tool instance of the service. */
  writePreviews?: WritePreviewStore;
  webFetch: WebFetcher;
  askUser?: AskUserHandler;
  saveSettings?: () => void | Promise<void>;
  artifactStore?: ToolArtifactStoreLike;
  /** Shared plugin catalog; without it the runtime scans the plugins folder itself. */
  plugins?: PluginCatalog;
  /** Clock for `current_time`; tests inject a fixed one. */
  now?: () => Date;
  /** Safe or YOLO; with the approval settings it decides which tools are hidden. */
  getMode?: () => AgentMode;
  /** The approval gate for script runs (the parent's tool-call controller). */
  scriptGate?: () => ScriptGate;
  /** The chat the `diagnostics` tool reports on; without it there is no such tool. */
  doctorSource?: DoctorSource;
}

/** What one turn sends: the system prompt and the tools, from one build. */
export interface PreparedTurn {
  systemPrompt: string;
  tools: AgentTool[];
}

export class AgentRuntimeResourceState {
  private resources: AgentRuntimeResources = EMPTY_AGENT_RUNTIME_RESOURCES;
  private reloadedAt: string | null = null;
  private reloadsStarted = 0;
  /** The reload that `resources` comes from. */
  private reloadShown = 0;
  private readonly loadedTools = new LoadedToolSet();
  private lastBuild: AgentParentTools | null = null;
  /** The subagent tool of the last turn, so a readout builds the same tool list. */
  private lastSubagentTool: AgentTool | undefined;

  constructor(private readonly options: AgentRuntimeResourceStateOptions) {}

  get current(): AgentRuntimeResources {
    return this.resources;
  }

  get lastReloadAt(): string | null {
    return this.reloadedAt;
  }

  getSkills(): Skill[] {
    return this.resources.skills;
  }

  getSubagents(): Subagent[] {
    return this.resources.subagents;
  }

  /** Names of the deferred tools loaded in this session. */
  getLoadedToolNames(): string[] {
    return this.loadedTools.list();
  }

  isPathIgnored(path: string): boolean {
    return this.resources.ignoreMatcher(path);
  }

  /** True when a built-in protected folder (not a user rule) blocks `path`. */
  isPathProtected(path: string): boolean {
    return (this.resources.ignoreMatcher as PrivateMatcher).isProtected?.(path) ?? false;
  }

  /**
   * Reset session-local state for a newly active transcript. The loaded
   * deferred tools are rebuilt from that transcript, so a reopened session can
   * still call the tools it loaded before.
   */
  clearSessionState(messages: readonly AgentMessage[] = []): void {
    this.loadedTools.restoreFromMessages(messages);
  }

  async reload(signal?: AbortSignal): Promise<AgentRuntimeResources> {
    // One catalog: take the PluginService cache when it holds a scan. Never call
    // its load(): that reload prunes plugin settings and saves, and the runtime
    // reloads at startup and after every invalidation.
    const plugins = this.options.plugins?.peekLoaded() ?? undefined;
    const reload = ++this.reloadsStarted;
    const loaded = await loadAgentRuntimeResources(
      this.options.app,
      this.options.getSettings(),
      this.options.webFetch,
      this.options.saveSettings,
      this.options.artifactStore,
      plugins,
      this.options.plugins?.hasRetainedImportBackup?.() === true,
      signal,
      this.options.getSettings,
    );
    // Reloads can overlap: an older one that ends last must not bring back what it read before a change.
    if (reload < this.reloadShown) return this.resources;
    this.reloadShown = reload;
    this.resources = loaded;
    this.reloadedAt = new Date().toISOString();
    return this.resources;
  }

  /**
   * The system prompt and tools of the next turn, from one build. The mode
   * cannot change while a turn streams, so a build at turn start is enough.
   */
  prepareTurn(settings: AgenticChatSettings, activeModelId: string, subagentTool?: AgentTool): PreparedTurn {
    this.lastSubagentTool = subagentTool;
    this.lastBuild = this.build(settings, subagentTool);
    return { systemPrompt: this.promptFor(settings, activeModelId, this.lastBuild), tools: this.lastBuild.active };
  }

  /** The system prompt the next turn would send (readouts; it builds fresh, so a settings edit shows at once). */
  composeSystemPrompt(settings: AgenticChatSettings, activeModelId: string): string {
    return this.promptFor(settings, activeModelId, this.build(settings, this.lastSubagentTool));
  }

  private promptFor(settings: AgenticChatSettings, activeModelId: string, build: AgentParentTools): string {
    return composeAgentSystemPrompt(
      settings,
      this.resources,
      this.selfAwarenessOverlay(activeModelId),
      // The whole deferred catalog, loaded or not: the prompt must not change
      // when search_tools loads a tool, or every load would break the prompt cache.
      build.all.filter((tool) => isDeferredToolName(tool.name)),
      build.denied,
      build.all.some((tool) => tool.name === RUN_SCRIPT_TOOL_NAME),
    );
  }

  /** What the system prompt and tool catalog hold, for the context breakdown. */
  contextParts(settings: AgenticChatSettings, activeTools: readonly AgentTool[]): ContextLoadParts {
    const active = new Set(activeTools.map((tool) => tool.name));
    // Only MCP tools count here; the tooltip labels them "MCP deferred".
    const deferred = this.build(settings, this.lastSubagentTool).all.filter((tool) => isDeferredToolName(tool.name) && tool.name.startsWith("mcp__"));
    const denied = isToolDenied(SKILL_TOOL_NAME, this.options.getMode?.() ?? DEFAULT_MODE, settings);
    return {
      instructions: this.resources.instructionsOverlay,
      skills: !denied && this.resources.skills.length > 0 ? formatSkillsForSystemPrompt(this.resources.skills) : "",
      deferredNotLoaded: deferred.filter((tool) => !active.has(tool.name)).length,
    };
  }

  /**
   * Tool changes for the next step of a running turn. `search_tools` adds to
   * the loaded set while it runs; a direct call to a deferred tool that was not
   * loaded fails once ("not found") and loads the tool. Returns the new active
   * tool list when it changed, else undefined.
   */
  toolsForNextStep(currentTools: readonly AgentTool[], toolResults: readonly ToolResultMessage[]): AgentTool[] | undefined {
    const build = this.lastBuild;
    if (!build) return undefined;
    const known = new Set(build.all.map((tool) => tool.name));
    const missed = toolResults
      .filter((result) => result.isError && isDeferredToolName(result.toolName) && known.has(result.toolName))
      .map((result) => result.toolName);
    this.loadedTools.add(missed);
    const { active } = partitionTools(build.all, this.loadedTools);
    const current = new Set(currentTools.map((tool) => tool.name));
    if (active.length === current.size && active.every((tool) => current.has(tool.name))) return undefined;
    return active;
  }

  /** The `/doctor` data for the model, from the state this turn loaded: it reloads nothing and saves nothing. */
  private diagnosticsReport(source: DoctorSource): string {
    const settings = this.options.getSettings();
    return doctorReportForModel(collectDoctorInput(source, settings, this.resources.plugins), {
      secrets: configuredSecretValues(settings),
      isIgnored: (path) => this.isPathIgnored(path),
      loadedAt: this.reloadedAt,
    });
  }

  private build(settings: AgenticChatSettings, subagentTool?: AgentTool): AgentParentTools {
    const source = this.options.doctorSource;
    return buildAgentParentTools({
      app: this.options.app,
      settings,
      mode: this.options.getMode?.() ?? DEFAULT_MODE,
      resources: this.resources,
      readMemo: this.options.readMemo,
      writePreviews: this.options.writePreviews,
      webFetch: this.options.webFetch,
      artifactStore: this.options.artifactStore,
      askUser: this.options.askUser,
      subagentTool,
      loadedTools: this.loadedTools,
      now: this.options.now,
      scriptGate: this.options.scriptGate,
      diagnosticsReport: source ? () => this.diagnosticsReport(source) : undefined,
    });
  }

  private selfAwarenessOverlay(activeModelId: string): string {
    return `Identity: you are the "agentic-chat" Obsidian plugin. You are currently using the model "${activeModelId}".`;
  }
}
