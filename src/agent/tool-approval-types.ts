import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ScriptChangesPreview } from "../codemode/change-list";
import type { ScriptApprovalPreview } from "../codemode/script-card";
import type { AutoCardCause } from "./auto-judge";
import type { BlockCause } from "./decide";

/** A pending tool call the user must approve. */
export interface ToolApprovalRequest {
  toolName: string;
  label: string;
  args: unknown;
  /** The gated call: the view records the decision on that call's step row. */
  toolCallId?: string;
  /** Set for the one card a script shows before it runs. */
  script?: ScriptApprovalPreview;
  /** Set for the card of the changes a script planned, after it ran. */
  changes?: ScriptChangesPreview;
  /** Why Auto mode left this card. */
  autoCause?: AutoCardCause;
}

export type ToolGateDecision = { block: true; reason: string; terminate?: boolean } | undefined;

/** A script call's gate: a block also names its cause, so the script gets an error kind. */
export type ScriptCallGateDecision = { block: true; reason: string; terminate?: boolean; cause: BlockCause } | undefined;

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
