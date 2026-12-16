import { describe, expect, it, vi } from "vitest";

const authenticateMock = vi.hoisted(() =>
  vi.fn(async (server: { authType: string; oauth: Record<string, unknown> }) => {
    server.authType = "oauth";
    server.oauth.accessToken = "tok-1";
    server.oauth.refreshToken = "ref-1";
    server.oauth.expiresAt = Date.now() + 3_600_000;
  }),
);
vi.mock("../../../src/mcp/oauth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/mcp/oauth")>()),
  authenticateMcpServer: authenticateMock,
}));

import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import { authenticateAndProbe } from "../../../src/mcp/server-admin";
import type { WebFetcher } from "../../../src/tools/web-fetch";

// M12: a completed OAuth sign-in must persist at once, like a token refresh
// does. A probe failure after the token exchange must not discard it.
describe("authenticateAndProbe persistence (M12)", () => {
  it.fails("A11-M12: saves the finished sign-in before the probe, so a failed probe keeps it", async () => {
    const server = createMcpServerSettings({
      id: "docs",
      name: "Docs MCP",
      url: "https://mcp.example.com/mcp",
    });
    let saved = 0;
    let savedAtProbe = -1;
    let syncedAtProbe = -1;
    const synced: McpServerSettings[] = [];
    const fetcher: WebFetcher = async () => {
      savedAtProbe = saved;
      syncedAtProbe = synced.length;
      return { status: 500, text: "boom", headers: {} };
    };

    await expect(
      authenticateAndProbe(server, {
        save: async () => {
          saved += 1;
        },
        sync: (changed) => {
          synced.push(changed);
        },
        fetcher,
      }),
    ).rejects.toThrow();

    expect(server.oauth.accessToken).toBe("tok-1");
    expect(synced).toContain(server);
    expect(saved).toBeGreaterThanOrEqual(1);
    // Sync and save must already have run when the probe starts. A save in
    // a catch after the probe fails would still lose the sign-in on a
    // crash during the probe.
    expect(syncedAtProbe).toBeGreaterThanOrEqual(1);
    expect(savedAtProbe).toBeGreaterThanOrEqual(1);
  });
});
