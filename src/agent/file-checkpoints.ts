import type { App } from "obsidian";
import type { ObsidianSessionManager } from "../session/session-manager";
import { applyUndo, refreshUndoAfter, shortList, UndoRefusedError, type UndoEntry } from "./undo";
import type { FileCheckpoint } from "./checkpoint-types";
import { errorMessage } from "../utils/errors";

export type { FileCheckpoint } from "./checkpoint-types";

/** What one /undo answer shows about single notes. */
const MAX_NOTES = 5;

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
  const notes: string[] = [];
  const failed: FileCheckpointRestoreFailure[] = [];
  let remaining: readonly UndoEntry[] = [];

  for (let index = checkpoint.entries.length - 1; index >= 0; index -= 1) {
    const entry = checkpoint.entries[index];
    try {
      restored.push(await applyUndo(app, entry, notes));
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
    summary: checkpoint.entries.length === 1 ? (restored[0] ?? `Could not undo: ${failed[0]?.error ?? "unknown failure"}`) : groupSummary(restored, failed, notes, checkpoint.entries.length - restored.length),
  };
}

/** The undo of a script's changes: how many, and every note that the user must check. */
function groupSummary(restored: readonly string[], failed: readonly FileCheckpointRestoreFailure[], notes: readonly string[], left: number): string {
  const kept = failed.filter((failure) => failure.refused).map(({ entry }) => (entry.kind === "rename" ? entry.to : entry.path));
  const broken = failed.find((failure) => !failure.refused);
  const unit = restored.length === 1 ? "change" : "changes";
  const notDone = left > 0 ? `, ${left} not` : "";
  return [
    `Undid ${restored.length} ${unit}${notDone}.`,
    ...(kept.length > 0 ? [`Kept, because the text is no longer what the agent left: ${shortList(kept)}.`] : []),
    ...(broken ? [`Stopped: ${broken.error} Run /undo again to go on.`] : []),
    ...notes.slice(0, MAX_NOTES),
    ...(notes.length > MAX_NOTES ? [`And ${notes.length - MAX_NOTES} more notes like this.`] : []),
  ].join(" ");
}
