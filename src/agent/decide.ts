import { STOPPED_APPROVAL_REASON } from "./approval-outcomes";
import { DECLINED_MCP_REASON, DECLINED_REASON } from "./denied-results";
import { chatGrantCovers, resolveNamedToolPolicy, SUBAGENT_DENIED_REASON, type PolicySettings, type ToolCallFacts } from "./approval-policy";
import type { AgentMode } from "./modes";
import { isMcpToolName } from "../mcp/tools";
import { SUBAGENT_TOOL_NAME } from "../tools/subagent-tool";
import { RUN_SCRIPT_TOOL_NAME } from "../codemode/scriptable-tools";

/**
 * The one decision for a tool call. Pure: the controller looks up the facts
 * first (path checks, refusals, the tool's precheck), calls `decide`, and then
 * does the effects (audit, card, undo capture, stop latch). The checks run in
 * the order of the list in `decide`; the first match wins.
 */

export interface CallFacts {
  toolCallId: string;
  toolName: string;
  args: unknown;
  /** Why a path argument is not a vault path (`..`, absolute, empty), or null. */
  badPath: string | null;
  /** The block reason for a private path the call names, or null. */
  privatePath: string | null;
  /** Why the tool would refuse the change (plugins folder, protected content), or null. */
  refused: string | null;
  /** Why the tool's own precheck says the call cannot work, or null. */
  impossible: string | null;
  /** What the live tool list knows about an MCP tool (remote name, name collisions). */
  policyFacts?: Omit<ToolCallFacts, "args">;
}

export interface DecisionState {
  mode: AgentMode;
  settings: PolicySettings;
  chatGrants: ReadonlySet<string>;
  /** A Stop on a card latched for this turn: every later call ends the turn. */
  stopLatched: boolean;
  /** Set for a call that a script run makes. */
  runGrant?: RunGrant;
}

/** What the user approved for one script run. It lives in memory for that run only. */
export interface RunGrant {
  declared: ReadonlySet<string>;
  /** The declared tools the user approved: on the script card, or with a chat grant before the run. */
  approved: ReadonlySet<string>;
}

export type BlockCause = "stopped" | "bad-path" | "private-path" | "refused" | "impossible" | "policy" | "cannot-ask";

/** Blocks found before the ladder: the call never reaches the gate, so it has no precheck to discard and no undo to capture. */
export const PRE_GATE_CAUSES: ReadonlySet<BlockCause> = new Set(["stopped", "bad-path", "private-path", "refused", "impossible"]);

/**
 * `labeled`: the audit record names the tool's label. `audit: "none"` writes
 * no record: the call is the model's mistake (a bad path, an impossible call)
 * or it starts nothing (subagent status and stop). `auto`: in Auto mode, a
 * check may let the call run without the card (ADR 0020).
 */
export type Decision =
  | { kind: "allow"; audit: "auto-approved" | "none"; reason?: string; labeled: boolean }
  | { kind: "ask"; declined: string; auto?: true }
  | { kind: "block"; reason: string; audit: "denied" | "none"; labeled: boolean; terminate?: true; cause: BlockCause };

export const CHAT_GRANT_REASON = "Allowed in this chat.";
export const SCRIPT_CARD_REASON = "Approved on the script card.";

/** A child agent cannot reach the user, so an `ask` becomes a denial. */
function subagentApprovalDeniedReason(toolName: string): string {
  return `The "${toolName}" tool call was denied because a subagent cannot ask you for approval.`;
}

export const SUBAGENT_SCRIPT_DENIED_REASON =
  "A subagent cannot ask the user to approve a script. Do the task without the tools that ask, or report that approval is needed.";

/** A script shows its only card before the run, so an `ask` during the run becomes a denial. */
export function scriptApprovalDeniedReason(toolName: string): string {
  return `The "${toolName}" tool call was denied because a script cannot ask you for approval.`;
}

/** The denial for a call from a caller that cannot show a card, or null. */
function cannotAskReason(toolCallId: string, toolName: string): string | null {
  if (toolCallId.startsWith("subagent:")) return subagentApprovalDeniedReason(toolName);
  if (toolCallId.startsWith(`${RUN_SCRIPT_TOOL_NAME}:`)) return scriptApprovalDeniedReason(toolName);
  return null;
}

function disabledReason(toolName: string): string {
  return `The "${toolName}" tool is disabled by your approval settings.`;
}

/**
 * True when the tool's Deny answers the call whatever the vault holds, so the
 * refusal and precheck lookups are skipped (#577 G3). MCP has no precheck;
 * subagent status and stop start nothing, so a Deny must never block them.
 */
export function policyDeniesCall(toolName: string, args: unknown, mode: AgentMode, settings: PolicySettings): boolean {
  const action = toolName === SUBAGENT_TOOL_NAME ? (args as { action?: unknown } | null)?.action : undefined;
  if (isMcpToolName(toolName) || action === "status" || action === "stop") return false;
  return resolveNamedToolPolicy(toolName, mode, settings, { args }).policy === "deny";
}

/**
 * 1. A Stop latched in this turn: block and end the turn.
 * 2. A bad path, then a private path: block before any card.
 * 3. Unless the tool is set to Deny: a refused change, then an impossible call.
 * 4. The ladder (ADR 0017); an Ask is covered by a chat grant or a script's
 *    run grant, or blocked for a caller that cannot ask, or shown on a card.
 */
export function decide(call: CallFacts, state: DecisionState): Decision {
  if (state.stopLatched) return block(STOPPED_APPROVAL_REASON, "stopped", "none", { terminate: true });
  if (call.badPath) return block(`This path is not allowed. ${call.badPath}`, "bad-path", "none");
  if (call.privatePath) return block(call.privatePath, "private-path", "denied");
  if (!policyDeniesCall(call.toolName, call.args, state.mode, state.settings)) {
    if (call.refused) return block(call.refused, "refused", "denied");
    if (call.impossible) return block(call.impossible, "impossible", "none");
  }
  if (call.toolName === SUBAGENT_TOOL_NAME) return decideDispatch(call, state);
  if (call.toolName === RUN_SCRIPT_TOOL_NAME) return decideScriptRun(state);
  return decideToolCall(call, state);
}

/**
 * The script itself starts only the calls it declares. An Ask on its row
 * shows the script card after the pre-run checks, not a card for the raw call.
 */
function decideScriptRun(state: DecisionState): Decision {
  const decision = resolveNamedToolPolicy(RUN_SCRIPT_TOOL_NAME, state.mode, state.settings);
  if (decision.policy === "deny") return block(disabledReason(RUN_SCRIPT_TOOL_NAME), "policy", "denied", { labeled: true });
  if (decision.policy === "allow") return { kind: "allow", audit: "auto-approved", labeled: true };
  if (chatGrantCovers(state.chatGrants, RUN_SCRIPT_TOOL_NAME, undefined)) return { kind: "allow", audit: "auto-approved", reason: CHAT_GRANT_REASON, labeled: true };
  return { kind: "allow", audit: "none", labeled: true };
}

/**
 * A dispatch is only delegation: the child's own calls pass this gate where
 * they run. Only the user's `subagent` row can deny it or make it ask (#426).
 */
function decideDispatch(call: CallFacts, state: DecisionState): Decision {
  const action = (call.args as { action?: unknown } | null | undefined)?.action;
  if (action === "status" || action === "stop") return { kind: "allow", audit: "none", labeled: false };
  const decision = resolveNamedToolPolicy(SUBAGENT_TOOL_NAME, state.mode, state.settings, { args: call.args });
  if (decision.policy === "deny") return block(decision.reason ?? SUBAGENT_DENIED_REASON, "policy", "denied");
  if (decision.policy === "ask") {
    if (chatGrantCovers(state.chatGrants, SUBAGENT_TOOL_NAME, call.args)) {
      return { kind: "allow", audit: "auto-approved", reason: CHAT_GRANT_REASON, labeled: true };
    }
    return { kind: "ask", declined: DECLINED_REASON };
  }
  return { kind: "allow", audit: "auto-approved", labeled: false };
}

/** Vault and MCP tools: one ladder, the same one the tool list filters by. */
function decideToolCall(call: CallFacts, state: DecisionState): Decision {
  const decision = resolveNamedToolPolicy(call.toolName, state.mode, state.settings, { args: call.args, ...call.policyFacts });
  if (decision.policy === "allow") return { kind: "allow", audit: "auto-approved", labeled: true };
  if (decision.policy === "deny") {
    // An MCP deny always carries its reason from the policy; a vault tool's has none.
    return block(decision.reason ?? disabledReason(call.toolName), "policy", "denied", { labeled: true });
  }
  if (chatGrantCovers(state.chatGrants, call.toolName, call.args)) {
    return { kind: "allow", audit: "auto-approved", reason: CHAT_GRANT_REASON, labeled: true };
  }
  if (state.runGrant?.approved.has(call.toolName)) {
    return { kind: "allow", audit: "auto-approved", reason: SCRIPT_CARD_REASON, labeled: true };
  }
  const cannotAsk = cannotAskReason(call.toolCallId, call.toolName);
  if (cannotAsk) return block(cannotAsk, "cannot-ask", "denied", { labeled: true });
  const declined = isMcpToolName(call.toolName) ? DECLINED_MCP_REASON : DECLINED_REASON;
  return autoMayCheck(call, state) ? { kind: "ask", declined, auto: true } : { kind: "ask", declined };
}

/** Auto checks a call only when Safe asks and YOLO allows: a tool set to Ask and a recursive delete keep their card. */
function autoMayCheck(call: CallFacts, state: DecisionState): boolean {
  return state.mode === "auto" && resolveNamedToolPolicy(call.toolName, "yolo", state.settings, { args: call.args, ...call.policyFacts }).policy === "allow";
}

export type DeclaredToolDecision = { kind: "allow"; by: "settings" | "chat" } | { kind: "ask" } | { kind: "deny"; reason: string };

/** The ladder for a tool a script declares: before the run, so without call arguments. */
export function decideDeclaredTool(
  toolName: string,
  policyFacts: CallFacts["policyFacts"],
  state: Pick<DecisionState, "mode" | "settings" | "chatGrants">,
): DeclaredToolDecision {
  const decision = resolveNamedToolPolicy(toolName, state.mode, state.settings, { ...policyFacts });
  if (decision.policy === "deny") return { kind: "deny", reason: decision.reason ?? disabledReason(toolName) };
  if (decision.policy === "allow") return { kind: "allow", by: "settings" };
  if (chatGrantCovers(state.chatGrants, toolName, undefined)) return { kind: "allow", by: "chat" };
  return { kind: "ask" };
}

function block(
  reason: string,
  cause: BlockCause,
  audit: "denied" | "none",
  options: { terminate?: true; labeled?: boolean } = {},
): Decision {
  return {
    kind: "block",
    reason,
    audit,
    labeled: options.labeled === true,
    cause,
    ...(options.terminate ? { terminate: true as const } : {}),
  };
}
