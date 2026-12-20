import type { WebFetcher } from "../tools/web-fetch";
import { authenticateMcpServer, type McpOAuthCallbackReceiver, type McpOAuthProgressEvent } from "./oauth";
import { mcpServerEndpointProblem, type McpServerSettings } from "./settings";
import { probeMcpServer, type McpServerProbeResult } from "./tools";

/**
 * What the non-UI MCP admin flow needs from its caller. The settings section
 * supplies the real save, state mirror, and transport; tests supply fakes.
 */
export interface McpServerAdminDeps {
  /** Aborted when the plugin unloads. */
  signal?: AbortSignal;
  /** Persist the settings that hold the server. */
  save(): Promise<void>;
  /** Mirror client-owned fields into plugin state where applicable. */
  sync(server: McpServerSettings): void;
  /** Transport for the MCP handshake. */
  fetcher: WebFetcher;
  /**
   * Creates the mobile OAuth callback receiver; undefined (or a factory that
   * returns undefined) uses the loopback receiver. Only sign-in calls it: a
   * receiver stays registered until a callback consumes it.
   */
  createCallbackReceiver?: () => McpOAuthCallbackReceiver | undefined;
  /** Opens the sign-in page. Mobile passes a tap button, since a WebView blocks an open after an await. */
  openUrl?: (url: string) => void | Promise<void>;
  /** Progress sink for the OAuth sign-in flow. */
  onProgress?: (event: McpOAuthProgressEvent) => void;
}

/**
 * Probe a server, cache its tools, and persist the result without changing its
 * enabled flag. Throws before any request when the endpoint is unusable.
 */
export async function probeAndCache(
  server: McpServerSettings,
  deps: McpServerAdminDeps,
): Promise<McpServerProbeResult> {
  const endpointProblem = mcpServerEndpointProblem(server.url);
  if (endpointProblem) throw new Error(endpointProblem);
  return probeAndPersist(server, deps);
}

/**
 * Run OAuth sign-in, then probe and cache tools. Authentication does not change
 * the server's enabled flag; the user's toggle stays authoritative.
 */
export async function authenticateAndProbe(
  server: McpServerSettings,
  deps: McpServerAdminDeps,
): Promise<McpServerProbeResult> {
  await authenticateMcpServer(server, deps.fetcher, {
    callbackReceiver: deps.createCallbackReceiver?.(),
    openUrl: deps.openUrl,
    onProgress: deps.onProgress,
    signal: deps.signal,
  });
  // Persist the finished sign-in before the probe: a probe failure or a crash
  // during it must not discard the tokens the exchange just obtained (A11-M12).
  deps.sync(server);
  await deps.save();
  return probeAndPersist(server, deps);
}

async function probeAndPersist(
  server: McpServerSettings,
  deps: McpServerAdminDeps,
): Promise<McpServerProbeResult> {
  const result = await probeMcpServer(server, deps.fetcher, {
    onServerChanged: async (changed) => {
      deps.sync(changed);
      await deps.save();
    },
  });
  server.knownTools = result.tools;
  deps.sync(server);
  await deps.save();
  return result;
}
