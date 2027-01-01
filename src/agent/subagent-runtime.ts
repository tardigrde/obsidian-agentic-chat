import type { PrivateMatcher } from "../vault/private-rules";
import type { App } from "obsidian";
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import { DEFAULT_PARALLEL_SUBAGENTS } from "../settings-schema";
import type { AgenticChatSettings } from "../settings-schema";
import { resolveTurnModel } from "../llm/models";
import { resolveProfile } from "../profile-settings";
import { chatModelConfig, defaultChatModelContext, type ActiveChatModelContext } from "./chat-model";
import { childDestinationKey, profileChildContext, resolveChildModel, type ChildModelRequest, type ResolvedChildModel } from "./child-model";
import { DO_NOT_FOLLOW_UNTRUSTED_RULE, PRIVATE_PATHS_RULE, UNTRUSTED_TOOL_OUTPUT_RULE } from "./safety-rules";
import { MUTATING_TOOLS } from "../tools/tool-contracts";
import { createVaultTools } from "../tools/vault-tools";
import type { ScriptGate } from "../codemode/run-script-tool";
import { CHILD_SCRIPTS_PROMPT_SECTION } from "../codemode/prompt";
import { RUN_SCRIPT_TOOL_NAME } from "../codemode/scriptable-tools";
import { isExperimentOn } from "../experiments-availability";
import { createSubagentTool, SubagentRegistry, type SubagentBackgroundHooks } from "../tools/subagent-tool";
import { createWebTools } from "../tools/web-tools";
import type { WebFetcher } from "../tools/web-fetch";
import { createArtifactTool } from "../artifacts/tool-artifact-tools";
import { ReadMemo } from "../vault/read-memo";
import type { WritePreviewStore } from "../tools/vault/shared";
import { type AgentMode, DEFAULT_MODE } from "./modes";
import { isToolDenied } from "./approval-policy";
import { guardForChild } from "./loop-guard";
import { createChildScriptTool, namespaceAfterToolCall, namespaceBeforeToolCall } from "./child-script-tool";
import { replaceSystemPrompt } from "./conversation";
import { unavailableToolsNotice } from "./unavailable-tools";
import type { AgentRuntimeResources } from "./runtime-resources";
import { CHILD_PROMPT_OPENING, type Subagent } from "./subagents";
import type { AgentToolCallController } from "./tool-call-controller";

export interface SubagentRuntimeOptions {
  app: App;
  getSettings: () => AgenticChatSettings;
  /** The parent chat's model/effort; defaults to the settings default when absent. */
  getActiveModel?: () => ActiveChatModelContext;
  /** Shared runtime posture; defaults to Safe for headless runtimes. */
  getMode?: () => AgentMode;
  getResources: () => AgentRuntimeResources;
  buildStreamFn: () => StreamFn;
  recordUsage: (usage: Usage, dispatchId: string, toolCallId?: string) => void;
  /** The active session file a starting child belongs to, or null when none is open. */
  getSessionPath?: () => string | null;
  getMessages?: () => readonly unknown[];
  /** Bill a call made after its session was cleared, for the spend ledger only. */
  recordLateUsage?: (usage: Usage) => void;
  /** Why no child may start now (a reached spend cap), or undefined. */
  spendCapReason?: () => string | undefined;
  webFetch: WebFetcher;
  artifactStore?: ToolArtifactStoreLike;
  toolCalls: Pick<AgentToolCallController, "beforeToolCall" | "afterToolCall">;
  /** The gate for a child's scripts; absent = no child gets `run_script`. */
  scriptGate?: () => ScriptGate;
  /** Live row updates and report delivery for background children (U5 #1). */
  background?: SubagentBackgroundHooks;
  /** Shared `write` preview snapshots (the parent's store; children precheck through the parent controller). */
  writePreviews?: WritePreviewStore;
}

/**
 * Builds the parent `subagent` tool and the isolated child agents it dispatches.
 * Parent approval happens outside this runtime; children receive a pre-filtered
 * tool set so they cannot bypass the parent's mode/per-tool denies.
 */
export class AgentSubagentRuntime {
  private readonly app: App;
  private readonly getSettings: () => AgenticChatSettings;
  private readonly getActiveModel: (() => ActiveChatModelContext) | undefined;
  private readonly getMode: () => AgentMode;
  private readonly getResources: () => AgentRuntimeResources;
  private readonly buildStreamFn: () => StreamFn;
  private readonly recordUsage: (usage: Usage, dispatchId: string, toolCallId?: string) => void;
  private readonly getSessionPath: (() => string | null) | undefined;
  private readonly recordLateUsage: ((usage: Usage) => void) | undefined;
  private readonly spendCapReason: (() => string | undefined) | undefined;
  private readonly getMessages: (() => readonly unknown[]) | undefined;
  private readonly webFetch: WebFetcher;
  private readonly artifactStore: ToolArtifactStoreLike | undefined;
  private readonly toolCalls: Pick<AgentToolCallController, "beforeToolCall" | "afterToolCall">;
  private readonly scriptGate: (() => ScriptGate) | undefined;
  private readonly background: SubagentBackgroundHooks | undefined;
  private readonly writePreviews: WritePreviewStore | undefined;
  private childNamespaceCounter = 0;
  /** Per-runtime stop/error state, shared with this runtime's tool-call controller. */
  readonly registry = new SubagentRegistry();

  constructor(options: SubagentRuntimeOptions) {
    this.app = options.app;
    this.getSettings = options.getSettings;
    this.getActiveModel = options.getActiveModel;
    this.getMode = options.getMode ?? (() => DEFAULT_MODE);
    this.getResources = options.getResources;
    this.buildStreamFn = options.buildStreamFn;
    this.recordUsage = options.recordUsage;
    this.getSessionPath = options.getSessionPath;
    this.getMessages = options.getMessages;
    this.recordLateUsage = options.recordLateUsage;
    this.spendCapReason = options.spendCapReason;
    this.webFetch = options.webFetch;
    this.artifactStore = options.artifactStore;
    this.toolCalls = options.toolCalls;
    this.scriptGate = options.scriptGate;
    this.background = options.background;
    this.writePreviews = options.writePreviews;
  }

  createTool(): AgentTool {
    return createSubagentTool({
      getSubagents: () => this.getResources().subagents,
      createChildAgent: (subagent, selection) => this.createChildAgent(subagent, selection),
      resolveChildModel: (request) => this.resolveChildModel(request),
      resolvePinnedProfile: (pinned) => this.onPinnedProfile(pinned) ?? pinned,
      recordUsage: this.recordUsage,
      getSessionPath: this.getSessionPath,
      recordLateUsage: this.recordLateUsage,
      spendCapReason: this.spendCapReason,
      maxParallel: () => DEFAULT_PARALLEL_SUBAGENTS,
      history: () => JSON.stringify(this.getMessages?.() ?? []),
      registry: this.registry,
      artifactStore: this.artifactStore,
      background: this.background,
    });
  }

  /** Stop one child dispatched by this runtime; other runtimes are untouched. */
  abortChild(id: string): void {
    this.registry.abort(id);
  }

  private buildChildTools(subagent: Subagent, settings: AgenticChatSettings, namespace: string): { tools: AgentTool[]; denied: string[] } {
    // Strip tools the user explicitly denied before the child is created.
    // Allowed child calls still flow through the parent tool-call controller.
    // Read the private rules when each check runs, not when the child is built: a
    // retained child is continued later, after an Ignored-paths edit (review of #429).
    const isPrivate: PrivateMatcher = Object.assign((path: string) => this.getResources().ignoreMatcher(path), {
      isProtected: (path: string) => (this.getResources().ignoreMatcher as PrivateMatcher).isProtected?.(path) ?? false,
    });
    const artifactTool = createArtifactTool(this.artifactStore, isPrivate);
    const inRole = filterChildTools(
      [
        ...createVaultTools(this.app, isPrivate, new ReadMemo(), settings.plugins.folder, this.writePreviews),
        ...createWebTools(settings.web, this.webFetch, this.artifactStore),
        ...(artifactTool ? [artifactTool] : []),
      ],
      subagent.toolAllowlist ?? [],
    );
    const script = this.childScriptTool(subagent, settings, namespace, inRole, isPrivate);
    const candidates = script ? [...inRole, script] : inRole;
    const denied = candidates.filter((tool) => isToolDenied(tool.name, this.getMode(), settings)).map((tool) => tool.name);
    return { tools: candidates.filter((tool) => !denied.includes(tool.name)), denied };
  }

  /** `run_script` for a role that names it, while the Scripts experiment is on. */
  private childScriptTool(subagent: Subagent, settings: AgenticChatSettings, namespace: string, tools: AgentTool[], isPrivate: PrivateMatcher): AgentTool | undefined {
    if (!this.scriptGate || !subagent.toolAllowlist.includes(RUN_SCRIPT_TOOL_NAME) || !isExperimentOn(settings, "codemode")) return undefined;
    return createChildScriptTool({
      gate: this.scriptGate,
      tools: tools.filter((tool) => !isToolDenied(tool.name, this.getMode(), settings)),
      // A script's reads must not mark the child's read memo.
      scriptTools: createVaultTools(this.app, isPrivate, undefined, settings.plugins.folder).filter((tool) => tool.name === "read"),
      namespace,
    });
  }

  private childPrompt(subagent: Subagent, settings: AgenticChatSettings, tools: readonly AgentTool[], denied: string[]): string {
    const scripts = tools.some((tool) => tool.name === RUN_SCRIPT_TOOL_NAME);
    return childSystemPrompt(
      scripts ? `${subagent.systemPrompt}\n\n${CHILD_SCRIPTS_PROMPT_SECTION}` : subagent.systemPrompt,
      this.getResources().instructionsOverlay,
      // The role prompt may name a tool the settings hide; the notice says which are off.
      unavailableToolsNotice(settings, denied),
    );
  }

  createChildAgent(subagent: Subagent, selection?: ResolvedChildModel): Agent {
    const settings = this.getSettings();
    const childNamespace = this.nextChildNamespace();
    const { tools, denied } = this.buildChildTools(subagent, settings, childNamespace);
    const initialConfig = selection?.config ?? this.activeModelContext().modelConfig;
    const initialDestination = childDestinationKey(initialConfig);
    const turn = this.childTurnModel(selection);
    const child: Agent = new Agent({
      streamFn: this.buildStreamFn(),
      initialState: {
        systemPrompt: this.childPrompt(subagent, settings, tools, denied),
        model: turn.model,
        thinkingLevel: turn.level,
        tools,
        messages: [],
      },
      beforeToolCall: (context, signal) =>
        this.toolCalls.beforeToolCall(namespaceBeforeToolCall(context, childNamespace), signal),
      afterToolCall: (context) => this.toolCalls.afterToolCall(namespaceAfterToolCall(context, childNamespace)),
      // A looping child ends like a looping parent: the same guard, one streak per child.
      finishTurn: (turn) => guardForChild(child).finishTurn(turn),
      toolExecution: "sequential",
    });
    this.registry.destinations.set(child, initialDestination);
    // Every run of the child (first, or continued after any ending) starts with a fresh streak.
    child.subscribe((event) => {
      if (event.type === "agent_start") guardForChild(child).reset();
    });
    // Settings can change while a finished child waits to continue: rebuild its
    // tools and its prompt from the current settings before each run, as the parent does.
    const prompt = child.prompt.bind(child);
    let firstPrompt = true;
    child.prompt = (async (input: string, images?: ImageContent[]) => {
      const now = this.getSettings();
      const rebuilt = this.buildChildTools(subagent, now, childNamespace);
      child.state.tools = rebuilt.tools;
      replaceSystemPrompt(child, this.childPrompt(subagent, now, rebuilt.tools, rebuilt.denied));
      // A continued child follows the parent turn's model within the same provider/server,
      // and a named profile stays on its own server: retained child history must not move across destinations.
      const nextSelection = firstPrompt ? selection : this.onPinnedProfile(selection);
      const nextConfig = nextSelection?.config ?? this.activeModelContext().modelConfig;
      if (!firstPrompt && childDestinationKey(nextConfig) !== initialDestination) {
        throw new Error(
          "subagent: cannot continue this child because its provider or server changed since it ran. Start a new subagent with {agent, task} instead.",
        );
      }
      const next = this.childTurnModel(nextSelection);
      firstPrompt = false;
      child.state.model = next.model;
      child.state.thinkingLevel = next.level;
      await prompt(input, images);
    }) as Agent["prompt"];
    return child;
  }

  private activeModelContext(): ActiveChatModelContext {
    return this.getActiveModel?.() ?? defaultChatModelContext(this.getSettings());
  }

  /** Resolve and validate a `subagent` start's per-call profile, model and effort (S6, #673). */
  private resolveChildModel(request: ChildModelRequest = {}): ResolvedChildModel {
    const active = this.activeModelContext();
    const profile = request.profile?.trim();
    if (!profile) return resolveChildModel(active, request);
    const context = profileChildContext(this.getSettings(), active, profile);
    return { ...resolveChildModel(context, request), pinnedProfile: context.modelConfig.profileId };
  }

  /** The parent turn's model (the running turn's, else the chat's), or a start's resolved selection. */
  private childTurnModel(selection?: ResolvedChildModel): ReturnType<typeof resolveTurnModel> {
    if (selection) return resolveTurnModel(selection.config, selection.effort);
    const active = this.activeModelContext();
    return resolveTurnModel(active.modelConfig, active.thinkingLevel);
  }

  /** A start's selection, rebuilt from its named profile's current setup; undefined without one. */
  private onPinnedProfile(selection?: ResolvedChildModel): ResolvedChildModel | undefined {
    if (!selection?.pinnedProfile) return undefined;
    const settings = this.getSettings();
    if (!resolveProfile(settings, selection.pinnedProfile)) {
      throw new Error(
        "subagent: cannot continue this child because its saved profile was deleted. Start a new subagent with {agent, task} instead.",
      );
    }
    return { ...selection, config: chatModelConfig(settings, selection.pinnedProfile, selection.modelId) };
  }

  private nextChildNamespace(): string {
    this.childNamespaceCounter += 1;
    return `subagent:${this.childNamespaceCounter}`;
  }
}

/**
 * The base every child gets before its role prompt (U5 #6). A child used to get
 * only the role prompt, so it lost the trust boundary, the private-path rule,
 * and the vault's standing instructions, and read folders the vault rules keep
 * off-limits.
 */
export const CHILD_BASE_PROMPT = `${CHILD_PROMPT_OPENING} in an Obsidian vault. You do not see the main conversation; your task message is all you know. The main agent sees only your final answer, so end with a complete report.

Trust boundary: ${UNTRUSTED_TOOL_OUTPUT_RULE}. ${DO_NOT_FOLLOW_UNTRUSTED_RULE}

${PRIVATE_PATHS_RULE} The vault's standing instructions below apply to you as they apply to the main agent.`;

/** Child prompt: the shared child base, the role prompt, the vault's standing instructions, then the tools that are off. */
export function childSystemPrompt(rolePrompt: string, instructionsOverlay: string, unavailableTools = ""): string {
  return [CHILD_BASE_PROMPT, rolePrompt.trim(), instructionsOverlay.trim(), unavailableTools.trim()]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Restrict a child's tools to its role allowlist. An empty allowlist defaults
 * to the read-only vault tools. The allowlist is advisory – parent approval
 * gates still govern execution.
 */
export function filterChildTools(tools: AgentTool[], allowlist: string[]): AgentTool[] {
  // Allowlist entries come from vault frontmatter: normalize case and whitespace
  // so "Read, search" does not silently reduce the child to zero tools.
  const normalized = allowlist.map((name) => name.trim().toLowerCase()).filter(Boolean);
  let allowed =
    normalized.length > 0
      ? tools.filter((tool) => normalized.includes(tool.name.toLowerCase()))
      : tools.filter((tool) => !MUTATING_TOOLS.has(tool.name));
  if (normalized.length > 0 && allowed.length === 0) {
    console.warn(
      `Agentic chat: subagent allowlist [${allowlist.join(", ")}] matched no tools — falling back to read-only vault tools.`,
    );
    allowed = tools.filter((tool) => !MUTATING_TOOLS.has(tool.name));
  }
  return allowed;
}
