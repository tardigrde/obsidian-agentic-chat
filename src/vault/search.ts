// Adapted from lhr0909/pi-obsidian (Simon Liang), MIT License.
// https://github.com/lhr0909/pi-obsidian
/** Where a hit sits, when it is not plain body text. */
export type GrepZone = "frontmatter" | "code block";

export interface GrepMatch {
  path: string;
  lineNumber: number;
  line: string;
  zone?: GrepZone;
}

export interface GrepOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  maxMatches?: number;
}

const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;

/**
 * Match a vault path by case-insensitive substring or simple `*`/`?` glob, or
 * as a regular expression with `options.regex` (U4 #13: `\.pdf$` found 0
 * files because the flag was ignored for file names).
 */
export function matchesFindPattern(path: string, pattern: string, options: Pick<GrepOptions, "regex" | "caseSensitive"> = {}): boolean {
  const normalizedPattern = pattern.trim().normalize("NFC");
  if (!normalizedPattern) return true;
  const target = path.normalize("NFC");
  if (options.regex) return createLineMatcher(normalizedPattern, options)(target);
  if (hasGlobCharacters(normalizedPattern)) {
    return globToRegExp(normalizedPattern, options.caseSensitive === true).test(target);
  }
  if (options.caseSensitive) return target.includes(normalizedPattern);
  return target.toLowerCase().includes(normalizedPattern.toLowerCase());
}

/** Compile the pattern once, so an invalid regex fails even when no file is searched. */
export function assertValidPattern(pattern: string, options: Pick<GrepOptions, "regex" | "caseSensitive"> = {}): void {
  if (!options.regex) return;
  createLineMatcher(pattern, options);
  if (unsafeRegexPattern(pattern)) {
    throw new Error(
      "Invalid regular expression: nested quantifiers (like (a+)+) can freeze vault search. Simplify the pattern.",
    );
  }
}

/**
 * A nested-quantifier regex (for example `(a+)+$`) can take exponential time
 * on one long line, blocking the renderer with no Stop check in between. The
 * tool refuses it at entry; direct callers get no matches instead of a hang.
 */
export function unsafeRegexPattern(pattern: string): boolean {
  const state = { stack: [false], inClass: false, escaped: false };
  let index = 0;
  while (index < pattern.length) {
    const next = scanRegexChar(pattern, index, state);
    if (next < 0) return true;
    index = next;
  }
  return false;
}

interface RegexScanState {
  stack: boolean[];
  inClass: boolean;
  escaped: boolean;
}

function scanRegexChar(pattern: string, index: number, state: RegexScanState): number {
  const char = pattern[index] ?? "";
  if (state.escaped) {
    state.escaped = false;
    return index + 1;
  }
  if (char === "\\") {
    state.escaped = true;
    return index + 1;
  }
  if (state.inClass) {
    if (char === "]") state.inClass = false;
    return index + 1;
  }
  if (char === "[") {
    state.inClass = true;
    return index + 1;
  }
  if (char === "(") return openRegexGroup(pattern, index, state.stack);
  if (char === ")") return closeRegexGroup(pattern, index, state.stack);
  if (isRegexQuantifier(pattern, index) && state.stack.length > 0) state.stack[state.stack.length - 1] = true;
  return index + 1;
}

function isRegexQuantifier(pattern: string, at: number): boolean {
  const char = pattern[at];
  if (char === "*" || char === "+" || char === "?") return true;
  if (char !== "{") return false;
  const match = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(at));
  return match !== null;
}

function openRegexGroup(pattern: string, start: number, stack: boolean[]): number {
  stack.push(false);
  if (pattern[start + 1] !== "?") return start + 1;
  const marker = pattern[start + 2];
  const after = start + 3;
  if (marker === "<" && pattern[start + 3] !== "=" && pattern[start + 3] !== "!") {
    const end = pattern.indexOf(">", start + 3);
    return end >= 0 ? end + 1 : start + 3;
  }
  return marker === "<" ? after + 1 : after;
}

function closeRegexGroup(pattern: string, index: number, stack: boolean[]): number {
  const hadQuantifier = stack.pop() ?? false;
  if (stack.length === 0) return index + 1;
  const groupQuantified = isRegexQuantifier(pattern, index + 1);
  if (hadQuantifier && groupQuantified) return -1;
  if (hadQuantifier || groupQuantified) stack[stack.length - 1] = true;
  return index + 1;
}

export function grepContent(
  path: string,
  content: string,
  pattern: string,
  options: GrepOptions = {},
): GrepMatch[] {
  const matcher = createLineMatcher(pattern, options);
  const matches: GrepMatch[] = [];
  const maxMatches = options.maxMatches ?? 100;
  if (!(maxMatches > 0)) return matches;
  const lines = content.split(/\r?\n/);
  const zones = lineZones(lines);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!matcher(line)) continue;
    const zone = zones[index];
    matches.push(zone ? { path, lineNumber: index + 1, line, zone } : { path, lineNumber: index + 1, line });
    if (matches.length >= maxMatches) break;
  }
  return matches;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** Obsidian's frontmatter delimiter: `---` at column 0 (an indented one sits inside a YAML block). */
const FRONTMATTER_FENCE = /^---[ \t]*\r?$/;

/**
 * The zone of each line: frontmatter (a `---` block that opens on line 1) or a
 * fenced code block (CommonMark: the closing fence uses the same character and
 * is at least as long). Fence lines count as code.
 */
function lineZones(lines: readonly string[]): Array<GrepZone | undefined> {
  const zones = Array.from<GrepZone | undefined>({ length: lines.length });
  let start = 0;
  if (FRONTMATTER_FENCE.test(lines[0] ?? "")) {
    const end = lines.findIndex((line, index) => index > 0 && FRONTMATTER_FENCE.test(line));
    if (end > 0) {
      zones.fill("frontmatter", 0, end + 1);
      start = end + 1;
    }
  }
  let fence: string | null = null;
  for (let index = start; index < lines.length; index += 1) {
    const marker = FENCE.exec(lines[index] ?? "")?.[1];
    if (fence === null) {
      if (marker) {
        fence = marker;
        zones[index] = "code block";
      }
      continue;
    }
    zones[index] = "code block";
    const closes = marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && (lines[index] ?? "").trim() === marker;
    if (closes) fence = null;
  }
  return zones;
}

export function formatGrepMatches(matches: GrepMatch[], truncated: boolean): string {
  if (matches.length === 0) return truncated ? "[Matches truncated.]" : "No matches.";
  const body = matches
    .map((match) => `${match.path}:${match.lineNumber}${match.zone ? ` (${match.zone})` : ""}: ${match.line}`)
    .join("\n");
  return truncated ? `${body}\n\n[Matches truncated.]` : body;
}

function createLineMatcher(pattern: string, options: GrepOptions): (line: string) => boolean {
  if (options.regex) {
    const flags = options.caseSensitive ? "" : "i";
    const normalizedPattern = pattern.normalize("NFC");
    let regex: RegExp;
    try {
      regex = new RegExp(normalizedPattern, flags);
    } catch (error) {
      // The pattern comes from the model; surface a clear error instead of
      // letting a raw SyntaxError bubble out of the grep tool.
      const reason = (error as Error).message.replace(/^Invalid regular expression:\s*/, "");
      throw new Error(`Invalid regular expression: ${reason}`, { cause: error });
    }
    if (unsafeRegexPattern(normalizedPattern)) return () => false;
    // The note can be NFD while the pattern is NFC: compare one form.
    return (line) => regex.test(line.normalize("NFC"));
  }
  const needle = (options.caseSensitive ? pattern : pattern.toLowerCase()).normalize("NFC");
  return (line) => {
    const normalized = line.normalize("NFC");
    const haystack = options.caseSensitive ? normalized : normalized.toLowerCase();
    return haystack.includes(needle);
  };
}

function hasGlobCharacters(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function globToRegExp(pattern: string, caseSensitive = false): RegExp {
  const escaped = pattern
    .replace(REGEX_SPECIAL_CHARS, String.raw`\$&`)
    .replaceAll(String.raw`\*`, ".*")
    .replaceAll(String.raw`\?`, ".");
  return new RegExp(`^${escaped}$`, caseSensitive ? "" : "i");
}
