import type { PluginReportItem } from "../plugins/manifest";
import type { IgnoreMatcher } from "../vault/ignore";

export interface ReportSanitizer {
  isIgnored: IgnoreMatcher;
  /** A name from outside: an ignored path is hidden, an address ends at its host, a secret is cut. */
  name: (raw: string) => string;
}

/** What the loader can say about a skill, after its `skills/<name>/SKILL.md`. `{}` is a text from the file. */
const SKILL_REPORTS = [
  " is missing; skill skipped.",
  ': name "{}" must match the skill directory name; skill skipped.',
  ': SKILL.md is missing a "name" frontmatter field. Skill skipped.',
  ': SKILL.md is missing a "description" frontmatter field. Skill skipped.',
  ': SKILL.md "description" must be at most {} characters. Skill skipped.',
  ": Skill name must be 1-64 characters. Skill skipped.",
  ": Skill name must be lowercase. Skill skipped.",
  ": Skill name cannot start or end with a hyphen. Skill skipped.",
  ": Skill name cannot contain consecutive hyphens. Skill skipped.",
  ": Skill name may contain only Unicode letters, numbers, and hyphens. Skill skipped.",
].map(reportFormat);

/** What the loader and the manifest checks can say about a package. A pair: what they say, and what the model reads. */
const PACKAGE_REPORTS = [
  "The folder {} is a leftover from an old version and is ignored. If you edited a skill there, move it to my-skills first; then you can delete the folder.",
  "skills/ exists but is not a directory; skills are disabled for this plugin.",
  'Duplicate package name "{}" (already loaded from {}); not loaded.',
  "plugin.json is not valid JSON.",
  'plugin.json must declare a "$schema" string.',
  ["plugin.json targets unsupported Agent Plugins schema {}", "plugin.json targets an unsupported Agent Plugins schema."],
  'plugin.json "name" must be 1-64 characters of a-z, 0-9, "-" and ".", start and end alphanumeric, with no "--" or "..".',
  'plugin.json "{}" must be a string.',
  'plugin.json "author" is not understood; it was ignored.',
  'plugin.json "extensions" is not an object; it was ignored.',
  'Unknown top-level field "{}" ignored.',
  "mcp.json is not valid JSON.",
  "mcp.json is invalid.",
  "mcp.json exists but is not a file; MCP is disabled for this plugin.",
  "mcp.json exists but could not be read; MCP is disabled for this plugin.",
  'mcp.json must be an object containing only "$schema" and "mcpServers".',
  'mcp.json "mcpServers" must be an object.',
  ['mcp.json "$schema" ({}', 'mcp.json "$schema" does not match the plugin manifest version.'],
  'mcp.json field "{}" is not known to this version; ignored.',
  'mcp.json server "{}" is not an object; skipped.',
  'mcp.json server "{}" is invalid; skipped.',
  ['mcp.json server "{}" has unknown transport type "{}".', 'mcp.json server "{}" has an unknown transport type.'],
  'mcp.json server "{}" uses {}, which this client does not support; skipped.',
  'mcp.json server "{}": unknown or misplaced field "{}" for {}. Ignored.',
  'header "{}" is managed by the client and will be dropped; the entry still loads.',
].map(reportFormat);

interface ReportFormat {
  pattern: RegExp;
  shown: string;
}

function reportFormat(entry: string | string[]): ReportFormat {
  const [said, shown] = typeof entry === "string" ? [entry, entry] : entry;
  const pattern = said.split("{}").map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("([\\s\\S]*)");
  return { pattern: new RegExp(`^${pattern}$`), shown };
}

/** The text of a known report with each slot cleaned; undefined for a report that no format describes. */
function knownReport(formats: readonly ReportFormat[], message: string, sanitize: ReportSanitizer): string | undefined {
  for (const { pattern, shown } of formats) {
    const slots = pattern.exec(message)?.slice(1);
    if (slots) return shown.replaceAll("{}", () => sanitize.name(slots.shift() ?? ""));
  }
  return undefined;
}

/**
 * A loader report as the model may read it. Only the texts above pass, each slot
 * cleaned. A text this list does not know can quote a file, so the model gets a
 * general sentence for it.
 */
export function projectPluginReport(item: PluginReportItem, rootPath: string, sanitize: ReportSanitizer): string {
  const { message } = item;
  const skill = /^skills\/([^/]+)\/SKILL\.md/.exec(message);
  if (skill) return skillReport(message.slice(skill[0].length), skill[0], skill[1], rootPath, sanitize);
  const known = knownReport(PACKAGE_REPORTS, message, sanitize);
  if (known !== undefined) return known;
  return item.severity === "error"
    ? "a configuration error prevented part of this plugin from loading."
    : "a configuration warning was reported.";
}

function skillReport(said: string, file: string, folder: string, rootPath: string, sanitize: ReportSanitizer): string {
  if (sanitize.isIgnored(`${rootPath}/${file}`) || sanitize.isIgnored(file)) return "a skill with an ignored path did not load.";
  const shownFile = `skills/${sanitize.name(folder)}/SKILL.md`;
  // A YAML error quotes lines of the file: only its position stays.
  if (said.startsWith(": frontmatter is not valid YAML")) {
    const position = / at line \d+, column \d+/.exec(said)?.[0] ?? "";
    return `${shownFile}: frontmatter is not valid YAML${position}. Skill skipped.`;
  }
  return shownFile + (knownReport(SKILL_REPORTS, said, sanitize) ?? ": skill did not load.");
}
