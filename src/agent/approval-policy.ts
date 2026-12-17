import type { AgenticChatSettings } from "../settings-schema";
import { isMcpToolName, localMcpToolName, localMcpToolNames, mcpServerIdFromToolName } from "../mcp/tools";
import { SUBAGENT_TOOL_NAME } from "../tools/subagent-tool";
import { MUTATING_TOOLS } from "../tools/tool-contracts";
import { getMcpPerToolApproval, getPerToolApproval, rank, type ApprovalPolicy, type ApprovalSettings } from "./approval";
import type { AgentMode } from "./modes";

/**
 * The one ladder for every tool family (ADR 0017): the tool's own row, then
 * the MCP server row, then the mode (Safe asks, YOLO allows). Pure: every
 * input arrives explicitly.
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
  /** The MCP server that owns the tool, when known. */
  serverId?: string;
  /** The server's own name for the tool, when the tool list knows it. */
  remoteToolName?: string;
  /** True when another tool of the server can get the same local name family. */
  localNameCollides?: boolean;
  /** Local names of tools in this tool's collision group (just the name when none). */
  legacyLocalNames?: readonly string[];
  /** Approval configured on the MCP server, if any. */
  serverApproval?: ApprovalPolicy;
}

export interface SubagentPolicyQuery extends BasePolicyQuery {
  family: "subagent";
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

/** What only a call knows: its arguments, and for an MCP tool the live discovery facts. */
export interface ToolCallFacts {
  args?: unknown;
  remoteToolName?: string;
  localNameCollides?: boolean;
  legacyLocalNames?: readonly string[];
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
    return resolveToolPolicy({ ...base, family: "subagent" });
  }
  if (isMcpToolName(toolName)) {
    const serverId = mcpServerIdFromToolName(toolName);
    const server = serverId ? settings.plugins.mcpState[serverId] : undefined;
    const known = serverId ? knownMcpToolFacts(serverId, toolName, server?.knownTools ?? []) : undefined;
    return resolveToolPolicy({
      ...base,
      family: "mcp",
      toolName,
      serverId,
      // The live tool list wins over the saved knownTools (which can be stale after a reorder).
      remoteToolName: call.remoteToolName ?? known?.remoteToolName,
      localNameCollides: call.localNameCollides ?? known?.collides ?? false,
      legacyLocalNames: call.legacyLocalNames ?? known?.legacyLocalNames ?? [toolName],
      serverApproval: server?.approval,
    });
  }
  return resolveToolPolicy({ ...base, family: "vault", toolName, args: call.args });
}

/** What the last saved tool list says about a local name; only a fallback when no live tool was passed. */
function knownMcpToolFacts(
  serverId: string,
  localName: string,
  knownTools: ReadonlyArray<{ name: string; localName?: string }>,
): { remoteToolName?: string; collides: boolean; legacyLocalNames: string[] } {
  const computed = localMcpToolNames(serverId, knownTools.map((tool) => tool.name));
  const bases = knownTools.map((tool) => localMcpToolName(serverId, tool.name));
  const names = knownTools.map((tool, index) => tool.localName ?? computed[index] ?? localMcpToolName(serverId, tool.name));
  const ownIndex = names.indexOf(localName);
  if (ownIndex < 0) return { collides: false, legacyLocalNames: [localName] };
  const base = bases[ownIndex];
  const legacyLocalNames = names.filter((_, index) => bases[index] === base);
  return { remoteToolName: knownTools[ownIndex]?.name, collides: legacyLocalNames.length > 1, legacyLocalNames };
}

/**
 * True when every call of the tool is denied, whatever its arguments. A denied
 * tool is not sent to the model (#541); the gate stays as the backstop.
 */
export function isToolDenied(toolName: string, mode: AgentMode, settings: PolicySettings, call: ToolCallFacts = {}): boolean {
  return resolveNamedToolPolicy(toolName, mode, settings, call).policy === "deny";
}

/** The mode's answer to an `ask` that no row set: YOLO allows it. */
function lift(policy: ApprovalPolicy, mode: AgentMode): ApprovalPolicy {
  return mode === "yolo" && policy === "ask" ? "allow" : policy;
}

function resolveVaultPolicy(query: VaultPolicyQuery): ApprovalPolicyDecision {
  const perTool = getPerToolApproval(query.approval, query.toolName);
  const policy = perTool ?? (MUTATING_TOOLS.has(query.toolName) ? lift("ask", query.mode) : "allow");
  // Recursive delete always asks unless that tool has an explicit per-tool allow.
  if (isRecursiveDeleteArgs(query.args) && policy === "allow" && perTool !== "allow") return { policy: "ask" };
  return { policy };
}

function resolveMcpPolicy(query: McpPolicyQuery): ApprovalPolicyDecision {
  const perMcp =
    query.serverId && query.remoteToolName
      ? getMcpPerToolApproval(query.approval, query.serverId, query.remoteToolName)
      : undefined;
  // The new row (server + remote name) wins; the old local-name row is only a fallback.
  const policy =
    perMcp ??
    legacyMcpRow(query.approval, query.toolName, query.legacyLocalNames ?? [query.toolName], query.localNameCollides === true) ??
    lift(query.serverApproval ?? "ask", query.mode);
  return { policy, reason: policy === "deny" ? MCP_DENIED_REASON(query.toolName) : undefined };
}

/**
 * The old local-name row, read so that it can only be stricter than before:
 * an Allow applies to its exact name only when no collision is known, while a
 * Deny or Ask at any name of one collision group applies to every tool that
 * can get one of those names.
 */
function legacyMcpRow(
  approval: ApprovalSettings,
  toolName: string,
  legacyLocalNames: readonly string[],
  collides: boolean,
): ApprovalPolicy | undefined {
  const names = new Set([toolName, ...legacyLocalNames]);
  if (names.size === 1 && !collides) return getPerToolApproval(approval, toolName);
  // A collision family can only be as strict as its strictest Deny/Ask; an
  // old Allow never applies across a collision or hides a family Deny.
  let strictest: ApprovalPolicy | undefined;
  for (const name of names) {
    const value = getPerToolApproval(approval, name);
    if (value === "deny") return "deny";
    if (value && value !== "allow" && (!strictest || rank(value) > rank(strictest))) strictest = value;
  }
  return strictest;
}

function resolveSubagentPolicy(query: SubagentPolicyQuery): ApprovalPolicyDecision {
  // Dispatch itself is delegation; the child's tool calls are gated where they
  // run. The exceptions are the user's own per-tool choice for `subagent`: deny
  // refuses, and ask prompts before the agent starts (#426 item 1).
  const perTool = getPerToolApproval(query.approval, "subagent");
  if (perTool === "deny") return { policy: "deny", reason: SUBAGENT_DENIED_REASON };
  if (perTool === "ask") return { policy: "ask" };
  return { policy: "allow" };
}

/**
 * True when an "Allow in this chat" grant covers the call. A grant never covers
 * a recursive delete: bulk destruction always asks, as it does for a setting.
 */
export function chatGrantCovers(grants: ReadonlySet<string>, toolName: string, args: unknown): boolean {
  return !isRecursiveDeleteArgs(args) && grants.has(toolName);
}

/** True when the args request a recursive folder delete (bulk destruction). */
function isRecursiveDeleteArgs(args: unknown): boolean {
  return (
    typeof args === "object" &&
    args !== null &&
    (args as { recursive?: unknown }).recursive === true
  );
}
