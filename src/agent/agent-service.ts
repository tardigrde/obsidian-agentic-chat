import type { ApprovalRecord } from "./approval-outcomes";
import { TFile, type App, type EventRef } from "obsidian";
import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Skill } from "../skills/skill-prompt";
import type { ThinkingChoice } from "../constants";
import type { ModelCapabilities } from "../llm/capabilities";
import type { ProviderId } from "../llm/models";
import { type ImageContent, type Usage } from "@earendil-works/pi-ai";
import { recordSpendUsd, spendCapInputFor } from "./service-spend";
import type { AgenticChatSettings } from "../settings-schema";
import { createAutoCheck } from "./auto-check";
import { apiKeyForProfile } from "../profile-settings";
import { newSessionDefaults } from "./chat-model";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import { effectiveProxy, type ProxySettings } from "../network/proxy";
import { createObsidianFetcher, type WebFetcher } from "../tools/web-fetch";
import { createDynamicProxiedFetcher } from "../mcp/fetcher";
import { AgentObservabilityRuntime } from "../observability/agent-observability";
import { type ObsidianSessionManager, type SessionInfo } from "../session/session-manager";
import { type Subagent } from "./subagents";
import { handleAgentRuntimeEvent } from "./agent-event-handler";
import { discardPrecheckForCall } from "../tools/precheck";
import {
  agentCompactionCount,
  agentSessionUsage,
  agentSupportsImages,
  hasUnknownUsage,
  priceUnknownCapNotice,
  sessionPriceUnknown,
} from "./service-readouts";
import { CachedContextOverheadCounter, type ContextReadout } from "./readouts";
import { AgentContextReadoutRuntime } from "./context-readout-runtime";
import { normalizeSteeringText, spendCapAbortReason, spendCapBlockReason, type SpendCapInput } from "./turn-control";
import { CapStopGate } from "./cap-stop";
import { AgentChatModel, type ActiveProfile, type ChatBinding } from "./agent-chat-model";
import { AgentTurnConfiguration } from "./turn-configuration";
import { AgentConversation } from "./conversation";
import { AgentParentConfigurationRuntime } from "./parent-agent-configuration";
import { AgentSessionLocalState } from "./session-local-state";
import { AgentToolCallController } from "./tool-call-controller";
import { AgentSessionEventRecorder } from "./session-event-recorder";
import { AgentActionAuditRecorder } from "./action-audit-log";
import { AgentFileCheckpointRecorder } from "./file-checkpoints";
import { AgentSessionActions, cleanupArtifactsAfterDelete } from "./session-actions";
import {
  type AgentCommandPlan, resolveAgentCommand, resolveInitCommand, resolveInstructionCommand, resolveSkillCommand,
} from "./command-dispatcher";
import { AgentCompactionRuntime } from "./compaction-runtime";
import { AgentConversationCompaction, type ManualCompactionResult } from "./conversation-compaction";
import { AgentManualCompaction } from "./manual-compaction";
import { AgentSteeringQueue } from "./steering-queue";
import { persistChildUsage, recordStoppedChild, type AgentProblem } from "./agent-problems";
import { createReportDelivery, retainReportsForRewind, settleMessageUsage } from "./report-delivery-runtime";
import type { SubagentReportDelivery } from "./subagent-reports";
import type { AgentServiceOptions } from "./agent-service-options";
import { conversationMessages, createMidTurnMessage, createUserMessage } from "./conversation-messages";
import {
  AgentServiceListeners,
  type AgentServiceChangeListener,
  type AgentServiceEventListener,
} from "./service-listeners";
import { AgentStreamRuntime } from "./stream-runtime";
import { AgentLoopGuard, DISABLED_LOOP_GUARD } from "./loop-guard";
import { buildStopNoticeMessage, type StopNoticeModel } from "./stop-notice";
import { AgentRuntimeResourceState } from "./runtime-resource-state";
import type { AgentRuntimeResources } from "./runtime-resources";
import { AgentSubagentRuntime } from "./subagent-runtime";
import { type AgentMode, DEFAULT_MODE } from "./modes";
import { isToolDenied } from "./approval-policy";
import { SUBAGENT_TOOL_NAME, type SubagentDetails } from "../tools/subagent-tool";
import { AgentPromptTurnRuntime, SESSION_CHANGED_MESSAGE, type PromptTurnRun } from "./prompt-turn-runtime";
import {
  buildRuntimeDiagnostics,
  MAX_RECENT_DIAGNOSTIC_EVENTS,
  summarizeAgentEvent,
  type AgentRuntimeDiagnostics,
} from "./diagnostics";
import { noticeOnce, tryShowNotice } from "../ui/notifications";
import { StreamNotices } from "./stream-notices";
import type { ChatTranscript } from "../session/chat-transcript";
import { AgentChatTranscript } from "./agent-chat-transcript";
export type { ToolApprovalRequest } from "./tool-call-controller";
export type { AgentServiceOptions } from "./agent-service-options";

export type { SummarizeFn } from "./compaction-runtime";

/** Coalesces the vault events of one plugin install into one runtime reload. */
const PLUGIN_RELOAD_DEBOUNCE_MS = 300;

export type { ManualCompactionResult } from "./conversation-compaction";

/**
 * Owns the pi Agent for the chat view: model/tool/skill wiring, approval gates,
 * JSONL session persistence, and event/state fan-out to the UI.
 */
export class AgentService {
  private readonly app: App;
  private readonly getSettings: () => AgenticChatSettings;
  private readonly getMode: () => AgentMode;
  private readonly webFetch: WebFetcher;
  private readonly conversation: AgentConversation;
  private readonly streams: AgentStreamRuntime;
  private readonly toolCalls: AgentToolCallController;
  private readonly subagents: AgentSubagentRuntime;
  private readonly sessionEvents: AgentSessionEventRecorder;
  private readonly sessionManager: ObsidianSessionManager;
  private readonly actionAudit: AgentActionAuditRecorder;
  private readonly observability: AgentObservabilityRuntime;
  private readonly fileCheckpoints: AgentFileCheckpointRecorder;
  private readonly sessionActions: AgentSessionActions;
  private readonly compaction: AgentCompactionRuntime;
  private readonly conversationCompaction: AgentConversationCompaction;
  private readonly steering = new AgentSteeringQueue();
  private readonly capStop = new CapStopGate();
  readonly reports: SubagentReportDelivery;
  private readonly artifactStore?: ToolArtifactStoreLike;
  private readonly turns: AgentTurnConfiguration;
  private readonly chatModel: AgentChatModel;
  private readonly runtimeResources: AgentRuntimeResourceState;
  private readonly readouts: AgentContextReadoutRuntime;
  private readonly parentConfiguration: AgentParentConfigurationRuntime;
  private readonly sessionState = new AgentSessionLocalState();
  private readonly listeners = new AgentServiceListeners();
  private readonly persistSettings: AgentServiceOptions["saveSettings"];
  private readonly loopGuard = new AgentLoopGuard();
  private readonly recentEvents: string[] = [];
  private queuedMessages: { message: AgentMessage; text: string }[] = [];
  /**
   * Steers sent while a turn is starting but not yet streaming (B1: a report
   * turn after a background subagent). The starting turn takes them; a turn
   * that never runs hands them back to the composer. Never dropped.
   */
  private readonly heldSteers: { message: AgentMessage; text: string }[] = [];
  /** Once-per-conversation keys for the unknown-price and thinking-refused notices. */
  private readonly priceUnknownNoticed = new Set<string>();
  private readonly streamNotices = new StreamNotices(() => this.notifyChange());
  private readonly promptTurns: AgentPromptTurnRuntime;
  private disposal: Promise<void> | null = null;
  /** Stopped-child records and waiting reports still landing in a session file, so dispose can wait for them. */
  private readonly pendingStopRecords = new Set<Promise<void>>();
  private readonly manualCompaction: AgentManualCompaction;
  private readonly transcript: AgentChatTranscript;

  private initialization: Promise<void> | null = null;
  private unsubscribePluginInvalidation?: () => void;
  private pluginReloadTimer: number | undefined;
  /** Memoizes system-prompt and tool-schema token counts for the per-event readout. */
  private readonly contextOverhead = new CachedContextOverheadCounter();

  /** Vault `modify` listener that drops memoized reads when a file changes externally. */
  private vaultModifyRef?: EventRef;

  constructor(options: AgentServiceOptions) {
    this.app = options.app;
    this.getSettings = options.getSettings;
    this.persistSettings = options.saveSettings;
    this.getMode = options.getMode ?? (() => DEFAULT_MODE);
    const sessionManager = options.sessionManager;
    this.sessionManager = sessionManager;
    this.artifactStore = options.artifactStore;
    this.webFetch = options.webFetch ?? createDynamicProxiedFetcher(() => this.getSettings().network, createObsidianFetcher());
    this.observability = new AgentObservabilityRuntime({
      getSettings: this.getSettings,
      getActiveModel: () => this.chatModel.observabilityContext(),
      getMode: this.getMode,
      fetcher:
        options.observabilityFetch ??
        createDynamicProxiedFetcher(() => this.effectiveObservabilityProxySettings(), createObsidianFetcher()),
      getSessionContext: () => ({
        sessionId: this.conversation.info?.id,
        sessionPath: this.conversation.activePath,
      }),
    });
    this.streams = new AgentStreamRuntime({
      getSettings: this.getSettings,
      streamFn: options.streamFn,
      onRejectedField: (model) => this.streamNotices.thinkingRefused(model),
      onRetryStatus: (notice) => this.streamNotices.setRetry(notice),
    });
    this.sessionEvents = new AgentSessionEventRecorder(sessionManager);
    this.turns = new AgentTurnConfiguration({
      getSettings: this.getSettings,
      getStoredModel: () => this.sessionManager.storedModelSelection(),
    });
    this.actionAudit = new AgentActionAuditRecorder({ sessionManager, getContext: () => this.chatModel.observabilityContext() });
    this.fileCheckpoints = new AgentFileCheckpointRecorder({ sessionManager });
    this.runtimeResources = new AgentRuntimeResourceState({
      app: this.app,
      getSettings: this.getSettings,
      readMemo: this.sessionState.readMemo, writePreviews: this.sessionState.writePreviews,
      webFetch: this.webFetch,
      askUser:
        options.askUser ??
        (async () => {
          throw new Error("ask_user is unavailable because no chat UI handler is registered.");
        }),
      saveSettings: options.saveSettings,
      artifactStore: options.artifactStore,
      plugins: options.pluginService,
      getMode: this.getMode, scriptGate: () => this.toolCalls, doctorSource: this,
    });
    this.readouts = new AgentContextReadoutRuntime({
      getSettings: this.getSettings,
      getAgentModel: () => this.agent?.state.model,
      getAgentTools: () => this.agent?.state.tools ?? [],
      getMessages: () => this.getMessages(),
      getActiveModelId: () => this.getActiveModelId(),
      runtimeResources: this.runtimeResources,
      contextOverhead: this.contextOverhead,
    });
    // An install or a vault edit under the plugins folder invalidates the
    // catalog; rebuild the runtime so the next turn gets the new MCP tools
    // instead of waiting for an unrelated reload.
    // An install writes many files, so coalesce the burst into one reload.
    this.unsubscribePluginInvalidation = options.pluginService?.onInvalidated(() => {
      if (this.pluginReloadTimer !== undefined) return;
      this.pluginReloadTimer = window.setTimeout(() => {
        this.pluginReloadTimer = undefined;
        if (this.conversation.isDisposed) return;
        void this.runtimeResources.reload().catch((error: unknown) => {
          console.warn("Agentic chat: could not reload runtime resources after a plugin change", error);
        });
      }, PLUGIN_RELOAD_DEBOUNCE_MS);
    });
    this.subagents = new AgentSubagentRuntime({
      writePreviews: this.sessionState.writePreviews, app: this.app,
      getSettings: this.getSettings,
      getActiveModel: () => this.chatModel.activeContext(),
      getMode: this.getMode,
      getResources: () => this.runtimeResources.current,
      buildStreamFn: () => this.streams.buildStreamFn(),
      // Each child model call counts at once, so the spend cap stops a running fan-out (U4 #9).
      recordUsage: (usage, dispatchId, toolCallId) => {
        this.sessionState.recordSubagentUsage(usage, dispatchId); persistChildUsage(this.sessionManager, dispatchId, toolCallId, usage);
        this.recordSpend(usage.cost?.total ?? 0);
        this.enforceSpendCap();
      },
      getSessionPath: () => this.sessionManager.getActiveSessionPath(),
      getMessages: () => this.getMessages(),
      // A call billed after its session was switched away reaches the ledger only: never the new session's total.
      recordLateUsage: (usage) => this.recordSpend(usage.cost?.total ?? 0),
      // A reply that crossed the cap still runs its tools: a subagent call starts no child (SC-1, #578).
      spendCapReason: () => spendCapBlockReason(this.spendCapInput()),
      webFetch: this.webFetch,
      artifactStore: options.artifactStore,
      // Deferred: the controller is constructed next and shares this runtime's registry.
      toolCalls: {
        beforeToolCall: (context, signal) => this.toolCalls.beforeToolCall(context, signal),
        afterToolCall: (context) => this.toolCalls.afterToolCall(context),
      },
      background: {
        onChildUpdate: (toolCallId, details) => this.listeners.emitSubagentUpdate(toolCallId, details),
        deliverReport: (report) => {
          this.trackStopRecord(recordStoppedChild(report, this.sessionManager, this.sessionState));
          if (!this.disposal) this.reports.deliver(report);
        },
        // The session switched while this child ran: record its spend in the old file, deliver nothing here.
        recordLateReport: (report, sessionPath) =>
          this.trackStopRecord(recordStoppedChild(
            report,
            { appendAgentProblem: (problem) => this.sessionManager.appendAgentProblemTo(sessionPath, problem) },
            { settleSubagentUsage: () => undefined },
          )),
      },
    });
    this.reports = createReportDelivery({
      getAgent: () => this.agent ?? undefined,
      sessionManager: this.sessionManager,
      settleSubagentUsage: (childId) => this.sessionState.settleSubagentUsage(childId),
      isDisposed: () => this.conversation.isDisposed,
      isTurnStarting: () => this.promptTurns.isInFlight() || this.manualCompaction.isRunning, // a report turn must not run under a /compact
      startTurn: () => this.runPrompt((agent, waiting) => (waiting.length > 0 ? agent.prompt(waiting) : Promise.resolve())),
      trackWrite: (write) => this.trackStopRecord(write),
    });
    this.toolCalls = new AgentToolCallController({
      app: this.app,
      getSettings: this.getSettings,
      getMode: this.getMode,
      confirmToolCall: options.confirmToolCall,
      checkCall: createAutoCheck({
        app: this.app, getSettings: this.getSettings, getProfileId: () => this.chatModel.activeContext().modelConfig.profileId ?? this.getActiveProfile().id,
        getMessages: () => this.getChatMessages(), getDenials: () => this.sessionManager.deniedReasons(), getQueued: () => this.queuedUserTexts(), getInputVersion: () => this.steering.getInputVersion(), isPreparingInput: () => this.steering.isPreparingInput(),
        recordCost: (usd) => this.recordSpend(usd), isCapped: () => spendCapBlockReason(this.spendCapInput()) !== undefined, onUnreachable: () => this.streamNotices.autoUnreachable(),
      }),
      getTools: () => this.agent?.state.tools ?? [],
      onUndoApplied: () => this.notifyChange(),
      onStopRequested: () => this.abort(),
      onRecordFailed: () => this.streamNotices.journalNotSaved(),
      recordApproval: (input) => {
        this.observability.recordApproval(input);
        return this.actionAudit.recordApproval(input);
      },
      recordCheckpoint: (input) => this.actionAudit.recordCheckpoint(input),
      recordFileCheckpoint: (checkpoint) => this.fileCheckpoints.record(checkpoint),
      subagentRegistry: this.subagents.registry,
      isPathIgnored: Object.assign((path: string) => this.runtimeResources.isPathIgnored(path), { isProtected: (path: string) => this.runtimeResources.isPathProtected(path) }),
      getInputVersion: () => this.steering.getInputVersion(),
      isPreparingInput: () => this.steering.isPreparingInput(),
    });
    this.conversation = new AgentConversation({
      sessionManager,
      getDefaults: () => newSessionDefaults(this.getSettings()),
      // Deferred: the configuration runtime is constructed next and reads this conversation's session id.
      buildConfiguration: () => this.parentConfiguration.build(),
      sessionEvents: this.sessionEvents,
      sessionState: this.sessionState,
      toolCalls: {
        clearSessionState: ({ rewind, messages }) => {
          this.toolCalls.clearSessionState();
          if (rewind) {
            // Same-session rewind: running children and their waiting reports
            // stay; only reports whose dispatch the kept transcript dropped go.
            retainReportsForRewind(this.reports, messages);
            return;
          }
          // A retained child belongs to the conversation that made it: no
          // `continue` across a session switch (its context and cost would leak).
          // Running children stop too: a child reports only into the conversation that started it.
          this.subagents.registry.clear();
          // Waiting reports belong to the file they were saved in; restore the
          // newly active session's own queue, never the previous one's.
          this.reports.reset();
          this.reports.restore(this.sessionManager.pendingReports());
          // A held steer is the user's draft, not the old session's data: it goes back to the composer, unsent.
          this.steering.keepUndelivered(this.heldSteers.splice(0).map(({ message }) => message));
          this.steering.takeDrainedReports();
        },
      },
      runtimeResources: this.runtimeResources,
    });
    this.chatModel = new AgentChatModel({
      sessionManager,
      turns: this.turns,
      getSettings: this.getSettings,
      hasAgent: () => this.agent !== null,
      isTurnInFlight: () => this.isTurnInFlight(),
      applyConfiguration: () => this.conversation.applyConfiguration(),
      notifyChange: () => this.notifyChange(),
    });
    this.parentConfiguration = new AgentParentConfigurationRuntime({
      getSettings: this.getSettings,
      streams: this.streams,
      turns: this.chatModel.turnConfiguration(),
      runtimeResources: this.runtimeResources,
      subagents: this.subagents,
      toolCalls: this.toolCalls,
      loopGuard: options.loopGuardDisabled ? DISABLED_LOOP_GUARD : this.loopGuard,
      sessions: this.conversation,
      onEvent: (event) => this.handleAgentEvent(event),
    });
    this.sessionActions = new AgentSessionActions({
      sessions: this.conversation,
      activation: this.conversation,
      isTurnInFlight: () => this.promptTurns.isInFlight() || this.isStreaming(),
      notifyChange: () => this.notifyChange(),
      afterDelete: () => cleanupArtifactsAfterDelete(this.artifactStore),
    });
    this.compaction = new AgentCompactionRuntime({
      getSettings: this.getSettings,
      getActiveModel: () => this.chatModel.activeContext(),
      session: this.sessionActions,
      buildStreamFn: () => this.streams.buildStreamFn(),
      summarize: options.summarize,
      recordUsage: (usage) => this.recordSpend(usage.cost?.total ?? 0),
      spendCapReason: (inFlightCostUsd = 0) => spendCapBlockReason(this.spendCapInput(inFlightCostUsd)),
    });
    this.conversationCompaction = new AgentConversationCompaction({
      getAgent: () => this.agent, getSettings: () => this.getSettings(),
      session: this.sessionActions,
      runtime: this.compaction,
      audit: this.actionAudit,
      getOverheadTokens: () => this.getContextOverheadTokens(),
      setError: (message) => this.setError(message),
      notify: (message) => tryShowNotice(message),
      notifyChange: () => this.notifyChange(),
    });
    this.manualCompaction = new AgentManualCompaction(
      (instructions, signal) => this.conversationCompaction.runManual(instructions, signal),
      () => this.notifyChange(),
      () => {
        this.chatModel.beforeNotifyChange(); // drop the pass's frozen model before a waiting report starts its turn
        this.reports.afterTurn(true);
      },
    );
    this.transcript = new AgentChatTranscript({
      messages: () => this.getMessages(),
      chatTranscript: (extra) => this.sessionManager.transcriptView.chatTranscript(extra),
      revision: () => this.sessionManager.transcriptView.revisionValue,
    });
    this.promptTurns = new AgentPromptTurnRuntime({
      conversation: this.conversation,
      errors: this.sessionState,
      getSettings: this.getSettings,
      getActiveModelId: () => this.getActiveModelId(),
      getActiveProvider: () => this.getActiveProvider(),
      hasApiKey: () => this.hasApiKey(),
      getLostProfile: () => this.getActiveProfile().lost,
      getSessionCostUsd: () => this.getSessionUsage().cost?.total ?? 0,
      maybeCompact: (signal) => this.conversationCompaction.runAutomatic(signal),
      sessionToken: () => this.sessionActions.getSessionToken(),
      onTurnStart: () => { this.toolCalls.beginTurn(); this.notifyChange(); },
      notifyChange: () => this.notifyChange(),
      takeWaitingReports: () => this.reports.takePending(),
    });
    // External edits change a file's contents out from under the agent; drop any
    // memoized read of it so the next read serves fresh content instead of a
    // stale "already read" pointer. Agent-driven writes invalidate via the tool.
    this.vaultModifyRef = this.app.vault.on("modify", (file) => {
      if (file instanceof TFile) this.sessionState.invalidateRead(file.path);
    });
  }

  private get agent(): Agent | null {
    return this.conversation.currentAgent;
  }

  onEvent(listener: AgentServiceEventListener): () => void {
    return this.listeners.onEvent(listener);
  }

  onChange(listener: AgentServiceChangeListener): () => void {
    return this.listeners.onChange(listener);
  }

  /**
   * The conversation transcript, without pi's system-context message.
   *
   * pi 1.0.0 seeds a leading `system` message into `agent.state.messages`
   * carrying the system prompt and tool declarations. That is runtime context,
   * not conversation: exposing it here would leak the whole prompt and tool
   * schemas into the UI, session persistence, and the export path.
   */
  getMessages(): AgentMessage[] {
    return conversationMessages(this.agent?.state.messages ?? []);
  }
  getChatTranscript(): ChatTranscript { return this.transcript.snapshot(); }
  getChatMessages(): AgentMessage[] { return this.transcript.messages(); }
  getTranscriptRevision(): number { return this.transcript.revision(); }

  /** How each tool call's approval settled in this session (cards and rules). */
  approvalRecords(): Map<string, ApprovalRecord> {
    return this.sessionManager.approvalRecords();
  }

  isStreaming(): boolean {
    return this.agent?.state.isStreaming ?? false;
  }

  /** Whether a prompt turn is starting or running, including the pre-stream window and a manual /compact. */
  isTurnInFlight(): boolean {
    return this.promptTurns.isInFlight() || this.isStreaming() || this.manualCompaction.isRunning;
  }

  /** True while a background subagent of this tab still runs; its report starts a turn later. */
  hasRunningSubagents(): boolean {
    return this.subagents.registry.runningCount > 0;
  }

  /** Stop one subagent dispatched by this service; other services are untouched. */
  abortSubagentChild(id: string): void {
    this.subagents.abortChild(id);
  }

  getError({ turns = true } = {}): string | undefined {
    return this.sessionState.error ?? (turns ? this.agent?.state.errorMessage : undefined);
  }

  getSessionInfo(): SessionInfo | undefined { return this.conversation.info; }
  readActiveSession(): Promise<string> { return this.sessionManager.readActiveSession(); }

  getSkills(): Skill[] {
    return this.runtimeResources.getSkills();
  }

  /** The provider the next prompt will use (the chat's own, else the default). */
  getActiveProvider(): ProviderId { return this.chatModel.getActiveProvider(); }

  /** The model id the next prompt will use (the chat's own, else the default). */
  getActiveModelId(): string { return this.chatModel.getActiveModelId(); }

  /** The model profile the next prompt will use, and why it cannot when it is lost. */
  getActiveProfile(): ActiveProfile { return this.chatModel.getActiveProfile(); }
  private hasApiKey(): boolean { return !!apiKeyForProfile(this.getSettings(), this.getActiveProfile().id); }

  /** Change only this chat's profile and model; a running turn keeps its own. */
  setActiveModel(profileId: string, modelId: string, binding?: ChatBinding): Promise<void> {
    return this.chatModel.setActiveModel(profileId, modelId, () => this.initialize(), binding);
  }

  /** The chat this tab shows now; a picker that waits for a fetch passes it back to setActiveModel. */
  chatBinding(): ChatBinding { return this.chatModel.chatBinding(); }

  /** Change only this chat's reasoning effort (`thinking_level_change`). */
  setActiveThinkingLevel(level: ThinkingChoice): Promise<void> {
    return this.chatModel.setActiveThinkingLevel(level, () => this.initialize());
  }

  /** The thinking level the next prompt will actually use (clamped to the active model). */
  getActiveThinkingLevel(): ThinkingChoice { return this.chatModel.getActiveThinkingLevel(); }

  /** The active choice as the effort knob shows it (`default (high)`). */
  getActiveThinkingLabel(): string { return this.chatModel.getActiveThinkingLabel(); }

  /** What is known about the active model, with each field's source. */
  getActiveModelCapabilities(): ModelCapabilities { return this.chatModel.getActiveModelCapabilities(); }

  /** Reasoning levels the active model supports, in UI order (composer knob and `/effort`). */
  getActiveThinkingLevels(): ThinkingChoice[] { return this.chatModel.getActiveThinkingLevels(); }

  getSubagents(): Subagent[] { return this.runtimeResources.getSubagents(); }

  /** Section-by-section estimate of the next request's context load. */
  getContextReadout(): ContextReadout | undefined { return this.readouts.getReadout(); }

  private getContextOverheadTokens(): number { return this.readouts.getOverheadTokens(); }

  /** Fraction (0–1) of the model's context window the next request will occupy. */
  getContextFraction(): number | undefined { return this.readouts.getFraction(); }

  /** Sum token usage and cost across all assistant turns in the active session. */
  getSessionUsage(): Usage {
    return agentSessionUsage({
      messages: this.getMessages(), subagentUsage: this.sessionState.subagentUsage,
      carriedUsage: this.sessionManager.rewoundUsage(),
      problems: this.sessionManager.agentProblems(), pendingReports: this.reports.pendingMessages(),
      persistedSubagentUsage: this.sessionManager.subagentUsageEntries(), sideUsage: this.sessionManager.sideUsage(),
      liveChildIds: this.sessionState.subagentChildIds(),
    });
  }

  /** The problems this session recorded: a stopped child's row reads its spend and stop reason after a reload. */
  agentProblems(): AgentProblem[] {
    return this.sessionManager.agentProblems();
  }
  /** Number of compaction passes this session recorded (for one-shot UI notices). */
  getCompactionCount(): number {
    return this.sessionManager.hasActiveSession() ? this.sessionManager.compactionPassCount() : agentCompactionCount({ messages: this.getMessages() });
  }

  /**
   * Re-read vault-backed runtime resources (plugins, skills, roles, MCP
   * servers) so diagnostics and the next turn reflect the current vault.
   */
  async reloadRuntimeResources(): Promise<AgentRuntimeResources> {
    return this.runtimeResources.reload();
  }

  /** Append a `/doctor` summary (codes and counts) to the active session (U4 #17). */
  async recordDiagnostics(summary: Record<string, unknown>): Promise<void> {
    if (!this.sessionManager.hasActiveSession()) return;
    await this.sessionManager.appendDiagnostics(summary);
  }

  /** Whether the provider the next turn uses has a key (Ollama needs none). */
  hasProviderKey(): boolean {
    return this.hasApiKey();
  }

  getRuntimeDiagnostics(): AgentRuntimeDiagnostics {
    const settings = this.getSettings();
    return buildRuntimeDiagnostics({
      settings,
      provider: this.getActiveProvider(),
      model: this.getActiveModelId(),
      mode: this.getMode(),
      sessionInfo: this.conversation.info,
      sessionPath: this.conversation.activePath,
      tools: this.agent?.state.tools ?? [],
      resources: this.runtimeResources.current,
      resourcesReloadedAt: this.runtimeResources.lastReloadAt,
      contextWindow: this.turns.buildModelForTurn().contextWindow || null,
      thinkingLevel: this.getActiveThinkingLevel(),
      isStreaming: this.isStreaming(),
      canUndo: this.canUndo(),
      lastError: this.getError(),
      contextFraction: this.getContextFraction(),
      compactionCount: this.getCompactionCount(),
      usage: this.getSessionUsage(),
      recentEvents: this.recentEvents,
      observabilityHealth: this.observability.getHealth(),
    });
  }

  /**
   * True when the active model's cost is unknown rather than $0: it has no
   * price and no cost was ever recorded on that model. The composer shows
   * `$?` (never `$0.00`, which reads as free like Ollama).
   */
  isSessionPriceUnknown(): boolean {
    const model = this.turns.buildModelForTurn();
    return sessionPriceUnknown(model, this.getMessages());
  }

  /** Warn once per chat and model when a spend cap cannot count this model's cost. */
  private noticePriceUnknownCaps(extraUnknownUsage = false): void {
    const { costCapUsd, totalCapUsd } = this.getSettings().notifications;
    if (!(costCapUsd > 0 || totalCapUsd > 0)) return;
    const model = this.turns.buildModelForTurn();
    const text = priceUnknownCapNotice(model, this.getActiveModelId(), this.getMessages(), extraUnknownUsage);
    if (text) noticeOnce(this.priceUnknownNoticed, `${model.provider}|${model.baseUrl}|${model.id}|${model.api}`, text);
  }

  /** End this chat's "Allow in this chat" grants (a switch to Safe mode). */
  clearChatGrants(): void {
    this.toolCalls.clearChatGrants();
  }

  /** Whether there's a captured vault change that {@link undoLastChange} can revert. */
  canUndo(): boolean {
    return this.toolCalls.canUndo();
  }

  async undoLastChange(): Promise<string> {
    return this.toolCalls.undoLastChange();
  }

  async initialize(): Promise<void> {
    // Join the swap queue before checking the agent: a send that arrives while
    // another session is loading must wait for that swap, not start on the old
    // agent. A failed swap rejects until a later swap recovers it.
    await this.sessionActions.waitForLive();
    if (this.agent) return;
    if (this.initialization) return this.initialization;
    this.initialization = this.sessionActions.ensureSessionAgent();
    try {
      await this.initialization;
    } finally {
      this.initialization = null;
    }
  }

  /** A06-M5: the next prompt's automatic compaction folds the old transcript copy. */
  isAutoCompactionDue(): boolean { return this.conversationCompaction.isAutomaticDue(); }

  /** Why a prompt cannot start now (no key, spend cap), or undefined. The check the run itself makes first. */
  promptBlockReason(): string | undefined {
    return this.promptTurns.blockReason();
  }

  /** `onAccepted` runs only when the turn really starts, not when it is blocked; its argument is the count of waiting reports prepended. */
  async sendPrompt(prompt: string, images?: ImageContent[], expectedSessionToken?: number, onAccepted?: (waitingReports?: number) => void): Promise<void> {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    this.steering.noteUserInput();
    const attached = images && images.length > 0 ? images : undefined;
    this.noticePriceUnknownCaps();
    await this.runPrompt((agent, waiting) => {
      // Reports that waited (a Stop drained them) go ahead of the user's message.
      this.reports.resume();
      onAccepted?.(waiting.length);
      return waiting.length > 0
        ? agent.prompt([...waiting, createUserMessage(trimmed, attached)])
        : agent.prompt(trimmed, attached);
    }, expectedSessionToken);
  }

  /**
   * Continue the current transcript without adding a user message. The caller
   * keeps the user turn and tool results and drops only a failed assistant
   * reply, so a retry re-runs the turn instead of sending the prompt twice.
   */
  async continueTurn(expectedSessionToken?: number): Promise<void> {
    await this.runPrompt(
      (agent, waiting) => {
        // The user asked again after a Stop: a report arriving during the retry must steer into it.
        this.reports.resume();
        return waiting.length > 0 ? agent.prompt(waiting) : agent.continue();
      },
      expectedSessionToken,
    );
  }

  /**
   * The conversation a send binds to. It changes when a session swap or a
   * rewind commits, and survives compaction.
   */
  getSessionToken(): number {
    return this.sessionActions.getSessionToken();
  }

  /** Surface the shared stale-session message without starting a turn. */
  reportSessionChanged(): void {
    this.setError(SESSION_CHANGED_MESSAGE);
  }

  /** Note that the user submitted text before async send/steer prep settles. */
  noteUserInput(): void { this.steering.noteUserInput(); }

  /** Mark user send/steer text as preparing so Auto never approves a tool call ahead of it. */
  beginPreparingUserInput(): () => void { return this.steering.beginPreparingInput(); }

  /** Deliver text into the active turn, or start a normal prompt when idle. */
  async steerPrompt(
    prompt: string,
    images?: ImageContent[],
    expectedSessionToken?: number,
    onAccepted?: (waitingReports?: number, acceptedKind?: "send" | "steer") => void,
  ): Promise<void> {
    const text = normalizeSteeringText(prompt);
    if (!text) return;
    this.steering.noteUserInput();
    await this.initialize();
    if (expectedSessionToken !== undefined && this.getSessionToken() !== expectedSessionToken) {
      this.reportSessionChanged();
      return;
    }
    const message = createMidTurnMessage(text, images);
    const agent = this.requireAgent();
    if (!agent.state.isStreaming) {
      if (this.promptTurns.isInFlight()) {
        // A send now would hit the "turn is already starting" guard and the text would be lost.
        this.reports.resume();
        this.heldSteers.push({ message, text });
        onAccepted?.(0, "steer");
        this.notifyChange();
        return;
      }
      await this.sendPrompt(text, images, expectedSessionToken, (waitingReports) => onAccepted?.(waitingReports, "send"));
      return;
    }

    this.reports.resume();
    const waiting = this.reports.takePending();
    // The model will hold this text: a note in it counts as sent at once (U4).
    this.queuedMessages.push({ message, text });
    this.sessionState.clearError();
    // Steering is user input too: user-provided info ends any running streak.
    this.resetTurnGuards();
    for (const report of waiting) agent.steer(report);
    agent.steer(message);
    onAccepted?.(0, "steer");
    this.notifyChange();
  }

  /**
   * User text queued into the running turn (steers), not yet in the messages. The context dedupe counts it as sent.
   */
  queuedUserTexts(): string[] {
    return this.agent?.state.isStreaming ? this.queuedMessages.map(({ text }) => text) : [];
  }

  /** Whether the model the next turn will use accepts image input (vision). */
  supportsImages(): boolean {
    // Build the next turn's model now: the live agent's model was built when
    // the tab started and can predate the catalog refresh (review of #406).
    return agentSupportsImages(this.turns.buildModelForTurn());
  }

  /**
   * Whether a vault-relative path is ignore-listed (invisible to the agent's
   * tools). Used by the composer so an attachment — especially the auto-attached
   * active note — in a private/ignored folder never leaks its contents into the
   * prompt; only a path-only reference (or nothing) is surfaced.
   */
  isPathIgnored(path: string): boolean {
    return this.runtimeResources.isPathIgnored(path);
  }

  async invokeSkill(name: string, args?: string, expectedSessionToken?: number): Promise<void> {
    return this.runCommandPlan(resolveSkillCommand(this.runtimeResources.current, name, args), expectedSessionToken);
  }

  /** User-driven dispatch: ask the model to delegate a task to a named subagent. */
  async invokeAgent(name: string, task: string, expectedSessionToken?: number): Promise<void> {
    const denied = isToolDenied(SUBAGENT_TOOL_NAME, this.getMode(), this.getSettings());
    return this.runCommandPlan(resolveAgentCommand(this.runtimeResources.current, name, task, denied), expectedSessionToken);
  }

  /**
   * `/init`: drive the agent to curate the vault's standing-instructions file
   * (AGENTS.md → CLAUDE.md → GEMINI.md). The agent reads the current file (if any)
   * and surveys the vault structure, then refines it with surgical `edit` calls —
   * each surfaces as a diff through the approval gate. `write` is used only to
   * create the file when none exists.
   */
  async invokeInit(instructions?: string, expectedSessionToken?: number): Promise<void> {
    return this.runCommandPlan(resolveInitCommand(instructions), expectedSessionToken);
  }

  /** Persist a user-authored standing instruction through the normal tool/approval path. */
  async invokeInstruction(instruction: string, expectedSessionToken?: number): Promise<void> {
    return this.runCommandPlan(resolveInstructionCommand(instruction), expectedSessionToken);
  }

  /** User-triggered compaction, optionally guided by instructions after `/compact`. */
  async compactNow(customInstructions?: string): Promise<ManualCompactionResult> {
    await this.initialize();
    if (this.requireAgent().state.isStreaming || this.promptTurns.isInFlight()) {
      const message = "Wait for the agent to finish before compacting the conversation.";
      this.setError(message);
      return { compacted: false, message };
    }
    this.chatModel.applyConfigurationIfIdle(); return this.manualCompaction.run(customInstructions);
  }

  abort(): void {
    this.promptTurns.cancelPreparation();
    if (this.manualCompaction.abort()) return; // Stop during /compact stops only the compaction (C5)
    const agent = this.agent; if (!agent) return;
    this.reports.pauseAfterStop();
    this.steering.stop(agent);
    this.reports.keepDrained(this.steering.takeDrainedReports(), { startsTurn: true });
    void agent.waitForIdle().then(() => this.notifyChange());
  }

  async newSession(): Promise<void> {
    this.resetTurnGuards();
    return this.sessionActions.newSession();
  }

  async listSessions(): Promise<SessionInfo[]> {
    return this.sessionActions.listSessions();
  }

  async loadSession(path: string): Promise<void> {
    this.resetTurnGuards();
    return this.sessionActions.loadSession(path);
  }

  /** Inspectable session-swap state for diagnostics and tests. */
  getSessionSwapState(): ReturnType<AgentSessionActions["getSwapState"]> {
    return this.sessionActions.getSwapState();
  }

  async deleteSession(path: string): Promise<void> {
    return this.sessionActions.deleteSession(path);
  }

  async clearSessions(): Promise<{ deleted: string[]; visible: string[] }> {
    return this.sessionActions.clearSessions();
  }

  /** Another tab deleted `paths`: if this tab has one of them open, start a fresh session. */
  async releaseDeletedSession(paths: ReadonlySet<string>): Promise<void> {
    this.resetTurnGuards();
    return this.sessionActions.releaseDeletedSession(paths);
  }

  /** Set or clear the active session's tab label; the session name stays. */
  async setTabLabel(label: string | undefined): Promise<void> {
    return this.sessionActions.setTabLabel(label);
  }

  async renameSession(path: string, name: string): Promise<void> {
    return this.sessionActions.renameSession(path, name);
  }

  /**
   * Rewind the conversation to just before message `index` (prompt editing): drop
   * that turn and everything after it, in memory and on disk, so the caller can
   * resend an edited prompt as a fresh branch. Resolves with the session token
   * of the rewound conversation.
   */
  async truncateMessages(index: number, expectedToken?: number): Promise<number> {
    const token = await this.sessionActions.truncateMessages(index, expectedToken);
    this.resetTurnGuards();
    return token;
  }

  /** Remember a stopped-child record until it lands, so dispose can wait for it. */
  private trackStopRecord(record: Promise<void>): void {
    this.pendingStopRecords.add(record);
    void record.then(
      () => this.pendingStopRecords.delete(record),
      () => this.pendingStopRecords.delete(record),
    );
  }

  /**
   * Stop a running turn (its aborted end is saved to the session), then detach
   * for good. Without the stop, a closed view left a user turn with no reply
   * and no `agent_end` in the session file.
   */
  dispose(): Promise<void> {
    this.disposal ??= this.disposeAfterStop();
    return this.disposal;
  }
  private async disposeAfterStop(): Promise<void> {
    if (this.conversation.isDisposed) return;
    this.compaction.abort();
    // A child belongs to its tab's agent: closing the tab stops it (its row says why after a reload).
    this.subagents.registry.abortAll("Stopped: the chat was closed or reloaded before it finished.");
    try {
      await this.conversation.stopRunningTurn();
    } catch {
      // Best effort: the detach below must still run.
    }
    await Promise.race([this.subagents.registry.whenIdle(), new Promise<void>((resolve) => window.setTimeout(resolve, 3000))]); // a child that ignores Stop must not hold the tab open
    await Promise.allSettled([...this.pendingStopRecords, this.observability.flush()]);
    await this.sessionManager.flushWrites();
    this.unsubscribePluginInvalidation?.();
    this.unsubscribePluginInvalidation = undefined;
    if (this.pluginReloadTimer !== undefined) window.clearTimeout(this.pluginReloadTimer);
    this.pluginReloadTimer = undefined;
    if (this.vaultModifyRef) this.app.vault.offref(this.vaultModifyRef);
    this.vaultModifyRef = undefined;
    this.conversation.dispose();
    this.listeners.clear();
  }

  private async runPrompt(run: PromptTurnRun, expectedSessionToken?: number): Promise<void> {
    if (!this.agent || this.getSessionSwapState() !== "live") await this.initialize(); // else in flight this tick, before a queued prompt flushes
    this.noticePriceUnknownCaps();
    // A fresh prompt starts a new epoch: the identical-batch streak of a
    // previous user turn does not carry into this one.
    this.resetTurnGuards();
    // The session this turn belongs to: work drained after a swap is saved in
    // this session's file, never delivered into the next one (A04-M4).
    const sessionPath = this.sessionManager.getActiveSessionPath();
    // Whether the turn really ran: a blocked preflight or a turn already starting
    // returns without calling `run`, and must not start a report turn (no loop).
    let ran = false;
    try {
      await this.promptTurns.run(
        this.steering.settling((agent, waiting) => {
          ran = true;
          // Held steers ride as follow-ups: pi reads them when the turn would end, even after a text-only reply.
          this.queuedMessages = this.heldSteers.splice(0);
          for (const { message } of this.queuedMessages) agent.followUp(message);
          return run(agent, waiting);
        }),
        expectedSessionToken,
      );
    } finally {
      // The turn never ran (blocked, or the session changed): the held text goes back to the composer.
      if (!ran && this.heldSteers.length > 0) {
        this.steering.keepUndelivered(this.heldSteers.splice(0).map(({ message }) => message));
        // The UI restores undelivered text on a change notification; the turn's last one came before this.
        this.notifyChange();
      }
      // A report steered in after the last poll did not reach the model: it waits again.
      this.reports.keepDrained(this.steering.takeDrainedReports(), { startsTurn: true, sessionPath });
      this.reports.afterTurn(ran, sessionPath);
    }
  }

  private async handleAgentEvent(event: AgentEvent): Promise<void> {
    this.chatModel.noteAgentEvent(event);
    this.recentEvents.push(summarizeAgentEvent(event));
    if (this.recentEvents.length > MAX_RECENT_DIAGNOSTIC_EVENTS) this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_DIAGNOSTIC_EVENTS);
    // A call that ended without executing must not leave its write preview (SON-5).
    if (event.type === "tool_execution_end") discardPrecheckForCall(this.agent?.state.tools ?? [], event.toolName, event.toolCallId);
    if (event.type === "agent_end") this.queuedMessages = [];
    if (event.type === "agent_start") this.capStop.reset();
    if (event.type === "turn_start") this.capStop.noteTurnStart();
    if (event.type === "message_end") {
      this.queuedMessages = this.queuedMessages.filter(({ message }) => message !== event.message);
      this.capStop.noteMessageEnd(event.message);
      this.capStop.stripAbortError(event.message);
    }
    this.observability.handleAgentEvent(event);
    await handleAgentRuntimeEvent(event, {
      recordMessageEnd: (message) => this.sessionEvents.recordMessageEnd(message),
      onMessagePersisted: async (message) => {
        // Settle usage, spend, and report delivery only after the message lands on disk.
        settleMessageUsage({ type: "message_end", message }, this.sessionState);
        if (message.role === "assistant") {
          this.recordSpend((message as { usage?: Usage }).usage?.cost?.total ?? 0);
          if (hasUnknownUsage(message)) this.noticePriceUnknownCaps(true);
        }
        await this.reports.markDelivered(message);
      },
      recordAgentEnd: async (messages) => {
        // Persist the run first so a guard-message failure can never drop the
        // transcript; the guard note is appended after, never injected mid-context.
        const recovered = await this.sessionEvents.recordAgentEnd(messages);
        try {
          await this.emitTurnGuardMessage();
        } catch {
          // UI/persist for the synthetic note is best-effort — the run above won.
        }
        return recovered;
      },
      recordAuditEvent: (agentEvent) => this.actionAudit.recordAgentEvent(agentEvent),
      enforceSpendCap: () => this.enforceSpendCap(),
      setError: (error) => this.sessionState.setError(error),
      emitEvent: (agentEvent) => this.listeners.emitEvent(agentEvent),
      hasActiveSession: () => this.conversation.activePath !== null,
      refreshActiveSessionInfo: () => this.conversation.refreshInfoIfActive(),
      notifyChange: () => this.notifyChange(),
    });
  }

  private recordSpend(usd: number): void { recordSpendUsd(this.getSettings(), this.persistSettings, usd); }

  /** Spend cap per conversation: stop the in-flight run once this conversation's cost reaches the cap. */
  private spendCapInput(inFlightSessionCostUsd = 0): SpendCapInput {
    return spendCapInputFor(this.getSettings(), this.getSessionUsage().cost?.total ?? 0, inFlightSessionCostUsd);
  }

  private enforceSpendCap(): void {
    const agent = this.agent;
    const childrenRunning = this.subagents.registry.runningCount > 0;
    const reason = spendCapAbortReason({
      // Background children spend while no parent turn runs (U5 #1).
      isStreaming: (agent?.state.isStreaming ?? false) || childrenRunning,
      ...this.spendCapInput(),
    });
    if (!reason) return;
    // Children spend model tokens: they stop at once.
    if (childrenRunning) this.subagents.registry.abortAll("Stopped by the spend cap");
    if (this.capStop.announceOnce()) this.sessionState.setErrorMessage(reason);
    if (!agent?.state.isStreaming) return;
    // Tools cost no model tokens: let the running tools of this reply finish and
    // stop at the next model call. Their `toolResult` message ends call this again.
    if (!this.capStop.canStopNow()) return;
    this.capStop.markStopped();
    this.steering.stop(agent);
  }

  /**
   * When the loop guard fired, append the plain-text
   * explanation at the end of the transcript (JSONL + chat bubble) plus a
   * transient Notice. The message is transcript-only: the parent agent's
   * `convertToLlm` drops it, so the model never reads text it did not write
   * (#283). Runs once per fire; the guard clears its notice on the next prompt.
   */
  private async emitTurnGuardMessage(): Promise<void> {
    const text = this.loopGuard.noticeText;
    if (!text) return;
    const message = buildStopNoticeMessage(text, this.agent?.state.model as StopNoticeModel | undefined);
    // Keep it in the live transcript so the UI and replay match; toLlmMessages
    // filters it out of every model request.
    this.agent?.state.messages.push(message);
    await this.sessionEvents.recordMessageEnd(message);
    this.listeners.emitEvent({ type: "message_start", message });
    this.listeners.emitEvent({ type: "message_end", message });
    tryShowNotice(text); // The chat bubble above already carries the note.
  }

  private effectiveObservabilityProxySettings(): ProxySettings {
    const settings = this.getSettings();
    return effectiveProxy(settings.observability, settings.network);
  }

  private requireAgent(): Agent {
    return this.conversation.requireAgent();
  }

  /** The identical-batch streak does not survive new user input or a session change. */
  private resetTurnGuards(): void {
    this.loopGuard.reset();
  }

  private async runCommandPlan(plan: AgentCommandPlan, expectedSessionToken?: number): Promise<void> {
    if (plan.type === "error") {
      this.setError(plan.message);
      return;
    }
    // A slash command or `#` instruction is a user prompt too: it takes the
    // reports waiting for the next prompt (A07-M6) and resumes after Stop.
    await this.runPrompt((agent, waiting) => {
      this.reports.resume();
      return waiting.length > 0 ? agent.prompt([...waiting, createUserMessage(plan.prompt)]) : agent.prompt(plan.prompt);
    }, expectedSessionToken);
  }

  private setError(message: string): void {
    this.sessionState.setErrorMessage(message);
    this.notifyChange();
  }

  private notifyChange(): void {
    // A model change during a turn applies once it is idle; the fallback notice is due once.
    this.chatModel.beforeNotifyChange();
    this.listeners.notifyChange();
  }

  /** The request being retried right now, for the running line of this service's tab. */
  getRetryNotice(): string | undefined { return this.streamNotices.retry; }

  /** The whole text of an artifact, e.g. a long subagent report (U5 #13). */
  async readArtifactText(id: string): Promise<string> {
    if (!this.artifactStore) throw new Error("No artifact store in this chat.");
    return (await this.artifactStore.readArtifact(id)).text;
  }

  /** The vault-relative path where an artifact's text is stored, if the store knows it (#783). */
  artifactPath(id: string): string | undefined {
    return this.artifactStore?.artifactPath?.(id);
  }
  /** Whether a background child of this chat still runs (a replayed row without one is interrupted). */
  isSubagentRunning(childId: string): boolean {
    return this.subagents.registry.isRunning(childId);
  }

  /** Live status of background children, for their rows (U5 #1). */
  onSubagentUpdate(listener: (toolCallId: string, details: SubagentDetails) => void): () => void {
    return this.listeners.onSubagentUpdate(listener);
  }

  takeUndeliveredSteers(): string[] {
    return this.steering.takeUndelivered();
  }
}

