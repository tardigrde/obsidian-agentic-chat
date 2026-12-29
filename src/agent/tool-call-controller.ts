import { STOPPED_APPROVAL_REASON } from "./approval-outcomes";
import { DECLINED_REASON, DENIED_WITH_REASON_PREFIX } from "./denied-results";
import { assertDeletableTree, DeleteRefusedError } from "../vault/delete-guard";
import { disallowedToolPath, pluginsFolderHit } from "../vault/path";
import { pluginsFolderMessage } from "../vault/private-rules";
import type { App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgenticChatSettings } from "../settings-schema";
import { type AgentMode, DEFAULT_MODE } from "./modes";
import type { ApprovalAuditInput, CheckpointAuditInput } from "./action-audit-log";
import type { ActionAuditAutoCheck } from "./action-audit-types";
import { AUTO_ALLOW_REASON, autoAuditFields, type AutoCardCause, type AutoCheck } from "./auto-judge";
import { createFileCheckpointFromUndo, refreshFileCheckpoint, restoreFileCheckpoint, type FileCheckpoint } from "./file-checkpoints";
import { mcpToolPolicyFacts } from "../mcp/tools";
import {
  persistedSnapshot,
  type SubagentChildStatus,
  type SubagentRegistry,
} from "../tools/subagent-tool";
import { MUTATING_TOOLS } from "../tools/tool-contracts";
import {
  decide,
  decideDeclaredTool,
  policyDeniesCall,
  PRE_GATE_CAUSES,
  type BlockCause,
  type CallFacts,
  type Decision,
  type DecisionState,
  type DeclaredToolDecision,
  type RunGrant,
} from "./decide";
import type { ScriptApprovalPreview } from "../codemode/script-card";
import { UNDOABLE_TOOLS, captureUndo, undoBarrierLabel } from "./undo";
import { discardPrecheckFor, precheckFor } from "../tools/precheck";
import { normalizedPathArgs } from "../vault/path";
import { privateCallMessage, type PrivateMatcher } from "../vault/private-rules";

/** A pending tool call the user must approve. */
export interface ToolApprovalRequest {
  toolName: string;
  label: string;
  args: unknown;
  /** The gated call: the view records the decision on that call's step row. */
  toolCallId?: string;
  /** Set for the one card a script shows before it runs. */
  script?: ScriptApprovalPreview;
  /** Why Auto mode left this card. */
  autoCause?: AutoCardCause;
}

export type ToolGateDecision = { block: true; reason: string; terminate?: boolean } | undefined;

/** A script call's gate: a block also names its cause, so the script gets an error kind. */
export type ScriptCallGateDecision = { block: true; reason: string; terminate?: boolean; cause: BlockCause } | undefined;

export { STOPPED_APPROVAL_REASON };

function isSubagentToolCall(toolCallId: string): boolean {
  return toolCallId.startsWith("subagent:");
}

export interface UserApprovalChoice {
  approved: boolean;
  /** "Allow in this chat": skip the card for this tool until the chat ends or Safe mode (never written to settings). */
  remember: boolean;
  /** Optional reason the user typed when denying; echoed back to the agent. */
  reason?: string;
  /**
   * True when the user pressed Stop on the approval prompt. A deny with an
   * arbitrary reason is not a stop, even when the text matches the stop reason.
   */
  stopped?: boolean;
}

export interface BeforeToolCallContext {
  toolCall: {
    id: string;
    name: string;
  };
  args: unknown; originToolCallId?: string; // the pre-namespace call id: what execute receives, for prechecks that record per-call state
  /** The instance a script calls: `search_tools` can load it in this step, before the agent's own list has it. */
  tool?: AgentTool;
}

export interface AfterToolCallContext {
  toolCall: {
    id: string;
    name?: string;
  };
  isError: boolean;
  result?: { details?: unknown };
}

interface ToolCallControllerOptions {
  app: App;
  getSettings: () => AgenticChatSettings;
  /** Shared runtime posture; defaults to Safe when no host supplies one. */
  getMode?: () => AgentMode;
  confirmToolCall: (request: ToolApprovalRequest, signal?: AbortSignal) => Promise<UserApprovalChoice>;
  /** Auto mode's check of a call that would ask. Without it, Auto asks like Safe. */
  checkCall?: AutoCheck;
  getTools: () => AgentTool[];
  onUndoApplied: () => void;
  /** Abort the live turn after a Stop decision, before sibling calls execute. */
  onStopRequested?: () => void;
  recordApproval?: (input: ApprovalAuditInput) => Promise<void> | void;
  onRecordFailed?: () => void;
  recordCheckpoint?: (input: CheckpointAuditInput) => Promise<void> | void;
  recordFileCheckpoint?: (checkpoint: FileCheckpoint) => Promise<void> | void;
  /** Same per-service registry the subagent runtime writes to. */
  subagentRegistry: SubagentRegistry;
  /** Private-content rules (U4 #11): checked before any approval card. */
  isPathIgnored?: PrivateMatcher;
  /** Monotonic user-input revision checked across Auto approval awaits. */
  getInputVersion?: () => number;
  /** True while user send/steer text is still preparing asynchronously before queueing. */
  isPreparingInput?: () => boolean;
}

/**
 * Owns per-session tool-call policy state: approval gates, pending undo captures,
 * and the undo stack exposed by `/undo`.
 */
export class AgentToolCallController {
  private readonly app: App;
  private readonly getSettings: () => AgenticChatSettings;
  private readonly getMode: () => AgentMode;
  private readonly confirmToolCall: (request: ToolApprovalRequest, signal?: AbortSignal) => Promise<UserApprovalChoice>;
  private readonly checkCall?: AutoCheck;
  private readonly getTools: () => AgentTool[];
  private readonly onUndoApplied: () => void;
  private readonly onStopRequested?: () => void;
  private readonly onRecordFailed?: () => void;
  private readonly recordApproval?: (input: ApprovalAuditInput) => Promise<void> | void;
  private readonly recordCheckpoint?: (input: CheckpointAuditInput) => Promise<void> | void;
  private readonly recordFileCheckpoint?: (checkpoint: FileCheckpoint) => Promise<void> | void;
  private readonly subagentRegistry: SubagentRegistry;
  private readonly isPathIgnored?: PrivateMatcher;
  private readonly getInputVersion?: () => number;
  private readonly isPreparingInput?: () => boolean;

  /** Reversible records of mutating tool calls, newest last (for undo-last-change). */
  /** A string is a barrier: the label of a change that `/undo` cannot revert. */
  private undoStack: (FileCheckpoint | string)[] = [];
  /**
   * Tools the user allowed "in this chat" on a card (A5). They last for this
   * conversation only and never touch settings. A per-tool Deny in settings
   * still wins; a switch to Safe mode clears them.
   */
  private readonly chatGrants = new Set<string>();
  /** Undo records captured pre-execution, keyed by tool call id, pending success. */
  private readonly pendingBarriers = new Map<string, { label: string; partial: boolean }>();
  private pendingUndo = new Map<string, FileCheckpoint>();
  /** Token for the active turn; a stop only blocks calls that share this token. */
  private currentTurn: object = {};
  /** The turn a user stop belongs to, even if pi aborts before `finishTurn`. */
  private stopTurn: object | null = null;

  constructor(options: ToolCallControllerOptions) {
    this.app = options.app;
    this.getSettings = options.getSettings;
    this.getMode = options.getMode ?? (() => DEFAULT_MODE);
    this.confirmToolCall = options.confirmToolCall;
    this.checkCall = options.checkCall;
    this.getTools = options.getTools;
    this.onUndoApplied = options.onUndoApplied;
    this.onStopRequested = options.onStopRequested;
    this.recordApproval = options.recordApproval;
    this.onRecordFailed = options.onRecordFailed;
    this.recordCheckpoint = options.recordCheckpoint;
    this.recordFileCheckpoint = options.recordFileCheckpoint;
    this.subagentRegistry = options.subagentRegistry;
    this.isPathIgnored = options.isPathIgnored;
    this.getInputVersion = options.getInputVersion;
    this.isPreparingInput = options.isPreparingInput;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** Start a new turn: a stop latched by an earlier turn no longer blocks calls. */
  beginTurn(): void {
    this.currentTurn = {};
    // Preserve in-flight background subagent undo checkpoints/barriers across parent turns.
    for (const id of [...this.pendingUndo.keys()]) {
      if (!isSubagentToolCall(id)) this.pendingUndo.delete(id);
    }
    for (const id of [...this.pendingBarriers.keys()]) {
      if (!isSubagentToolCall(id)) this.pendingBarriers.delete(id);
    }
  }

  /** True once after a stopped approval; `finishTurn` uses it to end the turn. */
  consumeStopRequested(): boolean {
    const requested = this.stopTurn === this.currentTurn;
    this.stopTurn = null;
    return requested;
  }

  /**
   * Revert the most recent mutating tool call (write/edit/rename/delete) this
   * session. Undo state is in-memory, so it doesn't survive a reload or rewind.
   */
  async undoLastChange(): Promise<string> {
    const checkpoint = this.undoStack.pop();
    if (!checkpoint) return "Nothing to undo.";
    if (typeof checkpoint === "string") {
      return `The last change (${checkpoint}) cannot be undone here. If it deleted something, check the trash. Run /undo again to revert the change before it.`;
    }
    const result = await restoreFileCheckpoint(this.app, checkpoint);
    if (result.ok) {
      this.onUndoApplied();
      return result.summary;
    }
    // A refusal is skipped; a retryable apply failure stays so the user can retry it.
    if (!result.refused) this.undoStack.push(checkpoint);
    return result.summary;
  }

  clearSessionState(): void {
    this.chatGrants.clear();
    this.undoStack = [];
    this.pendingUndo.clear();
    this.pendingBarriers.clear();
    this.subagentRegistry.clearPendingErrorDetails();
  }

  async beforeToolCall(context: BeforeToolCallContext, signal?: AbortSignal): Promise<ToolGateDecision> {
    return (await this.gate(context, signal)).gate;
  }

  /** The same gate for a call a script makes, with the run's grant. */
  async gateScriptCall(context: BeforeToolCallContext, runGrant: RunGrant, signal?: AbortSignal): Promise<ScriptCallGateDecision> {
    const { gate, decision } = await this.gate(context, signal, runGrant);
    if (!gate) return undefined;
    return { ...gate, cause: decision.kind === "block" ? decision.cause : "policy" };
  }

  /** The ladder for a tool a script declares, before the run, with the live instance that carries the MCP facts. */
  declaredToolDecision(toolName: string, tool?: AgentTool): DeclaredToolDecision {
    return decideDeclaredTool(toolName, tool ? mcpToolPolicyFacts(tool) : undefined, {
      mode: this.getMode(),
      settings: this.getSettings(),
      chatGrants: this.chatGrants,
    });
  }

  /**
   * The one card of a script run. "Allow in this chat" grants each tool in
   * `grants` (the declared tools that asked). Undefined means approved.
   */
  async confirmScriptRun(request: ToolApprovalRequest & { toolCallId: string }, grants: readonly string[], signal?: AbortSignal): Promise<ToolGateDecision> {
    const choice = await this.confirmWithAudit(request, request.toolCallId, DECLINED_REASON, signal, grants);
    return this.decisionForChoice(choice, DECLINED_REASON);
  }

  private async gate(context: BeforeToolCallContext, signal?: AbortSignal, runGrant?: RunGrant): Promise<{ gate: ToolGateDecision; decision: Decision }> {
    // A stop latched by a sibling call in this batch must terminate every
    // remaining call before approval or execution.
    const stopLatched = !isSubagentToolCall(context.toolCall.id) && this.stopTurn === this.currentTurn;
    const facts = await this.callFacts(context, stopLatched);
    const decision = decide(facts, { ...this.decisionState(stopLatched), ...(runGrant ? { runGrant } : {}) });
    const gate = await this.applyDecision(decision, facts, signal);
    if (decision.kind === "block" && PRE_GATE_CAUSES.has(decision.cause)) return { gate, decision };
    // Capture the inverse only for allowed mutating calls; a blocked call never
    // runs, so it has nothing to undo. A blocked call also drops its recorded preview.
    if (gate?.block) discardPrecheckFor(this.getTools(), context.toolCall.name, context.args, context.originToolCallId ?? context.toolCall.id); else if (UNDOABLE_TOOLS.has(context.toolCall.name)) {
      const entry = await captureUndo(this.app, context.toolCall.name, context.args);
      if (!entry) {
        // A recursive delete can fail halfway, with entries already gone.
        const partial = (context.args as { recursive?: unknown } | undefined)?.recursive === true;
        this.pendingBarriers.set(context.toolCall.id, { label: undoBarrierLabel(context.toolCall.name, context.args), partial });
      }
      if (entry) {
        const checkpoint = createFileCheckpointFromUndo({ toolCallId: context.toolCall.id, toolName: context.toolCall.name, undo: entry });
        this.pendingUndo.set(context.toolCall.id, checkpoint);
        await this.recordFileCheckpoint?.(checkpoint);
        await this.recordCheckpoint?.({ toolCallId: context.toolCall.id, toolName: context.toolCall.name, undo: entry });
      }
      if (signal?.aborted) { this.pendingUndo.delete(context.toolCall.id); this.pendingBarriers.delete(context.toolCall.id); }
    } else if (MUTATING_TOOLS.has(context.toolCall.name) && !signal?.aborted) {
      // A change /undo cannot revert (a download) must stop it from reverting the one before (A03-M24).
      this.pendingBarriers.set(context.toolCall.id, { label: undoBarrierLabel(context.toolCall.name, context.args), partial: false });
    }
    return { gate, decision };
  }

  /**
   * The facts `decide` reads, looked up in its order. A lookup stops at the
   * first fact that blocks, so a later one (the async refusal walk, the tool's
   * precheck, which records per-call state) runs only when it can matter.
   */
  private async callFacts(context: BeforeToolCallContext, stopLatched: boolean): Promise<CallFacts> {
    const toolName = context.toolCall.name;
    const args = context.args;
    const facts: CallFacts = { toolCallId: context.toolCall.id, toolName, args, badPath: null, privatePath: null, refused: null, impossible: null };
    if (stopLatched) return facts;
    // A path the file tools refuse (`..`, absolute, empty) fails before any card,
    // with the real path error (chaos A4, A13).
    facts.badPath = disallowedToolPath(toolName, args);
    if (facts.badPath) return facts;
    // The user is never asked to approve a call that must fail (U4 #11).
    facts.privatePath = privateCallMessage(toolName, args, this.isPathIgnored);
    if (facts.privatePath) return facts;
    // `decide` ignores both for a tool set to Deny, so they are not looked up.
    if (!policyDeniesCall(toolName, args, this.getMode(), this.getSettings())) {
      facts.refused = await this.refusedChange(toolName, args);
      if (facts.refused) return facts;
      facts.impossible = (await precheckFor(this.getTools(), toolName)?.(args, context.originToolCallId ?? context.toolCall.id)) ?? null;
      if (facts.impossible) return facts;
    }
    // The live tool list wins over the saved MCP tool facts.
    const policyTool = context.tool ?? this.getTools().find((tool) => tool.name === toolName);
    const policyFacts = policyTool ? mcpToolPolicyFacts(policyTool) : undefined;
    if (policyFacts) facts.policyFacts = policyFacts;
    return facts;
  }

  private decisionState(stopLatched: boolean): DecisionState {
    return { mode: this.getMode(), settings: this.getSettings(), chatGrants: this.chatGrants, stopLatched };
  }

  /** The effects of a decision: the audit record, the card for an `ask`, and the block result. `overruled` is a paid check that no longer counts. */
  private async applyDecision(decision: Decision, facts: CallFacts, signal?: AbortSignal, overruled?: ActionAuditAutoCheck): Promise<ToolGateDecision> {
    const { toolCallId, toolName, args } = facts;
    const label = (labeled: boolean): { label?: string } => (labeled ? { label: this.labelForTool(toolName) } : {});
    const auto = overruled ? { auto: overruled } : {};
    switch (decision.kind) {
      case "allow":
        if (decision.audit === "auto-approved") {
          await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, ...label(decision.labeled), args, ...(decision.reason ? { reason: decision.reason } : {}), ...auto });
        }
        return undefined;
      case "block":
        if (decision.audit === "denied") {
          await this.auditApproval({ decision: "denied", toolCallId, toolName, ...label(decision.labeled), args, reason: decision.reason, ...auto });
        }
        return decision.terminate ? { block: true, reason: decision.reason, terminate: true } : { block: true, reason: decision.reason };
      case "ask":
        return this.applyAsk(decision, facts, signal, overruled);
    }
  }

  private async revalidateAuto(facts: CallFacts): Promise<CallFacts> {
    return { ...facts, privatePath: privateCallMessage(facts.toolName, facts.args, this.isPathIgnored), refused: await this.refusedChange(facts.toolName, facts.args) };
  }

  /** The card, unless Auto mode's check lets the call run. */
  private async applyAsk(decision: Extract<Decision, { kind: "ask" }>, facts: CallFacts, signal?: AbortSignal, overruled?: ActionAuditAutoCheck): Promise<ToolGateDecision> {
    const { toolCallId, toolName, args } = facts;
    const label = this.labelForTool(toolName);
    const versionBefore = this.getInputVersion?.() ?? 0;
    const verdict = decision.auto ? await this.checkCall?.({ id: toolCallId, tool: toolName, args }, signal) : undefined;
    const auto = verdict ? autoAuditFields(verdict) : overruled;
    const withoutCost = (entry: ActionAuditAutoCheck): ActionAuditAutoCheck => {
      const { costUsd: _dropped, ...rest } = entry;
      return rest;
    };
    const inputChanged = (): boolean => (this.getInputVersion?.() ?? 0) !== versionBefore || this.isPreparingInput?.() === true;
    // A Stop during the check goes on to the card, which settles as stopped.
    if (verdict && !signal?.aborted) {
      // The user can change a tool row, a protected path, or the mode while the check runs. What they set now wins.
      const current = await this.revalidateAuto(facts);
      if (!signal?.aborted) {
        const now = decide(current, this.decisionState(this.stopTurn === this.currentTurn));
        if (now.kind !== "ask" || !now.auto) return this.applyDecision(now, current, signal, { ...autoAuditFields(verdict), cause: "overruled" });
      }
    }
    if (verdict?.allowed && !signal?.aborted) {
      if (inputChanged()) {
        const choice = await this.confirmWithAudit({ toolName, label, args, autoCause: "new-message" }, toolCallId, decision.declined, signal, undefined, { ...autoAuditFields(verdict), cause: "new-message" });
        return this.decisionForChoice(choice, decision.declined);
      }
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args, reason: AUTO_ALLOW_REASON, auto });
      if (signal?.aborted) {
        await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason: STOPPED_APPROVAL_REASON });
        return { block: true, reason: STOPPED_APPROVAL_REASON, terminate: true };
      }
      const afterAudit = await this.revalidateAuto(facts);
      const now = decide(afterAudit, this.decisionState(this.stopTurn === this.currentTurn));
      if (now.kind !== "ask" || !now.auto) {
        if (now.kind === "block" && now.audit === "none") {
          await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason: now.reason });
        }
        return this.applyDecision(now, afterAudit, signal, withoutCost({ ...autoAuditFields(verdict), cause: "overruled" }));
      }
      if (!inputChanged()) return undefined;
      const choice = await this.confirmWithAudit({ toolName, label, args, autoCause: "new-message" }, toolCallId, decision.declined, signal, undefined, withoutCost({ ...autoAuditFields(verdict), cause: "new-message" }));
      return this.decisionForChoice(choice, decision.declined);
    }
    const request = { toolName, label, args, ...(verdict?.cause ? { autoCause: verdict.cause } : {}) };
    const choice = await this.confirmWithAudit(request, toolCallId, decision.declined, signal, undefined, auto);
    return this.decisionForChoice(choice, decision.declined);
  }

  async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<{ details?: unknown; isError?: boolean } | undefined> {
    const entry = this.pendingUndo.get(context.toolCall.id);
    if (entry) {
      this.pendingUndo.delete(context.toolCall.id);
      // Only record successful mutations; a failed tool left nothing to undo.
      if (!context.isError) this.undoStack.push(await refreshFileCheckpoint(this.app, entry));
    }
    const barrier = this.pendingBarriers.get(context.toolCall.id);
    if (barrier) {
      this.pendingBarriers.delete(context.toolCall.id);
      if (!context.isError || barrier.partial) this.undoStack.push(barrier.label);
    }
    // Error-path subagent dispatches throw, so the harness's error `toolResult`
    // would otherwise have empty `details` — inject the persisted dispatch card
    // so reload can rehydrate it. The live path already rendered via `onUpdate`.
    if (context.isError) {
      const pending = this.subagentRegistry.takePendingErrorDetails(context.toolCall.id);
      if (pending) {
        return { details: pending };
      }
    }
    // Bounded persistence: strip live-only `transcript`/`stopId` from the
    // success-path `toolResult.details` so JSONL stays small. Live
    // `tool_execution_update` already showed the full transcript; the test
    // path `tool.execute` bypasses this hook, so its `stopId` assertion keeps
    // passing while persisted history is trimmed.
    const details = context.result?.details as
      | { kind?: string; children?: SubagentChildStatus[] }
      | undefined;
    if (details?.kind === "subagent" && Array.isArray(details.children)) {
      const needsStrip = details.children.some(
        (child) =>
          (child as unknown as Record<string, unknown>).transcript !== undefined ||
          (child as unknown as Record<string, unknown>).stopId !== undefined,
      );
      if (needsStrip) {
        return { details: persistedSnapshot(details.children) };
      }
    }
    return undefined;
  }

  /** Why a mutating call must fail (plugins folder, protected content below a folder), or null. */
  private async refusedChange(toolName: string, args: unknown): Promise<string | null> {
    if (!UNDOABLE_TOOLS.has(toolName)) return null;
    const configured = this.getSettings().plugins?.folder;
    for (const path of normalizedPathArgs(args)) {
      const folder = pluginsFolderHit(path, configured);
      if (folder) return pluginsFolderMessage(folder);
      if (toolName !== "delete") continue;
      try {
        await assertDeletableTree(this.app, path, this.isPathIgnored ?? (() => false), configured);
      } catch (error) {
        // A folder the guard cannot inspect goes on: the tool checks again and fails closed.
        if (error instanceof DeleteRefusedError) return error.message;
      }
    }
    return null;
  }

  private async confirmWithAudit(
    request: ToolApprovalRequest,
    toolCallId: string,
    deniedReason: string,
    signal?: AbortSignal,
    grants: readonly string[] = [request.toolName],
    auto?: ActionAuditAutoCheck,
  ): Promise<UserApprovalChoice> {
    await this.auditApproval({ decision: "requested", toolCallId, toolName: request.toolName, label: request.label, args: request.args, ...(auto ? { auto } : {}) });
    const choice = await this.confirmToolCall({ ...request, toolCallId }, signal);
    if (choice.approved && choice.remember === true) {
      for (const toolName of grants) this.chatGrants.add(toolName);
    }
    const stopped = !choice.approved && choice.stopped === true;
    if (stopped) {
      // Latch and abort before the audit: a slow or failing audit must not let a
      // sibling prepared call execute or start another turn.
      this.stopTurn = this.currentTurn;
      this.onStopRequested?.();
    }
    await this.auditApproval({
      decision: choice.approved ? "approved" : "denied",
      toolCallId,
      toolName: request.toolName,
      label: request.label,
      args: request.args,
      reason: choice.approved ? undefined : (choice.reason ?? deniedReason),
      ...(choice.approved ? { remember: choice.remember === true } : {}),
    });
    return choice;
  }

  private decisionForChoice(choice: UserApprovalChoice, fallback: string): ToolGateDecision {
    const decision = deniedDecision(choice, fallback);
    if (decision?.terminate) this.stopTurn = this.currentTurn;
    return decision;
  }

  /** A switch to Safe mode ends the chat grants: Safe means "ask" (the view calls this on the switch). */
  clearChatGrants(): void {
    this.chatGrants.clear();
  }

  private async auditApproval(input: ApprovalAuditInput): Promise<void> {
    // A record, not a gate: a failed write never changes what the user chose or what a grant allows (owner 2026-12-20).
    await Promise.resolve().then(() => this.recordApproval?.(input)).catch((error: unknown) => {
      console.warn("Agentic Chat: could not record an approval decision.", error);
      this.onRecordFailed?.();
    });
  }

  private labelForTool(toolName: string): string {
    return this.getTools().find((candidate) => candidate.name === toolName)?.label ?? toolName;
  }
}

function deniedDecision(choice: UserApprovalChoice, fallback: string): ToolGateDecision {
  if (choice.approved) return undefined;
  // A typed reason alone reads as tool output, so it says that it was a denial.
  const reason = choice.reason !== undefined && choice.stopped !== true ? `${DENIED_WITH_REASON_PREFIX}${choice.reason}` : (choice.reason ?? fallback);
  return choice.stopped === true ? { block: true, reason, terminate: true } : { block: true, reason };
}
