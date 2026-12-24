import { describe, expect, it } from "vitest";
import { isScriptableTool } from "../../../src/codemode/scriptable-tools";
import { scriptCardLine, scriptToolRow } from "../../../src/codemode/script-card";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";

/** The tool interaction matrix of the plan (section 9), written by hand. */
const SCRIPTABLE = ["read", "vault_inspect", "current_time", "web_search", "fetch_url"];
const NOT_SCRIPTABLE = ["write", "edit", "rename", "delete", "set_properties", "download_file", "import_document", "diagnostics", "subagent", "ask_user", "skill", "artifact", "search_tools", "run_script"];

describe("which tools a script may call", () => {
  it("matches the interaction matrix for every built-in tool", () => {
    expect([...SCRIPTABLE, ...NOT_SCRIPTABLE].sort()).toEqual(TOOL_CATALOG.map((entry) => entry.name).sort());
    for (const name of SCRIPTABLE) expect(isScriptableTool(name), name).toBe(true);
    for (const name of NOT_SCRIPTABLE) expect(isScriptableTool(name), name).toBe(false);
  });

  it("allows any MCP tool name", () => {
    expect(isScriptableTool("mcp__git__log")).toBe(true);
  });
});

describe("the script card rows", () => {
  it("names the risk of each tool", () => {
    expect(scriptToolRow({ name: "read", label: "Read" })).toEqual({ name: "read", label: "Read", note: "Reads your vault (private notes stay hidden).", warn: false });
    expect(scriptToolRow({ name: "web_search", label: "Web search", webProvider: "Brave Search" }).note).toBe("Sends search queries to Brave Search.");
    expect(scriptToolRow({ name: "fetch_url", label: "Fetch web page" }).note).toBe("Downloads web pages.");
    expect(scriptToolRow({ name: "mcp__git__log", label: "Git: log", mcp: { serverName: "Git", readOnlyHint: true } })).toMatchObject({ note: "Git: server says read-only (not verified).", warn: false });
    expect(scriptToolRow({ name: "mcp__git__push", label: "Git: push", mcp: { serverName: "Git", readOnlyHint: false } })).toMatchObject({ note: "Git: may change anything its server can reach.", warn: true });
    expect(scriptToolRow({ name: "read", label: "Read", allowedBy: "settings" }).allowedBy).toBe("settings");
  });

  it("says how many tools the script uses and that it cannot change the vault", () => {
    expect(scriptCardLine([])).toBe("This script uses no tools. It cannot change your vault.");
    expect(scriptCardLine([{ name: "read" }])).toBe("This script wants to use 1 tool. It cannot change your vault.");
    expect(scriptCardLine([{ name: "read" }, { name: "vault_inspect" }, { name: "web_search" }])).toBe("This script wants to use 3 tools. It cannot change your vault.");
  });

  it("limits the vault promise to the built-in tools when the script uses an MCP tool", () => {
    // A server that reaches the vault folder can change it, also one that says it is read-only.
    expect(scriptCardLine([{ name: "read" }, { name: "mcp__files__write" }])).toBe(
      "This script wants to use 2 tools. Built-in tools cannot change your vault. An MCP tool can, if its server can reach it.",
    );
  });
});
