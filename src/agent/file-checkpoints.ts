import type { App } from "obsidian";
import type { ObsidianSessionManager } from "../session/session-manager";
import { applyUndo, refreshUndoAfter, UndoRefusedError, type UndoEntry } from "./undo";
import type { FileCheckpoint } from "./checkpoint-types";
import { errorMessage } from "../utils/errors";

export type { FileCheckpoint } from "./checkpoint-types";

export interface FileCheckpointCreateInput {
  toolCallId: string;
  toolName: string;
  entries: readonly UndoEntry[];
  now?: () => number;
}

export interface FileCheckpointRestoreFailure {
  entry: UndoEntry;
  error: string;
  refused: boolean;
}

export interface FileCheckpointRestoreResult {
  ok: boolean;
  restored: readonly string[];
  failed: readonly FileCheckpointRestoreFailure[];
  /** What a later `/undo` still has to restore, oldest first. */
  remaining: readonly UndoEntry[];
  /** At least one failure is a refusal (changed/unknown), not a retryable apply error. */
  refused: boolean;
  summary: string;
}

export interface AgentFileCheckpointRecorderOptions {
  sessionManager: Pick<ObsidianSessionManager, "appendFileCheckpoint" | "hasActiveSession">;
}

export class AgentFileCheckpointRecorder {
  constructor(private readonly options: AgentFileCheckpointRecorderOptions) {}

  async record(checkpoint: FileCheckpoint): Promise<void> {
    if (!this.options.sessionManager.hasActiveSession()) return;
    await this.options.sessionManager.appendFileCheckpoint(checkpoint);
  }
}

export function createFileCheckpoint(input: FileCheckpointCreateInput): FileCheckpoint {
  if (input.entries.length === 0) throw new Error("A file checkpoint requires at least one entry.");
  return {
    version: 1,
    id: `checkpoint-${input.toolCallId}`,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    createdAt: new Date(input.now?.() ?? Date.now()).toISOString(),
    entries: input.entries,
  };
}

export function createFileCheckpointFromUndo(
  input: Omit<FileCheckpointCreateInput, "entries"> & { undo: UndoEntry },
): FileCheckpoint {
  return createFileCheckpoint({ ...input, entries: [input.undo] });
}

export async function refreshFileCheckpoint(app: App, checkpoint: FileCheckpoint): Promise<FileCheckpoint> {
  for (const entry of checkpoint.entries) await refreshUndoAfter(app, entry);
  return checkpoint;
}

/**
 * Newest change first. A refusal (the user changed the file) skips that one
 * change. Any other failure stops: an older change can depend on it.
 */
export async function restoreFileCheckpoint(app: App, checkpoint: FileCheckpoint): Promise<FileCheckpointRestoreResult> {
  const restored: string[] = [];
  const failed: FileCheckpointRestoreFailure[] = [];
  let remaining: readonly UndoEntry[] = [];

  for (let index = checkpoint.entries.length - 1; index >= 0; index -= 1) {
    const entry = checkpoint.entries[index];
    try {
      restored.push(await applyUndo(app, entry));
    } catch (error) {
      const refused = error instanceof UndoRefusedError;
      failed.push({ entry, error: errorMessage(error), refused });
      if (refused) continue;
      remaining = checkpoint.entries.slice(0, index + 1);
      break;
    }
  }

  const ok = failed.length === 0;
  return {
    ok,
    restored,
    failed,
    remaining,
    refused: failed.some((failure) => failure.refused),
    summary: restoreSummary(restored, failed),
  };
}

function restoreSummary(restored: readonly string[], failed: readonly FileCheckpointRestoreFailure[]): string {
  if (failed.length === 0) {
    if (restored.length === 1) return restored[0] ?? "Checkpoint restored.";
    return `Restored ${restored.length} checkpoint changes.`;
  }
  const first = failed[0];
  const detail = first ? first.error : "unknown failure";
  if (restored.length === 0) return `Could not undo: ${detail}`;
  return `Partially restored ${restored.length} checkpoint changes; ${failed.length} failed: ${detail}`;
}
