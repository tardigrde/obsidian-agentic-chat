import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { REDACTED_VALUE, redactText } from "../privacy/redaction";
import type { IgnoreMatcher } from "../vault/ignore";
import { buildDoctorReport, type DoctorInput } from "./doctor-report";

/**
 * The `/doctor` report as text for the model (the `diagnostics` tool). It goes
 * to the model provider, so it holds less than the panel: no secret, no URL
 * past the host (servers put keys in the path and the query), and no private
 * path. It adds the names of the MCP tools the user's filter hides.
 */
export interface DoctorForModelOptions {
  /** Secret values the settings hold now, longest first. */
  secrets: readonly string[];
  isIgnored: IgnoreMatcher;
  /** Vault file paths; a private one is cut from error text that names it. */
  vaultPaths: () => readonly string[];
  /** When plugins and MCP servers were last loaded. */
  loadedAt: string | null;
}

const PRIVATE_PATH = "[private path]";
const MAX_VALUE_CHARS = 2_000;
/** A shorter path part is a route (`mcp`, `sse`, `v1`), unless it mixes in a digit. */
const URL_KEY_PATTERN = /^(?:.{8,}|(?=.*\d).{4,})$/su;
const MIN_PASSWORD_CHARS = 4;
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s"'<>/?#\\]*@)?([^\s"'<>/?#\\@]+)[^\s"'<>]*/gi;

/** The model has its own tool list, and raw event names do not explain a problem. */
const SKIPPED_SECTIONS: ReadonlySet<string> = new Set(["Tools", "Debug"]);
/** The session file is in the plugin folder, which no tool can read; its name or id says nothing about a problem. */
const SKIPPED_ROWS: ReadonlySet<string> = new Set(["Session", "File"]);

export function doctorReportForModel(input: DoctorInput, options: DoctorForModelOptions): string {
  // What is in an ignored folder is counted, not listed.
  const plugins = input.plugins
    .filter((plugin) => plugin.builtin || !options.isIgnored(plugin.rootPath))
    .map((plugin) => ({ ...plugin, skills: plugin.skills.filter((skill) => !skill.filePath || !options.isIgnored(skill.filePath)) }));
  const privatePlugins = input.plugins.length - plugins.length;
  const report = buildDoctorReport({ ...input, plugins });
  const sections = report.sections
    .filter((section) => !SKIPPED_SECTIONS.has(section.title))
    .map((section) => ({ ...section, rows: section.rows.filter(([key]) => !SKIPPED_ROWS.has(key)) }));
  const servers = input.diagnostics.resources.mcpServers;
  const cut = privateCutter(
    [...report.problems.flatMap((problem) => [problem.text, problem.fix]), ...report.notes, ...sections.flatMap((section) => section.rows.flat())],
    { ...options, secrets: [...options.secrets, ...servers.flatMap((server) => urlKeys(server.url, server.serverName))] },
  );
  // Cut by value first: a pattern or a length limit could split a secret, and the rest would no longer match.
  const value = (text: string): string => redactText(cut(text), { maxLength: MAX_VALUE_CHARS, redactHighEntropy: true }).replace(/[\r\n]+/g, " ");
  // The label stays as it is: `MCP auth: <name>` would read as a secret. The name after it is free text.
  const rowKey = (key: string): string => key.replace(/^(MCP \w+: )?([\s\S]*)$/, (_all, label: string | undefined, name: string) => (label ?? "") + value(name));
  const rows = (entries: ReadonlyArray<[string, string]>): string[] => entries.map(([key, text]) => `- ${rowKey(key)}: ${value(text)}`);

  const lines = [
    report.problems.length === 0 ? "Status: no problems found." : `Status: ${report.problems.length} problem(s).`,
    ...report.problems.map((problem) => `- ${problem.severity}: ${value(problem.text)} Fix: ${value(problem.fix)}`),
    "",
    `Plugins and MCP servers as loaded at ${options.loadedAt ?? "(not loaded yet)"}. They load again when the user sends the next message, so a fix shows then, not in this turn.`,
    "",
    "## Overview",
    ...rows(report.essentials),
    ...report.notes.map((note) => `- Note: ${value(note)}`),
    ...(privatePlugins > 0 ? [`- Note: ${privatePlugins} agent plugin(s) in an ignored folder are not shown.`] : []),
  ];
  for (const section of sections) lines.push("", `## ${section.title} (${value(section.summary)})`, ...rows(section.rows));
  const hidden = servers.filter((server) => server.hiddenToolNames?.length);
  if (hidden.length > 0) {
    lines.push("", "## MCP tools the user's filter hides", ...rows(hidden.map((server) => [server.serverName, (server.hiddenToolNames ?? []).join(", ")])));
  }
  return lines.join("\n");
}

/** Cuts what is known by value: private vault paths the report names, secrets, and everything in a URL but its host. */
function privateCutter(texts: readonly string[], options: DoctorForModelOptions): (text: string) => string {
  const paths = privatePathPatterns(texts.join("\n"), options);
  // Longest first: a short value inside a long one would leave the rest of the long one.
  const secrets = [...options.secrets].sort(longestFirst);
  return (text) => {
    let output = text;
    for (const secret of secrets) output = output.replaceAll(secret, REDACTED_VALUE);
    output = output.replace(URL_PATTERN, "$1$2").normalize("NFC");
    for (const path of paths) output = output.replace(path, `$1${PRIVATE_PATH}`);
    return output;
  };
}

const longestFirst = (left: string, right: string): number => right.length - left.length;
const foldPath = (text: string): string => text.normalize("NFC").toLowerCase().replace(/[\\/]+/g, "/");
const foldedName = (path: string): string => foldPath(path.slice(path.lastIndexOf("/") + 1));
/** A note in a folder can be named without `.md`; at the root that would be a plain word. */
const noteForm = (path: string): string => (path.includes("/") ? path.replace(/\.md$/i, "") : path);
/** `a/b/c.md` gives `a/` and `a/b/`. */
const parentFolders = (path: string): string[] => [...path.matchAll(/\//g)].map((slash) => path.slice(0, slash.index + 1));

/**
 * One pattern for each private path the text names. An error can spell a path
 * in its own way (case, slashes, no `.md`) or give only the file name or the
 * folder. A file name that a public file has too stays: it tells nothing.
 */
function privatePathPatterns(text: string, options: DoctorForModelOptions): RegExp[] {
  const folded = foldPath(text);
  const named = (form: string): boolean => folded.includes(foldPath(form));
  const paths = options.vaultPaths();
  const notes = paths.filter((path) => named(noteForm(path)) && options.isIgnored(path)).map(noteForm);
  const folders = [...new Set(paths.flatMap(parentFolders))].filter((folder) => named(folder) && options.isIgnored(folder.slice(0, -1)));
  const withNamedFile = paths.filter((path) => folded.includes(foldedName(path)));
  const publicNames = new Set(withNamedFile.filter((path) => !options.isIgnored(path)).map(foldedName));
  const names = withNamedFile.map(foldedName).filter((name) => !publicNames.has(name));
  return [...new Set([...notes, ...folders, ...names])].sort(longestFirst).map(pathPattern);
}

function pathPattern(form: string): RegExp {
  const parts = form.normalize("NFC").split("/").map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  return new RegExp(`(^|[^\\p{L}\\p{N}])${parts.join("[\\\\/]+")}(?:\\.md)?`, "giu");
}

/** The parts of a server URL that can be a key: a server's error text may quote them without the host. */
function urlKeys(value: string, serverName: string): string[] {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return [];
  }
  const query = url.search.slice(1).split("&").map((pair) => pair.slice(pair.indexOf("=") + 1));
  const parts = withDecoded([...url.pathname.split("/"), url.username, ...query]).concat(...url.searchParams.values());
  return [
    ...parts.filter((part) => URL_KEY_PATTERN.test(part) && !serverName.includes(part)),
    ...withDecoded([url.password]).filter((part) => part.length >= MIN_PASSWORD_CHARS),
  ];
}

/** Each part as the URL has it, and as a server reads it. */
function withDecoded(parts: readonly string[]): string[] {
  return parts.flatMap((part) => {
    try {
      return [part, decodeURIComponent(part)];
    } catch {
      return [part];
    }
  });
}

/**
 * The error of the run before this one. The agent clears its error when a run
 * starts, so inside a turn the report would never show why the last one failed.
 */
export function previousRunError(messages: readonly AgentMessage[]): string | null {
  let inThisRun = true;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // A user message right after a tool result is a steer into the same run.
    if (message.role === "user") inThisRun &&= messages[index - 1]?.role === "toolResult";
    else if (!inThisRun && message.role === "assistant") return message.stopReason === "error" ? (message.errorMessage ?? null) : null;
  }
  return null;
}
