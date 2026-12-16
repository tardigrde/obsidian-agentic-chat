import { assertDeletableTree } from "../../vault/delete-guard";
import { type App, TAbstractFile, TFile, TFolder } from "obsidian";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { binaryKindByExtension, binaryWriteError, looksBinary } from "../../vault/binary-file";
import { applyExactEditsPartial, editFailureKind, type EditApplyResult } from "../../vault/edit";
import type { IgnoreMatcher } from "../../vault/ignore";
import { findVaultEntry } from "../../vault/path-lookup";
import { throwIfAborted } from "../../utils/async";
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
import { buildEditDiffSummary } from "../vault/edit-diff";
import {
  getVisibleVaultFile,
  normalizeMutablePath,
  textResult,
  untrustedTextResult,
  type WritePreviewStore,
} from "./shared";

export function createWriteTool(
  app: App,
  isIgnored: IgnoreMatcher,
  memo?: ReadMemo,
  pluginsFolder?: string,
  previews: WritePreviewStore = new Map<string, (string | null)[]>(),
): PrecheckableTool<typeof WriteParameters> {
  // The content seen at preview time, per write call. The approval card can
  // wait while the note changes; `execute` refuses a write whose preview
  // snapshot no longer matches. Keyed by path + proposed content (the
  // precheck gets no call id), queued so two calls on one file each keep
  // their own snapshot. `null` means the file did not exist at preview. The
  // store is shared across the service's tool instances (see
  // WritePreviewStore), because a child's precheck and execute run on
  // different instances.
  const previewKey = (path: string, content: string) => `${path}\u0000${content}`;
  const takePreview = (path: string, content: string): { found: true; snapshot: string | null } | { found: false } => {
    const key = previewKey(path, content);
    const queue = previews.get(key);
    if (!queue || queue.length === 0) return { found: false };
    const snapshot = queue.shift() ?? null;
    if (queue.length === 0) previews.delete(key);
    return { found: true, snapshot };
  };
  const dropPreview = (path: string, content: string): void => {
    const key = previewKey(path, content);
    const queue = previews.get(key);
    if (!queue || queue.length === 0) return;
    // The blocked call's own snapshot is the newest: its precheck pushed it
    // just before the gate blocked it. Removing the tail keeps an approved
    // twin's snapshot queued for its execute.
    queue.pop();
    if (queue.length === 0) previews.delete(key);
  };
  return {
    ...vaultToolDefinition("write"),
    precheck: (args) =>
      refusal(async () => {
        const raw = (args as { path?: unknown } | null)?.path;
        if (typeof raw !== "string") return;
        const path = normalizeMutablePath(isIgnored, pluginsFolder, raw);
        const entry = findVaultEntry(app, path);
        if (entry instanceof TFolder) throw new TypeError(folderInTheWay(path));
        const kind = binaryKindByExtension(path);
        if (kind) throw binaryWriteError(path, kind);
        let snapshot: string | null = null;
        if (entry instanceof TFile) {
          snapshot = await app.vault.cachedRead(entry);
          if (looksBinary(snapshot)) throw binaryWriteError(path, null);
        }
        const blocked = parentFileInTheWay(app, path);
        if (blocked) throw new Error(blocked);
        if (!entry) await refuseUnindexedFile(app, path);
        const content = (args as { content?: unknown } | null)?.content;
        if (typeof content === "string") {
          const key = previewKey(path, content);
          const queue = previews.get(key) ?? [];
          queue.push(snapshot);
          previews.set(key, queue);
        }
      }),
    discardPrecheck: (args) => {
      const raw = (args as { path?: unknown; content?: unknown } | null)?.path;
      const content = (args as { path?: unknown; content?: unknown } | null)?.content;
      if (typeof raw !== "string" || typeof content !== "string") return;
      try {
        dropPreview(normalizeMutablePath(isIgnored, pluginsFolder, raw), content);
      } catch {
        return;
      }
    },
    execute: async (_id, params) => {
      const path = normalizeMutablePath(isIgnored, pluginsFolder, params.path);
      // Consume the preview first, so a later throw cannot leave it queued
      // to poison the next identical write.
      const preview = typeof params.content === "string" ? takePreview(path, params.content) : { found: false as const };
      await ensureVaultParentFolder(app, path);
      const existing = findVaultEntry(app, path);
      if (existing instanceof TFolder) {
        throw new TypeError(folderInTheWay(path));
      }
      const kind = binaryKindByExtension(path);
      if (kind) throw binaryWriteError(path, kind);
      const changedSincePreview = (memoPath: string) => {
        // The note is not what the card previewed: let the model read it again.
        // The read memo keys by the indexed path, which can differ in
        // normalization from the supplied path.
        memo?.invalidate(memoPath);
        return new Error(writeChangedSincePreview(path));
      };
      if (existing instanceof TFile) {
        await app.vault.process(existing, (content) => {
          if (looksBinary(content)) throw binaryWriteError(path, null);
          if (preview.found && preview.snapshot !== content) throw changedSincePreview(existing.path);
          return params.content;
        });
      } else {
        await refuseUnindexedFile(app, path);
        if (preview.found && preview.snapshot !== null) throw changedSincePreview(path);
        await app.vault.create(path, params.content);
      }
      memo?.invalidate(existing instanceof TFile ? existing.path : path);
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
        const kind = binaryKindByExtension(file.path);
        if (kind) return binaryWriteError(file.path, kind).message;
        const content = await app.vault.cachedRead(file);
        if (looksBinary(content)) return binaryWriteError(path, null).message;
        const result = applyExactEditsPartial(content, edits as Parameters<typeof applyExactEditsPartial>[1]);
        // The refusal says "read the file again", so that read must give the text.
        if (result.failed.length > 0) memo?.invalidate(file.path);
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
      const kind = binaryKindByExtension(file.path);
      if (kind) throw binaryWriteError(file.path, kind);
      // All or nothing, on the live content inside the atomic process() transform:
      // the note can change after the precheck (the approval card waits). Throwing
      // from the transform writes nothing (V2).
      let before = "";
      let result: EditApplyResult | undefined;
      await app.vault.process(file, (content) => {
        if (looksBinary(content)) throw binaryWriteError(path, null);
        before = content;
        result = applyExactEditsPartial(content, params.edits);
        if (result.failed.length === 0) return result.content;
        // The note is not what the model read: let it read the file again.
        memo?.invalidate(path);
        throw new Error(editBatchRefusal(path, params.edits.length, result));
      });
      if (!result) throw new Error("Edit could not be applied.");
      memo?.invalidate(path);
      return editToolMessage(path, result, before);
    },
  };
}

/** Why a batch with a failing edit is refused. It names no file text (failure hints quote the note). */
function editBatchRefusal(path: string, total: number, result: EditApplyResult): string {
  const kinds = [...new Set(result.failed.map((failure) => editFailureKind(failure.error)))].join("; ");
  return result.applied.length === 0
    ? `None of the ${total} edit(s) can be applied to ${path}: ${kinds}. Read the file again, then fix the edits and retry.`
    : `${result.failed.length} of ${total} edit(s) cannot be applied to ${path}: ${kinds}. Read the file again, then fix the edits and retry.`;
}

/** The result of a fully applied edit batch. `details.applied` carries the
 * post-placeholder-substitution oldText/newText and start/end, so the audit
 * records what actually changed. PII in the strings is redacted downstream by
 * `redactAuditResult`. A concise diff is appended so the model sees what
 * changed without another read. */
function editToolMessage(path: string, result: EditApplyResult, before: string): AgentToolResult<Record<string, unknown>> {
  const applied = result.applied.length;
  const diffSummary = buildEditDiffSummary(before, result.content);
  const details = {
    path,
    editCount: applied,
    // Stored with the session: the fields stay, though a result now means no failure.
    failedCount: 0,
    applied: result.applied.map((edit) => ({
      oldText: edit.oldText,
      newText: edit.newText,
      start: edit.start,
      end: edit.end,
    })),
    failed: [],
  };
  const base = `Applied ${applied} edit${applied === 1 ? "" : "s"} to ${path}.`;
  // The diff is file content, so it goes back marked as untrusted.
  return diffSummary ? untrustedTextResult(`${base}\n\n${diffSummary}`, details, "edit") : textResult(base, details);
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
    execute: async (_id, params, signal) => {
      throwIfAborted(signal);
      const { path, file, newPath } = check(params);
      await ensureVaultParentFolder(app, newPath);
      await renameVaultEntry(app, file, newPath, signal);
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
        const indexed = findVaultEntry(app, path);
        if (indexed) {
          return indexed instanceof TFolder && indexed.children.length > 0 && recursive !== true
            ? folderNotEmpty(indexed.path, indexed.children.length)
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
    execute: async (_id, params, signal) => {
      throwIfAborted(signal);
      const path = normalizeMutablePath(isIgnored, pluginsFolder, params.path);
      const recursive = params.recursive === true;
      const entry = findVaultEntry(app, path);
      const canonicalPath = entry?.path ?? path;
      // Also without `recursive`: a folder the index calls empty can hold dot-files.
      await assertDeletableTree(app, canonicalPath, isIgnored, pluginsFolder);
      throwIfAborted(signal);
      const indexed = entry ? await deleteIndexedEntry(app, entry, canonicalPath, recursive, memo, signal) : null;
      return indexed ?? deleteStaleEntry(app, path, recursive, memo, signal);
    },
  };
}

async function deleteIndexedEntry(
  app: App,
  entry: TAbstractFile,
  path: string,
  recursive: boolean,
  memo: ReadMemo | undefined,
  signal?: AbortSignal,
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
  const bypassedPaths = await trashTreeFolderRecursive(app, entry, signal);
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
  signal?: AbortSignal,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const adapter = app.vault.adapter;
  if (!(await adapterPathExists(adapter, path))) throw new Error(`File or folder not found: ${path}`);
  const target = await inspectAdapterTarget(adapter, path);
  throwIfAborted(signal);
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

/** The one text for a write refused because the file changed after the preview. It names no file text. */
function writeChangedSincePreview(path: string): string {
  return `The file ${path} changed since the approval preview. Read the file again, then retry the write.`;
}

