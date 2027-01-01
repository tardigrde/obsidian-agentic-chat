import { TFile, type App } from "obsidian";
import { sha256HexAsync } from "../utils/sha256";
import { findVaultEntry } from "../vault/path-lookup";

/**
 * What the agent left behind, for the undo's compare: a SHA-256 of the body,
 * or `unknown` when it could not be predicted (never revert blind). Absent on
 * an old-session entry, which keeps the legacy behavior.
 */
export type UndoAfter = { kind: "body"; sha256: string; length: number } | { kind: "unknown" };

/** A cryptographic digest, not the 32-bit log fingerprint: this decides whether to overwrite a user's note. */
export async function bodyAfter(body: string | Uint8Array<ArrayBuffer>): Promise<UndoAfter> {
  const sha256 = await sha256HexAsync(body);
  return sha256 === null ? { kind: "unknown" } : { kind: "body", sha256, length: body.length };
}

/**
 * A note whose links Obsidian can rewrite when a file moves. Obsidian writes the
 * form that is unique at that moment, so moving the file back does not give the
 * old text back: the undo must hold it.
 */
export interface LinkedNote {
  path: string;
  /** The text before the rename. Absent once the rename is known to have left it alone. */
  before?: string;
  after?: UndoAfter;
}

/** Obsidian's canvas plugin updates a canvas on its own, about half a second after the rename. */
const CANVAS_WAIT_MS = 2_000;
const CANVAS_POLL_MS = 50;

/** Above this much text the undo only moves the file back: the texts are kept in memory. */
const MAX_LINKED_CHARS = 20_000_000;

/** The notes that the rename `from` -> `to` can change, with their text. Undefined when it cannot be known. */
export async function captureLinkedNotes(app: App, from: string, to: string): Promise<LinkedNote[] | undefined> {
  const paths = linkingPaths(app, new Set([linkName(from), linkName(to)]));
  if (!paths) return undefined;
  paths.add(from);
  const notes: LinkedNote[] = [];
  let chars = 0;
  const keep = (path: string, before: string): boolean => {
    notes.push({ path, before });
    chars += before.length;
    return chars <= MAX_LINKED_CHARS;
  };
  for (const path of paths) {
    const before = await noteText(app, path);
    if (before !== undefined && !keep(path, before)) return undefined;
  }
  // The link index does not always hold a canvas.
  for (const canvas of app.vault.getFiles?.() ?? []) {
    if (canvas.extension !== "canvas" || paths.has(canvas.path)) continue;
    const before = await noteText(app, canvas.path);
    if (before !== undefined && namesFile(before, from) && !keep(canvas.path, before)) return undefined;
  }
  return notes;
}

/** After the rename: what each note holds now, and no old text for a note that did not change. */
export async function refreshLinkedNotes(app: App, from: string, to: string, notes: readonly LinkedNote[]): Promise<LinkedNote[]> {
  const refreshed: LinkedNote[] = [];
  // One wait for all canvases: the plugin updates them together, or not at all.
  const deadline = Date.now() + CANVAS_WAIT_MS;
  const isLate = (note: LinkedNote) => note.path.toLowerCase().endsWith(".canvas") && note.before !== undefined && namesFile(note.before, from);
  // Notes first: an edit that lands while a canvas is awaited must not count as the rename's own text.
  for (const note of [...notes].sort((a, b) => Number(isLate(a)) - Number(isLate(b)))) {
    const path = note.path === from ? to : note.path;
    const text = isLate(note) ? await updatedCanvas(app, path, note.before, deadline) : await noteText(app, path);
    const after: UndoAfter = text === undefined ? { kind: "unknown" } : await bodyAfter(text);
    refreshed.push(text === note.before ? { path, after } : { path, before: note.before, after });
  }
  return refreshed;
}

/** A canvas names a file by its full path. Some programs write "/" as "\/" in JSON. */
function namesFile(canvas: string, path: string): boolean {
  return canvas.replaceAll("\\/", "/").includes(JSON.stringify(path).slice(1, -1));
}

/**
 * Whether `now` is `before` with only the links that Obsidian writes for a move:
 * a link to the moved file, or in the moved file itself a new path to the same note.
 */
function onlyMoveLinksChanged(before: string, now: string, move: { from: string; to: string }, isMovedFile: boolean): boolean {
  if (withoutTargets(before) !== withoutTargets(now)) return false;
  const after = linkTargets(now);
  return linkTargets(before).every((old, index) => {
    const next = after[index] ?? "";
    if (old === next) return true;
    return (namesPath(old, move.to) && namesPath(next, move.from)) || (isMovedFile && sameNote(old, move.to, next, move.from));
  });
}

function linkTargets(text: string): string[] {
  const wiki = [...text.matchAll(/\[\[([^\]|#\n]*)/g)];
  const markdown = [...text.matchAll(/\]\(([^)\n]*)\)/g)];
  const canvas = [...text.matchAll(/"file"\s*:\s*"((?:[^"\\]|\\.)*)"/g)];
  return [...wiki, ...markdown, ...canvas].map((match) => match[1] ?? "");
}

/** The path in a link, or a path: without subpath and ".md". */
function plainTarget(target: string): string {
  const path = target.replaceAll("\\/", "/").replace(/^<|>$/g, "").split(/[#|]/, 1)[0].replace(/\.md$/i, "");
  try {
    return decodeURIComponent(path).normalize("NFC");
  } catch {
    return path.normalize("NFC");
  }
}

/** Whether a link can mean this file: by its full path, the end of it, or a relative path. */
function namesPath(target: string, path: string): boolean {
  const link = plainTarget(target).replace(/^(?:\.\.?\/)+/, "");
  return link !== "" && `/${plainTarget(path)}`.endsWith(`/${link}`);
}

/** Whether a link in a note before its move and one after it can mean the same note, from the vault root or from the note's folder. */
function sameNote(old: string, oldNote: string, next: string, nextNote: string): boolean {
  const places = (target: string, note: string) => [fromFolder(plainTarget(target), ""), fromFolder(plainTarget(target), note.slice(0, Math.max(0, note.lastIndexOf("/"))))];
  const before = places(old, oldNote);
  return places(next, nextNote).some((place) => before.includes(place));
}

function fromFolder(target: string, folder: string): string {
  const parts = folder.split("/").filter(Boolean);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}

function withoutTargets(text: string): string {
  return text
    .replace(/\[\[[^\]|#\n]*/g, "[[")
    .replace(/\]\([^)\n]*\)/g, "]()")
    .replace(/"file"\s*:\s*"(?:[^"\\]|\\.)*"/g, '"file":""');
}

/** The canvas once Obsidian updated it, or as it is when the wait ends (the canvas plugin can be off). */
async function updatedCanvas(app: App, path: string, before: string | undefined, deadline: number): Promise<string | undefined> {
  let text = await noteText(app, path);
  while (text === before && Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, CANVAS_POLL_MS));
    text = await noteText(app, path);
  }
  return text;
}

export interface LinkedNotesNow {
  /** Notes that hold exactly what the rename left: their old text can come back. */
  untouched: { path: string; before: string; now: string }[];
  /** Notes that changed since, or that link to the new name only since then. Obsidian must update their links. */
  changedSince: string[];
}

export async function linkedNotesNow(app: App, to: string, notes: readonly LinkedNote[]): Promise<LinkedNotesNow> {
  const untouched: LinkedNotesNow["untouched"] = [];
  const changedSince: string[] = [];
  const known = new Set(notes.map((note) => note.path));
  for (const note of notes) {
    const now = await noteText(app, note.path);
    // A note that is gone has no text to give back.
    if (now === undefined && !findVaultEntry(app, note.path)) continue;
    if (now === undefined || !(await holds(now, note.after))) changedSince.push(note.path);
    else if (note.before !== undefined) untouched.push({ path: note.path, before: note.before, now });
  }
  const links = app.metadataCache?.resolvedLinks ?? {};
  for (const [source, targets] of Object.entries(links)) {
    if (!known.has(source) && source !== to && (targets[to] ?? 0) > 0) changedSince.push(source);
  }
  const seen = new Set([...known, ...changedSince]);
  return { untouched, changedSince: [...changedSince, ...(await otherCanvases(app, to, seen))] };
}

/** The canvases outside `seen` that name `path`: the link index does not always hold them. */
async function otherCanvases(app: App, path: string, seen: ReadonlySet<string>): Promise<string[]> {
  const found: string[] = [];
  for (const canvas of app.vault.getFiles?.() ?? []) {
    if (canvas.extension !== "canvas" || seen.has(canvas.path)) continue;
    if (namesFile((await noteText(app, canvas.path)) ?? "", path)) found.push(canvas.path);
  }
  return found;
}

async function holds(text: string, after: UndoAfter | undefined): Promise<boolean> {
  if (after?.kind !== "body" || after.length !== text.length) return false;
  return (await sha256HexAsync(text)) === after.sha256;
}

/** Every note with a link to a file of one of these names: a link text can name any of them. */
function linkingPaths(app: App, names: ReadonlySet<string>): Set<string> | undefined {
  const links = app.metadataCache?.resolvedLinks;
  if (!links) return undefined;
  const paths = new Set<string>();
  for (const [source, targets] of Object.entries(links)) {
    if (Object.keys(targets).some((target) => names.has(linkName(target)))) paths.add(source);
  }
  return paths;
}

/** The name a short link uses for a path: no folder, no `.md`, no case. */
function linkName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "").normalize("NFC").toLowerCase();
}

/** The text of a note or canvas; undefined for anything else, and for a file that is gone or cannot be read. */
export async function noteText(app: App, path: string): Promise<string | undefined> {
  const file = findVaultEntry(app, path);
  if (!(file instanceof TFile) || !/\.(md|canvas)$/i.test(file.path)) return undefined;
  // One file that a sync program holds must not stop the rename or its undo.
  return app.vault.read(file).catch(() => undefined);
}

interface LinkRestore {
  path: string;
  before: string;
  expected: string | undefined;
}

/** What each linked note must hold before its old text goes back, and the notes that got an edit during the move. */
export async function plannedRestores(
  app: App,
  move: { from: string; to: string },
  notes: Awaited<ReturnType<typeof linkedNotesNow>>["untouched"],
  linksUpdated: boolean,
): Promise<{ edited: string[]; restores: LinkRestore[] }> {
  const edited: string[] = [];
  const restores: LinkRestore[] = [];
  for (const note of notes) {
    const path = note.path === move.to ? move.from : note.path;
    // After a move with link updates, a note holds the text Obsidian wrote. Read them all before the first restore.
    const now = linksUpdated ? await noteText(app, path) : note.now;
    // More than the links of this move differ from the checked text: an edit came in during the move.
    if (now !== undefined && !onlyMoveLinksChanged(note.now, now, move, note.path === move.to)) edited.push(path);
    else restores.push({ path, before: note.before, expected: now });
  }
  return { edited, restores };
}

export async function restoreLinkedNotes(app: App, restores: readonly LinkRestore[]): Promise<{ left: string[]; failed: string[] }> {
  const left: string[] = [];
  const failed: string[] = [];
  for (const { path, before, expected } of restores) {
    try {
      if (!(await restoreLinkedNote(app, path, before, expected))) left.push(path);
    } catch {
      // The file is back: a failure here must not make the next /undo try the move again.
      failed.push(path);
    }
  }
  return { left, failed };
}

/** Put the old text back, unless the note no longer holds `expected`. */
async function restoreLinkedNote(app: App, path: string, before: string, expected: string | undefined): Promise<boolean> {
  const note = findVaultEntry(app, path);
  if (!(note instanceof TFile)) return false;
  let restored = false;
  await app.vault.process(note, (content) => {
    restored = content === expected;
    return restored ? before : content;
  });
  return restored;
}
