import { redactUrlUserinfo } from "../utils/url";

/** What one tool call works on, in plain words: a row in the chat and a line in an export. */

export function parseArgs(rawArgs: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawArgs) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function textArg(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** `mcp__notion__search` → `notion`. */
export function mcpServerName(name: string): string | null {
  if (!name.startsWith("mcp__")) return null;
  return name.split("__")[1] || null;
}

/** A vault path as Obsidian shows a note: without ".md". Other files keep their extension. */
export function noteDisplayPath(path: string): string {
  return path.replace(/\.md$/i, "") || path;
}

/** The short verb and the argument for one compact row: `Read` + `Meetings/Kickoff`. */
export function stepRowParts(name: string, rawArgs: string): StepRow {
  const parts = stepRowPartsRaw(name, rawArgs);
  // Display only: `path` (the link target) keeps the real file name.
  // The arg is a vault path when the row links one, or for a delete (no link: the file is gone).
  if (!parts.path && name !== "delete") return parts;
  return { ...parts, arg: parts.arg.split(" → ").map(noteDisplayPath).join(" → ") };
}

/** The target of a call for a note that the user may share: no web address in it keeps its sign-in or its query, which can hold a token. */
export function sharedStepTarget(name: string, rawArgs: string): string {
  const args = parseArgs(rawArgs);
  const isNote = targetPath(args) !== "" && !textArg(args.query);
  const isAddress = name === "fetch_url" || (textArg(args.url) !== "" && !isNote);
  const { arg } = stepRowParts(name, rawArgs);
  if (isAddress) return eachWord(arg.trim(), bareAddress);
  return isNote ? eachWord(arg.trim(), (word) => (holdsAddress(word) ? bareAddress(word) : word)) : sharedText(arg.trim());
}

/** The same cut for free text, such as a question and its answer. */
export function sharedText(text: string): string {
  return eachWord(text, (word) => (holdsAddress(word) || mayHoldAddress(word) ? bareAddress(word) : word));
}

function eachWord(text: string, change: (word: string) => string): string {
  return text.split(/(\s+)/).map((word) => change(word)).join("");
}

function holdsAddress(word: string): boolean {
  return /\/\/|https?:/i.test(word) || (word.includes("?") && word.includes("="));
}

/** In free text a lost "?" or "#" costs little and a token costs a lot. A note's path keeps both. */
function mayHoldAddress(word: string): boolean {
  return /[?#@;]/.test(word) && /[./:=]/.test(word);
}

/** Cut by hand and not parsed: a half-written address must lose the same parts. */
function bareAddress(address: string): string {
  // `;jsessionid=` is an old way to put a session in the path.
  const path = address.split(/[?#]|;[\w-]+=/, 1)[0];
  // One word can hold more than one address, so each part after a scheme or "//" loses its sign-in.
  // After the first "/", an "@" alone is a name in a path: `medium.com/@name`.
  return path.split(/(https?:\/*|\/\/)/i).map((part) => part.split("/").map((piece, index) => (index === 0 || /[:,]/.test(piece.slice(0, piece.lastIndexOf("@") + 1)) ? withoutSignIn(piece) : piece)).join("/")).join("");
}

function withoutSignIn(piece: string): string {
  return piece.slice(piece.lastIndexOf("@") + 1);
}

type StepRow = { verb: string; arg: string; path: string };
type Args = Record<string, unknown>;

/** Tools that work on one note, which the row links. */
const NOTE_VERBS: ReadonlyMap<string, string> = new Map([
  ["read", "Read"],
  ["write", "Write"],
  ["edit", "Edit"],
  ["set_properties", "Properties"],
]);

const pathOrUrl = (args: Args): string => textArg(args.path) || textArg(args.url);

/** Tools whose row is a verb and one text, with nothing to link. */
const TEXT_ROWS: ReadonlyMap<string, readonly [verb: string, arg: (args: Args) => string]> = new Map([
  ["get_active_note", ["Read", () => "active note"]],
  ["delete", ["Delete", targetPath]],
  ["fetch_url", ["Fetch", (args) => redactUrlUserinfo(textArg(args.url))]],
  ["web_search", ["Search web", (args) => textArg(args.query)]],
  ["ask_user", ["Ask", (args) => textArg(args.question)]],
  ["run_script", ["Script", (args) => textArg(args.summary)]],
  ["skill", ["Skill", (args) => textArg(args.name)]],
  ["import_document", ["Import", pathOrUrl]],
  ["download_file", ["Download", pathOrUrl]],
  ["subagent", ["Subagent", subagentText]],
]);

const INSPECT_VERBS: ReadonlyMap<string, string> = new Map([
  ["search", "Search"],
  ["list", "List"],
  ["properties", "Properties"],
  ["local_graph", "Links"],
]);

function targetPath(args: Args): string {
  return textArg(args.path) || textArg(args.newPath);
}

/** One row per dispatch: "Subagent  explorer: critique the plan". */
function subagentText(args: Args): string {
  const action = textArg(args.action);
  if (action) return [action, textArg(args.id)].filter(Boolean).join(" ");
  const agent = textArg(args.agent);
  const task = textArg(args.task).replace(/\s+/g, " ");
  return agent && task ? `${agent}: ${task}` : agent || task;
}

function stepRowPartsRaw(name: string, rawArgs: string): StepRow {
  const args = parseArgs(rawArgs);
  const path = targetPath(args);
  const server = mcpServerName(name);
  if (server) return { verb: server, arg: name.split("__").slice(2).join("__"), path: "" };
  const noteVerb = NOTE_VERBS.get(name);
  if (noteVerb) return { verb: noteVerb, arg: path, path };
  const row = TEXT_ROWS.get(name);
  if (row) return { verb: row[0], arg: row[1](args), path: "" };
  if (name === "rename") return { verb: "Rename", arg: [textArg(args.path), textArg(args.newPath)].filter(Boolean).join(" → "), path: textArg(args.newPath) };
  if (name !== "vault_inspect") return { verb: name, arg: "", path: "" };
  const action = textArg(args.action);
  return { verb: INSPECT_VERBS.get(action) ?? "Inspect", arg: textArg(args.query) || path, path: action === "search" ? "" : path };
}
