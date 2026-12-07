/**
 * Structure-only copy of a session JSONL (plan B4, owner 2026-12-07): the
 * owner's real sessions become an upgrade fixture with every piece of text
 * replaced. Kept: entry types, ids and parent links, roles, numbers, booleans,
 * timestamps, model and provider ids, tool names, and enum fields. Every other
 * string becomes `text-<length>`, so lengths stay realistic and no word stays.
 */

/** Keys whose string values are enums or ids, never user text. */
const KEEP = new Set([
  "type",
  "role",
  "id",
  "timestamp",
  "createdAt",
  "version",
  "pluginVersion",
  "provider",
  "model",
  "modelId",
  "api",
  "stopReason",
  "thinkingLevel",
  "toolName",
  "category",
  "action",
  "decision",
  "kind",
]);

/** Ids that link entries; other ids (provider generation, MCP server) trace the account. */
const LINK_IDS = new Set(["parentId", "toolCallId", "firstKeptEntryId", "childId", "dispatchId"]);

function keepString(key, parent) {
  if (KEEP.has(key) || LINK_IDS.has(key)) return true;
  // A tool call's name is the tool; a session_info name is the user's title.
  return key === "name" && parent?.type === "toolCall";
}

/** An MCP tool name names the user's server: keep only the tool. */
function anonymizeTool(name) {
  const match = /^mcp__.+__([^_].*)$/.exec(name);
  return match ? `mcp__server__${match[1]}` : name;
}

/** Tags the code finds in text (src/agent/compaction.ts): kept around the replaced text. */
const MARKERS = ["conversation-summary"];

function replaceText(value) {
  for (const tag of MARKERS) {
    const match = new RegExp(String.raw`<${tag}>([\s\S]*)</${tag}>`).exec(value);
    if (match) return `<${tag}>text-${match[1].length}</${tag}>`;
  }
  return `text-${value.length}`;
}

function scrub(value, key, parent) {
  if (typeof value === "string") {
    if (key === undefined || !keepString(key, parent)) return replaceText(value);
    return key === "name" || key === "toolName" ? anonymizeTool(value) : value;
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, undefined, undefined));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, scrub(child, childKey, value)]));
  }
  return value;
}

/** @param {string} text a session JSONL @returns {string} the structure-only copy */
export function sanitizeSessionText(text) {
  return `${text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.stringify(scrub(JSON.parse(line), undefined, undefined)))
    .join("\n")}\n`;
}

// CLI: node scripts/lib/sanitize-session.mjs <session.jsonl> <out.jsonl>
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    console.error("usage: node scripts/lib/sanitize-session.mjs <session.jsonl> <out.jsonl>");
    process.exit(2);
  }
  writeFileSync(output, sanitizeSessionText(readFileSync(input, "utf8")));
}
