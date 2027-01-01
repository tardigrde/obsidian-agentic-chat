import { MAX_SMALL_CHANGES } from "./limits";

/**
 * The changes a script wants. While the program runs, a change tool only adds
 * to this list. After the run the user sees the whole list on one card, and
 * then the plugin makes the changes.
 */

/**
 * The tools that plan, with the order in which their changes are made. Texts
 * come before moves: a move lets Obsidian rewrite the links in other notes, and
 * a later edit of such a note would no longer match what the script read.
 */
const CHANGE_ORDER: ReadonlyMap<string, number> = new Map([["write", 0], ["edit", 0], ["set_properties", 0], ["delete", 1], ["rename", 2], ["download_file", 3]]);
/** MCP calls come last: they are sent only when all other changes are made. */
const OUTSIDE_ORDER = 4;

/** The chat grant behind "Allow small script edits in this chat". It is no tool name, so it never covers a direct call. */
export const SMALL_SCRIPT_EDITS_GRANT = "run_script:small-edits";

export interface PlannedChange {
  /** The call id: the same for the check while the script runs and for the change itself. */
  id: string;
  tool: string;
  /** Checked arguments, with the paths the vault has now. */
  args: Record<string, unknown>;
  /** What the file held when the change was planned. */
  state: string;
  /** A `write` over an existing file. */
  overwrites: boolean;
  /** A call of an MCP tool that changes something: its label. Nothing can take it back. */
  outside?: string;
}

/** What tells the kind of a change. */
type KindFacts = Pick<PlannedChange, "tool" | "overwrites" | "outside">;

export type ChangeKind = "outside" | "delete" | "overwrite" | "download" | "create" | "edit" | "properties" | "move";

export interface ScriptChangesPreview {
  summary: string;
  changes: readonly PlannedChange[];
  /** The chat grant can cover this list. */
  small: boolean;
}

/** What the planned changes do with one path. */
interface PathUse {
  /** A change of its text or properties. */
  content?: true;
  /** A new note: there is no file to move yet. */
  created?: true;
  movedTo?: string;
  /** The planned new path of a note: where that note is now. */
  movedFrom?: string;
}

export function isChangeTool(name: string): boolean {
  return CHANGE_ORDER.has(name);
}

export function changeKind(change: KindFacts): ChangeKind {
  if (change.outside !== undefined) return "outside";
  switch (change.tool) {
    case "delete":
      return "delete";
    case "rename":
      return "move";
    case "download_file":
      return "download";
    case "set_properties":
      return "properties";
    case "edit":
      return "edit";
    default:
      return change.overwrites ? "overwrite" : "create";
  }
}

const KIND_TEXT: ReadonlyArray<readonly [ChangeKind, string, string]> = [
  ["outside", "MCP call", "MCP calls"],
  ["delete", "delete", "deletes"],
  ["overwrite", "overwrite", "overwrites"],
  ["download", "download", "downloads"],
  ["create", "new note", "new notes"],
  ["edit", "edit", "edits"],
  ["properties", "property change", "property changes"],
  ["move", "move", "moves"],
];

/** The changes by kind, the ones that can lose or bring in something first. */
export function changesByKind<T extends KindFacts>(changes: readonly T[]): Array<{ kind: ChangeKind; label: string; changes: T[] }> {
  return KIND_TEXT.map(([kind, one, many]) => {
    const own = changes.filter((change) => changeKind(change) === kind);
    return { kind, label: `${own.length} ${own.length === 1 ? one : many}`, changes: own };
  }).filter((group) => group.changes.length > 0);
}

export function countsText(changes: ReadonlyArray<KindFacts>): string {
  return changesByKind(changes).map((group) => group.label).join(", ");
}

const MAX_TARGET_CHARS = 200;

/** "Jobs/A.md", or "Jobs/A.md → Archive/A.md" for a move, or the values of an MCP call. */
export function changeTarget(change: Pick<PlannedChange, "args" | "outside">): string {
  if (change.outside !== undefined) return valueLines(change.args).join(", ").replace(/\s+/g, " ").slice(0, MAX_TARGET_CHARS);
  const { path, newPath } = change.args;
  const from = typeof path === "string" ? path : "?";
  return typeof newPath === "string" ? `${from} → ${newPath}` : from;
}

/** "title: Broken link" for each value; an empty one is named, so that it is not overlooked. */
export function valueLines(values: object): string[] {
  return Object.entries(values).map(([key, value]) => `${visible(key).replaceAll("\n", "\\n")}: ${visible(typeof value === "string" ? value || "(empty)" : JSON.stringify(value))}`);
}

/** Characters that show nothing or turn the text around, as their code: the user must see what is sent. Joined emoji keep theirs. */
function visible(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(/[\p{Cc}\p{Cf}]/gu, (char) => (KEPT_CHARS.has(char) ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`));
}

const KEPT_CHARS: ReadonlySet<string> = new Set(["\n", "\t", "\u{200C}", "\u{200D}"]);

function orderOf(change: PlannedChange): number {
  return change.outside === undefined ? (CHANGE_ORDER.get(change.tool) ?? 0) : OUTSIDE_ORDER;
}

export class ChangeList {
  private readonly planned: PlannedChange[] = [];
  private readonly uses = new Map<string, PathUse>();

  /** `plainPath`: the path as the tools read it; undefined when a tool refuses it, with its own reason. */
  constructor(private readonly plainPath: (path: string) => string | undefined) {}

  get size(): number {
    return this.planned.length;
  }

  get downloads(): number {
    return this.planned.filter((change) => change.tool === "download_file").length;
  }

  get small(): boolean {
    return this.planned.length <= MAX_SMALL_CHANGES && !this.planned.some((change) => change.tool === "delete" || change.tool === "download_file" || change.outside !== undefined);
  }

  /** In the order in which they are made. */
  get changes(): readonly PlannedChange[] {
    return [...this.planned].sort((a, b) => orderOf(a) - orderOf(b));
  }

  /**
   * Whether a call fits with the changes planned so far, and its arguments on
   * the paths of now. One note can get one content change and one move, so the
   * order of the other changes never matters.
   */
  place(tool: string, args: Record<string, unknown>): { args: Record<string, unknown> } | { refused: string } {
    const path = this.pathOf(args.path);
    if (path === undefined) return { args };
    if (args.recursive === true) return { refused: "A script cannot delete a folder. Use the delete tool after the script." };
    const use = this.uses.get(pathKey(path));
    if (tool === "rename") return this.placeMove(args, path, use);
    if (use?.movedFrom !== undefined && isContentTool(tool)) {
      return this.uses.get(pathKey(use.movedFrom))?.content ? { refused: changedTwice(path) } : { args: { ...args, path: use.movedFrom } };
    }
    if (use) return { refused: use.movedTo === undefined ? changedTwice(path) : movedAway(path, use.movedTo) };
    return { args };
  }

  private placeMove(args: Record<string, unknown>, path: string, use: PathUse | undefined): { args: Record<string, unknown> } | { refused: string } {
    if (use?.movedTo !== undefined) return { refused: movedAway(path, use.movedTo) };
    if (use && !use.content) return { refused: changedTwice(path) };
    const target = this.pathOf(args.newPath);
    if (use?.created) return { refused: `This script creates ${path}. Write it at ${target ?? "the new path"} instead.` };
    if (target !== undefined && pathKey(target) !== pathKey(path) && this.uses.has(pathKey(target))) {
      return { refused: `Another change of this script already uses ${target}.` };
    }
    return { args };
  }

  private pathOf(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? this.plainPath(value) : undefined;
  }

  add(change: PlannedChange): void {
    this.planned.push(change);
    if (change.outside !== undefined) return;
    const path = this.pathOf(change.args.path) ?? "";
    const key = pathKey(path);
    const target = change.tool === "rename" ? this.pathOf(change.args.newPath) : undefined;
    if (target === undefined) {
      this.uses.set(key, { ...this.uses.get(key), ...(isContentTool(change.tool) ? { content: true as const } : {}), ...(changeKind(change) === "create" ? { created: true as const } : {}) });
      return;
    }
    this.uses.set(key, { ...this.uses.get(key), movedTo: target });
    this.uses.set(pathKey(target), { ...this.uses.get(pathKey(target)), movedFrom: path });
  }
}

function isContentTool(tool: string): boolean {
  return CHANGE_ORDER.get(tool) === 0;
}

function changedTwice(path: string): string {
  return `This script already changes ${path}. Put all changes of one note in one call.`;
}

function movedAway(path: string, to: string): string {
  return `This script moves ${path} to ${to}. Use the new path.`;
}

/** Some disks see "A.md" and "a.md" as one file. */
export function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}
