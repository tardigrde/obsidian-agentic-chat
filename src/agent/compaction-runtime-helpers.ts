import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../settings-schema";
import { checkCompactionDue, type CompactionConfig } from "./compaction";

/** Summary calls need more time than ordinary turn streaming on large sessions. */
const MIN_COMPACTION_TIMEOUT_MS = 60_000;

/** One abort controller linked to the injected summarizer timeout and the caller's Stop signal. */
export function linkedAbortController(signal?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), compactionTimeoutMs());
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    dispose: () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export function compactionNoPlanMessage(
  messages: AgentMessage[],
  contextWindow: number,
  config: CompactionConfig,
  overheadTokens = 0,
): string {
  if (!config.enabled) return "Nothing compacted. Auto-compaction is disabled in settings.";
  if (contextWindow <= 0) return "Nothing compacted. The active model has no known context window.";
  const userTurns = messages.filter((message) => message.role === "user").length;
  if (userTurns < 2) return `Nothing compacted. Need at least two user turns; this conversation has ${userTurns}.`;
  // Same total as the context bar: transcript plus system prompt, tool schemas,
  // and response reserve.
  const due = checkCompactionDue(messages, contextWindow, config, overheadTokens);
  const threshold = Math.round(due.thresholdTokens);
  if (due.reason === "below_threshold") {
    return `Nothing compacted. The context load is below the compaction threshold (${due.loadTokens}/${threshold} estimated tokens).`;
  }
  if (due.reason === "overhead_bound") {
    return (
      `Nothing compacted. The context load is above the compaction threshold (${due.loadTokens}/${threshold} estimated tokens), ` +
      `but the transcript (${due.transcriptTokens} tokens) already fits the keep budget. The rest is system prompt, ` +
      "tool schemas, and response reserve, which compaction cannot shrink."
    );
  }
  return "Nothing compacted. No safe user-turn boundary was found.";
}

function compactionTimeoutMs(): number {
  return Math.max(MIN_COMPACTION_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS);
}
