import { assertDeletableTree } from "../../vault/delete-guard";
import { type App, TAbstractFile, TFile, TFolder } from "obsidian";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { applyExactEditsPartial, editFailureKind, type EditApplyResult } from "../../vault/edit";
import type { IgnoreMatcher } from "../../vault/ignore";
import { findVaultEntry } from "../../vault/path-lookup";
import { errorMessage } from "../../utils/errors";
import { refusal, type PrecheckableTool } from "../precheck";
import type { ReadMemo } from "../../vault/read-memo";
import { renameVaultEntry } from "../../vault/rename";
import { ensureVaultParentFolder, parentFileInTheWay } from "../../vault/storage";
import {
  DeleteParameters,
  EditParameters,
  RenameParameters,
  WriteParameters,
  vaultToolDefinition,
} from "../vault-tool-definitions";
import {
  adapterDeletionMessage,
  adapterPathExists,
  inspectAdapterTarget,
  trashAdapterFile,
  trashAdapterFolder,
  recursiveDeletionMessage,
  trashTreeFolderRecursive,
  trashVaultEntry,
} from "../vault/adapter-trash";
import { buildEditDiffSummary, formatEditFailures } from "../vault/edit-diff";
import {
  getVisibleVaultFile,
  normalizeMutablePath,
  textResult,
  untrustedTextResult,
} from "./shared";

export function createWriteTool(
  app: App,
  isIgnored: IgnoreMatcher,
  memo?: ReadMemo,
  pluginsFolder?: string,
): PrecheckableTool<typeof WriteParameters> {
  return {
    ...vaultToolDefinition("write"),
    precheck: (args) =>
      refusal(async () => {
        const raw = (args as { path?: unknown } | null)?.path;
        if (typeof raw !== "string") return;
        const path = normalizeMutablePath(isIgnored, pluginsFolder, raw);
        const entry = findVaultEntry(app, path);
        if (entry instanceof TFolder) throw new TypeError(folderInTheWay(path));
        const blocked = parentFileInTheWay(app, path);
        if (blocked) throw new Error(blocked);
        if (!entry) await refuseUnindexedFile(app, path);
      }),
    execute: async (_id, params) => {
      const path = normalizeMutablePath(isIgnored, pluginsFolder, params.path);
      await ensureVaultParentFolder(app, path);
      const existing = findVaultEntry(app, path);
      if (existing instanceof TFolder) {
        throw new TypeError(folderInTheWay(path));
      }
      if (existing instanceof TFile) {
        await app.vault.process(existing, () => params.content);
      } else {
        await refuseUnindexedFile(app, path);
        await app.vault.create(path, params.content);
      }
      memo?.invalidate(path);
      return textResult(`Wrote ${params.content.length} characters to ${path}.`, {
        path,
        bytes: params.content.length,
      });
    },
  };
}

export function createEditTool(
  app: App,
  isIgnored: IgnoreMatcher,
  memo?: ReadMemo,
  pluginsFolder?: string,
): PrecheckableTool<typeof EditParameters> {
  return {
    ...vaultToolDefinition("edit"),
    precheck: async (args) => {
      const { path: raw, edits } = (args ?? {}) as { path?: unknown; edits?: unknown };
      if (typeof raw !== "string" || !Array.isArray(edits)) return null;
      // The tool refuses an empty list itself; say so before a card.
      if (edits.length === 0) return "At least one edit is required.";
      try {
        normalizeMutablePath(isIgnored, pluginsFolder, raw);
        const { path, file } = getVisibleVaultFile(app, isIgnored, raw);
        const result = applyExactEditsPartial(await app.vault.cachedRead(file), edits as Parameters<typeof applyExactEditsPartial>[1]);
        // A batch that only partly applies refuses whole: the approval card carries
        // no diff for it, so the user cannot review a partial change (V2).
        // The reason names no file text (the edit result's "closest line" hints quote the note).
        return result.failed.length > 0 ? editBatchRefusal(path, edits.length, result) : null;
      } catch (error) {
        return errorMessage(error);
      }
    },
    execute: async (_id, params) => {
      normalizeMutablePath(isIgnored, pluginsFolder, params.path);
      const { path, file } = getVisibleVaultFile(app, isIgnored, params.path);
      // All or nothing, on the live content inside the atomic process() transform:
      // the note can change after the precheck (the approval card waits), and a
      // batch that then only partly applies writes nothing (V2). A batch where
      // nothing matches writes nothing either; its result lists every failure.
      let before = "";
      let result: EditApplyResult | undefined;
      await app.vault.process(file, (content) => {
        before = content;
        result = applyExactEditsPartial(content, params.edits);
        return result.failed.length > 0 ? content : result.content;
      });
      if (!result) throw new Error("Edit could not be applied.");
      if (result.failed.length > 0 && result.applied.length > 0) throw new Error(editBatchRefusal(path, params.edits.length, result));
      memo?.invalidate(path);
      return editToolMessage(path, params.edits.length, result, before);
    },
  };
}

/** Build the edit tool's result text from a partial-apply outcome. The
 * `applied`/`failed` arrays in `details` carry the post-placeholder-substitution
 * oldText/newText (and start/end for applied) so the audit captures what
 * actually changed — not just an "Applied N edits" placeholder. PII in the
 * strings is redacted downstream by `redactAuditResult`.
 * When `before` is provided, a concise diff summary is appended so the model
 * can see what changed without issuing a separate read. */
/** Why a batch with a failing edit is refused. It names no file text (failure hints quote the note). */
function editBatchRefusal(path: string, total: number, result: EditApplyResult): string {
  const kinds = [...new Set(result.failed.map((failure) => editFailureKind(failure.error)))].join("; ");
  return result.applied.length === 0
    ? `None of the ${total} edit(s) can be applied to ${path}: ${kinds}. Read the file again, then fix the edits and retry.`
    : `${result.failed.length} of ${total} edit(s) cannot be applied to ${path}: ${kinds}. Read the file again, then fix the edits and retry.`;
}

export function editToolMessage(
  path: string,
  total: number,
  result: EditApplyResult,
  before?: string,
): AgentToolResult<Record<string, unknown>> {
  const applied = result.applied.length;
  const failed = result.failed;
  const diffSummary = before !== undefined ? buildEditDiffSummary(before, result.content) : "";
  const details = {
    path,
    editCount: applied,
    failedCount: failed.length,
    applied: result.applied.map((edit) => ({
      oldText: edit.oldText,
      newText: edit.newText,
      start: edit.start,
      end: edit.end,
    })),
    failed: result.failed.map((failure) => ({
      oldText: failure.edit.oldText,
      newText: failure.edit.newText,
      error: failure.error,
    })),
  };
  // Edit messages contain file diffs (file content) when diffSummary is present — treat as untrusted
  if (applied === 0) {
    // Nothing applied — surface every failure so the model can correct them.
    return untrustedTextResult(
      `Applied 0 of ${total} edits to ${path}; none matched. Failures:\n${formatEditFailures(failed)}`,
      details,
      "edit",
    );
  }
  if (failed.length === 0) {
    const base = `Applied ${applied} edit${applied === 1 ? "" : "s"} to ${path}.`;
    const text = diffSummary ? `${base}\n\n${diffSummary}` : base;
    return diffSummary ? untrustedTextResult(text, details, "edit") : textResult(text, details);
  }
  const base = `Applied ${applied} of ${total} edits to ${path}. ${failed.length} not applied:\n${formatEditFailures(failed)}`;
  const text = diffSummary ? `${base}\n\n${diffSummary}` : base;
  return diffSummary ? untrustedTextResult(text, details, "edit") : textResult(text, details);
}

export function createRenameTool(
  app: App,
  isIgnored: IgnoreMatcher,
  memo?: ReadMemo,
  pluginsFolder?: string,
): PrecheckableTool<typeof RenameParameters> {
  /** The checks that need no write: the source is a visible file and the destination is free. */
  const check = (params: { path: string; newPath: string }) => {
    normalizeMutablePath(isIgnored, pluginsFolder, params.path);
    const { path, file } = getVisibleVaultFile(app, isIgnored, params.path);
    const newPath = normalizeMutablePath(isIgnored, pluginsFolder, params.newPath);
    // Block both the source (invisible) and the destination (no smuggling into an ignored zone).
    if (findVaultEntry(app, newPath)) {
      throw new Error(`Something already exists at ${newPath}.`);
    }
    const blocked = parentFileInTheWay(app, newPath);
    if (blocked) throw new Error(blocked);
    return { path, file, newPath };
  };
  return {
    ...vaultToolDefinition("rename"),
    precheck: (args) => refusal(() => check(args as { path: string; newPath: string })),
    execute: async (_id, params) => {
      const { path, file, newPath } = check(params);
      await ensureVaultParentFolder(app, newPath);
      await renameVaultEntry(app, file, newPath);
      memo?.invalidate(path);
      memo?.invalidate(newPath);
      return textResult(`Renamed ${path} to ${newPath}.`, { path, newPath });
    },
  };
}

/** Delete via the vault index when present, else the adapter (stale dot-folder tree). */
export function createDeleteTool(
  app: App,
  isIgnored: IgnoreMatcher,
  memo?: ReadMemo,
  pluginsFolder?: string,
): PrecheckableTool<typeof DeleteParameters> {
  return {
    ...vaultToolDefinition("delete"),
    precheck: async (args) => {
      const { path: raw, recursive } = (args ?? {}) as { path?: unknown; recursive?: unknown };
      if (typeof raw !== "string") return null;
      try {
        const path = normalizeMutablePath(isIgnored, pluginsFolder, raw);
        const indexed = app.vault.getAbstractFileByPath(path);
        if (indexed) {
          return indexed instanceof TFolder && indexed.children.length > 0 && recursive !== true
            ? folderNotEmpty(path, indexed.children.length)
            : null;
        }
        // A stale dot-folder is on disk but not in the index; the tool deletes it through the adapter.
        if (await adapterPathExists(app.vault.adapter, path)) {
          const target = await inspectAdapterTarget(app.vault.adapter, path);
          return target.isFolder && target.childCount > 0 && recursive !== true ? folderNotEmpty(path, target.childCount) : null;
        }
        return `File or folder not found: ${path}`;
      } catch (error) {
        return errorMessage(error);
      }
    },
    execute: async (_id, params) => {
      const path = normalizeMutablePath(isIgnored, pluginsFolder, params.path);
      const recursive = params.recursive === true;
      // Also without `recursive`: a folder the index calls empty can hold dot-files.
      await assertDeletableTree(app, path, isIgnored, pluginsFolder);
      const entry = app.vault.getAbstractFileByPath(path);
      const indexed = entry ? await deleteIndexedEntry(app, entry, path, recursive, memo) : null;
      return indexed ?? deleteStaleEntry(app, path, recursive, memo);
    },
  };
}

async function deleteIndexedEntry(
  app: App,
  entry: TAbstractFile,
  path: string,
  recursive: boolean,
  memo: ReadMemo | undefined,
): Promise<AgentToolResult<Record<string, unknown>> | null> {
  if (entry instanceof TFile) {
    const disposition = await trashVaultEntry(app, entry);
    memo?.invalidate(path);
    return textResult(adapterDeletionMessage(path, disposition), { path, kind: "file", ...bypassed(disposition) });
  }
  if (!(entry instanceof TFolder)) return null;
  if (entry.children.length > 0 && !recursive) {
    throw new Error(folderNotEmpty(path, entry.children.length));
  }
  if (entry.children.length === 0) {
    const disposition = await trashVaultEntry(app, entry);
    memo?.invalidate(path);
    return textResult(adapterDeletionMessage(path, disposition), { path, kind: "folder", ...bypassed(disposition) });
  }
  // Indexed recursive delete stays on the vault API so the tree and
  // trash semantics match single-file deletes (no adapter needed —
  // works in tests and offline). No per-file undo is captured, so a
  // recursive delete is OS-trash-only: /undo covers single files.
  const bypassedPaths = await trashTreeFolderRecursive(app, entry);
  memo?.invalidate(path);
  return textResult(recursiveDeletionMessage(path, bypassedPaths), {
    path,
    kind: "folder",
    recursive: true,
    ...(bypassedPaths.length > 0 ? { bypassedTrash: true, bypassedPaths } : {}),
  });
}

/** Mark a delete that skipped the trash, so the audit row and the model know. */
function bypassed(disposition: "trash" | "removed"): { bypassedTrash?: true } {
  return disposition === "removed" ? { bypassedTrash: true } : {};
}

/**
 * Stale tree: dot-folders (e.g. .agentic-plugins) created outside the session
 * are on disk but missing from the vault index — fall back to the adapter like
 * read/ls do. A missing path still throws here, so "not found" keeps meaning
 * "nowhere", not "stale".
 */
async function deleteStaleEntry(
  app: App,
  path: string,
  recursive: boolean,
  memo: ReadMemo | undefined,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const adapter = app.vault.adapter;
  if (!(await adapterPathExists(adapter, path))) throw new Error(`File or folder not found: ${path}`);
  const target = await inspectAdapterTarget(adapter, path);
  if (target.isFolder) {
    if (target.childCount > 0 && !recursive) {
      throw new Error(folderNotEmpty(path, target.childCount));
    }
    const disposition = await trashAdapterFolder(app, path, recursive);
    memo?.invalidate(path);
    return textResult(adapterDeletionMessage(path, disposition), {
      path,
      kind: "folder",
      staleTree: true,
      ...(recursive ? { recursive: true } : {}),
      ...(disposition === "trash" ? {} : { bypassedTrash: true }),
    });
  }
  const disposition = await trashAdapterFile(app, path);
  memo?.invalidate(path);
  return textResult(adapterDeletionMessage(path, disposition), {
    path,
    kind: "file",
    staleTree: true,
    ...(disposition === "trash" ? {} : { bypassedTrash: true }),
  });
}

/** The one text for a delete the tool refuses; the precheck and `execute` both use it. */
function folderNotEmpty(path: string, items: number): string {
  return `Folder not empty: ${path} (${items} ${items === 1 ? "item" : "items"}). Use recursive:true or delete the contents first.`;
}

/** The one text for a write onto a folder; the precheck and `execute` both use it. */
/**
 * A file on disk that Obsidian has not indexed (a hidden file, or a name that
 * differs only in letter case on a case-insensitive disk): `vault.create` would
 * fail with "File already exists", and the vault API cannot replace it (#577 V5).
 */
async function refuseUnindexedFile(app: App, path: string): Promise<void> {
  if (!(await app.vault.adapter.exists(path))) return;
  throw new Error(
    `Cannot write ${path}: a file or folder is there on disk, but Obsidian has not indexed it (a hidden file, or a name that differs only in letter case). Write to another path.`,
  );
}

function folderInTheWay(path: string): string {
  return `Cannot write file because a folder exists at ${path}.`;
}

