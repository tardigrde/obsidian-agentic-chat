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
  const normalizedPattern = pattern.trim();
  if (!normalizedPattern) return true;
  if (options.regex) return createLineMatcher(normalizedPattern, options)(path);
  if (hasGlobCharacters(normalizedPattern)) {
    return globToRegExp(normalizedPattern).test(path);
  }
  return path.toLowerCase().includes(normalizedPattern.toLowerCase());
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
  const stack: boolean[] = [false];
  let inClass = false;
  let escaped = false;
  const quantified = (at: number): boolean => {
    const char = pattern[at];
    if (char === "*" || char === "+" || char === "?") return true;
    return char === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(at));
  };
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      stack.push(false);
      if (pattern[index + 1] === "?") {
        const marker = pattern[index + 2];
        if (marker === "<" && pattern[index + 3] !== "=" && pattern[index + 3] !== "!") {
          const end = pattern.indexOf(">", index + 3);
          index = end >= 0 ? end : index + 2;
        } else if (marker === "<") {
          index += 3;
        } else {
          index += 2;
        }
      }
      continue;
    }
    if (char === ")") {
      const hadQuantifier = stack.pop() ?? false;
      if (stack.length === 0) continue;
      const next = index + 1;
      // A lazy/possessive marker is punctuation after a quantifier, not a quantifier itself.
      const groupQuantified = quantified(next);
      if (hadQuantifier && groupQuantified) return true;
      if (hadQuantifier || groupQuantified) stack[stack.length - 1] = true;
      continue;
    }
    if (quantified(index)) {
      // A quantifier following `(` as group syntax is handled above; mark its atom's group.
      if (stack.length > 0) stack[stack.length - 1] = true;
    }
  }
  return false;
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
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, flags);
    } catch (error) {
      // The pattern comes from the model; surface a clear error instead of
      // letting a raw SyntaxError bubble out of the grep tool.
      const reason = (error as Error).message.replace(/^Invalid regular expression:\s*/, "");
      throw new Error(`Invalid regular expression: ${reason}`, { cause: error });
    }
    if (unsafeRegexPattern(pattern)) return () => false;
    return (line) => regex.test(line);
  }
  const needle = options.caseSensitive ? pattern : pattern.toLowerCase();
  return (line) => {
    const haystack = options.caseSensitive ? line : line.toLowerCase();
    return haystack.includes(needle);
  };
}

function hasGlobCharacters(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(REGEX_SPECIAL_CHARS, String.raw`\$&`)
    .replaceAll(String.raw`\*`, ".*")
    .replaceAll(String.raw`\?`, ".");
  return new RegExp(`^${escaped}$`, "i");
}
