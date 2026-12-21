import { hasMcpOAuthAccess, hasRefreshableMcpOAuthToken } from "./mcp/oauth";
import {
  mcpServerAuthProblem,
  mcpServerEndpointProblem,
  type McpAuthType,
  type McpKnownToolSettings,
  type McpServerSettings,
} from "./mcp/settings";
import { mcpKnownToolFacts, visibleMcpKnownTools } from "./mcp/known-tool-facts";
import { localMcpToolName } from "./mcp/tools";
import { getMcpLegacyApproval, getMcpPerToolApproval, getPerToolApproval, type ApprovalPolicy, type ApprovalSettings } from "./agent/approval";

export interface McpTestButtonState {
  label: string;
  busyLabel: string;
  problem: string;
  needsOAuthSignIn: boolean;
}

/** The loaded-package facts the Remove decision needs. */
export interface McpPackageFacts {
  mcpServers: readonly unknown[];
  skills: readonly unknown[];
  skillReports: readonly unknown[];
  reports: readonly unknown[];
  manifestProblem: string | null;
  mcpValidation: { servers: readonly unknown[] } | null;
}

/**
 * True when removing the package removes only this one server: one valid server,
 * no valid skill, and nothing skipped (a skill that failed to parse or an
 * unsupported server entry is still the user's file). Folder removal is permanent.
 */
export function isSoleServerPackage(plugin: McpPackageFacts | undefined): boolean {
  if (!plugin) return false;
  return (
    plugin.mcpServers.length === 1 &&
    (plugin.mcpValidation?.servers.length ?? 0) === 1 &&
    plugin.skills.length === 0 &&
    plugin.skillReports.length === 0 &&
    plugin.reports.length === 0 &&
    !plugin.manifestProblem
  );
}

export function formatMcpToolApprovalDescription(localName: string, tool: McpKnownToolSettings): string {
  return `${localName}${tool.readOnlyHint ? " · read-only hint" : ""}`;
}

export function formatMcpServerSummary(server: McpServerSettings, endpointProblem: string): string {
  const status = server.enabled ? "enabled" : "disabled";
  const auth = formatMcpAuthType(server);
  const toolLabel = server.knownTools.length === 1 ? "tool" : "tools";
  const tools =
    server.knownTools.length > 0
      ? `${server.knownTools.length} discovered ${toolLabel}`
      : "no tools discovered yet";
  const endpoint = endpointProblem || server.url || "No endpoint configured";
  return `${endpoint} · ${status} · ${auth} · ${tools}`;
}

export function formatMcpAuthType(server: McpServerSettings): string {
  if (server.authType === "none") return "no auth";
  if (server.authType === "bearer") return server.authHeaderValue ? "bearer token set" : "bearer token missing";
  if (server.authType === "header") {
    return server.authHeaderName && server.authHeaderValue ? `header ${server.authHeaderName}` : "static header incomplete";
  }
  if (hasMcpOAuthAccess(server)) return "OAuth authenticated";
  return hasRefreshableMcpOAuthToken(server) ? "OAuth token expired, will refresh" : "OAuth not authenticated";
}

export function mcpEndpointProblem(url: string): string {
  return mcpServerEndpointProblem(url);
}

/** Change the auth type and drop an OAuth challenge from the old setting (OWN-7). */
export function applyMcpAuthType(server: McpServerSettings, authType: McpAuthType): void {
  server.authType = authType;
  if (authType === "bearer") server.authHeaderName = "";
  server.pendingOAuthChallenge = undefined;
  server.pendingOAuthResourceUrl = undefined;
}

export function mcpAuthProblem(server: McpServerSettings): string {
  return mcpServerAuthProblem(server);
}

/** Forget token stays available while any token is stored, also a refresh token that cannot refresh. */
export function hasStoredMcpOAuthToken(server: McpServerSettings): boolean {
  return Boolean(server.oauth.accessToken || server.oauth.refreshToken);
}

export function mcpTestButtonState(server: McpServerSettings): McpTestButtonState {
  const hasPendingOAuth = Boolean(server.pendingOAuthChallenge && server.pendingOAuthResourceUrl);
  const canRefresh = hasRefreshableMcpOAuthToken(server);
  const needsOAuthSignIn =
    (server.authType === "oauth" && !hasMcpOAuthAccess(server) && !canRefresh) ||
    (server.authType === "none" && hasPendingOAuth);
  const problem = mcpEndpointProblem(server.url) || (needsOAuthSignIn ? "" : mcpAuthProblem(server));
  return {
    label: needsOAuthSignIn ? "Authenticate & test" : "Test connection",
    busyLabel: needsOAuthSignIn ? "Authenticating..." : "Testing...",
    problem,
    needsOAuthSignIn,
  };
}

export function formatMcpToolSample(toolNames: string[]): string {
  const sample = toolNames.slice(0, 5).join(", ");
  return sample ? ` (${sample})` : "";
}

export function mcpSecretIds(server: McpServerSettings): string[] {
  return [
    server.authHeaderValueSecretId,
    server.oauth.clientSecretSecretId,
    server.oauth.accessTokenSecretId,
    server.oauth.refreshTokenSecretId,
  ].filter(Boolean);
}

function visibleKnownTools(server: McpServerSettings): McpKnownToolSettings[] {
  return visibleMcpKnownTools(server.knownTools, server.enabledTools, server.disabledTools);
}

/** Tools the current server filters expose: the rows per-tool approvals can control. */
export function mcpToolApprovalTools(server: McpServerSettings): McpKnownToolSettings[] {
  return visibleKnownTools(server);
}

function visibleKnownToolFacts(
  server: McpServerSettings,
  visible: readonly McpKnownToolSettings[],
  index: number,
): ReturnType<typeof mcpKnownToolFacts> {
  return mcpKnownToolFacts(server.id, visible.map(({ name }) => ({ name })), index);
}

export function mcpKnownToolLocalName(server: McpServerSettings, tool: McpKnownToolSettings): string {
  const visible = visibleKnownTools(server);
  const index = visible.indexOf(tool);
  if (index >= 0) return visibleKnownToolFacts(server, visible, index).localName;
  return tool.localName || localMcpToolName(server.id, tool.name);
}

function mcpLegacyFactsForTool(server: McpServerSettings, tool: McpKnownToolSettings) {
  const visible = visibleKnownTools(server);
  const index = visible.indexOf(tool);
  if (index >= 0) return visibleKnownToolFacts(server, visible, index);
  const localName = mcpKnownToolLocalName(server, tool);
  return { localName, collides: false, legacyLocalNames: [localName] };
}

/** The effective legacy row the gate applies to one saved tool, for the settings display. */
export function mcpLegacyApprovalForTool(
  approval: ApprovalSettings,
  server: McpServerSettings,
  tool: McpKnownToolSettings,
): ApprovalPolicy | undefined {
  const facts = mcpLegacyFactsForTool(server, tool);
  const legacyLocalNames = facts.legacyLocalNames.length > 0 ? facts.legacyLocalNames : [facts.localName];
  return getMcpLegacyApproval(approval, facts.localName, legacyLocalNames, facts.collides);
}

/** The local name whose legacy row supplies the family policy the gate applies to this tool. */
export function mcpLegacyApprovalOwnerForTool(
  approval: ApprovalSettings,
  server: McpServerSettings,
  tool: McpKnownToolSettings,
): string | undefined {
  const facts = mcpLegacyFactsForTool(server, tool);
  const policy = mcpLegacyApprovalForTool(approval, server, tool);
  if (!policy) return undefined;
  const names = [facts.localName, ...facts.legacyLocalNames.filter((name) => name !== facts.localName)];
  return names.find((name) => getPerToolApproval(approval, name) === policy);
}

/** Row description: exact local name, read-only hint, and any sibling legacy row that applies. */
export function mcpToolApprovalDescription(
  approval: ApprovalSettings,
  server: McpServerSettings,
  tool: McpKnownToolSettings,
): string {
  const localName = mcpKnownToolLocalName(server, tool);
  const base = formatMcpToolApprovalDescription(localName, tool);
  if (getMcpPerToolApproval(approval, server.id, tool.name)) return base;
  const effective = mcpLegacyApprovalForTool(approval, server, tool);
  if (!effective) return base;
  const owner = mcpLegacyApprovalOwnerForTool(approval, server, tool);
  return owner && owner !== localName ? `${base} · legacy ${effective} from ${owner} applies to this family` : base;
}

/** The empty MCP list text: name the disabled packages that hold servers, not "No MCP servers" (A12-M28). */
export function noMcpServersText(plugins: readonly { name: string; enabled: boolean; mcpServers: readonly unknown[] }[]): string {
  const disabled = plugins.filter((plugin) => !plugin.enabled && plugin.mcpServers.length > 0);
  if (disabled.length === 0) {
    return "No MCP servers. Generate a plugin package above, or add a plugin folder with an mcp.json inside the plugin folder.";
  }
  const count = disabled.reduce((total, plugin) => total + plugin.mcpServers.length, 0);
  const names = disabled.map((plugin) => `"${plugin.name}"`).join(", ");
  const one = disabled.length === 1;
  return (
    `MCP server${count === 1 ? "" : "s"} in disabled plugin package${one ? "" : "s"} ${names}. ` +
    `Enable ${one ? "it" : "them"} in Advanced > Agent plugins to use ${count === 1 ? "it" : "them"} here.`
  );
}
