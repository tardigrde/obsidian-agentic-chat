import type { AgenticChatSettings } from "../settings-schema";
import { isMcpToolName, mcpServerIdFromToolName } from "../mcp/tools";
import { SUBAGENT_TOOL_NAME } from "../tools/subagent-tool";
import { getPerToolApproval, type ApprovalPolicy, type ApprovalSettings } from "./approval";
import { resolveModePolicy, type AgentMode } from "./modes";

/**
 * One resolver for every tool-family ladder: vault tools, MCP tools, and
 * subagent dispatch. Pure: every input that the ladders used to read from
 * settings arrives explicitly.
 */

interface BasePolicyQuery {
  mode: AgentMode;
  approval: ApprovalSettings;
}

export interface VaultPolicyQuery extends BasePolicyQuery {
  family: "vault";
  toolName: string;
  args: unknown;
}

export interface McpPolicyQuery extends BasePolicyQuery {
  family: "mcp";
  toolName: string;
  /** Approval configured on the MCP server, if any. */
  serverApproval?: ApprovalPolicy;
}

export interface SubagentPolicyQuery extends BasePolicyQuery {
  family: "subagent";
  /** Set when a dispatched agent name does not exist. */
  unknownAgentReason?: string;
}

export type ApprovalPolicyQuery = VaultPolicyQuery | McpPolicyQuery | SubagentPolicyQuery;

export interface ApprovalPolicyDecision {
  policy: ApprovalPolicy;
  reason?: string;
}

const MCP_DENIED_REASON = (toolName: string): string =>
  `The "${toolName}" MCP tool is disabled by your MCP approval settings.`;

const SUBAGENT_DENIED_REASON = "Subagent dispatch is denied by your per-tool approval setting.";

export function resolveToolPolicy(query: ApprovalPolicyQuery): ApprovalPolicyDecision {
  switch (query.family) {
    case "vault":
      return resolveVaultPolicy(query);
    case "mcp":
      return resolveMcpPolicy(query);
    case "subagent":
      return resolveSubagentPolicy(query);
  }
}

/** The settings a policy reads: the approval rows and the MCP server approvals. */
export type PolicySettings = Pick<AgenticChatSettings, "approval" | "plugins">;

/** What only a call knows: its arguments and, for a dispatch, an unknown agent. */
export interface ToolCallFacts {
  args?: unknown;
  unknownAgentReason?: string;
}

/**
 * The policy for a tool by name. The family and the MCP server approval come
 * from the name and settings, so the gate and the tool list ask one question.
 */
export function resolveNamedToolPolicy(
  toolName: string,
  mode: AgentMode,
  settings: PolicySettings,
  call: ToolCallFacts = {},
): ApprovalPolicyDecision {
  const base = { mode, approval: settings.approval };
  if (toolName === SUBAGENT_TOOL_NAME) {
    return resolveToolPolicy({ ...base, family: "subagent", unknownAgentReason: call.unknownAgentReason });
  }
  if (isMcpToolName(toolName)) {
    const serverId = mcpServerIdFromToolName(toolName);
    const serverApproval = serverId ? settings.plugins.mcpState[serverId]?.approval : undefined;
    return resolveToolPolicy({ ...base, family: "mcp", toolName, serverApproval });
  }
  return resolveToolPolicy({ ...base, family: "vault", toolName, args: call.args });
}

/**
 * True when every call of the tool is denied, whatever its arguments. A denied
 * tool is not sent to the model (#541); the gate stays as the backstop.
 */
export function isToolDenied(toolName: string, mode: AgentMode, settings: PolicySettings): boolean {
  return resolveNamedToolPolicy(toolName, mode, settings).policy === "deny";
}

function resolveVaultPolicy(query: VaultPolicyQuery): ApprovalPolicyDecision {
  const modeDecision = resolveModePolicy(query.mode, query.approval, query.toolName);
  if (modeDecision.policy === "deny" && modeDecision.reason) {
    return { policy: "deny", reason: modeDecision.reason };
  }
  const policy = modeDecision.policy;
  // Recursive delete always asks unless that tool has an explicit per-tool allow.
  const effectivePolicy =
    isRecursiveDeleteArgs(query.args) &&
    policy === "allow" &&
    getPerToolApproval(query.approval, query.toolName) !== "allow"
      ? "ask"
      : policy;
  return { policy: effectivePolicy, reason: modeDecision.reason };
}

function resolveMcpPolicy(query: McpPolicyQuery): ApprovalPolicyDecision {
  const perTool = getPerToolApproval(query.approval, query.toolName);
  // A global Deny (read-only mode) wins over the server row and the YOLO lift
  // for MCP tools too, before any lift. A per-tool row still wins over the
  // global policy: per-tool > global deny > server/YOLO (see modes.ts).
  // resolveModePolicy cannot report this deny for an MCP name (it is not in
  // MUTATING_TOOLS, so it reads as a read-only tool) and never sets a reason,
  // so check the global setting here.
  if (!perTool && query.approval.mutating === "deny") {
    return { policy: "deny", reason: MCP_DENIED_REASON(query.toolName) };
  }
  const serverBase = query.serverApproval ?? "ask";
  const yoloServerBase = query.mode === "yolo" && serverBase !== "deny" ? "allow" : serverBase;
  const policy = perTool ?? yoloServerBase;
  return { policy, reason: policy === "deny" ? MCP_DENIED_REASON(query.toolName) : undefined };
}

function resolveSubagentPolicy(query: SubagentPolicyQuery): ApprovalPolicyDecision {
  const modeCheck = resolveModePolicy(query.mode, query.approval, "subagent");
  if (modeCheck.policy === "deny" && modeCheck.reason) {
    return { policy: "deny", reason: modeCheck.reason };
  }
  if (query.unknownAgentReason) return { policy: "deny", reason: query.unknownAgentReason };
  // Dispatch itself is delegation; the child's tool calls are gated where they
  // run. The exceptions are the user's own per-tool choice for `subagent`: deny
  // refuses, and ask prompts before the agent starts (#426 item 1).
  const perTool = getPerToolApproval(query.approval, "subagent");
  if (perTool === "deny") return { policy: "deny", reason: SUBAGENT_DENIED_REASON };
  if (perTool === "ask") return { policy: "ask" };
  return { policy: "allow" };
}

/** True when the args request a recursive folder delete (bulk destruction). */
function isRecursiveDeleteArgs(args: unknown): boolean {
  return (
    typeof args === "object" &&
    args !== null &&
    (args as { recursive?: unknown }).recursive === true
  );
}
