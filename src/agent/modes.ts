import { type ApprovalPolicy, type ApprovalSettings, resolvePolicy } from "./approval";

/**
 * What the agent is *allowed to do* this turn — a preset over the approval system.
 * Distinct from skills (reusable capabilities).
 *
 * - `safe`  — honor the configured approval policy (per-tool overrides + `approval.mutating`).
 * - `yolo`  — session master auto-approve: a mutating `"ask"` becomes `"allow"`.
 *             A global `"deny"` (read-only mode) and an explicit per-tool
 *             `"ask"` or `"deny"` still win.
 *
 * Precedence: per-tool override > global deny > slider (yolo) > settings default.
 */
export type AgentMode = "safe" | "yolo";

export const DEFAULT_MODE: AgentMode = "safe";

/** Display order for menus and pickers (default first). */
export const MODE_ORDER: AgentMode[] = ["safe", "yolo"];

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
    description: "Honor your approval settings — mutating tools follow the configured gate.",
  },
  yolo: {
    id: "yolo",
    label: "YOLO",
    icon: "zap",
    description: "Auto-approve mutating tools for this session (read-only mode, a per-tool Ask or Deny, and the recursive folder delete check still apply).",
  },
};

export interface ModeDecision {
  policy: ApprovalPolicy;
  /** Set when the mode itself forces a denial, so the gate can explain why to the model. */
  reason?: string;
}

/**
 * Resolve how a tool call is gated under a mode. **YOLO** turns a mutating
 * `ask` into `allow`; a global `deny` (read-only mode) and per-tool overrides
 * still apply. **Safe** defers entirely to the configured approval policy.
 */
export function resolveModePolicy(
  mode: AgentMode,
  approval: ApprovalSettings,
  toolName: string,
): ModeDecision {
  // YOLO skips the questions, not the user's read-only choice: only a mutating
  // "ask" becomes "allow". Per-tool overrides still take precedence.
  const effective: ApprovalSettings =
    mode === "yolo" && approval.mutating === "ask" ? { ...approval, mutating: "allow" } : approval;
  return { policy: resolvePolicy(effective, toolName) };
}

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
