import { TFile, type App } from "obsidian";
import { buildEditPreview, type EditPreview } from "../agent/edit-preview";
import { changeTarget, changesByKind, countsText, valueLines, type PlannedChange, type ScriptChangesPreview } from "../codemode/change-list";
import { MAX_SMALL_CHANGES } from "../codemode/limits";
import { findVaultEntry } from "../vault/path-lookup";
import { acHook } from "./test-hooks";

type DiffPreview = Extract<EditPreview, { kind: "diff" }>;

const KIND_TITLE = {
  outside: "MCP calls, which nothing can take back",
  delete: "Deletes",
  overwrite: "Replaces the whole note",
  download: "Downloads",
  create: "New notes",
  edit: "Edits",
  properties: "Property changes",
  move: "Moves",
} as const;

/** These rows are always open: they can lose a note, bring in a file, or reach a server. */
const ALWAYS_OPEN: ReadonlySet<string> = new Set(["outside", "delete", "overwrite", "download"]);
/** A short list needs no folding. */
const OPEN_UP_TO = 10;

/** The card of the changes a script planned: the counts first, then every change by kind. Returns the line with the counts. */
export function renderScriptChanges(body: HTMLElement, app: App, preview: ScriptChangesPreview, renderDiff: (container: HTMLElement, diff: DiffPreview) => void): HTMLElement {
  const counts = body.createDiv({ cls: "agentic-chat-approval-desc", text: `${countsText(preview.changes)}. Nothing is changed yet.` });
  const list = acHook(body.createDiv({ cls: "agentic-chat-script-changes" }), "script-changes");
  for (const group of changesByKind(preview.changes)) {
    const open = ALWAYS_OPEN.has(group.kind);
    const title = `${KIND_TITLE[group.kind]} (${group.changes.length})`;
    const section = open ? list.createDiv() : list.createEl("details", { attr: preview.changes.length <= OPEN_UP_TO ? { open: "" } : {} });
    if (open) section.createDiv({ cls: "agentic-chat-script-changes-title is-risky", text: title });
    else section.createEl("summary", { cls: "agentic-chat-script-changes-title", text: title });
    if (group.kind === "outside") section.createEl("p", { cls: "agentic-chat-approval-warning", text: "A server can change anything it can reach, your notes too." });
    const rows = section.createEl("ul", { cls: "agentic-chat-script-tools" });
    for (const change of group.changes) renderRow(acHook(rows.createEl("li", { cls: "agentic-chat-script-tool" }), "script-change"), app, change, renderDiff);
  }
  if (preview.small) body.createEl("p", { cls: "agentic-chat-approval-note", text: `"Allow small script edits" covers up to ${MAX_SMALL_CHANGES} changes, never deletes or downloads.` });
  return counts;
}

function renderRow(row: HTMLElement, app: App, change: PlannedChange, renderDiff: (container: HTMLElement, diff: DiffPreview) => void): void {
  const { tool, args } = change;
  if (change.outside !== undefined) {
    row.createSpan({ text: `${change.outside} ` });
    row.createEl("code", { text: tool });
    for (const line of valueLines(args)) row.createEl("p", { cls: "agentic-chat-approval-note agentic-chat-script-value", text: line });
    return;
  }
  if (tool === "write" || tool === "edit") {
    const details = row.createEl("details");
    details.createEl("summary", { text: changeTarget(change) });
    // 200 diffs at once would block the app: each one is built when it is opened.
    details.addEventListener("toggle", () => void renderChangeDiff(details, app, change, renderDiff), { once: true });
    return;
  }
  row.createSpan({ text: changeTarget(change) });
  if (tool === "download_file") row.createEl("p", { cls: "agentic-chat-approval-warning", text: `From ${String(args.url)}` });
  if (tool === "set_properties") row.createEl("p", { cls: "agentic-chat-approval-note", text: propertiesText(args.properties) });
}

async function renderChangeDiff(container: HTMLElement, app: App, change: PlannedChange, renderDiff: (container: HTMLElement, diff: DiffPreview) => void): Promise<void> {
  const file = findVaultEntry(app, String(change.args.path));
  const current = file instanceof TFile ? await app.vault.cachedRead(file).catch(() => null) : null;
  const diff = buildEditPreview(change.tool, change.args, current);
  if (diff.kind === "diff") renderDiff(container, diff);
  else container.createEl("p", { cls: "agentic-chat-approval-note", text: "This note changed, so the edit cannot be shown." });
}

function propertiesText(properties: unknown): string {
  if (!properties || typeof properties !== "object") return "";
  return Object.entries(properties)
    .map(([key, value]) => (value === null ? `remove ${key}` : valueLines({ [key]: value as unknown })[0]))
    .join(", ");
}

/** The main button of the card says how many changes it makes. */
export function allowText(changes: ScriptChangesPreview | undefined): string {
  if (!changes) return "Allow";
  return `Allow ${changes.changes.length} ${changes.changes.length === 1 ? "change" : "changes"}`;
}
