/**
 * The session posture, runtime only (ADR 0017). `safe` asks before a change;
 * `yolo` does not; `auto` (an experiment, ADR 0020) lets a decision model skip
 * the card, and is `safe` for everything else. A row (per tool or per MCP
 * server) always wins over the mode; the ladder is `resolveToolPolicy` in approval-policy.ts.
 */
export type AgentMode = "safe" | "auto" | "yolo";

export const DEFAULT_MODE: AgentMode = "safe";

export interface ModeDefinition {
  id: AgentMode;
  label: string;
  /** Lucide icon name for pickers. */
  icon: string;
  description: string;
}

export const MODES: Record<AgentMode, ModeDefinition> = {
  safe: {
    id: "safe",
    label: "Safe",
    icon: "shield-check",
    description: "Ask before every change, unless a tool's own row says otherwise.",
  },
  auto: {
    id: "auto",
    label: "Auto",
    icon: "bot",
    description: "Skip the card when a check is sure that you asked for the change.",
  },
  yolo: {
    id: "yolo",
    label: "YOLO",
    icon: "zap",
    description: "Auto-approve changes for this session (a per-tool Ask or Deny, an MCP server Deny, and the recursive folder delete check still apply).",
  },
};

/**
 * Single validation gate for every mode surface (settings dropdown,
 * composer Safe↔YOLO toggle). Returns an error message when the transition is
 * blocked, otherwise `null`.
 */
export function validateModeTransition(isStreaming: boolean): string | null {
  if (isStreaming) return "Can't switch mode while the agent is responding.";
  return null;
}

/**
 * Atomic mode update descriptor. The plugin applies `nextMode` only after
 * validation passes.
 */
export interface ModeTransition {
  nextMode: AgentMode;
}

/**
 * Compute the runtime mode update for a validated transition. Pure, so every
 * UI that can change the posture produces the same state.
 */
export function resolveModeTransition(
  current: AgentMode,
  target: AgentMode,
): ModeTransition | null {
  if (current === target) return null;
  return { nextMode: target };
}
