import { fnv1a32 } from "../utils/hash";
import { contextSections } from "../agent/prompt-context";
import { FOLDER_PREFIX } from "./autocomplete";
/** A literal text slice the user attached from the editor context menu. */
export interface TextContextAttachment {
  type: "text";
  id: string;
  label: string;
  text: string;
  sourcePath?: string;
  /** Where the text sits in `sourcePath`, 1-based and inclusive. */
  lines?: LineRange;
}

export interface LineRange {
  from: number;
  to: number;
}

/** Composer context attachment: either a vault path/folder token or inline text. */
export type ContextAttachment = string | TextContextAttachment;

export interface TextContextAttachmentInput {
  text: string;
  sourcePath?: string;
  lines?: LineRange;
}

/** The lines an editor selection covers (editor positions are 0-based). */
export function selectedLines(from: { line: number; ch: number }, to: { line: number; ch: number }): LineRange {
  // A selection that ends at column 0 does not include that line's text.
  const last = to.ch === 0 && to.line > from.line ? to.line - 1 : to.line;
  return { from: from.line + 1, to: last + 1 };
}

function lineSpan(lines: LineRange): string {
  return lines.from === lines.to ? `${lines.from}` : `${lines.from}-${lines.to}`;
}

/** Keep selected text context bounded; larger selections are truncated visibly. */
export const MAX_TEXT_CONTEXT_CHARS = 12_000;

export function isTextContextAttachment(entry: ContextAttachment): entry is TextContextAttachment {
  return typeof entry !== "string" && entry.type === "text";
}

export function createTextContextAttachment(input: TextContextAttachmentInput): TextContextAttachment {
  const text = input.text.trim();
  const source = input.sourcePath?.trim() || undefined;
  const lines = source ? input.lines : undefined;
  const span = lines ? lineSpan(lines) : "";
  let label = "Selection";
  if (source) label = lines ? `${source}:${span}` : `${source} selection`;
  return {
    type: "text",
    id: `selection:${source ?? "editor"}:${span}:${hashText(text)}`,
    label,
    text,
    sourcePath: source,
    lines,
  };
}

/** Stable key for deduping attachment chips. */
export function contextAttachmentKey(entry: ContextAttachment): string {
  return isTextContextAttachment(entry) ? entry.id : entry;
}

/** Human label for chips and sent-message attachment summaries. */
export function contextAttachmentLabel(entry: ContextAttachment): string {
  return isTextContextAttachment(entry) ? entry.label : entry;
}

export function textContextSection(entry: TextContextAttachment, restricted: boolean): string {
  const where = entry.lines ? ` (lines ${lineSpan(entry.lines)})` : "";
  const source = entry.sourcePath ? ` from "${entry.sourcePath}"${where}` : "";
  if (restricted) {
    return `Selected text${source} is in a restricted (ignore-listed) location; its contents are withheld.`;
  }
  const clipped = entry.text.length > MAX_TEXT_CONTEXT_CHARS;
  const body = clipped ? entry.text.slice(0, MAX_TEXT_CONTEXT_CHARS) : entry.text;
  const note = clipped ? `\n\n[Selected text truncated at ${MAX_TEXT_CONTEXT_CHARS} characters.]` : "";
  return `Selected text${source}:\n\n${body}${note}`;
}

function hashText(text: string): string {
  return fnv1a32(text, { codePoints: true }).toString(36);
}

const ATTACHED = /^(?:(Contents of note|Folder listing for|Note|Selected text from) "([^"\n]+)"(?: \(lines ([\d-]+)\))?|Selected text(?::\n| is in a restricted))/;

/** What a stored prompt says was attached, as the message label showed it when it was sent. */
export function attachmentsNamedIn(prompt: string): string[] {
  return contextSections(prompt).flatMap((section) => {
    const head = ATTACHED.exec(section);
    if (!head) return [];
    const [, kind, path, lines] = head;
    if (kind === undefined) return ["Selection"];
    if (kind === "Folder listing for") return [`${FOLDER_PREFIX}${path}`];
    if (kind !== "Selected text from") return [path];
    return [lines ? `${path}:${lines}` : `${path} selection`];
  });
}
