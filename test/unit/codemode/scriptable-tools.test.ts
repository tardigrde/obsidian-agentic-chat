import { describe, expect, it } from "vitest";
import { isChangeTool } from "../../../src/codemode/change-list";
import { isScriptableTool } from "../../../src/codemode/scriptable-tools";
import { scriptCardLine, scriptToolRow, sendsNotesLine } from "../../../src/codemode/script-card";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";

/** The tool interaction matrix of the plan (section 9), written by hand. */
const SCRIPTABLE = ["read", "vault_inspect", "current_time", "web_search", "fetch_url", "artifact", "import_document"];
/** These only plan a change; they never run while the program runs. */
const PLANNED = ["write", "edit", "rename", "delete", "set_properties", "download_file"];
const NOT_SCRIPTABLE = ["diagnostics", "subagent", "ask_user", "skill", "search_tools", "run_script"];

describe("which tools a script may call", () => {
  it("matches the interaction matrix for every built-in tool", () => {
    expect([...SCRIPTABLE, ...PLANNED, ...NOT_SCRIPTABLE].sort()).toEqual(TOOL_CATALOG.map((entry) => entry.name).sort());
    for (const name of SCRIPTABLE) expect(isScriptableTool(name), name).toBe(true);
    for (const name of [...PLANNED, ...NOT_SCRIPTABLE]) expect(isScriptableTool(name), name).toBe(false);
    for (const name of PLANNED) expect(isChangeTool(name), name).toBe(true);
    for (const name of [...SCRIPTABLE, ...NOT_SCRIPTABLE]) expect(isChangeTool(name), name).toBe(false);
  });

  it("allows any MCP tool name", () => {
    expect(isScriptableTool("mcp__git__log")).toBe(true);
  });
});

describe("the script card rows", () => {
  it("names the risk of each tool", () => {
    expect(scriptToolRow({ name: "read", label: "Read" })).toEqual({ name: "read", label: "Read", note: "Reads your vault (private notes stay hidden).", warn: false });
    expect(scriptToolRow({ name: "web_search", label: "Web search", webProvider: "Brave Search" }).note).toBe("Sends search queries to Brave Search.");
    expect(scriptToolRow({ name: "import_document", label: "Import document" }).note).toBe("Reads documents of your vault and keeps their text in the plugin's storage.");
    expect(scriptToolRow({ name: "artifact", label: "Artifact" }).note).toBe("Reads text the plugin stored before.");
    expect(scriptToolRow({ name: "fetch_url", label: "Fetch web page" }).note).toBe("Downloads web pages.");
    expect(scriptToolRow({ name: "mcp__git__log", label: "Git: log", mcp: { serverName: "Git", readOnlyHint: true, changes: false } })).toMatchObject({ note: "Git: server says read-only (not verified).", warn: false });
    expect(scriptToolRow({ name: "mcp__git__push", label: "Git: push", mcp: { serverName: "Git", readOnlyHint: false, changes: false } })).toMatchObject({ note: "Git: may change anything its server can reach.", warn: true });
    expect(scriptToolRow({ name: "mcp__git__push", label: "Git: push", mcp: { serverName: "Git", readOnlyHint: false, changes: true } })).toMatchObject({ note: "Git: changes things there. Its calls are sent after the script.", warn: true });
    expect(scriptToolRow({ name: "read", label: "Read", allowedBy: "settings" }).allowedBy).toBe("settings");
  });

  it("warns when document or stored text meets a tool that sends data out", () => {
    const row = (name: string) => scriptToolRow({ name, label: name });
    for (const source of ["import_document", "artifact"]) expect(sendsNotesLine([row(source), row("fetch_url")]), source).toContain("through: fetch_url.");
    expect(sendsNotesLine([row("import_document"), row("artifact")])).toBeNull();
  });

  it("says how many tools the script uses and that it cannot change the vault", () => {
    expect(scriptCardLine([])).toBe("This script uses no tools. It cannot change your vault.");
    expect(scriptCardLine([{ name: "read" }])).toBe("This script wants to use 1 tool. It cannot change your vault.");
    expect(scriptCardLine([{ name: "read" }, { name: "vault_inspect" }, { name: "web_search" }])).toBe("This script wants to use 3 tools. It cannot change your vault.");
  });

  it("says that the user sees the changes of a script first, and what an MCP tool can do before that", () => {
    expect(scriptCardLine([{ name: "edit" }])).toBe("This script wants to use 1 tool. You see its changes before they are made, unless your settings allow them.");
    expect(scriptCardLine([{ name: "edit" }, { name: "mcp__files__write" }])).toContain("An MCP tool can change your vault at once, if its server can reach it.");
  });

  it("limits the vault promise to the built-in tools when the script uses an MCP tool", () => {
    // A server that reaches the vault folder can change it, also one that says it is read-only.
    expect(scriptCardLine([{ name: "read" }, { name: "mcp__files__write" }])).toBe(
      "This script wants to use 2 tools. Built-in tools cannot change your vault. An MCP tool can, if its server can reach it.",
    );
  });
});
