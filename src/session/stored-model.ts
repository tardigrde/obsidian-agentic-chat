import type { ThinkingChoice } from "../constants";
import { getSessionPath, type SessionEntry } from "./jsonl";

/** The model and effort a session file stores; undefined effort means no entry yet. */
export interface StoredModelSelection {
  model: { provider: string; modelId: string } | null;
  thinkingLevel?: ThinkingChoice;
}

/**
 * The stored model and reasoning effort on the active branch. A `model_change`
 * entry wins over the model an assistant message names (the user changed the
 * model during that turn); a chat with no stored model/effort follows the
 * current settings default.
 */
export function getStoredModelSelection(entries: SessionEntry[], leafId?: string | null): StoredModelSelection {
  const path = getSessionPath(entries, leafId);
  let assistantModel: StoredModelSelection["model"] = null;
  let modelChange: StoredModelSelection["model"] = null;
  let thinkingLevel: ThinkingChoice | undefined;
  for (const entry of path) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message as { provider?: unknown; model?: unknown };
      if (typeof message.provider === "string" && typeof message.model === "string") {
        assistantModel = { provider: message.provider, modelId: message.model };
      }
    }
    if (entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string") {
      modelChange = { provider: entry.provider, modelId: entry.modelId };
    }
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
      thinkingLevel = entry.thinkingLevel;
    }
  }
  return {
    model: modelChange ?? assistantModel,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
}
