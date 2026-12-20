import { STOPPED_APPROVAL_REASON } from "./approval-outcomes";
import { DECLINED_MCP_REASON, DECLINED_REASON, DENIED_WITH_REASON_PREFIX } from "./denied-results";
import { assertDeletableTree, DeleteRefusedError } from "../vault/delete-guard";
import { disallowedToolPath, pluginsFolderHit } from "../vault/path";
import { pluginsFolderMessage } from "../vault/private-rules";
import type { App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgenticChatSettings } from "../settings-schema";
import { type AgentMode, DEFAULT_MODE } from "./modes";
import type { ApprovalAuditInput, CheckpointAuditInput } from "./action-audit-log";
import { createFileCheckpointFromUndo, refreshFileCheckpoint, restoreFileCheckpoint, type FileCheckpoint } from "./file-checkpoints";
import { chatGrantCovers, resolveNamedToolPolicy } from "./approval-policy";
import { isMcpToolName, mcpToolPolicyFacts } from "../mcp/tools";
import {
  persistedSnapshot,
  SUBAGENT_TOOL_NAME,
  type SubagentChildStatus,
  type SubagentRegistry,
} from "../tools/subagent-tool";
import { MUTATING_TOOLS } from "../tools/tool-contracts";
import { UNDOABLE_TOOLS, captureUndo } from "./undo";
import { discardPrecheckFor, precheckFor } from "../tools/precheck";
import { normalizedPathArgs } from "../vault/path";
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
  args: unknown; originToolCallId?: string; // the pre-namespace call id: what execute receives, for prechecks that record per-call state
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
    // A stop latched by a sibling call in this batch must terminate every
    // remaining call before approval or execution.
    if (!isSubagentToolCall(context.toolCall.id) && this.stopTurn === this.currentTurn) {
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
    // A tool set to Deny answers with its policy, never with the plugins-folder
    // reason (#577 G3), so the refusal check is skipped for it; the gate below
    // returns the deny reason.
    const refused = this.isDeniedByPolicy(context.toolCall.name, context.args)
      ? null
      : await this.refusedChange(context.toolCall.name, context.args);
    if (refused) {
      await this.auditApproval({ decision: "denied", toolCallId: context.toolCall.id, toolName: context.toolCall.name, args: context.args, reason: refused });
      return { block: true, reason: refused };
    }
    // The tool itself says the call cannot work (target exists, nothing to delete, no edit matches).
    // A tool set to Deny answers with its policy, never with what exists in the vault.
    // No approval record: like a bad path, it is the model's mistake, so the row counts it as failed
    // and does not say "Blocked by your settings".
    if (!this.isDeniedByPolicy(context.toolCall.name, context.args)) {
      const impossible = await precheckFor(this.getTools(), context.toolCall.name)?.(context.args, context.originToolCallId ?? context.toolCall.id);
      if (impossible) return { block: true, reason: impossible };
    }
    const decision = await this.gateToolCall(context.toolCall.id, context.toolCall.name, context.args, signal);
    // Capture the inverse only for allowed mutating calls; a blocked call never
    // runs, so it has nothing to undo. A blocked call also drops its recorded preview.
    if (decision?.block) discardPrecheckFor(this.getTools(), context.toolCall.name, context.args, context.originToolCallId ?? context.toolCall.id); else if (UNDOABLE_TOOLS.has(context.toolCall.name)) {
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
    } else if (MUTATING_TOOLS.has(context.toolCall.name)) {
      // A change /undo cannot revert (a download) must stop it from reverting the one before (A03-M24).
      this.pendingBarriers.set(context.toolCall.id, { label: undoBarrierLabel(context.toolCall.name, context.args), partial: false });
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

  private privateTarget(toolName: string, args: unknown): string | null {
    if (!this.isPathIgnored || !VAULT_PATH_TOOLS.has(toolName)) return null;
    for (const path of normalizedPathArgs(args)) {
      if (this.isPathIgnored(path)) return path;
    }
    return null;
  }

  private isDeniedByPolicy(toolName: string, args: unknown): boolean { // MCP has no precheck; subagent status/stop start nothing.
    const action = toolName === SUBAGENT_TOOL_NAME ? (args as { action?: unknown } | null)?.action : undefined;
    if (isMcpToolName(toolName) || action === "status" || action === "stop") return false;
    return resolveNamedToolPolicy(toolName, this.getMode(), this.getSettings(), { args }).policy === "deny";
  }

  private async gateToolCall(
    toolCallId: string,
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<ToolGateDecision> {
    const settings = this.getSettings();
    if (toolName === SUBAGENT_TOOL_NAME) return this.gateSubagentDispatch(settings, toolCallId, args, signal);
    // Vault and MCP tools: one ladder, the same one the tool list filters by.
    const mcp = isMcpToolName(toolName);
    const policyTool = this.getTools().find((tool) => tool.name === toolName);
    const decision = resolveNamedToolPolicy(toolName, this.getMode(), settings, {
      args,
      ...(policyTool ? mcpToolPolicyFacts(policyTool) : undefined),
    });
    const declined = mcp ? DECLINED_MCP_REASON : DECLINED_REASON;
    const label = this.labelForTool(toolName);
    if (decision.policy === "allow") {
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args });
      return undefined;
    }
    if (decision.policy === "deny") {
      // An MCP deny always carries its reason from the policy; a vault tool's has none.
      const denial = decision.reason ?? `The "${toolName}" tool is disabled by your approval settings.`;
      await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason: denial });
      return { block: true, reason: denial };
    }
    if (this.hasChatGrant(toolName, args)) {
      await this.auditApproval({ decision: "auto-approved", toolCallId, toolName, label, args, reason: CHAT_GRANT_REASON });
      return undefined;
    }
    if (isSubagentToolCall(toolCallId)) {
      const denial = subagentApprovalDeniedReason(toolName);
      await this.auditApproval({ decision: "denied", toolCallId, toolName, label, args, reason: denial });
      return { block: true, reason: denial };
    }
    const choice = await this.confirmWithAudit({ toolName, label, args }, toolCallId, declined, signal);
    return this.decisionForChoice(choice, declined);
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
    // An unknown agent never gets here when the policy is not Deny: the precheck
    // refuses it first (#593); a Deny answers here instead, with a denied audit.
    const decision = resolveNamedToolPolicy(SUBAGENT_TOOL_NAME, this.getMode(), settings);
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
      // The user already chose: a record that failed to save must not undo an Allow or replace a Deny reason (A05-M20).
      console.warn("Agentic Chat: could not record an approval decision.", error);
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

  /** A chat grant covers this call (the rule lives in `approval-policy.ts`). */
  private hasChatGrant(toolName: string, args: unknown): boolean {
    return chatGrantCovers(this.chatGrants, toolName, args);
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
  // A typed reason alone reads as tool output, so it says that it was a denial.
  const reason = choice.reason !== undefined && choice.stopped !== true ? `${DENIED_WITH_REASON_PREFIX}${choice.reason}` : (choice.reason ?? fallback);
  return choice.stopped === true ? { block: true, reason, terminate: true } : { block: true, reason };
}
