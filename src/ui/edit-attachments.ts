import { createTextContextAttachment, type ContextAttachment, type LineRange } from "./context-attachments";
import { CONTEXT_CLOSING, CONTEXT_OPENING, SECTION_SEPARATOR } from "../agent/prompt-context";

const OPENING = `${CONTEXT_OPENING}\n\n`;
const CLOSING = `\n${CONTEXT_CLOSING}`;
const SECTION_BOUNDARY = new RegExp(
  String.raw`${SECTION_SEPARATOR}(?=(?:Folder listing for|Contents of note|Note|Selected text)\b)`,
  "g",
);
const TRUNCATED = /\n\n\[Selected text truncated at \d+ characters\.\]$/;

function unescapeSection(text: string): string {
  return text
    .replaceAll("\n\n\\---\n\n", SECTION_SEPARATOR)
    .replaceAll("<\\/context>", "</context>")
    .replaceAll("<\\context>", "<context>")
    .replaceAll("F\\ocus:", "Focus:")
    .replaceAll("\\\\", "\\");
}

function selectionLines(from: string | undefined, to: string | undefined): LineRange | undefined {
  if (!from) return undefined;
  const start = Number(from);
  const end = Number(to ?? from);
  return Number.isFinite(start) && Number.isFinite(end) ? { from: start, to: end } : undefined;
}

function restoreSection(section: string): ContextAttachment | null {
  const folder = /^Folder listing for "([^"\n]+)"/.exec(section);
  if (folder) return `folder:${folder[1]}`;
  if (/^(?:Contents of note|Note) "[^"\n]+"/.test(section)) {
    const path = /^(?:Contents of note|Note) "([^"\n]+)"/.exec(section)?.[1];
    return path ?? null;
  }
  if (!section.startsWith("Selected text")) return null;
  const head = /^Selected text(?: from "([^"\n]+)"(?: \(lines (\d+)(?:-(\d+))?\))?)?/.exec(section);
  const sourcePath = head?.[1];
  const lines = selectionLines(head?.[2], head?.[3]);
  if (section.includes(" is in a restricted (ignore-listed) location")) {
    return createTextContextAttachment({ text: "", sourcePath, lines });
  }
  const split = section.indexOf(":\n\n");
  if (split < 0) return null;
  const body = unescapeSection(section.slice(split + 3).replace(TRUNCATED, "")).trim();
  return createTextContextAttachment({ text: body, sourcePath, lines });
}

/** Rebuild composer attachments from the context block of a sent user message (A06-M11). */
export function restoreTurnAttachments(text: string): ContextAttachment[] {
  const start = text.indexOf(OPENING);
  const end = text.indexOf(CLOSING, start);
  if (start !== 0 || end < 0) return [];
  const restored: ContextAttachment[] = [];
  for (const section of text.slice(OPENING.length, end).split(SECTION_BOUNDARY)) {
    const entry = restoreSection(section);
    if (entry !== null) restored.push(entry);
  }
  return restored;
}
