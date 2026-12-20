import type { SlashCommand } from "./commands";

/** Attachment entries for folders carry this prefix; bare paths are files. */
export const FOLDER_PREFIX = "folder:";

/** Cap suggestions so the menu (and large vaults) stay manageable. */
const MAX_ITEMS = 50;

/** Bound a mention token so it stays a plausible path, not an ever-growing query. */
const MAX_MENTION_TOKEN = 50;
const MAX_MENTION_SPACES = 3;
const MAX_SUBREF_MENTION_TOKEN = 120;
const MAX_SUBREF_MENTION_SPACES = 10;

export type AcKind = "command" | "skill" | "mention";

export interface AcItem {
  kind: AcKind;
  /** Display label, e.g. "/new", a skill name, or a note basename. */
  label: string;
  /** Secondary text: a description or a path. */
  detail: string;
  /** Lucide icon name for `setIcon`. */
  icon: string;
  /** Opaque value consumed by `resolve` (command name, skill name, attach entry). */
  value: string;
  /** Mention only: typed text after the note name that stays in the composer. */
  rest?: string;
}

export interface AcQuery {
  kind: AcKind;
  /** [start, end] character range in the input occupied by the trigger token. */
  range: [number, number];
  /** Partial text after the trigger character (matched case-insensitively). */
  query: string;
}

export interface MentionCandidate {
  path: string;
  type: "file" | "folder";
  /** Display name; defaults to the last path segment. */
  name?: string;
}

export interface AcContext {
  commands: SlashCommand[];
  skills: Array<{ name: string; description: string }>;
  files: MentionCandidate[];
}

export interface AcResolution {
  text: string;
  caret: number;
  /** When set, the chosen item is an attachment to add (mention completion). */
  attach?: string;
}

/**
 * Decide whether the caret sits inside an autocompletable token.
 *
 * - `^/word` (no space yet) → command menu.
 * - `/skill <partial>` (first arg) → skill menu.
 * - `@partial` preceded by start-of-line or whitespace → mention menu. The token
 *   may contain spaces so multi-word paths (e.g. `@200 Resources`) match; it ends
 *   only at a newline. Picking a candidate or pressing Escape closes the menu, and
 *   a query that matches nothing simply yields an empty (hidden) menu.
 *
 * Returns null when nothing should open. Only text *before* the caret matters;
 * the range it reports is what `resolve` replaces.
 */
export function detectQuery(text: string, caret: number): AcQuery | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const end = before.length;

  const command = /^\/(\S*)$/.exec(before);
  if (command) return { kind: "command", range: [0, end], query: command[1] };

  const skill = /^\/skill\s+(\S*)$/.exec(before);
  if (skill) return { kind: "skill", range: [end - skill[1].length, end], query: skill[1] };

  const at = before.lastIndexOf("@");
  if (at >= 0 && (at === 0 || /\s/.test(before[at - 1]))) {
    const token = before.slice(at + 1);
    // Allow spaces (multi-word paths) but bound the token: stop at a line break,
    // and cap length/spaces so an `@` early in ordinary prose doesn't keep an
    // ever-growing query running the O(files) mention scan on every keystroke.
    const spaces = (token.match(/ /g) ?? []).length;
    const hasSubref = /[#^]/.test(token);
    const maxToken = hasSubref ? MAX_SUBREF_MENTION_TOKEN : MAX_MENTION_TOKEN;
    const maxSpaces = hasSubref ? MAX_SUBREF_MENTION_SPACES : MAX_MENTION_SPACES;
    if (!/[\r\n]/.test(token) && token.length <= maxToken && spaces <= maxSpaces) {
      return { kind: "mention", range: [at, end], query: token };
    }
  }
  return null;
}

/** Position of `query` in `text` (case-insensitive); -1 when absent. Lower = earlier = better. */
function matchScore(query: string, text: string): number {
  if (!query) return 0;
  // NFC on both sides: a name stored decomposed (macOS) must match a composed query.
  return text.normalize("NFC").toLowerCase().indexOf(query.normalize("NFC").toLowerCase());
}

interface Scored<T> {
  item: T;
  score: number;
}

function rank<T>(items: Scored<T>[]): T[] {
  return items
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score)
    .slice(0, MAX_ITEMS)
    .map((entry) => entry.item);
}

/** Produce ranked suggestions for a detected query. */
export function suggest(query: AcQuery, context: AcContext): AcItem[] {
  if (query.kind === "command") return suggestCommands(query.query, context.commands, context.skills);
  if (query.kind === "skill") return suggestSkills(query.query, context.skills);
  return suggestMentions(query.query, context.files);
}

/** Best (lowest, earliest) match score across several candidate strings; -1 if none match. */
function bestMatchScore(query: string, candidates: string[]): number {
  const scores = candidates.map((text) => matchScore(query, text)).filter((n) => n >= 0);
  return scores.length > 0 ? Math.min(...scores) : -1;
}

function suggestCommands(
  query: string,
  commands: SlashCommand[],
  skills: Array<{ name: string; description: string }>,
): AcItem[] {
  const scoredCommands = commands.map((command): Scored<AcItem> => {
    const argsPart = command.args ? ` ${command.args}` : "";
    return {
      score: bestMatchScore(query, [command.name]),
      item: {
        kind: "command",
        label: `/${command.name}${argsPart}`,
        detail: command.description,
        icon: "terminal",
        value: command.name,
      },
    };
  });

  // Skills are first-class slash commands: `/daily` runs the daily-note skill.
  // A skill whose name collides with a built-in command is omitted here (the
  // command wins); it stays reachable via `/skill <name>`.
  const reserved = new Set(commands.map((command) => command.name.toLowerCase()));
  const scoredSkills = skills
    .filter((skill) => !reserved.has(skill.name.toLowerCase()))
    .map((skill): Scored<AcItem> => ({
      score: matchScore(query, skill.name),
      item: {
        kind: "command",
        label: `/${skill.name}`,
        detail: skill.description,
        icon: "sparkles",
        value: skill.name,
      },
    }));

  return rank([...scoredCommands, ...scoredSkills]);
}

function suggestSkills(query: string, skills: Array<{ name: string; description: string }>): AcItem[] {
  const scored = skills.map((skill): Scored<AcItem> => ({
    score: matchScore(query, skill.name),
    item: { kind: "skill", label: skill.name, detail: skill.description, icon: "sparkles", value: skill.name },
  }));
  return rank(scored);
}

function suggestMentions(query: string, files: MentionCandidate[]): AcItem[] {
  const parsed = parseMentionQuery(query);
  const scored = files.map((file): Scored<AcItem> => {
    const name = file.name ?? file.path.split("/").pop() ?? file.path;
    const literal = file.type === "file" ? literalNameMatch(query, [file.path, name]) : undefined;
    // Match on the basename first; fall back to the full path so "folder/note" works.
    let score = parsed.suffix && file.type === "folder" ? -1 : bestMatchScore(parsed.lookup, [name, file.path]);
    let suffix = file.type === "file" ? parsed.suffix : "";
    let rest = file.type === "file" ? parsed.rest : "";
    if (literal) {
      score = 0;
      suffix = literal.suffix;
      rest = literal.rest;
    }
    const item: AcItem = {
      kind: "mention",
      label: `${name}${suffix}`,
      detail: `${file.path}${suffix}`,
      icon: file.type === "folder" ? "folder" : "file-text",
      value: file.type === "folder" ? `${FOLDER_PREFIX}${file.path}` : `${file.path}${suffix}`,
    };
    if (rest) item.rest = rest;
    return { score, item };
  });
  return rank(scored);
}

/**
 * A note whose own name has "#" or "^" ("n#2.md"): when the query starts with
 * that name, the name is not cut at its "#". After it comes a heading or block
 * suffix, or prose that stays in the composer.
 */
function literalNameMatch(query: string, names: string[]): { suffix: string; rest: string } | undefined {
  // NFC on both sides; compare lower case but slice the original text (PR746-N6).
  const typed = query.normalize("NFC");
  const lowered = typed.toLowerCase();
  for (const candidate of names) {
    if (!/[#^]/.test(candidate)) continue;
    const canonical = candidate.normalize("NFC");
    const loweredName = canonical.toLowerCase();
    // A part-typed name ("n#2" of "n#2.md") is the note itself, not a heading of "n".
    if (loweredName.startsWith(lowered)) return { suffix: "", rest: "" };
    if (lowered.startsWith(loweredName)) {
      const after = sliceAfterLowerPrefix(typed, loweredName);
      if (after === undefined) continue;
      if (!after) return { suffix: "", rest: "" };
      if (after.startsWith("^")) return splitBlockReference(after);
      if (after.startsWith("#")) return { suffix: after.trim(), rest: "" };
      if (/^\s/.test(after)) return { suffix: "", rest: after };
      continue;
    }
    // A part-typed name followed by prose ("rg2/n#2 quote it") is the note plus the prose (PR746-N5).
    const space = typed.search(/\s/);
    if (space > 0) {
      const head = typed.slice(0, space).toLowerCase();
      if (loweredName.startsWith(head)) return { suffix: "", rest: typed.slice(space) };
    }
  }
  return undefined;
}

/** Slice `typed` after the prefix whose lower-case form is `loweredPrefix` (lengths can differ, e.g. İ). */
function sliceAfterLowerPrefix(typed: string, loweredPrefix: string): string | undefined {
  let consumed = 0;
  let lowered = "";
  for (const char of typed) {
    lowered += char.toLowerCase();
    consumed += char.length;
    if (lowered.length > loweredPrefix.length) return undefined;
    if (lowered.length === loweredPrefix.length) return lowered === loweredPrefix ? typed.slice(consumed) : undefined;
  }
  return lowered === loweredPrefix ? "" : undefined;
}

/** A block id has no spaces or punctuation: the reference ends there, and the rest stays in the composer. */
function splitBlockReference(after: string): { suffix: string; rest: string } {
  const match = /^\^[A-Za-z0-9_-]*/.exec(after);
  const suffix = match?.[0] ?? "^";
  return { suffix, rest: after.slice(suffix.length) };
}

function parseMentionQuery(query: string): { lookup: string; suffix: string; rest: string } {
  const hash = query.indexOf("#");
  const caret = query.indexOf("^");
  let delimiter: number;
  if (hash === -1) delimiter = caret;
  else if (caret === -1) delimiter = hash;
  else delimiter = Math.min(hash, caret);
  if (delimiter < 0) return { lookup: query, suffix: "", rest: "" };
  const lookup = query.slice(0, delimiter).trimEnd();
  const tail = query.slice(delimiter);
  if (tail.startsWith("^")) {
    const split = splitBlockReference(tail);
    return { lookup, suffix: split.suffix, rest: split.rest };
  }
  return { lookup, suffix: tail.trim(), rest: "" };
}

/** These need a name after them, so choosing one only completes it. */
const NEEDS_NAME = new Set(["skill", "agent"]);

/**
 * Whether Enter or a click on the item runs it at once. Not when text follows
 * the caret: running would take that text along as arguments.
 */
export function runsOnChoose(text: string, query: AcQuery, item: AcItem): boolean {
  return item.kind === "command" && !NEEDS_NAME.has(item.value) && !text.slice(query.range[1]).trim();
}

/**
 * Apply a chosen item to the input, returning the new text + caret position. For
 * mentions the token is stripped and `attach` carries the entry to add as context;
 * for commands/skills the token is filled in with a trailing space.
 */
export function resolve(text: string, query: AcQuery, item: AcItem): AcResolution {
  const before = text.slice(0, query.range[0]);
  const after = text.slice(query.range[1]);

  if (item.kind === "mention") {
    const rest = item.rest ?? "";
    return { text: before + rest + after, caret: before.length + rest.length, attach: item.value };
  }
  const insert = item.kind === "command" ? `/${item.value} ` : `${item.value} `;
  return { text: before + insert + after, caret: before.length + insert.length };
}
