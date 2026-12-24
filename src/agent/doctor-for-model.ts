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
/** Shorter path parts (`mcp`, `sse`, `v1`) are routes, not keys. */
const MIN_URL_KEY_CHARS = 8;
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
  const rows = (entries: ReadonlyArray<[string, string]>): string[] => entries.map(([key, text]) => `- ${cut(key)}: ${value(text)}`);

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
  const all = texts.join("\n");
  const longestFirst = (left: string, right: string): number => right.length - left.length;
  // Longest first: a short value inside a long one would leave the rest of the long one.
  const paths = options.vaultPaths().filter((path) => all.includes(path) && options.isIgnored(path)).sort(longestFirst);
  const secrets = [...options.secrets].sort(longestFirst);
  return (text) => {
    let output = text;
    for (const path of paths) output = output.replaceAll(path, PRIVATE_PATH);
    for (const secret of secrets) output = output.replaceAll(secret, REDACTED_VALUE);
    return output.replace(URL_PATTERN, "$1$2");
  };
}

/** The parts of a server URL that can be a key: a server's error text may quote its path without the host. */
function urlKeys(value: string, serverName: string): string[] {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return [];
  }
  return [...url.pathname.split("/"), ...url.search.slice(1).split("&").map((pair) => pair.slice(pair.indexOf("=") + 1)), ...url.searchParams.values()].filter(
    (part) => part.length >= MIN_URL_KEY_CHARS && !serverName.includes(part),
  );
}

/**
 * The error of the run before this one. The agent clears its error when a run
 * starts, so inside a turn the report would never show why the last one failed.
 */
export function previousRunError(messages: readonly AgentMessage[]): string | null {
  let inThisRun = true;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user") inThisRun = false;
    else if (!inThisRun && message.role === "assistant") return message.stopReason === "error" ? (message.errorMessage ?? null) : null;
  }
  return null;
}
