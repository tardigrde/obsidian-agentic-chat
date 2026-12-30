import type { ThinkingChoice } from "../constants";
import type { DiffStat } from "../vault/diff";
import type { UndoEntry } from "./undo";

/**
 * The audit event shapes. They live apart from the recorder so the session
 * writer can read and append entries without importing the agent side that
 * records them (#438). The recorder re-exports them for its callers.
 */

export type ActionAuditCategory = "turn" | "cost" | "tool_call" | "approval" | "checkpoint" | "compaction";
export type ActionAuditDecision = "requested" | "approved" | "denied" | "auto-approved";
export type ActionAuditEgressKind = "web" | "mcp";

export interface ActionAuditEventBase {
  category: ActionAuditCategory;
  action: string;
  timestamp: string;
}

export interface ActionAuditTurnEvent extends ActionAuditEventBase {
  category: "turn";
  action: "agent_start" | "agent_end";
  provider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingChoice;
  /** On `agent_end`, why the turn did not finish. A Retry removes the failed reply, but not this. Not set for a finished turn, or in an older file. */
  ended?: ActionAuditTurnStop;
}

export interface ActionAuditTurnStop {
  cause: "error" | "spend_cap" | "stopped" | "chat_closed";
  /** The error text as the chat shows it, redacted. */
  message?: string;
}

/** The chat's cost passed the "Cost alert" setting, and the user saw a notice. */
export interface ActionAuditCostEvent extends ActionAuditEventBase {
  category: "cost";
  action: "alert";
  costUsd: number;
  alertUsd: number;
}

export interface ActionAuditToolCallEvent extends ActionAuditEventBase {
  category: "tool_call";
  action: "start" | "end";
  toolCallId: string;
  toolName: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  touchedFiles: readonly string[];
  diff?: ActionAuditDiffSummary;
  egress?: ActionAuditEgress;
}

export interface ActionAuditApprovalEvent extends ActionAuditEventBase {
  category: "approval";
  action: "decision";
  decision: ActionAuditDecision;
  toolCallId: string;
  toolName: string;
  label?: string;
  reason?: string;
  /** On a user approval: true for "Always allow", false for "Allow once". */
  remember?: boolean;
  /** Auto mode checked this call (ADR 0020). Set on `auto-approved`, on `requested` when the card stayed, or on the record of a rule that changed meanwhile. */
  auto?: ActionAuditAutoCheck;
  args?: unknown;
  touchedFiles: readonly string[];
  diff?: ActionAuditDiffSummary;
  egress?: ActionAuditEgress;
}

export interface ActionAuditAutoCheck {
  model: string;
  /** Why Auto did not let the call run. `overruled`: the user changed a rule during the check. */
  cause?: string;
  /** The probability of yes, by question. */
  answers?: Readonly<Record<string, number>>;
  costUsd?: number;
}

export interface ActionAuditCheckpointEvent extends ActionAuditEventBase {
  category: "checkpoint";
  action: "captured" | "applied" | "failed";
  toolCallId: string;
  toolName: string;
  touchedFiles: readonly string[];
  undoKind: UndoEntry["kind"];
  undoSummary: string;
}

export interface ActionAuditCompactionEvent extends ActionAuditEventBase {
  category: "compaction";
  action: "start" | "end";
  trigger: "manual" | "auto";
  status?: "compacted" | "skipped";
  reason?: string;
  message?: string;
  messageCount: number;
  userTurns: number;
  estimatedTokens: number;
  contextWindow: number;
  /** Transcript tokens after a committed rewrite; saved for the reloaded result line. */
  conversationAfterTokens?: number;
  /** Fixed request overhead; saved for the reloaded result line. */
  overheadTokens?: number;
  /** Billed cost of a discarded/stopped summary pass, saved for its card. */
  costUsd?: number;
  replacementMessageCount?: number;
  hasInstructions?: boolean;
}

export type ActionAuditEvent =
  | ActionAuditTurnEvent
  | ActionAuditCostEvent
  | ActionAuditToolCallEvent
  | ActionAuditApprovalEvent
  | ActionAuditCheckpointEvent
  | ActionAuditCompactionEvent;

export interface ActionAuditDiffSummary {
  kind: "write" | "edit" | "delete" | "rename";
  path?: string;
  from?: string;
  to?: string;
  stat?: DiffStat;
  lineDiffOmitted?: boolean;
  editCount?: number;
  beforeCharLength?: number;
  afterCharLength?: number;
}

export interface ActionAuditEgress {
  kind: ActionAuditEgressKind;
  target?: string;
}
