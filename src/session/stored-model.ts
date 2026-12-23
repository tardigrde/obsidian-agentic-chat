import type { ThinkingChoice } from "../constants";
import { getSessionPath, type SessionEntry } from "./jsonl";

/** The model and effort a session file stores; undefined effort means no entry yet. */
export interface StoredModelSelection {
  model: { provider: string; modelId: string; profile?: string } | null;
  thinkingLevel?: ThinkingChoice;
}

/**
 * The stored model and reasoning effort on the active branch. Only
 * `model_change` / `thinking_level_change` entries count: a new chat writes
 * both when it is created, so it keeps its model. An old session with only
 * assistant replies has no stored model and follows the current default.
 */
export function getStoredModelSelection(entries: SessionEntry[], leafId?: string | null): StoredModelSelection {
  const path = getSessionPath(entries, leafId);
  let modelChange: StoredModelSelection["model"] = null;
  let thinkingLevel: ThinkingChoice | undefined;
  for (const entry of path) {
    if (entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string") {
      const profile = typeof entry.profile === "string" && entry.profile ? { profile: entry.profile } : {};
      modelChange = { provider: entry.provider, modelId: entry.modelId, ...profile };
    }
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
      thinkingLevel = entry.thinkingLevel;
    }
  }
  return {
    model: modelChange,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
}

/**
 * One session manager's reader: the chrome asks on every render, so the branch
 * is walked again only after an append, a rewrite, or a leaf move.
 */
export class StoredModelReader {
  private last: { entries: SessionEntry[]; length: number; leafId: string | null | undefined; value: StoredModelSelection } | null = null;

  read(entries: SessionEntry[], leafId?: string | null): StoredModelSelection {
    const last = this.last;
    if (last && last.entries === entries && last.length === entries.length && last.leafId === leafId) return last.value;
    const value = getStoredModelSelection(entries, leafId);
    this.last = { entries, length: entries.length, leafId, value };
    return value;
  }
}
