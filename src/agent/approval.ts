import { mcpToolPrefix } from "../mcp/tool-names";
import { defineOwnValue } from "../utils/records";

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
  /**
   * Ask before switching the chat to YOLO. Absent in older stored settings
   * and read as true; the dialog's "Don't ask again" stores false.
   */
  confirmYolo?: boolean;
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

/** Read only own keys, so server ids and remote names like constructor are rows, not prototype members. */
function ownRecordValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  return record[key];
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

/** Heal the server -> remote tool -> policy map; all ids and names stay, junk goes. */
export function healPerMcpToolMap(raw: unknown): Record<string, Record<string, ApprovalPolicy>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, ApprovalPolicy>> = {};
  for (const [serverId, rows] of Object.entries(raw as Record<string, unknown>)) {
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) continue;
    const healed: Record<string, ApprovalPolicy> = {};
    for (const [toolName, value] of Object.entries(rows as Record<string, unknown>)) {
      if (isApprovalPolicy(value)) defineOwnValue(healed, toolName, value);
    }
    if (Object.keys(healed).length > 0) defineOwnValue(out, serverId, healed);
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
  const rows = ownRecordValue(approval.perMcpTool, serverId);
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
  let target = rows;
  if (!target) {
    target = {};
    defineOwnValue(approval.perMcpTool, serverId, target);
  }
  defineOwnValue(target, remoteToolName, policy);
}

export function getMcpPerToolApproval(
  approval: ApprovalSettings,
  serverId: string,
  remoteToolName: string,
): ApprovalPolicy | undefined {
  const rows = ownRecordValue(approval.perMcpTool, serverId);
  const value = ownRecordValue(rows, remoteToolName);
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
  if (fromServerId === toServerId) return;
  if (!approval.perMcpTool) return;
  const rows = ownRecordValue(approval.perMcpTool, fromServerId);
  // The target id has no live server, so any rows already under it are orphans.
  delete approval.perMcpTool[toServerId];
  if (!rows) return;
  if (Object.keys(rows).length > 0) defineOwnValue(approval.perMcpTool, toServerId, rows);
  delete approval.perMcpTool[fromServerId];
}

/**
 * The old per-tool row for an MCP tool, read so that it can only be stricter
 * than before: an Allow applies to its exact name only when no collision is
 * known, while a Deny or Ask at any name of one collision group applies to
 * every tool that can get one of those names.
 */
export function getMcpLegacyApproval(
  approval: ApprovalSettings,
  toolName: string,
  legacyLocalNames: readonly string[],
  collides: boolean,
): ApprovalPolicy | undefined {
  const names = new Set([toolName, ...legacyLocalNames]);
  if (names.size === 1 && !collides) return getPerToolApproval(approval, toolName);
  let strictest: ApprovalPolicy | undefined;
  for (const name of names) {
    const value = getPerToolApproval(approval, name);
    if (value === "deny") return "deny";
    if (value && value !== "allow" && (!strictest || rank(value) > rank(strictest))) strictest = value;
  }
  return strictest;
}

/** deny > ask > allow: the order APPROVAL_POLICIES declares. */
export function rank(policy: ApprovalPolicy): number {
  return APPROVAL_POLICIES.indexOf(policy);
}
