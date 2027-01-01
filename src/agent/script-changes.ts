import { TFile, type App } from "obsidian";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { SMALL_SCRIPT_EDITS_GRANT, isChangeTool, type PlannedChange } from "../codemode/change-list";
import type { ScriptChangeCheck, ScriptChangeGate } from "../codemode/host-calls";
import { RUN_SCRIPT_TOOL_NAME } from "../codemode/scriptable-tools";
import { discardPrecheckFor } from "../tools/precheck";
import { sha256HexAsync } from "../utils/sha256";
import { createFileCheckpoint, type FileCheckpoint } from "./file-checkpoints";
import type { BeforeToolCallContext, ScriptCallGateDecision } from "./tool-approval-types";
import { captureUndo, summarizeFileBody } from "./undo";
import { normalizeVaultPath } from "../vault/path";
import { findVaultEntry } from "../vault/path-lookup";

export interface ScriptChangesOptions {
  app: App;
  getTools: () => readonly AgentTool[];
  /** The gate of a direct call, without a card and without any effect. */
  check: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<ScriptCallGateDecision>;
  chatGrants: ReadonlySet<string>;
  undoStack: () => (FileCheckpoint | string)[];
}

/** The chat's side of the changes a script plans: the checks, what each file held, and the one undo. */
export class ScriptChanges implements ScriptChangeGate {
  constructor(private readonly options: ScriptChangesOptions) {}

  plainPath(path: string): string | undefined {
    try {
      return normalizeVaultPath(path);
    } catch {
      return undefined;
    }
  }

  async check(context: BeforeToolCallContext, signal?: AbortSignal): Promise<ScriptChangeCheck> {
    const block = await this.options.check(context, signal);
    if (block) return { block };
    const { id, name } = context.toolCall;
    // An MCP call changes no file that the plugin could look at or bring back.
    if (!isChangeTool(name)) return { state: "", overwrites: false };
    const now = await this.fileState(name, context.args);
    if (now) return now;
    discardPrecheckFor(this.options.getTools(), name, context.args, id);
    const path = String((context.args as { path?: unknown }).path);
    return { block: { block: true, cause: "impossible", reason: `/undo could not bring ${path} back, so a script cannot do this. Use the ${name} tool.` } };
  }

  async changedSince(change: PlannedChange): Promise<string | null> {
    if (change.outside !== undefined) return null;
    const now = await this.fileState(change.tool, change.args);
    return now?.state === change.state ? null : `${String(change.args.path)} changed after the script planned this. Run the script again.`;
  }

  drop(changes: readonly PlannedChange[]): void {
    for (const change of changes) discardPrecheckFor(this.options.getTools(), change.tool, change.args, change.id);
  }

  /** Not when another change came in between: one undo would then take the changes back in the wrong order. */
  group(toolCallId: string): boolean {
    const stack = this.options.undoStack();
    const prefix = `${RUN_SCRIPT_TOOL_NAME}:${toolCallId}:`;
    const own = stack.filter((item): item is FileCheckpoint => typeof item !== "string" && item.toolCallId.startsWith(prefix));
    if (own.length > 0 && stack.indexOf(own[0]) !== stack.length - own.length) return false;
    if (own.length < 2) return true;
    const grouped = createFileCheckpoint({ toolCallId, toolName: RUN_SCRIPT_TOOL_NAME, entries: own.flatMap((item) => item.entries) });
    stack.splice(stack.length - own.length, own.length, grouped);
    return true;
  }

  smallEditsAllowed(): boolean {
    return this.options.chatGrants.has(SMALL_SCRIPT_EDITS_GRANT);
  }

  /** A move and a download do not need the text: which file is at the path, and whether the new path is free. */
  private pathState(args: { path?: unknown; newPath?: unknown }): string {
    const at = (path: unknown) => (typeof path === "string" ? findVaultEntry(this.options.app, path) : null);
    const file = at(args.path);
    let now = file ? "folder" : "none";
    if (file instanceof TFile) now = `${file.stat.mtime}:${file.stat.size}`;
    return `${now}:${at(args.newPath) ? "taken" : "free"}`;
  }

  /** What the file holds now; undefined when `/undo` could not bring it back. */
  private async fileState(tool: string, args: unknown): Promise<Pick<PlannedChange, "state" | "overwrites"> | undefined> {
    if (tool === "rename" || tool === "download_file") return { state: this.pathState(args as { path?: unknown; newPath?: unknown }), overwrites: false };
    const undo = await captureUndo(this.options.app, tool, args);
    if (undo?.kind !== "content" && undo?.kind !== "delete") return undefined;
    if (undo.before === null) return { state: "new", overwrites: false };
    const fingerprint = (await sha256HexAsync(undo.before)) ?? summarizeFileBody(undo.before).hash;
    return { state: `${undo.before.length}:${fingerprint}`, overwrites: tool === "write" };
  }
}
