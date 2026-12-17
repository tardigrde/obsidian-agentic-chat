import { mcpToolPrefix } from "../mcp/tool-names";

/** Per-tool gate: run freely, ask the user, or refuse outright. */
export type ApprovalPolicy = "allow" | "ask" | "deny";

/**
 * The approval rows: one policy per tool name (built-in or MCP). A tool
 * without a row follows the mode (ADR 0017); there is no global policy.
 */
export interface ApprovalSettings {
  perTool: Record<string, ApprovalPolicy>;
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
  return removed;
}

/** deny > ask > allow: the one order the approval ladder uses. */
export function rank(policy: ApprovalPolicy): number {
  return policy === "deny" ? 2 : policy === "ask" ? 1 : 0;
}
