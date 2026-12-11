import { describe, expect, it } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { parseWwwAuthenticate } from "../../../src/mcp/oauth/www-authenticate";
import { McpHttpClient } from "../../../src/mcp/client";
import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../../../src/tools/web-fetch";
import { withFakeClock } from "../../support/fake-clock";

/**
 * Tear trial, phase 2 (2026-12-11): MCP witnesses from the slice and
 * stress-test reports. Each it.fails case was verified by code reading
 * (and runs red today); remove .fails when the behaviour is fixed.
 * The fetcher records server-side executions — the count is the oracle.
 */

function server(overrides: Partial<McpServerSettings> = {}): McpServerSettings {
  return {
    ...createMcpServerSettings({
      id: "docs",
      name: "Docs MCP",
      url: "https://mcp.example.com/mcp",
      authType: "header",
      authHeaderName: "X-API-Key",
    }),
    authHeaderValue: "secret",
    ...overrides,
  };
}

function bodyOf(request: WebHttpRequest): { id?: number; method?: string } {
  return JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
}

function ok(id: unknown, result: unknown, headers: Record<string, string> = {}): WebHttpResponse {
  return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }), headers };
}

describe("MCP lost-response replay (tear trial witness)", () => {
  // Live bug verified in src/mcp/client.ts: fetchWithRetry is method-blind
  // and withMcpTimeout races without aborting the fetch, so a tools/call
  // the server executed but answered 503 (or lost to timeout) is POSTed
  // again — duplicate remote execution for one approved call.
  it.fails("a tools/call answered 503 after execution is not executed twice", async () => {
    let executions = 0;
    const fetcher: WebFetcher = async (request) => {
      const body = bodyOf(request);
      if (body.method === "initialize") return ok(body.id, { protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") {
        executions += 1;
        if (executions === 1) return { status: 503, text: "Service Unavailable", headers: {} };
        return ok(body.id, { content: [{ type: "text", text: "done" }] });
      }
      throw new Error(`unexpected method ${body.method}`);
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    await withFakeClock(() => client.callTool("create_record", { title: "x" }));
    expect(executions).toBe(1);
  });
});

describe("MCP tools/list pagination (tear trial witness)", () => {
  // Live bug verified in src/mcp/client.ts listTools: follows nextCursor
  // blindly up to 20 pages, then returns the accumulated duplicates
  // silently. A cycling cursor should surface an error, not a junk list.
  it.fails("a cycling nextCursor is an error, not a silent partial list", async () => {
    let pages = 0;
    const fetcher: WebFetcher = async (request) => {
      const body = bodyOf(request);
      if (body.method === "initialize") return ok(body.id, { protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") {
        pages += 1;
        return ok(body.id, { tools: [{ name: `tool_${pages}` }], nextCursor: "again" });
      }
      throw new Error(`unexpected method ${body.method}`);
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    await expect(client.listTools()).rejects.toThrow(/pagination|cursor/i);
  });
});

describe("WWW-Authenticate parsing (tear trial property)", () => {
  const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const valueGen = gen
    .array(gen.constantFrom("a", " ", ",", "=", '"', "\\", "openid profile"), { minLength: 0, maxLength: 4 })
    .map((parts) => parts.join(""));

  propTest(
    "serialize then parse returns the same params (tear trial)",
    property(
      gen.array(gen.tuple(gen.constantFrom("a", "b-c", "resource_metadata", "scope"), valueGen), {
        minLength: 0,
        maxLength: 4,
      }),
      (entries) => {
        const header = `Bearer ${entries.map(([key, value]) => `${key}=${quote(value)}`).join(", ")}`;
        const expected = Object.fromEntries(entries);
        expect(parseWwwAuthenticate(header)).toEqual(expected);
      },
    ),
  );

  propTest(
    "arbitrary headers never throw (tear trial)",
    property(gen.string({ maxLength: 40 }), (header) => {
      expect(() => parseWwwAuthenticate(header)).not.toThrow();
    }),
  );
});

describe("MCP handshake sharing (tear trial witness)", () => {
  // Live bug verified in src/mcp/client.ts ensureInitialized: the first
  // caller's AbortSignal drives the shared handshake, so aborting caller 1
  // fails caller 2's call too. The OAuth refresh flight (src/mcp/oauth.ts)
  // explicitly avoids this; the handshake does not.
  it.fails("aborting the first caller does not fail a parallel caller's handshake", async () => {
    let releaseInitialize: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseInitialize = resolve;
    });
    const fetcher: WebFetcher = async (request) => {
      const body = bodyOf(request);
      if (body.method === "initialize") {
        await gate;
        return ok(body.id, { protocolVersion: "2025-11-25" }, { "mcp-session-id": "s1" });
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/call") return ok(body.id, { content: [{ type: "text", text: "done" }] });
      throw new Error(`unexpected method ${body.method}`);
    };
    const client = new McpHttpClient({ server: server(), fetcher });
    const first = new AbortController();
    const callA = client.callTool("create_record", {}, first.signal);
    const callB = client.callTool("create_record", {});
    await Promise.resolve();
    first.abort();
    releaseInitialize?.();
    await expect(callA).rejects.toThrow();
    await expect(callB).resolves.toMatchObject({ content: [{ type: "text", text: "done" }] });
  });
});
