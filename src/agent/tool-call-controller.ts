import { STOPPED_APPROVAL_REASON } from "./approval-outcomes";
import { assertDeletableTree, DeleteRefusedError } from "../vault/delete-guard";
import { disallowedToolPath, pluginsFolderHit } from "../vault/path";
import { pluginsFolderMessage } from "../vault/private-rules";
import type { App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgenticChatSettings } from "../settings-schema";
import { type AgentMode, DEFAULT_MODE } from "./modes";
import type { ApprovalAuditInput, CheckpointAuditInput } from "./action-audit-log";
import {
  createFileCheckpointFromUndo,
  restoreFileCheckpoint,
  type FileCheckpoint,
} from "./file-checkpoints";
import { type ApprovalPolicy } from "./approval";
import { resolveToolPolicy } from "./approval-policy";
import { isMcpToolName, mcpServerIdFromToolName } from "../mcp/tools";
import {
  persistedSnapshot,
  SUBAGENT_TOOL_NAME,
  normalizeTasks,
  type SubagentChildStatus,
  type SubagentRegistry,
} from "../tools/subagent-tool";
import type { AgentRole } from "./subagents";
import { findAgentRole } from "./subagents";
import { UNDOABLE_TOOLS, captureUndo } from "./undo";
import { precheckFor } from "../tools/precheck";
import { normalizeVaultPath } from "../vault/path";
import { privatePathMessage, type PrivateMatcher } from "../vault/private-rules";

/** Tools whose `path` / `newPath` arguments name a vault entry. */
const VAULT_PATH_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "rename",
  "delete",
  "set_properties",
  "vault_inspect",
  "import_document",
  "download_file",
]);

/** A pending tool call the user must approve. */
function undoBarrierLabel(toolName: string, args: unknown): string {
  const path = (args as { path?: unknown } | null)?.path;
  return typeof path === "string" ? `${toolName} ${path}` : toolName;
}

export interface ToolApprovalRequest {
  toolName: string;
  label: string;
  args: unknown;
  /** The gated call: the view records the decision on that call's step row. */
  toolCallId?: string;
}

/** Audit reason for a call a chat grant allowed without a card. */
const CHAT_GRANT_REASON = "Allowed in this chat.";

export type ToolGateDecision = { block: true; reason: string; terminate?: boolean } | undefined;

export { STOPPED_APPROVAL_REASON };
const DECLINED_REASON = "The user declined this action.";
const DECLINED_MCP_REASON = "The user declined this MCP tool call.";
/** Result texts of a call the user denied or stopped: expected, so not a failure. */
export const DENIED_OR_STOPPED_RESULTS: ReadonlySet<string> = new Set([
  DECLINED_REASON,
  DECLINED_MCP_REASON,
  STOPPED_APPROVAL_REASON,
  // pi and the web tools, when Stop lands on a running call.
  "Operation aborted",
  "Aborted.",
  "Request was aborted.",
]);

/** A child agent cannot reach the user, so an `ask` becomes a denial. */
export function subagentApprovalDeniedReason(toolName: string): string {
  return `The "${toolName}" tool call was denied because a subagent cannot ask you for approval.`;
}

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
  args: unknown;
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
  getTools: () => AgentTool[];
  getProfiles: () => AgentRole[];
  onUndoApplied: () => void;
  /** Abort the live turn after a Stop decision, before sibling calls execute. */
  onStopRequested?: () => void;
  recordApproval?: (input: ApprovalAuditInput) => Promise<void> | void;
  recordCheckpoint?: (input: CheckpointAuditInput) => Promise<void> | void;
  recordFileCheckpoint?: (checkpoint: FileCheckpoint) => Promise<void> | void;
  /** Same per-service registry the subagent runtime writes to. */
  subagentRegistry: SubagentRegistry;
  /** Private-content rules (U4 #11): checked before any approval card. */
  isPathIgnored?: PrivateMatcher;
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
  private readonly getTools: () => AgentTool[];
  private readonly getProfiles: () => AgentRole[];
  private readonly onUndoApplied: () => void;
  private readonly onStopRequested?: () => void;
  private readonly recordApproval?: (input: ApprovalAuditInput) => Promise<void> | void;
  private readonly recordCheckpoint?: (input: CheckpointAuditInput) => Promise<void> | void;
  private readonly recordFileCheckpoint?: (checkpoint: FileCheckpoint) => Promise<void> | void;
  private readonly subagentRegistry: SubagentRegistry;
  private readonly isPathIgnored?: PrivateMatcher;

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
    this.getTools = options.getTools;
    this.getProfiles = options.getProfiles;
    this.onUndoApplied = options.onUndoApplied;
    this.onStopRequested = options.onStopRequested;
    this.recordApproval = options.recordApproval;
    this.recordCheckpoint = options.recordCheckpoint;
    this.recordFileCheckpoint = options.recordFileCheckpoint;
    this.subagentRegistry = options.subagentRegistry;
    this.isPathIgnored = options.isPathIgnored;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** Start a new turn: a stop latched by an earlier turn no longer blocks calls. */
  beginTurn(): void {
    this.currentTurn = {};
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
    // Restore the checkpoint so the user can retry or inspect; report the failure.
    this.undoStack.push(checkpoint);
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
    // A stop latched by a sibling call in this batch must terminate every
    // remaining call before approval or execution.
    if (this.stopTurn === this.currentTurn) {
      return { block: true, reason: STOPPED_APPROVAL_REASON, terminate: true };
    }
    // A path the file tools refuse (`..`, absolute, empty) fails here, before
    // any card, with the real path error (chaos A4, A13). No approval record:
    // it is the model's mistake, so the row counts it as failed.
    const badPath = disallowedToolPath(context.toolCall.name, context.args);
    if (badPath) return { block: true, reason: `This path is not allowed. ${badPath}` };
    // A private path is blocked before the approval card and the undo
    // checkpoint: the user is never asked to approve a call that must fail (U4 #11).
    const privatePath = this.privateTarget(context.toolCall.name, context.args);
    if (privatePath) {
      const reason = privatePathMessage(privatePath, this.isPathIgnored);
      await this.auditApproval({ decision: "denied", toolCallId: context.toolCall.id, toolName: context.toolCall.name, args: context.args, reason });
      return { block: true, reason };
    }
    // Same rule for writes: no approval card for a change the tool would refuse.
    const refused = await this.refusedChange(context.toolCall.name, context.args);
    if (refused) {
      await this.auditApproval({ decision: "denied", toolCallId: context.toolCall.id, toolName: context.toolCall.name, args: context.args, reason: refused });
      return { block: true, reason: refused };
    }
    // The tool itself says the call cannot work (target exists, nothing to delete, no edit matches).
    // A tool set to Deny answers with its policy, never with what exists in the vault.
    // No approval record: like a bad path, it is the model's mistake, so the row counts it as failed
    // and does not say "Blocked by your settings".
    if (!this.isDeniedByPolicy(context.toolCall.name, context.args)) {
      const impossible = await precheckFor(this.getTools(), context.toolCall.name)?.(context.args);
      if (impossible) return { block: true, reason: impossible };
    }
    const decision = await this.gateToolCall(context.toolCall.id, context.toolCall.name, context.args, signal);
    // Capture the inverse only for allowed mutating calls; a blocked call never
    // runs, so it has nothing to undo.
    if (!decision && UNDOABLE_TOOLS.has(context.toolCall.name)) {
      const entry = await captureUndo(this.app, context.toolCall.name, context.args);
      if (!entry) {
        // A recursive delete can fail halfway, with entries already gone.
        const partial = (context.args as { recursive?: unknown } | undefined)?.recursive === true;
        this.pendingBarriers.set(context.toolCall.id, { label: undoBarrierLabel(context.toolCall.name, context.args), partial });
      }
      if (entry) {
        const checkpoint = createFileCheckpointFromUndo({
          toolCallId: context.toolCall.id,
          toolName: context.toolCall.name,
          undo: entry,
        });
        this.pendingUndo.set(context.toolCall.id, checkpoint);
        await this.recordFileCheckpoint?.(checkpoint);
        await this.recordCheckpoint?.({
          toolCallId: context.toolCall.id,
          toolName: context.toolCall.name,
          undo: entry,
        });
      }
    }
    return decision;
  }

  async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<{ details?: unknown; isError?: boolean } | undefined> {
    const entry = this.pendingUndo.get(context.toolCall.id);
    if (entry) {
      this.pendingUndo.delete(context.toolCall.id);
      // Only record successful mutations; a failed tool left nothing to undo.
      if (!context.isError) this.undoStack.push(entry);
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
    const record = (args ?? {}) as Record<string, unknown>;
    for (const key of ["path", "newPath"]) {
      const raw = record[key];
      if (typeof raw !== "string") continue;
      let path: string;
      try {
        path = normalizeVaultPath(raw);
      } catch {
        continue;
      }
      const folder = pluginsFolderHit(path, configured);
      if (folder) return pluginsFolderMessage(folder);
      if (toolName !== "delete" || !path) continue;
      try {
        await assertDeletableTree(this.app, path, this.isPathIgnored ?? (() => false), configured);
      } catch (error) {
        // A folder the guard cannot inspect goes on: the tool checks again and fails closed.
        if (error instanceof DeleteRefusedError) return error.message;
      }
    }
    return null;
  }

  private privateTarget(toolName: string, args: unknown): string | null {
    if (!this.isPathIgnored || !VAULT_PATH_TOOLS.has(toolName)) return null;
    const record = (args ?? {}) as Record<string, unknown>;
    for (const key of ["path", "newPath"]) {
      const raw = record[key];
      if (typeof raw !== "string" || !raw.trim()) continue;
      let path: string;
      try {
        path = normalizeVaultPath(raw);
      } catch {
        continue;
      }
      if (path && this.isPathIgnored(path)) return path;
    }
    return null;
  }

  /** A vault tool whose approval setting is Deny. MCP and subagent calls have no precheck. */
  private isDeniedByPolicy(toolName: string, args: unknown): boolean {
    if (toolName === SUBAGENT_TOOL_NAME || isMcpToolName(toolName)) return false;
    const { policy } = resolveToolPolicy({ mode: this.getMode(), approval: this.getSettings().approval, family: "vault", toolName, args });
    return policy === "deny";
  }

  private async gateToolCall(
    toolCallId: string,
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<ToolGateDecision> {
    const settings = this.getSettings();
    if (toolName === SUBAGENT_TOOL_NAME) return this.gateSubagentDispatch(settings, toolCallId, args, signal);
    if (isMcpToolName(toolName)) return this.gateMcpToolCall(settings, toolCallId, toolName, args, signal);
    const decision = resolveToolPolicy({
      mode: this.getMode(),
      approval: settings.approval,
      family: "vault",
      toolName,
      args,
    });
    const { reason } = decision;
    const effectivePolicy = decision.policy;
    const label = this.labelForTool(toolName);
    if (effectivePolicy === "allow") {
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args });
      return undefined;
    }
    if (effectivePolicy === "deny") {
      const denial = reason ?? `The "${toolName}" tool is disabled by your approval settings.`;
      await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason: denial });
      return { block: true, reason: denial };
    }
    if (effectivePolicy === "ask" && this.hasChatGrant(toolName, args)) {
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args, reason: CHAT_GRANT_REASON });
      return undefined;
    }
    if (effectivePolicy === "ask" && isSubagentToolCall(toolCallId)) {
      const denial = subagentApprovalDeniedReason(toolName);
      await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason: denial });
      return { block: true, reason: denial };
    }
    const choice = await this.confirmWithAudit(
      { toolName, label, args },
      toolCallId,
      DECLINED_REASON,
      signal,
    );
    return this.decisionForChoice(choice, DECLINED_REASON);
  }

  private async gateMcpToolCall(
    settings: AgenticChatSettings,
    toolCallId: string,
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<ToolGateDecision> {
    const decision = resolveToolPolicy({
      mode: this.getMode(),
      approval: settings.approval,
      family: "mcp",
      toolName,
      serverApproval: this.resolveMcpServerApproval(settings, toolName),
    });
    const label = this.labelForTool(toolName);
    if (decision.policy === "allow") {
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args });
      return undefined;
    }
    if (decision.policy === "deny") {
      const reason = decision.reason ?? `The "${toolName}" MCP tool is disabled by your MCP approval settings.`;
      await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason });
      return { block: true, reason };
    }
    if (decision.policy === "ask" && this.hasChatGrant(toolName, args)) {
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args, reason: CHAT_GRANT_REASON });
      return undefined;
    }
    if (decision.policy === "ask" && isSubagentToolCall(toolCallId)) {
      const reason = subagentApprovalDeniedReason(toolName);
      await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason });
      return { block: true, reason };
    }
    const choice = await this.confirmWithAudit(
      { toolName, label, args },
      toolCallId,
      DECLINED_MCP_REASON,
      signal,
    );
    return this.decisionForChoice(choice, DECLINED_MCP_REASON);
  }

  private resolveMcpServerApproval(settings: AgenticChatSettings, toolName: string): ApprovalPolicy | undefined {
    const serverId = mcpServerIdFromToolName(toolName);
    if (!serverId) return undefined;
    return settings.plugins.mcpState[serverId]?.approval;
  }

  /**
   * Gate a subagent dispatch. Dispatch itself is only delegation: the child's
   * tool calls run through the same per-call controller hooks as parent calls,
   * so per-tool denies, approvals, checkpoints, and undo capture happen at the
   * actual child read/write. Only an unknown agent or an explicit per-tool
   * `subagent` deny blocks the dispatch.
   */
  private async gateSubagentDispatch(
    settings: AgenticChatSettings,
    toolCallId: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<ToolGateDecision> {
    // `status` reads and `stop` ends a child: neither starts one, so no approval
    // card, and a per-tool deny must never keep the model from stopping a child.
    const action = (args as { action?: unknown } | null | undefined)?.action;
    if (action === "status" || action === "stop") return undefined;
    // Unknown agents fail closed with a distinct audit: the dispatch never ran,
    // so it must not be logged as auto-approved (execute would throw unknown-agent).
    const unknown = normalizeTasks((args ?? {}) as Parameters<typeof normalizeTasks>[0], (id) => this.subagentRegistry.retainedAgent(id)).find((task) => !findAgentRole(this.getProfiles(), task.agent));
    const available = this.getProfiles().map((candidate) => candidate.name).join(", ") || "(none)";
    const unknownAgentReason = unknown
      ? `subagent: unknown agent "${unknown.agent.trim()}". Available: ${available}.`
      : undefined;
    const decision = resolveToolPolicy({
      mode: this.getMode(),
      approval: settings.approval,
      family: "subagent",
      unknownAgentReason,
    });
    if (decision.policy === "deny") {
      const reason = decision.reason ?? "Subagent dispatch is denied by your per-tool approval setting.";
      await this.auditApproval({ decision: "denied", toolCallId, toolName: SUBAGENT_TOOL_NAME, args, reason });
      return { block: true, reason };
    }
    if (decision.policy === "ask") {
      const label = this.labelForTool(SUBAGENT_TOOL_NAME);
      if (this.hasChatGrant(SUBAGENT_TOOL_NAME, args)) {
        await this.auditApproval({ decision: "auto-approved", toolCallId, toolName: SUBAGENT_TOOL_NAME, label, args, reason: CHAT_GRANT_REASON });
        return undefined;
      }
      const choice = await this.confirmWithAudit({ toolName: SUBAGENT_TOOL_NAME, label, args }, toolCallId, DECLINED_REASON, signal);
      return this.decisionForChoice(choice, DECLINED_REASON);
    }
    await this.auditApproval({ decision: "auto-approved", toolCallId, toolName: SUBAGENT_TOOL_NAME, args });
    return undefined;
  }

  private async confirmWithAudit(
    request: ToolApprovalRequest,
    toolCallId: string,
    deniedReason: string,
    signal?: AbortSignal,
  ): Promise<UserApprovalChoice> {
    await this.auditApproval({
      decision: "requested",
      toolCallId,
      toolName: request.toolName,
      label: request.label,
      args: request.args,
    });
    const choice = await this.confirmToolCall({ ...request, toolCallId }, signal);
    if (choice.approved && choice.remember === true) {
      this.chatGrants.add(request.toolName);
    }
    const stopped = !choice.approved && choice.stopped === true;
    if (stopped) {
      // Latch and abort before the audit: a slow or failing audit must not let a
      // sibling prepared call execute or start another turn.
      this.stopTurn = this.currentTurn;
      this.onStopRequested?.();
    }
    try {
      await this.auditApproval({
        decision: choice.approved ? "approved" : "denied",
        toolCallId,
        toolName: request.toolName,
        label: request.label,
        args: request.args,
        reason: choice.approved ? undefined : (choice.reason ?? deniedReason),
        ...(choice.approved ? { remember: choice.remember === true } : {}),
      });
    } catch (error) {
      if (!stopped) throw error;
    }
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

  /** A chat grant covers this call. A recursive delete always asks (same rule as settings). */
  private hasChatGrant(toolName: string, args: unknown): boolean {
    if ((args as { recursive?: unknown } | undefined)?.recursive === true) return false;
    return this.chatGrants.has(toolName);
  }

  private async auditApproval(input: ApprovalAuditInput): Promise<void> {
    await this.recordApproval?.(input);
  }

  private labelForTool(toolName: string): string {
    return this.getTools().find((candidate) => candidate.name === toolName)?.label ?? toolName;
  }
}

function deniedDecision(choice: UserApprovalChoice, fallback: string): ToolGateDecision {
  if (choice.approved) return undefined;
  const reason = choice.reason ?? fallback;
  return choice.stopped === true ? { block: true, reason, terminate: true } : { block: true, reason };
}
