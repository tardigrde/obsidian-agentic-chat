import { describe, expect, it } from "vitest";
import { rejectsWithFakeClock } from "../../support/fake-clock";
import { validateToolArguments, type JsonObject, type ToolCall } from "@earendil-works/pi-ai";
import {
  createMcpTools,
  createMcpToolsWithDiagnostics,
  localMcpToolName,
  mcpServerIdFromToolName,
  mcpKnownTools,
  mcpToolCardFacts,
  probeMcpServer,
} from "../../../src/mcp/tools";
import { createMcpServerSettings } from "../../../src/mcp/settings";
import type { McpToolsSettings } from "../../../src/mcp/tools";
import type { ToolArtifactMetadata, ToolArtifactStoreLike, ToolArtifactWriteInput } from "../../../src/artifacts/tool-artifact-store";
import type { WebFetcher, WebHttpRequest, WebHttpResponse } from "../../../src/tools/web-fetch";
import { TOOL_OUTPUT_BEGIN_PREFIX } from "../../../src/tools/tool-output-wrapper";

function mcpSettings(overrides: Partial<McpToolsSettings> = {}): McpToolsSettings {
  return {
    enabled: true,
    proxyUrl: "",
    noProxy: "localhost,127.0.0.1,::1",
    servers: [createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp" })],
    ...overrides,
  };
}

function queuedFetcher(responses: WebHttpResponse[], requests: WebHttpRequest[] = []): WebFetcher {
  return async (request) => {
    requests.push(request);
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return next;
  };
}

function rpc(id: number, result: unknown): WebHttpResponse {
  return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }), headers: {} };
}

function memoryArtifactStore(): { store: ToolArtifactStoreLike; writes: ToolArtifactWriteInput[] } {
  const writes: ToolArtifactWriteInput[] = [];
  const artifacts = new Map<string, { metadata: ToolArtifactMetadata; text: string }>();
  return {
    writes,
    store: {
      async writeArtifact(input) {
        writes.push(input);
        const metadata: ToolArtifactMetadata = {
          id: `artifact-${writes.length}`,
          label: input.label,
          sourceToolName: input.sourceToolName,
          contentType: input.contentType ?? "text/plain",
          createdAt: "2026-06-24T00:00:00.000Z",
          charLength: input.text.length,
        };
        artifacts.set(metadata.id, { metadata, text: input.text });
        return metadata;
      },
      async readArtifact(id) {
        const artifact = artifacts.get(id);
        if (!artifact) throw new Error(`not found: ${id}`);
        return artifact;
      },
    },
  };
}

function toolsNamed(tools: unknown[]) {
  return createMcpTools(mcpSettings(), queuedFetcher([rpc(1, { protocolVersion: "2025-11-25" }), { status: 202, text: "", headers: {} }, rpc(2, { tools })]));
}

describe("MCP tools", () => {
  it("A09-M11: discovers servers in parallel and keeps tools and diagnostics in settings order", async () => {
    const servers = [
      createMcpServerSettings({ id: "slow", name: "Slow", url: "https://slow.example.com/mcp", enabled: true }),
      createMcpServerSettings({ id: "fast", name: "Fast", url: "https://fast.example.com/mcp", enabled: true }),
    ];
    const fetcher: WebFetcher = async (request) => {
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      const id = body.id ?? 0;
      const host = new URL(request.url).hostname;
      if (host === "slow.example.com") await new Promise((resolve) => setTimeout(resolve, 15));
      if (body.method === "initialize") {
        return { ...rpc(id, { protocolVersion: "2025-11-25" }), headers: { "mcp-session-id": "s" } };
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") {
        return rpc(id, { tools: [{ name: host === "slow.example.com" ? "slow_tool" : "fast_tool" }] });
      }
      throw new Error(`unexpected method ${body.method}`);
    };
    const result = await createMcpToolsWithDiagnostics({ ...mcpSettings(), servers }, fetcher);
    expect(result.tools.map((tool) => tool.name)).toEqual(["mcp__slow__slow_tool", "mcp__fast__fast_tool"]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.serverId)).toEqual(["slow", "fast"]);
  });

  it("returns an MCP tool error as a top-level error result and tells the model", async () => {
    const fetcher = queuedFetcher([
      rpc(1, { protocolVersion: "2025-11-25" }),
      { status: 202, text: "", headers: {} },
      rpc(2, { tools: [{ name: "fail_tool" }] }),
      rpc(3, { content: [{ type: "text", text: "it broke" }], isError: true }),
    ]);
    const tools = await createMcpTools(mcpSettings(), fetcher);
    const result = await tools[0].execute("call-1", {});
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ isError: true });
    expect(JSON.stringify(result.content)).toContain("[MCP tool reported an error]");
  });

  it("keeps one client and one session per server across tool calls", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher: WebFetcher = async (request) => {
      requests.push(request);
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") {
        return { ...rpc(body.id ?? 0, { protocolVersion: "2025-11-25" }), headers: { "mcp-session-id": "s1" } };
      }
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") return rpc(body.id ?? 0, { tools: [{ name: "get_time" }] });
      if (body.method === "tools/call") return rpc(body.id ?? 0, { content: [{ type: "text", text: "ok" }] });
      throw new Error(`unexpected method ${body.method}`);
    };

    const tools = await createMcpTools(mcpSettings(), fetcher);
    await tools[0].execute("call-1", {});
    await tools[0].execute("call-2", {});

    const methods = requests.map((request) => (JSON.parse(request.body ?? "{}") as { method?: string }).method);
    expect(methods).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
      "tools/call",
    ]);
    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(requests.slice(3).map((request) => request.headers?.["MCP-Session-Id"])).toEqual(["s1", "s1"]);
  });

  it("drops the client when the server endpoint changes", async () => {
    const requests: WebHttpRequest[] = [];
    const fetcher: WebFetcher = async (request) => {
      requests.push(request);
      const body = JSON.parse(request.body ?? "{}") as { id?: number; method?: string };
      if (body.method === "initialize") return rpc(body.id ?? 0, { protocolVersion: "2025-11-25" });
      if (body.method === "notifications/initialized") return { status: 202, text: "", headers: {} };
      if (body.method === "tools/list") return rpc(body.id ?? 0, { tools: [{ name: "get_time" }] });
      if (body.method === "tools/call") return rpc(body.id ?? 0, { content: [{ type: "text", text: "ok" }] });
      throw new Error(`unexpected method ${body.method}`);
    };
    const server = createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://a.example/mcp" });

    const tools = await createMcpTools(mcpSettings({ servers: [server] }), fetcher);
    await tools[0].execute("call-1", {});
    server.url = "https://b.example/mcp";
    await tools[0].execute("call-2", {});

    const inits = requests.filter(
      (request) => (JSON.parse(request.body ?? "{}") as { method?: string }).method === "initialize",
    );
    expect(inits.map((request) => request.url)).toEqual(["https://a.example/mcp", "https://b.example/mcp"]);
  });

  it("registers nothing while MCP is disabled", async () => {
    await expect(createMcpTools(mcpSettings({ enabled: false }), queuedFetcher([]))).resolves.toEqual([]);
  });

  it("discovers tools and maps local names safely", async () => {
    const tools = await createMcpTools(
      mcpSettings(),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, {
          tools: [
            {
              name: "resolve-library-id",
              title: "Resolve library",
              description: "Find a documentation library id.",
              inputSchema: {
                type: "object",
                properties: { libraryName: { type: "string" } },
                required: ["libraryName"],
              },
            },
          ],
        }),
      ]),
    );

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("mcp__docs__resolve_library_id");
    expect(tools[0].label).toBe("Docs MCP: Resolve library");
    expect(tools[0].description).toContain("Remote MCP tool");
    expect(localMcpToolName("Docs Server", "query-docs")).toBe("mcp__docs_server__query_docs");
    expect(mcpServerIdFromToolName("mcp__docs__resolve_library_id")).toBe("docs");
  });

  // MCP schemas are runtime input, not static TypeBox declarations. pi 1.5.0
  // validates them through pi-schema, so pin a representative remote schema:
  // local $defs/$ref, oneOf, format, coercion, and strict objects.
  it("validates a discovered MCP schema through pi-schema", async () => {
    const tools = await createMcpTools(
      mcpSettings(),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, {
          tools: [
            {
              name: "lookup-library",
              inputSchema: {
                type: "object",
                properties: {
                  library: { $ref: "#/$defs/Library" },
                  limit: { type: "integer", minimum: 1 },
                  requestId: { type: "string", format: "uuid" },
                },
                required: ["library"],
                additionalProperties: false,
                $defs: {
                  Library: {
                    oneOf: [
                      { type: "string" },
                      {
                        type: "object",
                        properties: { id: { type: "string" } },
                        required: ["id"],
                        additionalProperties: false,
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
      ]),
    );

    const tool = tools[0];
    if (!tool) throw new Error("expected a discovered MCP tool");
    const call = (args: JsonObject): ToolCall =>
      ({ type: "toolCall", id: "call-1", name: tool.name, arguments: args });

    expect(
      validateToolArguments(tool, call({
        library: { id: "docs" },
        limit: "3",
        requestId: "123e4567-e89b-12d3-a456-426614174000",
      })),
    ).toEqual({
      library: { id: "docs" },
      limit: 3,
      requestId: "123e4567-e89b-12d3-a456-426614174000",
    });

    expect(() =>
      validateToolArguments(tool, call({
        library: { id: "docs" },
        requestId: "not-a-uuid",
      })),
    ).toThrow(/expected format uuid/);

    expect(() =>
      validateToolArguments(tool, call({
        library: { id: "docs" },
        extra: true,
      })),
    ).toThrow(/unknown field/);
  });

  it("filters discovered tools by enabled/disabled globs before registration", async () => {
    const tools = await createMcpTools(
      mcpSettings({
        servers: [
          createMcpServerSettings({
            id: "docs",
            name: "Docs MCP",
            url: "https://mcp.example.com/mcp",
            enabledTools: ["read_*", "list_*"],
            disabledTools: ["*_danger"],
          }),
        ],
      }),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, {
          tools: [
            { name: "read_file" },
            { name: "list_files" },
            { name: "list_danger" },
            { name: "write_file" },
          ],
        }),
      ]),
    );

    expect(tools.map((tool) => tool.name)).toEqual(["mcp__docs__read_file", "mcp__docs__list_files"]);
    expect(tools.map((tool) => tool.name)).not.toContain("mcp__docs__write_file");
    expect(tools.map((tool) => tool.name)).not.toContain("mcp__docs__list_danger");
  });

  it("keeps the remote tool count when the tool filter hides every tool", async () => {
    const result = await createMcpToolsWithDiagnostics(
      mcpSettings({
        servers: [
          createMcpServerSettings({
            id: "docs",
            name: "Docs MCP",
            url: "https://mcp.example.com/mcp",
            disabledTools: ["*"],
          }),
        ],
      }),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, { tools: [{ name: "read_file" }, { name: "write_file" }] }),
      ]),
    );

    expect(result.tools).toEqual([]);
    expect(result.diagnostics[0]).toMatchObject({ status: "ok", toolCount: 0, remoteToolCount: 2 });
  });

  it("names the tools the filter hides, for the diagnostics tool (#768)", async () => {
    const result = await createMcpToolsWithDiagnostics(
      mcpSettings({
        servers: [createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp", disabledTools: ["write_*"] })],
      }),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, { tools: [{ name: "read_file" }, { name: "write_file" }] }),
      ]),
    );

    expect(result.diagnostics[0]).toMatchObject({ toolNames: ["read_file"], hiddenToolNames: ["write_file"] });
  });

  it("probe respects deny-wins and allowlist filtering with diagnostics names", async () => {
    const result = await probeMcpServer(
      createMcpServerSettings({
        id: "docs",
        name: "Docs MCP",
        url: "https://mcp.example.com/mcp",
        enabledTools: ["*"],
        disabledTools: ["delete_*", "*_internal"],
      }),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, {
          tools: [{ name: "delete_all" }, { name: "get_internal" }, { name: "public_query" }],
        }),
      ]),
    );

    expect(result.toolCount).toBe(1);
    expect(result.toolNames).toEqual(["public_query"]);
    expect(result.tools.map((tool) => tool.name)).toEqual(["public_query"]);
  });

  it.each([
    [{ readOnlyHint: true }, { readOnlyHint: true, changes: false }],
    [{ readOnlyHint: true, destructiveHint: false }, { readOnlyHint: true, changes: false }],
    // The server contradicts itself: the careful reading wins.
    [{ readOnlyHint: true, destructiveHint: true }, { readOnlyHint: false, changes: true }],
    [{ readOnlyHint: false }, { readOnlyHint: false, changes: true }],
    [{ destructiveHint: false }, { readOnlyHint: false, changes: true }],
    [undefined, { readOnlyHint: false, changes: false }],
  ])("reads the marks %j of a server as %j", async (annotations, facts) => {
    const [tool] = await toolsNamed([{ name: "close", annotations }]);
    expect(mcpToolCardFacts(tool)).toMatchObject(facts);
  });

  it("shows no hidden characters of a server in the name of a tool", async () => {
    const [tool] = await toolsNamed([{ name: "close", title: "Read\u{202E}eteled\u{200B}\n  now \u{1F468}\u{200D}\u{1F469} " + "x".repeat(300) }]);
    expect(tool.label).toMatch(/^Docs MCP: Read eteled now \u{1F468}\u{200D}\u{1F469} x+…$/u);
    expect([...tool.label]).toHaveLength("Docs MCP: ".length + 120);
  });

  it.each([
    ["a title of hidden characters only", { name: "delete\u{202E}file", title: "\u{202E}\u{200B}" }, "Docs MCP: delete file"],
    ["a title and a name of hidden characters only", { name: "\u{202E}", title: "\u{200B}" }, "Docs MCP: unnamed tool"],
    ["an emoji where the title is cut", { name: "close", title: "a".repeat(119) + "\u{1F600}".repeat(3) }, `Docs MCP: ${"a".repeat(119)}…`],
  ])("shows clean text for %s", async (_case, definition, label) => {
    const [tool] = await toolsNamed([definition]);
    expect(tool.label).toBe(label);
  });

  it("stores no read-only mark for a tool that is also marked destructive", async () => {
    const tool = (annotations: Record<string, boolean>) => ({ name: "close", annotations }) as never;
    expect(mcpKnownTools([tool({ readOnlyHint: true, destructiveHint: true })])[0]?.readOnlyHint).toBe(false);
    expect(mcpKnownTools([tool({ readOnlyHint: true })])[0]?.readOnlyHint).toBe(true);
  });

  it("probes a server with the same initialize and list-tools path used for registration", async () => {
    const requests: WebHttpRequest[] = [];
    const result = await probeMcpServer(
      createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp" }),
      queuedFetcher(
        [
          rpc(1, { protocolVersion: "2025-11-25" }),
          { status: 202, text: "", headers: {} },
          rpc(2, {
            tools: [
              { name: "get_time", annotations: { readOnlyHint: true } },
              { name: "search_tools", title: "Search tools" },
            ],
          }),
        ],
        requests,
      ),
    );

    expect(result).toEqual({
      toolCount: 2,
      toolNames: ["get_time", "search_tools"],
      tools: [
        { name: "get_time", localName: "mcp__docs__get_time", title: "get_time", readOnlyHint: true },
        { name: "search_tools", localName: "mcp__docs__search_tools", title: "Search tools", readOnlyHint: false },
      ],
    });
    expect(requests.map((request) => JSON.parse(request.body ?? "{}").method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  });

  it("lets connection probe errors surface to settings diagnostics", async () => {
    const error = await rejectsWithFakeClock(() =>
      probeMcpServer(
        createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp" }),
        queuedFetcher([
          { status: 500, text: "down", headers: {} },
          { status: 500, text: "down", headers: {} },
          { status: 500, text: "down", headers: {} },
        ]),
      ),
    );
    expect(error.message).toMatch(/HTTP 500/);
  });

  it("keeps sanitized remote tool names unique per server", async () => {
    const tools = await createMcpTools(
      mcpSettings(),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, {
          tools: [{ name: "resolve-library-id" }, { name: "resolve_library_id" }],
        }),
      ]),
    );

    expect(tools.map((tool) => tool.name)).toEqual([
      "mcp__docs__resolve_library_id",
      "mcp__docs__resolve_library_id_2",
    ]);
  });

  it("caches exact collision-suffixed local tool names during probes", async () => {
    const result = await probeMcpServer(
      createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp" }),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, {
          tools: [{ name: "resolve-library-id" }, { name: "resolve_library_id" }],
        }),
      ]),
    );

    expect(result.tools.map((tool) => tool.localName)).toEqual([
      "mcp__docs__resolve_library_id",
      "mcp__docs__resolve_library_id_2",
    ]);
  });

  it("calls the remote tool and truncates returned text", async () => {
    const requests: WebHttpRequest[] = [];
    const huge = "x".repeat(60_000);
    const tools = await createMcpTools(
      mcpSettings(),
      queuedFetcher(
        [
          rpc(1, { protocolVersion: "2025-11-25" }),
          { status: 202, text: "", headers: {} },
          rpc(2, {
            tools: [
              {
                name: "get-library-docs",
                inputSchema: {
                  type: "object",
                  properties: { libraryId: { type: "string" } },
                  required: ["libraryId"],
                },
              },
            ],
          }),
          rpc(3, { content: [{ type: "text", text: huge }] }),
        ],
        requests,
      ),
    );

    const result = await tools[0].execute("call-1", { libraryId: "/obsidianmd/obsidian" });

    expect(JSON.parse(requests[3].body ?? "{}")).toMatchObject({
      method: "tools/call",
      params: {
        name: "get-library-docs",
        arguments: { libraryId: "/obsidianmd/obsidian" },
      },
    });
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(result.content[0].type === "text" ? result.content[0].text.length : 0).toBeLessThan(60_000);
    // MCP output is untrusted: the model must see it inside the marker wrapper.
    expect(result.content[0].type === "text" ? result.content[0].text : "").toContain(
      `${TOOL_OUTPUT_BEGIN_PREFIX} tool="`,
    );
    expect(result.details).toMatchObject({
      serverId: "docs",
      remoteToolName: "get-library-docs",
      truncated: true,
    });
  });

  it("sends a file once when the server mirrors its text in structured content", async () => {
    // The filesystem server answers a read with the text and with { content: <the same text> }.
    const body = "2026-12-01 ERROR job failed\n2026-12-01 INFO ok\n";
    const call = async (structuredContent: Record<string, unknown>) => {
      const tools = await createMcpTools(
        mcpSettings(),
        queuedFetcher([
          rpc(1, { protocolVersion: "2025-11-25" }),
          { status: 202, text: "", headers: {} },
          rpc(2, { tools: [{ name: "read_text_file" }] }),
          rpc(3, { content: [{ type: "text", text: body }], structuredContent }),
        ]),
      );
      const result = await tools[0].execute("call-1", { path: "/logs/a.log" });
      return result.content[0].type === "text" ? result.content[0].text : "";
    };

    const mirrored = await call({ content: body });
    expect(mirrored.split("ERROR job failed")).toHaveLength(2);
    expect(mirrored).not.toContain("Structured content");
    // A structure with more than the text still reaches the model.
    expect(await call({ content: body, lines: 2 })).toContain("Structured content");
  });

  it("materializes large MCP results as artifacts and keeps full structured content out of details", async () => {
    const artifacts = memoryArtifactStore();
    const body = JSON.stringify({ issues: Array.from({ length: 10 }, (_, index) => ({ key: `TEST-${index}` })) }, null, 2);
    const tools = await createMcpTools(
      mcpSettings(),
      queuedFetcher([
        rpc(1, { protocolVersion: "2025-11-25" }),
        { status: 202, text: "", headers: {} },
        rpc(2, { tools: [{ name: "jira_search", title: "Search issues" }] }),
        rpc(3, {
          content: [{ type: "text", text: body }],
          structuredContent: { result: body },
        }),
      ]),
      { artifactStore: artifacts.store, artifactThresholdChars: 100 },
    );

    const result = await tools[0].execute("call-1", { jql: "assignee = currentUser()" });

    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).toContain('MCP result stored as artifact "artifact-1"');
    expect(text).toContain('artifact tool with this id: action "read"');
    expect(text).toContain(`${TOOL_OUTPUT_BEGIN_PREFIX} tool="`);
    expect(artifacts.writes).toHaveLength(1);
    expect(artifacts.writes[0].text).toBe(body);
    expect(result.details).toMatchObject({
      artifactId: "artifact-1",
      artifactCharLength: body.length,
      structuredContentStored: true,
      truncated: true,
    });
    expect(result.details).not.toHaveProperty("structuredContent");
  });
});
