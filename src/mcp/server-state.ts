import { clearMcpPerToolApprovals, type ApprovalPolicy, type ApprovalSettings } from "../agent/approval";
import { mcpCredentialResourceChanged } from "./url";
import { mcpServerStateFromServer, type McpServerSettings, type McpServerState } from "./settings";

/** Client-owned MCP state must not survive a server move: tokens, credentials, tools, OAuth. */
export interface McpAuthClearable {
  approval?: ApprovalPolicy;
  authHeaderValue: string;
  oauth: { accessToken: string; refreshToken: string; expiresAt: number };
  knownTools: unknown[];
  pendingOAuthChallenge?: string;
  pendingOAuthResourceUrl?: string;
}

/**
 * Mutate `state` in place: drop everything bound to the previous endpoint,
 * including a standing "allow": the user allowed the old server, not this one.
 */
export function clearAuthForUrlChange<T extends McpAuthClearable>(state: T): T {
  if (state.approval === "allow") state.approval = "ask";
  state.authHeaderValue = "";
  state.oauth = { ...state.oauth, accessToken: "", refreshToken: "", expiresAt: 0 };
  state.knownTools = [];
  state.pendingOAuthChallenge = undefined;
  state.pendingOAuthResourceUrl = undefined;
  return state;
}

/**
 * Persist what a moved endpoint loses: auth, tools, and every standing allow,
 * per server and per tool. Returns true when it changed settings.
 */
export function reconcileMovedMcpServers(
  target: McpStatePruneTarget,
  servers: ReadonlyArray<{ id: string; url: string }>,
): boolean {
  let mutated = false;
  for (const server of servers) {
    const state = target.plugins.mcpState[server.id];
    if (!state) continue;
    // One rule for "the same server": the normalized resource, as the settings edit uses.
    // A formatting-only URL change is not a move, so it keeps auth, tools and approvals.
    if (state.lastUrl && mcpCredentialResourceChanged(state.lastUrl, server.url, { placeholderIsChange: true })) {
      clearAuthForUrlChange(state);
      // A move drops a per-tool row that is weaker than what the new server's own
      // policy enforces (an Allow under Ask, an Ask under Deny); a row at least as
      // strict stays, because a per-tool row wins over the server row.
      clearMcpPerToolApprovals(target.approval, server.id, { keepAtLeast: state.approval });
    }
    if (state.lastUrl !== server.url) {
      state.lastUrl = server.url;
      mutated = true;
    }
  }
  return mutated;
}

/** Copy the server's client-owned fields onto its persisted state record. */
export function syncMcpServerState(state: McpServerState, server: McpServerSettings): void {
  const next = mcpServerStateFromServer(server);
  Object.assign(state, next);
  if (next.lastUrl) state.lastUrl = next.lastUrl;
  else delete state.lastUrl;
}

/** Settings slice needed to prune MCP state: the state map and its approvals. */
export interface McpStatePruneTarget {
  plugins: { mcpState: Record<string, McpServerState> };
  approval: ApprovalSettings;
}

/**
 * The one prune rule: drop state (and its per-tool approvals) for ids no live
 * server owns. `keep` protects ids that another owner still uses, such as a
 * retained import backup or a legacy user server. Returns true when it changed
 * settings, so the caller saves only on a real mutation.
 */
export function pruneMcpState(
  target: McpStatePruneTarget,
  aliveIds: ReadonlySet<string> | readonly string[],
  keep: (id: string) => boolean = () => false,
): boolean {
  const alive = aliveIds instanceof Set ? aliveIds : new Set(aliveIds);
  let mutated = false;
  for (const id of Object.keys(target.plugins.mcpState)) {
    if (alive.has(id) || keep(id)) continue;
    delete target.plugins.mcpState[id];
    clearMcpPerToolApprovals(target.approval, id);
    mutated = true;
  }
  return mutated;
}
