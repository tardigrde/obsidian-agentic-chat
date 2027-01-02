import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";
import type { ToolArtifactMetadata, ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import type { WebFetcher } from "../tools/web-fetch";
import { truncateToolOutput } from "../vault/truncate";
import { textContent, untrustedToolResult } from "../tools/result";
import { McpHttpClient, type McpCallToolResult, type McpToolDefinition } from "./client";
import { McpError, type McpErrorCategory } from "./errors";
import type { McpAuthType, McpKnownToolSettings, McpServerSettings, McpSettings } from "./settings";
import { filterMcpToolsByGlobs } from "./tool-filter";
import { MCP_TOOL_PREFIX, mcpToolPrefix } from "./tool-names";
import { localMcpToolName, localMcpToolNames, mcpKnownToolFacts } from "./known-tool-facts";

export { MCP_TOOL_PREFIX, mcpToolPrefix };
export { localMcpToolName, localMcpToolNames, mcpKnownToolFacts };
export { mcpKnownToolFactsForLocalName, type McpKnownToolFacts } from "./known-tool-facts";

const mcpPolicyFactsKey = Symbol("mcpPolicyFacts");
const mcpCardFactsKey = Symbol("mcpCardFacts");

/** What the approval gate needs about one live MCP tool (from the current discovery). */
export interface McpToolPolicyFacts {
  remoteToolName: string;
  localNameCollides: boolean;
  /** Local names of the tools whose base name collides (just this name when none). */
  legacyLocalNames: string[];
}

/** What a script card says about one MCP tool. The marks are the server's claims, not a check. */
export interface McpToolCardFacts {
  serverName: string;
  readOnlyHint: boolean;
  /** The server says that the tool changes something. False for a tool without any mark: many servers give none. */
  changes: boolean;
}

function marksChange(annotations: McpToolDefinition["annotations"]): boolean {
  // "Read-only" and "destructive" together contradict each other: the careful reading wins.
  if (annotations?.destructiveHint === true) return true;
  if (annotations?.readOnlyHint === true) return false;
  return annotations?.readOnlyHint === false || annotations?.destructiveHint === false;
}

const MAX_TITLE_CHARS = 120;

/** The server's name for a tool, on one line: no characters that hide text or turn it around on a card. */
function shownTitle(tool: McpToolDefinition): string {
  const title = (tool.title || tool.name).replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\u{200C}" || char === "\u{200D}" ? char : " ")).replace(/\s+/g, " ").trim();
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS)}…` : title || tool.name;
}

type McpAgentTool = AgentTool<TSchema, McpToolDetails> & { [mcpPolicyFactsKey]?: McpToolPolicyFacts; [mcpCardFactsKey]?: McpToolCardFacts };

export function mcpToolPolicyFacts(tool: AgentTool): McpToolPolicyFacts | undefined {
  return (tool as McpAgentTool)[mcpPolicyFactsKey];
}

export function mcpToolCardFacts(tool: AgentTool): McpToolCardFacts | undefined {
  return (tool as McpAgentTool)[mcpCardFactsKey];
}
import { errorMessage } from "../utils/errors";

export interface McpToolDetails {
  serverId: string;
  serverName: string;
  remoteToolName: string;
  localToolName: string;
  isError: boolean;
  truncated: boolean;
  artifactId?: string;
  artifactCharLength?: number;
  structuredContentStored?: boolean;
  structuredContentOmitted?: boolean;
  structuredContent?: unknown;
}

export interface McpToolCreationOptions {
  onServerChanged?: (server: McpServerSettings) => void | Promise<void>;
  artifactStore?: ToolArtifactStoreLike;
  artifactThresholdChars?: number;
}

export type McpDiagnosticErrorCategory = McpErrorCategory;

export interface McpServerDiagnostic {
  serverId: string;
  serverName: string;
  url: string;
  authType: McpAuthType;
  approval: string;
  checkedAt: string;
  oauth?: {
    hasAccessToken: boolean;
    hasRefreshToken: boolean;
    expiresAt: string | null;
    scope: string;
    authorizationServer: string;
  };
  status: "ok" | "error" | "disabled";
  /** Tools registered after the enabled/disabled filters. */
  toolCount: number;
  /** Tools the server listed before the filters; 0 when disabled or failed. */
  remoteToolCount: number;
  toolNames: string[];
  /** Tools the server listed that the enabled/disabled filters hide. */
  hiddenToolNames?: string[];
  errorCategory?: McpDiagnosticErrorCategory;
  error?: string;
}

export interface McpToolCreationResult {
  tools: AgentTool[];
  diagnostics: McpServerDiagnostic[];
}

export interface McpServerProbeResult {
  toolCount: number;
  toolNames: string[];
  tools: McpKnownToolSettings[];
}

/** The runtime server list is built per turn; it is not persisted in settings. */
export interface McpToolsSettings extends McpSettings {
  servers: McpServerSettings[];
}

const MCP_ARTIFACT_THRESHOLD_CHARS = 8_000;
const MCP_ARTIFACT_PREVIEW_CHARS = 4_000;

/**
 * One transport per server settings shape. A fresh client per call threw away
 * the session id, the negotiated protocol version, and the terminated-session
 * retry, so every call paid for a new handshake. Keyed by server id; an endpoint
 * or auth-header change replaces the entry. The tool layer owns it, so a plugin
 * unload drops it with the tools.
 */
class McpClientCache {
  private readonly clients = new Map<string, { key: string; client: McpHttpClient }>();

  constructor(
    private readonly fetcher: WebFetcher,
    private readonly onServerChanged?: (server: McpServerSettings) => void | Promise<void>,
  ) {}

  get(server: McpServerSettings): McpHttpClient {
    const key = mcpClientKey(server);
    const existing = this.clients.get(server.id);
    if (existing?.key === key) return existing.client;
    const client = new McpHttpClient({ server, fetcher: this.fetcher, onServerChanged: this.onServerChanged });
    this.clients.set(server.id, { key, client });
    return client;
  }
}

function mcpClientKey(server: McpServerSettings): string {
  return JSON.stringify([server.url, server.authType, server.authHeaderName, server.authHeaderValue, server.headers]);
}

export async function createMcpTools(
  settings: McpToolsSettings,
  fetcher: WebFetcher,
  options: McpToolCreationOptions = {},
  signal?: AbortSignal,
): Promise<AgentTool[]> {
  return (await createMcpToolsWithDiagnostics(settings, fetcher, options, signal)).tools;
}

export async function createMcpToolsWithDiagnostics(
  settings: McpToolsSettings,
  fetcher: WebFetcher,
  options: McpToolCreationOptions = {},
  signal?: AbortSignal,
): Promise<McpToolCreationResult> {
  if (!settings.enabled) return { tools: [], diagnostics: [] };
  const clients = new McpClientCache(fetcher, options.onServerChanged);
  // Discover every server together; Promise.all keeps the settings order for tools and diagnostics.
  const discovered = await Promise.all(
    settings.servers.map(async (server): Promise<{ tools: AgentTool[]; diagnostic: McpServerDiagnostic }> => {
      if (!server.enabled) {
        return {
          tools: [],
          diagnostic: { ...baseDiagnostic(server), status: "disabled", toolCount: 0, remoteToolCount: 0, toolNames: [] },
        };
      }
      return discoverServerTools(server, clients, options, signal);
    }),
  );
  return {
    tools: discovered.flatMap((result) => result.tools),
    diagnostics: discovered.map((result) => result.diagnostic),
  };
}

export async function probeMcpServer(
  server: McpServerSettings,
  fetcher: WebFetcher,
  options: McpToolCreationOptions = {},
): Promise<McpServerProbeResult> {
  const client = new McpHttpClient({ server, fetcher, onServerChanged: options.onServerChanged });
  const tools = await client.listTools();
  const filtered = filterMcpToolsByGlobs(tools, server.enabledTools ?? [], server.disabledTools ?? []);
  return { toolCount: filtered.length, toolNames: filtered.map((tool) => tool.name), tools: mcpKnownTools(filtered, server.id) };
}

export function isMcpToolName(toolName: string): boolean {
  return toolName.startsWith(MCP_TOOL_PREFIX);
}

export function mcpServerIdFromToolName(toolName: string): string | undefined {
  if (!isMcpToolName(toolName)) return undefined;
  const rest = toolName.slice(MCP_TOOL_PREFIX.length);
  const index = rest.indexOf("__");
  if (index <= 0) return undefined;
  return rest.slice(0, index);
}

async function discoverServerTools(
  server: McpServerSettings,
  clients: McpClientCache,
  options: McpToolCreationOptions,
  signal?: AbortSignal,
): Promise<{ tools: AgentTool[]; diagnostic: McpServerDiagnostic }> {
  try {
    const client = clients.get(server);
    const remoteTools = await client.listTools(signal);
    const filtered = filterMcpToolsByGlobs(remoteTools, server.enabledTools ?? [], server.disabledTools ?? []);
    const facts = filtered.map((_, index) => mcpKnownToolFacts(server.id, filtered, index));
    const tools = filtered.map((tool, index) => {
      const fact = facts[index];
      return createMcpTool(server, clients, options, tool, fact.localName, {
        localNameCollides: fact.collides,
        legacyLocalNames: fact.legacyLocalNames,
      });
    });
    return {
      tools,
      diagnostic: {
        ...baseDiagnostic(server),
        status: "ok",
        toolCount: tools.length,
        remoteToolCount: remoteTools.length,
        toolNames: filtered.map((tool) => tool.name),
        hiddenToolNames: remoteTools.filter((tool) => !filtered.includes(tool)).map((tool) => tool.name),
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = errorMessage(error);
    console.warn(
      `Agentic Chat: failed to discover MCP tools for ${server.name}: ${message}`,
    );
    return {
      tools: [],
      diagnostic: {
        ...baseDiagnostic(server),
        status: "error",
        toolCount: 0,
        remoteToolCount: 0,
        toolNames: [],
        errorCategory: categorizeMcpDiagnosticError(message, error),
        error: message,
      },
    };
  }
}

function baseDiagnostic(
  server: McpServerSettings,
): Omit<McpServerDiagnostic, "status" | "toolCount" | "remoteToolCount" | "toolNames" | "errorCategory" | "error"> {
  return {
    serverId: server.id,
    serverName: server.name,
    url: server.url,
    authType: server.authType,
    approval: server.approval,
    checkedAt: new Date().toISOString(),
    ...(server.authType === "oauth"
      ? {
          oauth: {
            hasAccessToken: !!server.oauth.accessToken,
            hasRefreshToken: !!server.oauth.refreshToken,
            expiresAt: server.oauth.expiresAt > 0 ? new Date(server.oauth.expiresAt).toISOString() : null,
            scope: server.oauth.scope,
            authorizationServer: server.oauth.authorizationServer,
          },
        }
      : {}),
  };
}

export function categorizeMcpDiagnosticError(
  message: string,
  error?: unknown,
): McpDiagnosticErrorCategory {
  // Typed failures carry their category; the text match below is the fallback
  // for errors from providers, fetch, and older call paths.
  if (error instanceof McpError) return error.category;
  const lower = message.toLowerCase();
  if (lower.includes("timed out") || lower.includes("timeout")) return "timeout";
  if (
    lower.includes("oauth") ||
    lower.includes("authentication") ||
    lower.includes("authorization") ||
    lower.includes("insufficient_scope") ||
    lower.includes("http 401") ||
    lower.includes("http 403")
  ) return "auth";
  if (
    lower.includes("network") ||
    lower.includes("proxy") ||
    lower.includes("econn") ||
    lower.includes("eai_") ||
    lower.includes("enotfound") ||
    lower.includes("status 0")
  ) return "network";
  if (
    lower.includes("json-rpc") ||
    lower.includes("json") ||
    lower.includes("protocol") ||
    lower.includes("sse") ||
    lower.includes("stream")
  ) return "protocol";
  if (/http \d{3}/i.test(message)) return "http";
  return "unknown";
}

function createMcpTool(
  server: McpServerSettings,
  clients: McpClientCache,
  options: McpToolCreationOptions,
  remoteTool: McpToolDefinition,
  localName: string,
  facts: Pick<McpToolPolicyFacts, "localNameCollides" | "legacyLocalNames">,
): AgentTool<TSchema, McpToolDetails> {
  const parameters = mcpInputSchema(remoteTool.inputSchema);
  const toolDescription = remoteTool.description || `Call ${remoteTool.name} on the ${server.name} MCP server.`;
  const label = `${server.name}: ${shownTitle(remoteTool)}`;
  const changes = marksChange(remoteTool.annotations);
  const tool: McpAgentTool = {
    name: localName,
    [mcpPolicyFactsKey]: { remoteToolName: remoteTool.name, ...facts },
    [mcpCardFactsKey]: { serverName: server.name, readOnlyHint: remoteTool.annotations?.readOnlyHint === true && !changes, changes },
    label,
    description:
      `${toolDescription}\n\n` +
      `Remote MCP tool "${remoteTool.name}" on ${server.name}. Sends the tool arguments to ${server.url}.`,
    parameters,
    execute: async (_id, params, signal) => {
      const client = clients.get(server);
      const result = await client.callTool(remoteTool.name, params as Record<string, unknown>, signal);
      const rendered = await renderMcpResult(result, {
        artifactStore: options.artifactStore,
        artifactThresholdChars: options.artifactThresholdChars,
        localToolName: localName,
        label,
      });
      return {
        content: rendered.content,
        isError: result.isError === true,
        details: {
          serverId: server.id,
          serverName: server.name,
          remoteToolName: remoteTool.name,
          localToolName: localName,
          isError: result.isError === true,
          truncated: rendered.truncated,
          ...(rendered.artifact
            ? {
                artifactId: rendered.artifact.id,
                artifactCharLength: rendered.artifact.charLength,
                structuredContentStored: result.structuredContent !== undefined,
              }
            : rendered.truncated && result.structuredContent !== undefined
              ? { structuredContentOmitted: true }
              : { structuredContent: result.structuredContent }),
        },
      };
    },
  };
  return tool;
}

export function mcpKnownTools(tools: readonly McpToolDefinition[], serverId?: string): McpKnownToolSettings[] {
  const localNames = serverId ? localMcpToolNames(serverId, tools.map((tool) => tool.name)) : [];
  return tools.map((tool) => ({
    name: tool.name,
    ...(serverId ? { localName: localNames.shift() } : {}),
    title: shownTitle(tool),
    readOnlyHint: tool.annotations?.readOnlyHint === true,
  }));
}

function mcpInputSchema(schema: Record<string, unknown> | undefined): TSchema {
  if (!schema || Object.keys(schema).length === 0) return Type.Object({});
  const normalized = { ...schema };
  if (normalized.type === undefined) normalized.type = "object";
  if (normalized.properties === undefined) normalized.properties = {};
  return normalized;
}

interface RenderMcpResultOptions {
  artifactStore?: ToolArtifactStoreLike;
  artifactThresholdChars?: number;
  localToolName: string;
  label: string;
}

interface RenderMcpResult {
  content: Array<TextContent | ImageContent>;
  truncated: boolean;
  artifact?: ToolArtifactMetadata;
}

async function renderMcpResult(result: McpCallToolResult, options: RenderMcpResultOptions): Promise<RenderMcpResult> {
  const content = Array.isArray(result.content) ? result.content : [];
  const renderedParts = content.map(renderMcpContent).filter((part) => part.trim());
  const structuredContentText = result.structuredContent !== undefined ? safeStringify(result.structuredContent) : "";
  if (structuredContentText && !renderedParts.includes(extractStructuredResultText(result.structuredContent))) {
    renderedParts.push(`Structured content:\n${structuredContentText}`);
  }
  const prefix = result.isError ? "[MCP tool reported an error]\n\n" : "";
  const text = prefix + (renderedParts.length > 0 ? renderedParts.join("\n\n") : "(MCP tool returned no content.)");
  const threshold = options.artifactThresholdChars ?? MCP_ARTIFACT_THRESHOLD_CHARS;
  if (options.artifactStore && text.length > threshold) {
    try {
      const artifact = await options.artifactStore.writeArtifact({
        label: options.label,
        sourceToolName: options.localToolName,
        text,
        contentType: "text/plain",
      });
      return {
        content: untrustedToolResult(renderArtifactPreview(text, artifact), {}, options.localToolName).content,
        truncated: true,
        artifact,
      };
    } catch (error) {
      console.warn(
        `Agentic Chat: failed to store MCP artifact for ${options.localToolName}: ${
          errorMessage(error)
        }`,
      );
    }
  }
  const truncated = text.length > 50_000;
  // Wrap payload only; keep harness prefix outside the trust boundary
  const payload = renderedParts.length > 0 ? renderedParts.join("\n\n") : "(MCP tool returned no content.)";
  const wrapped = untrustedToolResult(truncateToolOutput(payload), {}, options.localToolName);
  if (prefix) {
    const wrappedText = (wrapped.content[0] as TextContent).text;
    return { content: [textContent(`${prefix}${wrappedText}`)], truncated };
  }
  return { content: wrapped.content, truncated };
}

function renderArtifactPreview(text: string, artifact: ToolArtifactMetadata): string {
  const preview = text.slice(0, MCP_ARTIFACT_PREVIEW_CHARS);
  return (
    `MCP result stored as artifact "${artifact.id}" because it is ${artifact.charLength.toLocaleString()} characters.\n` +
    'Use the artifact tool with this id: action "read" for chunks, action "search" to find specific text.\n\n' +
    `Preview (first ${preview.length.toLocaleString()} characters):\n${preview}` +
    (preview.length < text.length ? `\n\n[Preview truncated. Next read offset: ${preview.length}.]` : "")
  );
}

/** The one string field of a structured result. Servers often mirror their text in it, under any key. */
function extractStructuredResultText(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const fields = Object.values(value);
  return fields.length === 1 && typeof fields[0] === "string" ? fields[0] : "";
}

function renderMcpContent(item: unknown): string {
  const record = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
  if (record.type === "text" && typeof record.text === "string") return record.text;
  if (record.type === "image") {
    const mime = typeof record.mimeType === "string" ? record.mimeType : "image";
    return `[MCP image content omitted: ${mime}.]`;
  }
  if (record.type === "resource" || record.type === "resource_link") return safeStringify(record);
  return safeStringify(item);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}


