import { describe, expect, it } from "vitest";
import { createMcpServerSettings } from "../../../src/mcp/settings";
import { mcpCredentialResourceChanged, mcpCredentialResourceState, mcpPersistedResourceChanged } from "../../../src/mcp/url";
import {
  applyMcpAuthType,
  formatMcpAuthType,
  formatMcpServerSummary,
  formatMcpToolApprovalDescription,
  formatMcpToolSample,
  hasStoredMcpOAuthToken,
  isSoleServerPackage,
  mcpKnownToolLocalName,
  mcpSecretIds,
  mcpTestButtonState,
} from "../../../src/settings-mcp-state";

describe("isSoleServerPackage (Remove deletes the folder, so it must be sure)", () => {
  const one = { mcpServers: [{}], skills: [], skillReports: [], reports: [], manifestProblem: null, mcpValidation: { servers: [{}] } };

  it("accepts a package that holds exactly one valid server and nothing else", () => {
    expect(isSoleServerPackage(one)).toBe(true);
  });

  it.each([
    ["not loaded", undefined],
    ["has a skill", { ...one, skills: [{}] }],
    ["a skill was skipped (bad frontmatter)", { ...one, skillReports: [{}] }],
    ["another server entry was skipped (stdio)", { ...one, mcpValidation: { servers: [{}, {}] } }],
    ["has two servers", { ...one, mcpServers: [{}, {}], mcpValidation: { servers: [{}, {}] } }],
    ["has a manifest problem", { ...one, manifestProblem: "bad" }],
    ["has reports", { ...one, reports: [{}] }],
    ["has no mcp.json", { ...one, mcpValidation: null }],
  ])("refuses a package that %s", (_label, facts) => {
    expect(isSoleServerPackage(facts as Parameters<typeof isSoleServerPackage>[0])).toBe(false);
  });
});

describe("MCP settings state helpers", () => {
  it("formats server auth, summary, and tool descriptions", () => {
    const server = createMcpServerSettings({
      id: "docs",
      name: "Docs",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
      authHeaderValue: "token",
      knownTools: [{ name: "search", title: "Search", readOnlyHint: true }],
    });

    expect(formatMcpAuthType(server)).toBe("bearer token set");
    expect(formatMcpServerSummary(server, "")).toBe(
      "https://mcp.example.com/mcp · enabled · bearer token set · 1 discovered tool",
    );
    expect(formatMcpToolApprovalDescription("mcp__docs__search", server.knownTools[0])).toBe(
      "mcp__docs__search · read-only hint",
    );
    expect(formatMcpToolSample(["a", "b", "c", "d", "e", "f"])).toBe(" (a, b, c, d, e)");
  });

  it("reports test button state without forcing OAuth sign-in as an error", () => {
    const oauth = createMcpServerSettings({
      id: "docs",
      url: "https://mcp.example.com/mcp",
      authType: "oauth",
    });
    const bearer = createMcpServerSettings({
      id: "docs",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
    });

    expect(mcpTestButtonState(oauth)).toMatchObject({
      label: "Authenticate & test",
      needsOAuthSignIn: true,
      problem: "",
    });
    expect(mcpTestButtonState(bearer).problem).toMatch(/bearer token/i);
  });

  it("OWN-7: header/bearer keep Test connection after an OAuth challenge; an auth-type change clears it", () => {
    const header = createMcpServerSettings({
      id: "docs",
      url: "https://mcp.example.com/mcp",
      authType: "header",
      authHeaderName: "Authorization",
      authHeaderValue: "Bearer token",
    });
    header.pendingOAuthChallenge = 'Bearer resource_metadata="https://auth.example.com/.well-known/oauth-protected-resource"';
    header.pendingOAuthResourceUrl = "https://auth.example.com/.well-known/oauth-protected-resource";
    expect(mcpTestButtonState(header)).toMatchObject({ label: "Test connection", needsOAuthSignIn: false, problem: "" });
    applyMcpAuthType(header, "bearer");
    expect(header.pendingOAuthChallenge).toBeUndefined();
    expect(header.pendingOAuthResourceUrl).toBeUndefined();
    const bearer = createMcpServerSettings({
      id: "docs",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
      authHeaderValue: "token",
    });
    bearer.pendingOAuthChallenge = header.pendingOAuthChallenge ?? "Bearer";
    bearer.pendingOAuthResourceUrl = "https://auth.example.com/.well-known/oauth-protected-resource";
    expect(mcpTestButtonState(bearer)).toMatchObject({ label: "Test connection", needsOAuthSignIn: false });
  });

  it("A12-M29: an expired OAuth token with a refresh token reads as refreshable, not signed out", () => {
    const server = createMcpServerSettings({ id: "docs", url: "https://mcp.example.com/mcp", authType: "oauth" });
    server.oauth.accessToken = "expired-access";
    server.oauth.refreshToken = "valid-refresh";
    server.oauth.tokenEndpoint = "https://auth.example.com/token";
    server.oauth.clientId = "client-id";
    server.oauth.expiresAt = Date.now() - 60_000;
    expect(formatMcpAuthType(server)).not.toBe("OAuth not authenticated");
    expect(formatMcpAuthType(server)).toMatch(/expired|refresh/i);
    expect(mcpTestButtonState(server)).toMatchObject({ needsOAuthSignIn: false, label: "Test connection" });
  });

  it("an expired OAuth token that cannot refresh needs sign-in, not a refresh", () => {
    const server = createMcpServerSettings({ id: "docs", url: "https://mcp.example.com/mcp", authType: "oauth" });
    server.oauth.accessToken = "expired-access";
    server.oauth.refreshToken = "stale-refresh";
    server.oauth.expiresAt = Date.now() - 60_000;

    expect(formatMcpAuthType(server)).toBe("OAuth not authenticated");
    expect(mcpTestButtonState(server)).toMatchObject({ needsOAuthSignIn: true, label: "Authenticate & test" });

    // A refresh needs the endpoint and client id too, not just the token.
    server.oauth.tokenEndpoint = "https://auth.example.com/token";
    server.oauth.clientId = "client-id";
    expect(formatMcpAuthType(server)).toMatch(/expired|refresh/i);
    expect(mcpTestButtonState(server)).toMatchObject({ needsOAuthSignIn: false, label: "Test connection" });
  });

  it("Forget token stays available for a stored refresh token that cannot refresh", () => {
    const server = createMcpServerSettings({ id: "docs", url: "https://mcp.example.com/mcp", authType: "oauth" });
    expect(hasStoredMcpOAuthToken(server)).toBe(false);
    // Only a refresh token, no endpoint or client id: it cannot refresh, yet it is stored and must be removable.
    server.oauth.refreshToken = "stale-refresh";
    expect(hasStoredMcpOAuthToken(server)).toBe(true);
    server.oauth.refreshToken = "";
    server.oauth.accessToken = "access";
    expect(hasStoredMcpOAuthToken(server)).toBe(true);
  });

  it("normalizes credential resource comparisons and secret ids", () => {
    const server = createMcpServerSettings({ id: "docs" });
    expect(mcpCredentialResourceState("https://mcp.example.com/mcp?tools=a")).toEqual({
      kind: "resource",
      value: "https://mcp.example.com/mcp?tools=a",
    });
    // The query is part of the server identity: a tenant change is a move.
    expect(mcpCredentialResourceChanged("https://mcp.example.com/mcp?tools=a", "https://mcp.example.com/mcp?tools=b")).toBe(true);
    expect(mcpCredentialResourceChanged("https://mcp.example.com/mcp?tools=a", "https://mcp.example.com/mcp")).toBe(true);
    expect(mcpCredentialResourceChanged("https://mcp.example.com/mcp", "https://other.example.com/mcp")).toBe(true);
    // Loopback http is a supported endpoint and a real resource: a port change is a move.
    expect(mcpCredentialResourceChanged("http://127.0.0.1:3000/mcp", "http://127.0.0.1:4000/mcp")).toBe(true);
    expect(mcpCredentialResourceChanged("http://127.0.0.1:3000/mcp", "http://127.0.0.1:3000/mcp/")).toBe(true);
    // Every host spelling the URL validator accepts is one identity: a trailing
    // dot and an IPv4-mapped IPv6 literal name the same host.
    expect(mcpCredentialResourceChanged("https://mcp.example.com./mcp", "https://mcp.example.com/mcp")).toBe(false);
    expect(mcpCredentialResourceChanged("http://[::ffff:127.0.0.1]:3000/mcp", "http://127.0.0.1:3000/mcp")).toBe(false);
    // A credential change in userinfo is a move: the old parsed-string identity cleared it.
    expect(mcpCredentialResourceChanged("https://user:old@mcp.example.com/mcp", "https://user:new@mcp.example.com/mcp")).toBe(true);
    // The identity shares the endpoint transport policy: unsupported endpoints are invalid, not resources.
    expect(mcpCredentialResourceState("https://169.254.169.254/latest/meta-data")).toEqual({ kind: "invalid" });
    expect(mcpCredentialResourceState("http://mcp.example.com/mcp")).toEqual({ kind: "invalid" });
    expect(mcpCredentialResourceState("ftp://mcp.example.com/mcp")).toEqual({ kind: "invalid" });
    // Two different invalid URLs are different endpoints; placeholder to placeholder stays equal.
    expect(mcpCredentialResourceChanged("http://mcp.example.com/mcp", "ftp://mcp.example.com/mcp")).toBe(true);
    expect(mcpCredentialResourceChanged("http://mcp.example.com/mcp", "http://mcp.example.com/mcp")).toBe(false);
    expect(mcpPersistedResourceChanged("https://", "https://")).toBe(false);
    expect(mcpPersistedResourceChanged("https://", "https://mcp.example.com/mcp")).toBe(true);
    expect(mcpSecretIds(server)).toEqual([
      "agentic-chat-mcp-docs-auth-header-value",
      "agentic-chat-mcp-docs-oauth-client-secret",
      "agentic-chat-mcp-docs-oauth-access-token",
      "agentic-chat-mcp-docs-oauth-refresh-token",
    ]);
    expect(mcpKnownToolLocalName(server, { name: "search", title: "Search", readOnlyHint: true })).toBe(
      "mcp__docs__search",
    );
  });
});
