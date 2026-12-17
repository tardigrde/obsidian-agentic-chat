import { mcpToolPrefix } from "../mcp/tool-names";

/** Per-tool gate: run freely, ask the user, or refuse outright. */
export type ApprovalPolicy = "allow" | "ask" | "deny";

/**
 * The approval rows: one policy per tool name (built-in or MCP). A tool
 * without a row follows the mode (ADR 0017); there is no global policy.
 */
export interface ApprovalSettings {
  perTool: Record<string, ApprovalPolicy>;
  /**
   * MCP approvals by server id and the server's own (remote) tool name, so a
   * row follows the tool when the server reorders its list (#A11-M5). Absent
   * in older stored settings; `perTool` stays readable (no migration).
   */
  perMcpTool?: Record<string, Record<string, ApprovalPolicy>>;
}

/** Every approval policy, in the order the settings show them. */
export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ["allow", "ask", "deny"];

const VALID_POLICIES: ReadonlySet<string> = new Set(APPROVAL_POLICIES);

function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return typeof value === "string" && VALID_POLICIES.has(value);
}

function isSafeKey(key: string): boolean {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

/**
 * Single writer for the shared perTool map — S1.
 * All vault + MCP renderers go through here so the map
 * cannot diverge (two renderers writing the same key).
 */
export function setPerToolApproval(
  settings: ApprovalSettings,
  toolName: string,
  policy: ApprovalPolicy | "default" | null | undefined,
): void {
  if (!isSafeKey(toolName)) return;
  if (policy == null || policy === "default") {
    delete settings.perTool[toolName];
    return;
  }
  if (!isApprovalPolicy(policy)) return;
  settings.perTool[toolName] = policy;
}

export function clearPerToolApproval(settings: ApprovalSettings, toolName: string): void {
  if (!isSafeKey(toolName)) return;
  delete settings.perTool[toolName];
}

export function getPerToolApproval(settings: ApprovalSettings, toolName: string): ApprovalPolicy | undefined {
  if (!isSafeKey(toolName)) return undefined;
  const value = settings.perTool[toolName];
  return isApprovalPolicy(value) ? value : undefined;
}

export function healPerToolMap(raw: unknown): Record<string, ApprovalPolicy> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, ApprovalPolicy> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeKey(key)) continue;
    if (isApprovalPolicy(value)) out[key] = value;
  }
  return out;
}

/** Heal the server -> remote tool -> policy map; unknown ids and names stay, junk goes. */
export function healPerMcpToolMap(raw: unknown): Record<string, Record<string, ApprovalPolicy>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, ApprovalPolicy>> = {};
  for (const [serverId, rows] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeKey(serverId)) continue;
    const healed = healPerToolMap(rows);
    if (Object.keys(healed).length > 0) out[serverId] = healed;
  }
  return out;
}

/** One MCP tool's row in the server + remote name map. */
export function setMcpPerToolApproval(
  approval: ApprovalSettings,
  serverId: string,
  remoteToolName: string,
  policy: ApprovalPolicy | "default" | null | undefined,
  legacyLocalName?: string,
): void {
  if (!isSafeKey(serverId) || !isSafeKey(remoteToolName)) return;
  const rows = approval.perMcpTool?.[serverId];
  if (policy == null || policy === "default") {
    if (rows) {
      delete rows[remoteToolName];
      if (Object.keys(rows).length === 0) delete approval.perMcpTool![serverId];
    }
    if (legacyLocalName) clearPerToolApproval(approval, legacyLocalName);
    return;
  }
  if (!isApprovalPolicy(policy)) return;
  approval.perMcpTool ??= {};
  approval.perMcpTool[serverId] ??= {};
  approval.perMcpTool[serverId][remoteToolName] = policy;
}

export function getMcpPerToolApproval(
  approval: ApprovalSettings,
  serverId: string,
  remoteToolName: string,
): ApprovalPolicy | undefined {
  if (!isSafeKey(serverId) || !isSafeKey(remoteToolName)) return undefined;
  const value = approval.perMcpTool?.[serverId]?.[remoteToolName];
  return isApprovalPolicy(value) ? value : undefined;
}

export function clearMcpPerToolApprovals(
  approval: ApprovalSettings,
  serverId: string,
  options: { keepAtLeast?: ApprovalPolicy } = {},
): Record<string, ApprovalPolicy> {
  const prefix = mcpToolPrefix(serverId);
  const removed: Record<string, ApprovalPolicy> = {};
  for (const key of Object.keys(approval.perTool)) {
    if (!key.startsWith(prefix)) continue;
    const value = getPerToolApproval(approval, key);
    // A moved server loses its Allows, but a row can only be kept when it is at
    // least as strict as what the new server's own policy already enforces.
    if (value && options.keepAtLeast && rank(value) >= rank(options.keepAtLeast)) continue;
    if (value) removed[key] = value;
    clearPerToolApproval(approval, key);
  }
  if (approval.perMcpTool) {
    if (!options.keepAtLeast) delete approval.perMcpTool[serverId];
    else {
      const rows = approval.perMcpTool[serverId];
      if (rows) {
        for (const [name, value] of Object.entries(rows)) {
          if (isApprovalPolicy(value) && rank(value) >= rank(options.keepAtLeast)) continue;
          delete rows[name];
        }
        if (Object.keys(rows).length === 0) delete approval.perMcpTool[serverId];
      }
    }
  }
  return removed;
}

/** Move one server's new-map rows to its renamed id; an orphan target row is discarded. */
export function moveMcpPerToolApprovals(approval: ApprovalSettings, fromServerId: string, toServerId: string): void {
  if (fromServerId === toServerId || !isSafeKey(fromServerId) || !isSafeKey(toServerId)) return;
  if (!approval.perMcpTool) return;
  // The target id has no live server, so any rows already under it are orphans.
  delete approval.perMcpTool[toServerId];
  const rows = approval.perMcpTool[fromServerId];
  if (!rows) return;
  if (Object.keys(rows).length > 0) approval.perMcpTool[toServerId] = rows;
  delete approval.perMcpTool[fromServerId];
}

/** deny > ask > allow: the order APPROVAL_POLICIES declares. */
export function rank(policy: ApprovalPolicy): number {
  return APPROVAL_POLICIES.indexOf(policy);
}
