import type { CompactionTarget } from "../../src/agent/compaction-runtime";
import type { ObsidianSessionManager } from "../../src/session/session-manager";

/**
 * A compaction target that persists straight into a session manager, for tests
 * that exercise the compaction runtime without a live agent or a session queue.
 */
export function managerCompactionTarget(manager: ObsidianSessionManager): CompactionTarget {
  return {
    getSessionToken: () => manager.getConversationGeneration(),
    getBinding: () => ({
      expectedPath: manager.getActiveSessionPath(),
      expectedGeneration: manager.getActiveSessionGeneration(),
    }),
    commitCompaction: (messages, firstKeptIndex, binding) =>
      manager.appendCompaction(messages[0], firstKeptIndex, binding),
    appendCompactionUsage: (usage, binding) =>
      manager.appendCompactionUsages([usage], { expectedPath: binding.expectedPath }).then(() => undefined),
    appendCompactionUsages: (usages, binding) =>
      manager.appendCompactionUsages(usages, { expectedPath: binding.expectedPath }).then(() => undefined),
  };
}
