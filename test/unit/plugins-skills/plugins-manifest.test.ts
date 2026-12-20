import { describe, expect, it } from "vitest";
import {
  AGENT_PLUGINS_MCP_SCHEMA_ID,
  AGENT_PLUGINS_SCHEMA_ID,
  isSingleExecutableToken,
  slugifyPluginName,
  validCwdForm,
  validateMcpConfig,
  validateMcpUrl,
  validatePluginManifest,
  validatePluginName,
} from "../../../src/plugins/manifest";
import { isLoopbackHost } from "../../../src/utils/host-policy";

const MINIMAL_MANIFEST = JSON.stringify({
  $schema: AGENT_PLUGINS_SCHEMA_ID,
  name: "my-plugin",
});

function mcpDoc(servers: Record<string, unknown>): string {
  return JSON.stringify({ $schema: AGENT_PLUGINS_MCP_SCHEMA_ID, mcpServers: servers });
}

describe("packages that declare a newer Agent Plugins 1.x", () => {
  const plugin11 = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
  const mcp11 = "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json";

  it("loads a 1.1 plugin.json, and refuses a 2.0 one", () => {
    expect(validatePluginManifest(JSON.stringify({ $schema: plugin11, name: "my-plugin" })).fatal).toBeNull();
    const two = validatePluginManifest(JSON.stringify({ $schema: plugin11.replace("1.1.0", "2.0.0"), name: "my-plugin" }));
    expect(two.fatal).toMatch(/unsupported Agent Plugins schema/);
  });

  it("loads a 1.1 mcp.json with fields this client does not know, and warns", () => {
    const raw = JSON.stringify({
      $schema: mcp11,
      futureTopLevel: {},
      mcpServers: { docs: { type: "streamable-http", url: "https://mcp.example.com/mcp", timeoutMs: 5000 } },
    });
    const result = validateMcpConfig(raw, AGENT_PLUGINS_MCP_SCHEMA_ID);
    expect(result.ok).toBe(true);
    expect(result.servers[0]?.problems).toEqual([]);
    expect(result.reports.map((report) => report.severity)).toEqual(["warning", "warning"]);
  });

  it("keeps the 1.0.0 rules: an unknown server field in a 1.0.0 file is an error (likely a typo)", () => {
    const raw = mcpDoc({ docs: { type: "streamable-http", url: "https://mcp.example.com/mcp", header: {} } });
    const result = validateMcpConfig(raw, AGENT_PLUGINS_MCP_SCHEMA_ID);
    expect(result.servers[0]?.problems.join(" ")).toMatch(/unknown or misplaced field "header"/);
  });
});

describe("validatePluginManifest", () => {
  it("accepts a minimal manifest", () => {
    const result = validatePluginManifest(MINIMAL_MANIFEST);
    expect(result.fatal).toBeNull();
    expect(result.manifest?.name).toBe("my-plugin");
  });

  it("accepts the full manifest shape", () => {
    const result = validatePluginManifest(
      JSON.stringify({
        $schema: AGENT_PLUGINS_SCHEMA_ID,
        name: "acme.tools",
        version: "1.2.0",
        description: "Tools",
        author: { name: "A", email: "a@b.c", url: "https://x" },
        homepage: "https://x",
        repository: "https://y",
        license: "MIT",
        keywords: ["a", "b"],
        extensions: { "com.example.client": { setting: true } },
      }),
    );
    expect(result.fatal).toBeNull();
    expect(result.manifest?.extensions?.["com.example.client"]).toEqual({ setting: true });
  });

  it("rejects non-JSON content", () => {
    const result = validatePluginManifest("not json {");
    expect(result.fatal).toMatch(/not valid JSON/);
    expect(result.manifest).toBeNull();
  });

  it("rejects a non-object manifest", () => {
    expect(validatePluginManifest('["a"]').fatal).toMatch(/not valid JSON/);
  });

  it("rejects missing $schema", () => {
    const result = validatePluginManifest(JSON.stringify({ name: "x" }));
    expect(result.fatal).toMatch(/\$schema/);
  });

  it("rejects an unsupported $schema version", () => {
    const result = validatePluginManifest(
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/0.9.0/plugin.schema.json", name: "x" }),
    );
    expect(result.fatal).toMatch(/unsupported Agent Plugins schema/);
  });

  it("rejects missing or invalid name", () => {
    expect(validatePluginManifest(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID })).fatal).toMatch(/name/);
    expect(
      validatePluginManifest(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "My-Plugin" })).fatal,
    ).toMatch(/name/);
  });

  it("rejects wrong-typed known fields as fatal", () => {
    const result = validatePluginManifest(
      JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "x", version: 42 }),
    );
    expect(result.fatal).toMatch(/version/);
  });

  it("reports and ignores unknown top-level fields", () => {
    const result = validatePluginManifest(
      JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "x", surprise: true }),
    );
    expect(result.fatal).toBeNull();
    expect(result.reports.some((report) => report.message.includes("Unknown top-level field"))).toBe(true);
  });

  it("reports and ignores a non-object extensions field", () => {
    const result = validatePluginManifest(
      JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "x", extensions: "nope" }),
    );
    expect(result.fatal).toBeNull();
    const extensionReports = result.reports.filter((report) => report.message.includes("extensions"));
    expect(extensionReports).toHaveLength(1);
  });

  it("accepts an author object with extra fields and keeps the known fields", () => {
    const result = validatePluginManifest(
      JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "x", author: { name: "A", extra: "b" } }),
    );
    expect(result.fatal).toBeNull();
    expect(result.manifest?.author).toEqual({ name: "A" });
  });

  it("A11-M21: accepts a newer author object with extra fields, keeping the name", () => {
    const result = validatePluginManifest(
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "x",
        author: { name: "A", handle: "@a" },
      }),
    );
    expect(result.fatal).toBeNull();
    expect(result.manifest?.author?.name).toBe("A");
  });

  it("A11-M21: accepts an author array, keeping the first readable name", () => {
    const result = validatePluginManifest(
      JSON.stringify({
        $schema: AGENT_PLUGINS_SCHEMA_ID,
        name: "x",
        author: [{ name: "A", handle: "@a" }, { name: "B" }],
      }),
    );
    expect(result.fatal).toBeNull();
    expect(result.manifest?.author?.name).toBe("A");
  });

  it("A11-M21: an author shape it cannot read is a warning, not a fatal error", () => {
    const result = validatePluginManifest(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "x", author: 42 }));
    expect(result.fatal).toBeNull();
    expect(result.manifest?.name).toBe("x");
    expect(result.reports).toContainEqual({ severity: "warning", message: 'plugin.json "author" is not understood; it was ignored.' });
  });

  it("A11-M21: accepts a string author as the author name", () => {
    const result = validatePluginManifest(
      JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_ID, name: "x", author: "A" }),
    );
    expect(result.fatal).toBeNull();
    expect(result.manifest?.author?.name).toBe("A");
  });

  it("does not reject merely-invalid metadata values (semver/URL/email)", () => {
    const result = validatePluginManifest(
      JSON.stringify({
        $schema: AGENT_PLUGINS_SCHEMA_ID,
        name: "x",
        version: "not-semver",
        homepage: "not-a-url",
        license: "not-spdx",
      }),
    );
    expect(result.fatal).toBeNull();
  });
});

describe("validatePluginName", () => {
  it.each([
    ["my-plugin", true],
    ["acme.tools", true],
    ["lint3r", true],
    ["a", true],
    ["My-Plugin", false],
    ["-start", false],
    ["has--double", false],
    ["too.many..dots", false],
    ["", false],
    ["a".repeat(65), false],
  ])("validates %s -> %s", (name, expected) => {
    expect(validatePluginName(name)).toBe(expected);
  });
});

describe("slugifyPluginName", () => {
  it("slugifies a user server name into a valid plugin name", () => {
    expect(validatePluginName(slugifyPluginName("Internal Tools MCP"))).toBe(true);
    expect(slugifyPluginName("Internal Tools MCP")).toBe("internal-tools-mcp");
  });

  it("falls back to a safe default when nothing survives", () => {
    expect(slugifyPluginName("!!!")).toBe("plugin");
  });
});

describe("validateMcpConfig", () => {
  it("accepts a valid streamable-http server", () => {
    const result = validateMcpConfig(
      mcpDoc({ "deployment-api": { type: "streamable-http", url: "https://deploy.example.com/mcp" } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.ok).toBe(true);
    expect(result.servers[0]?.transport).toBe("streamable-http");
    expect(result.servers[0]?.problems).toEqual([]);
  });

  it("accepts headers and validates them", () => {
    const result = validateMcpConfig(
      mcpDoc({ s: { type: "streamable-http", url: "https://x.example/mcp", headers: { "X-Tenant": "public" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.ok).toBe(true);
    expect(result.servers[0]?.headers).toEqual({ "X-Tenant": "public" });
  });

  it("flags duplicate header names under different casing", () => {
    const result = validateMcpConfig(
      mcpDoc({ s: { type: "streamable-http", url: "https://x.example/mcp", headers: { "X-T": "a", "x-t": "b" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.servers[0]?.problems.join(" ")).toMatch(/repeated under different casing/);
  });

  it("rejects a client-managed authorization header", () => {
    const result = validateMcpConfig(
      mcpDoc({ s: { type: "streamable-http", url: "https://x.example/mcp", headers: { Authorization: "Bearer x" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.servers[0]?.problems.join(" ")).toMatch(/authorization.*managed by the client/);
  });

  it("rejects framing headers but allows cookie and warns on soft-managed protocol headers", () => {
    const framing = validateMcpConfig(
      mcpDoc({ s: { type: "streamable-http", url: "https://x.example/mcp", headers: { "Transfer-Encoding": "chunked" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(framing.servers[0]?.problems.join(" ")).toMatch(/transfer-encoding.*managed by the client/);

    const cookieOk = validateMcpConfig(
      mcpDoc({ s: { type: "streamable-http", url: "https://x.example/mcp", headers: { Cookie: "session=abc" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(cookieOk.servers[0]?.problems).toEqual([]);

    const soft = validateMcpConfig(
      mcpDoc({ s: { type: "streamable-http", url: "https://x.example/mcp", headers: { "Content-Type": "text/xml" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(soft.servers[0]?.problems).toEqual([]);
    expect(soft.reports.some((report) => report.severity === "warning" && report.message.includes("content-type"))).toBe(true);
  });

  it("rejects a mismatched $schema version", () => {
    const result = validateMcpConfig(mcpDoc({}), "https://agent-plugins.org/schemas/0.9.0/mcp.schema.json");
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not match/);
  });

  it("rejects unknown top-level fields", () => {
    const result = validateMcpConfig(JSON.stringify({ $schema: AGENT_PLUGINS_MCP_SCHEMA_ID, mcpServers: {}, extra: 1 }), AGENT_PLUGINS_MCP_SCHEMA_ID);
    expect(result.ok).toBe(false);
  });

  it("rejects non-object mcpServers", () => {
    const result = validateMcpConfig(JSON.stringify({ $schema: AGENT_PLUGINS_MCP_SCHEMA_ID, mcpServers: [] }), AGENT_PLUGINS_MCP_SCHEMA_ID);
    expect(result.ok).toBe(false);
  });

  it("accepts an empty mcpServers object", () => {
    const result = validateMcpConfig(mcpDoc({}), AGENT_PLUGINS_MCP_SCHEMA_ID);
    expect(result.ok).toBe(true);
    expect(result.servers).toEqual([]);
  });

  it("isolates invalid entries and keeps valid ones", () => {
    const result = validateMcpConfig(
      mcpDoc({
        good: { type: "streamable-http", url: "https://ok.example/mcp" },
        bad: { type: "streamable-http", url: "ftp://nope" },
      }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.ok).toBe(true);
    expect(result.servers.find((server) => server.key === "good")?.problems).toEqual([]);
    expect(result.servers.find((server) => server.key === "bad")?.problems.length).toBeGreaterThan(0);
  });

  it("skips stdio entries as unsupported, not invalid", () => {
    const result = validateMcpConfig(
      mcpDoc({ local: { type: "stdio", command: "./bin/server", args: ["--data", "${PLUGIN_DATA}/x"], env: { CONFIG: "${PLUGIN_ROOT}/config.json" }, cwd: "${PLUGIN_ROOT}" } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.ok).toBe(true);
    expect(result.servers[0]?.problems).toEqual([]);
    expect(result.reports.some((report) => report.message.includes("stdio"))).toBe(true);
  });

  it("flags reserved env variables in stdio entries", () => {
    const result = validateMcpConfig(
      mcpDoc({ local: { type: "stdio", command: "./bin", env: { PLUGIN_ROOT: "/x" } } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.servers[0]?.problems.join(" ")).toMatch(/PLUGIN_ROOT/);
  });

  it("flags shell-command stdio entries", () => {
    const result = validateMcpConfig(
      mcpDoc({ local: { type: "stdio", command: "npx -y @foo/bar" } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.servers[0]?.problems.join(" ")).toMatch(/single executable token/);
  });

  it("skips sse entries as unsupported", () => {
    const result = validateMcpConfig(
      mcpDoc({ legacy: { type: "sse", url: "https://x.example/sse" } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.ok).toBe(true);
    expect(result.reports.some((report) => report.message.includes("sse"))).toBe(true);
  });

  it("rejects an entry with a field from another variant", () => {
    const result = validateMcpConfig(
      mcpDoc({ weird: { type: "streamable-http", url: "https://x.example/mcp", command: "./bin" } }),
      AGENT_PLUGINS_MCP_SCHEMA_ID,
    );
    expect(result.servers[0]?.problems.join(" ")).toMatch(/command/);
  });
});

describe("validateMcpUrl", () => {
  it("accepts https URLs", () => {
    expect(validateMcpUrl("https://mcp.example.com/mcp")).toBeNull();
  });

  it("accepts http only for loopback hosts", () => {
    expect(validateMcpUrl("http://localhost:3000/mcp")).toBeNull();
    expect(validateMcpUrl("http://127.0.0.1:8080/mcp")).toBeNull();
    expect(validateMcpUrl("http://[::1]:3000/mcp")).toBeNull();
    expect(validateMcpUrl("http://mcp.example.com/mcp")).toMatch(/https/);
    // A port does not make plain http to a public host acceptable.
    expect(validateMcpUrl("http://mcp.example.com:8080/mcp")).toMatch(/https/);
  });

  it("rejects user info, fragments, and non-http schemes", () => {
    expect(validateMcpUrl("https://user:pass@x.example/mcp")).toMatch(/user information/);
    expect(validateMcpUrl("https://x.example/mcp#frag")).toMatch(/fragment/);
    expect(validateMcpUrl("ftp://x.example/mcp")).toMatch(/http/);
    expect(validateMcpUrl("not a url")).toMatch(/valid absolute URL/);
  });

  it("rejects https to cloud-metadata and link-local hosts", () => {
    expect(validateMcpUrl("https://169.254.169.254/mcp")).toMatch(/link-local|cloud-metadata|non-routable/);
    expect(validateMcpUrl("https://[fe80::1]:443/mcp")).toMatch(/link-local|cloud-metadata|non-routable/);
    expect(validateMcpUrl("https://0.0.0.0/mcp")).toMatch(/link-local|cloud-metadata|non-routable/);
  });

  it("still allows https to loopback and private LAN hosts (IPv4 + IPv6 ULA)", () => {
    expect(validateMcpUrl("https://localhost:8443/mcp")).toBeNull();
    expect(validateMcpUrl("https://127.0.0.1:8443/mcp")).toBeNull();
    expect(validateMcpUrl("https://10.0.0.5/mcp")).toBeNull();
    expect(validateMcpUrl("https://192.168.1.10/mcp")).toBeNull();
    expect(validateMcpUrl("https://[fd00::1]:8443/mcp")).toBeNull();
  });
});

describe("transport helpers", () => {
  it("isSingleExecutableToken", () => {
    expect(isSingleExecutableToken("./bin/server")).toBe(true);
    expect(isSingleExecutableToken("npx")).toBe(true);
    expect(isSingleExecutableToken("npx -y pkg")).toBe(false);
  });

  it("validCwdForm", () => {
    expect(validCwdForm("./data")).toBe(true);
    expect(validCwdForm("${PLUGIN_ROOT}")).toBe(true);
    expect(validCwdForm("${PLUGIN_DATA}/db")).toBe(true);
    expect(validCwdForm("data")).toBe(false);
    expect(validCwdForm("../escape")).toBe(false);
  });

  it("isLoopbackHost", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.255.1.2")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("mcp.example.com")).toBe(false);
    // A name that only starts like a loopback address is a remote host.
    expect(isLoopbackHost("127.evil.example")).toBe(false);
    expect(isLoopbackHost("1270.0.0.1")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.nip.io")).toBe(false);
  });
});
