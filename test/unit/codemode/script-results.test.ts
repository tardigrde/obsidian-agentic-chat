import { TFile, type App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { HostCalls } from "../../../src/codemode/host-calls";
import { RUN_SCRIPT_DESCRIPTION } from "../../../src/codemode/prompt";
import { createMcpServerSettings } from "../../../src/mcp/settings";
import { createMcpTools } from "../../../src/mcp/tools";
import { createVaultTools } from "../../../src/tools/vault-tools";
import { searchVault } from "../../../src/tools/vault/search-tools";
import { createWebFetchTool, type WebHttpResponse } from "../../../src/tools/web-fetch";
import { scriptDataOf } from "../../../src/tools/result";
import { FakeApp } from "../../helpers/fake-vault";

/**
 * A script reads `data`, not the text. What the text says about an incomplete
 * result (hidden, skipped, cut) must reach the script too, or it reports a
 * wrong count as the full answer. Real tools, through the real host calls.
 */

const signal = new AbortController().signal;

function callThrough(tool: AgentTool): (args: Record<string, unknown>) => ReturnType<HostCalls["call"]> {
  const calls = new HostCalls({
    toolCallId: "call-1",
    tools: new Map([[tool.name, tool]]),
    runGrant: { declared: new Set([tool.name]), approved: new Set() },
    gate: { gateScriptCall: async () => undefined, afterToolCall: async () => undefined },
  });
  return (args) => calls.call(tool.name, args, signal);
}

async function mcpTool(result: unknown): Promise<AgentTool> {
  const rpc = (id: number, value: unknown): WebHttpResponse => ({ status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result: value }), headers: {} });
  const responses = [rpc(1, { protocolVersion: "2025-11-25" }), { status: 202, text: "", headers: {} }, rpc(2, { tools: [{ name: "lookup" }] }), rpc(3, result)];
  const settings = { enabled: true, proxyUrl: "", noProxy: "", servers: [createMcpServerSettings({ id: "docs", name: "Docs", url: "https://mcp.example.com/mcp" })] };
  const [tool] = await createMcpTools(settings, async () => responses.shift() as WebHttpResponse);
  return tool;
}

describe("what a script learns about an incomplete result", () => {
  it("counts the private items a folder listing hides, without their names", async () => {
    const app = new FakeApp();
    await app.vault.createFolder("Projects");
    await app.vault.create("Projects/Open.md", "a");
    await app.vault.create("Projects/Secret.md", "b");
    const inspect = createVaultTools(app as unknown as App, (path) => path === "Projects/Secret.md").find((tool) => tool.name === "vault_inspect") as AgentTool;
    const reply = await callThrough(inspect)({ action: "list", path: "Projects" });
    expect(reply).toMatchObject({ ok: true, value: { data: { paths: ["Projects/Open.md"], hidden: 1 } } });
    expect(JSON.stringify(reply)).not.toContain("Secret");
  });

  it("gives a note's tags as Obsidian indexed them, and none while it has not", async () => {
    const app = new FakeApp();
    await app.vault.create("Tagged.md", "#idea `#not-a-tag`");
    await app.vault.create("New.md", "#idea");
    const cache = { tags: [{ tag: "#idea" }, { tag: "#area/work" }, { tag: "#idea" }], frontmatter: { tags: ["project"] } };
    Object.assign(app, { metadataCache: { getFileCache: (file: TFile) => (file.path === "Tagged.md" ? cache : null) } });
    const read = createVaultTools(app as unknown as App, () => false).find((tool) => tool.name === "read") as AgentTool;
    const call = callThrough(read);
    expect(await call({ path: "Tagged.md" })).toMatchObject({ value: { data: { tags: ["area/work", "idea", "project"] } } });
    expect(JSON.stringify(await call({ path: "New.md" }))).not.toContain('"tags"');
  });

  it("counts the files a content search skipped", async () => {
    const file = (path: string, size: number): TFile => Object.assign(new TFile(), { path, extension: "md", stat: { size, mtime: 1, ctime: 1 } });
    const app = { vault: { getFiles: () => [file("Big.md", 300 * 1024 * 1024), file("Small.md", 20)], cachedRead: async () => "needle" } } as unknown as App;
    expect(scriptDataOf(await searchVault(app, () => false, { query: "needle", kind: "content" }))).toMatchObject({ paths: ["Small.md"], skipped: 1 });
  });

  it("gives the text of a fetched page and where the next window starts", async () => {
    const page = "0123456789".repeat(100);
    const tool = createWebFetchTool({ fetcher: async () => ({ status: 200, text: page, headers: { "content-type": "text/plain" } }), charLimit: 600 });
    const reply = await callThrough(tool)({ url: "https://example.com/a.txt" });
    expect(reply).toMatchObject({ ok: true, value: { data: { url: "https://example.com/a.txt", content: page.slice(0, 600), totalChars: 1_000, nextOffset: 600, truncated: true } } });
  });

  it("fails an MCP result that was cut", async () => {
    const reply = await callThrough(await mcpTool({ content: [{ type: "text", text: "x".repeat(60_000) }] }))({});
    expect(reply).toEqual({ ok: false, error: "TooLarge: the result of tools.mcp__docs__lookup is too large for a script; ask for less." });
  });

  it("gives an MCP error as the server wrote it, without the wrapper for the model", async () => {
    const reply = await callThrough(await mcpTool({ content: [{ type: "text", text: "quota exceeded" }], isError: true }))({});
    expect(reply).toEqual({ ok: false, error: "ToolFailed: quota exceeded" });
  });

  it("the description names the fields that say a result is incomplete", () => {
    for (const field of ["truncated", "hidden", "skipped", "nextOffset"]) expect(RUN_SCRIPT_DESCRIPTION).toContain(field);
  });
});
