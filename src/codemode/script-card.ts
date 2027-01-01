import { MCP_TOOL_PREFIX } from "../mcp/tool-names";
import { isChangeTool } from "./change-list";
import { SCRIPT_VAULT_TOOLS } from "./scriptable-tools";

/** What the pre-run card shows for a script: one row per declared tool. */

export interface ScriptToolRow {
  name: string;
  label: string;
  note: string;
  /** The tool may change things outside the vault. */
  warn: boolean;
  /** Why the card does not ask for it: settings or a chat grant allow it already. */
  allowedBy?: "settings" | "chat";
  /** Its calls get their own card after the script, so "Allow in this chat" on this card does not cover it. */
  later?: true;
}

export interface ScriptApprovalPreview {
  summary: string;
  source: string;
  tools: ScriptToolRow[];
  /** The `run_script` row asks too, so "Allow in this chat" also covers the script tool itself. */
  asksItself?: boolean;
}

export interface ScriptToolFacts {
  name: string;
  label: string;
  allowedBy?: "settings" | "chat";
  /** For `web_search`: the configured search provider. */
  webProvider?: string;
  /**
   * For an MCP tool. The marks are the server's claims. The read-only mark never
   * changes a decision; a tool marked as changing something only plans its calls.
   */
  mcp?: { serverName: string; readOnlyHint: boolean; changes: boolean };
}

/** The tools that carry data off the device: what a script puts in their arguments leaves the vault. */
function sendsOut(name: string): boolean {
  return name === "web_search" || name === "fetch_url" || name.startsWith(MCP_TOOL_PREFIX);
}

/** The tools that give a script text of the vault: notes, documents, and text stored from them. */
function readsNotes(name: string): boolean {
  return SCRIPT_VAULT_TOOLS.has(name) || name === "import_document" || name === "artifact";
}

/** A script joins its tools without a card in between, so the card says when notes and a way out meet in one run. */
export function sendsNotesLine(tools: readonly ScriptToolRow[]): string | null {
  const out = tools.filter((tool) => sendsOut(tool.name));
  if (out.length === 0 || !tools.some((tool) => readsNotes(tool.name))) return null;
  return `It can send text from your notes out through: ${out.map((tool) => tool.label).join(", ")}.`;
}

export function scriptToolRow(facts: ScriptToolFacts): ScriptToolRow {
  const { note, warn } = riskNote(facts);
  const later = isChangeTool(facts.name) || facts.mcp?.changes === true;
  return { name: facts.name, label: facts.label, note, warn, ...(facts.allowedBy ? { allowedBy: facts.allowedBy } : {}), ...(later ? { later } : {}) };
}

export function allowedNote(allowedBy: "settings" | "chat"): string {
  return allowedBy === "settings" ? "Allowed by your settings or YOLO mode." : "Allowed in this chat.";
}

/** The vault promise covers the plugin's own tools: an MCP server can reach the vault folder outside the plugin (APPR-16). */
export function scriptCardLine(tools: readonly { name: string }[]): string {
  if (tools.length === 0) return "This script uses no tools. It cannot change your vault.";
  const changes = tools.some((tool) => isChangeTool(tool.name));
  const mcp = tools.some((tool) => tool.name.startsWith(MCP_TOOL_PREFIX));
  return `This script wants to use ${tools.length} ${tools.length === 1 ? "tool" : "tools"}. ${changes ? changesPromise(mcp) : readsPromise(mcp)}`;
}

function changesPromise(mcp: boolean): string {
  const list = "You see its changes before they are made, unless your settings allow them.";
  return mcp ? `${list} An MCP tool can change your vault at once, if its server can reach it.` : list;
}

function readsPromise(mcp: boolean): string {
  return mcp ? "Built-in tools cannot change your vault. An MCP tool can, if its server can reach it." : "It cannot change your vault.";
}

function riskNote(facts: ScriptToolFacts): { note: string; warn: boolean } {
  if (facts.mcp?.changes) return { note: `${facts.mcp.serverName}: changes things there. Its calls are sent after the script.`, warn: true };
  if (facts.mcp) {
    return facts.mcp.readOnlyHint
      ? { note: `${facts.mcp.serverName}: server says read-only (not verified).`, warn: false }
      : { note: `${facts.mcp.serverName}: may change anything its server can reach.`, warn: true };
  }
  if (SCRIPT_VAULT_TOOLS.has(facts.name)) return { note: "Reads your vault (private notes stay hidden).", warn: false };
  if (isChangeTool(facts.name)) return { note: "Plans changes. They are made after the script.", warn: false };
  if (facts.name === "web_search") return { note: `Sends search queries to ${facts.webProvider ?? "the search provider"}.`, warn: false };
  if (facts.name === "import_document") return { note: "Reads documents of your vault and keeps their text in the plugin's storage.", warn: false };
  if (facts.name === "artifact") return { note: "Reads text the plugin stored before.", warn: false };
  if (facts.name === "fetch_url") return { note: "Downloads web pages.", warn: false };
  return { note: "Reads only.", warn: false };
}
