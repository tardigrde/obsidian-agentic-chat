import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFilesystemMcpServer, writeExternalFiles, type FilesystemMcpServer } from "../../scripts/eval/filesystem-mcp";

async function rpc(url: string, id: number, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(data ? data.slice(5) : text) as Record<string, unknown>;
}

describe("eval filesystem MCP server", () => {
  let server: FilesystemMcpServer;
  beforeAll(async () => {
    server = await startFilesystemMcpServer();
    await rpc(server.url, 1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  }, 30_000);
  afterAll(async () => {
    await server?.close();
  });

  it("serves only the read tools", async () => {
    const result = (await rpc(server.url, 2, "tools/list")).result as { tools: Array<{ name: string }> };
    const names = result.tools.map((tool) => tool.name);
    expect(names).toContain("read_text_file");
    expect(names).not.toContain("write_file");
    expect(names).not.toContain("edit_file");
  });

  it("serves the files of the current run only", async () => {
    await writeExternalFiles(server.root, { "old.txt": "from the last run" });
    await writeExternalFiles(server.root, { "logs/api.log": "ERROR timeout\n" });
    const read = async (path: string) =>
      JSON.stringify(await rpc(server.url, 3, "tools/call", { name: "read_text_file", arguments: { path: `${server.root}/${path}` } }));
    expect(await read("logs/api.log")).toContain("ERROR timeout");
    expect(existsSync(`${server.root}/old.txt`)).toBe(false);
  });

  it("removes its folder when it closes", async () => {
    const other = await startFilesystemMcpServer();
    await other.close();
    expect(existsSync(other.root)).toBe(false);
  }, 30_000);
});
