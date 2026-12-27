import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Pure policy for the chaos-monkey driver.
 *
 * Keep every decision that a test can pin down in this module: cap parsing,
 * mode/target selection, the temp-vault guard, the stop rule, and redaction.
 * The runner and the in-app driver call it; they do not re-implement it.
 */

/**
 * `explore`: a model drives the app (live or a replay of recorded decisions).
 * `fuzz`: a seeded random user with an offline provider; no model, no cost.
 * `smoke`: a capped dry run of scripted actions; it proves the harness boots.
 * The focused (14 targets) and generic modes were deleted in #393 T23: the
 * committed e2e specs cover the same paths. The focused sequences stay as the
 * explorer's named scenarios.
 */
export const CHAOS_MODES = ["explore", "fuzz", "smoke"] as const;
export type ChaosMode = (typeof CHAOS_MODES)[number];

export const CHAOS_TARGETS = [
  "composer",
  "settings",
  "notes",
  "mcp",
  "retired-commands",
  "steer",
  "queue",
  "stop-send",
  "settings-persistence",
  "approval-paths",
  "session-reload",
  "large-input",
  "mcp-lifecycle",
] as const;
export type ChaosTarget = (typeof CHAOS_TARGETS)[number];

export type ChaosCaps = {
  /** Maximum driver actions. One action is one user-visible step. */
  maxSteps: number;
  /** Maximum wall-clock seconds from the first driver action. */
  maxSeconds: number;
  /** Maximum real or scripted model calls. */
  maxCalls: number;
  /** Estimated token budget, from prompt characters / 4 plus reported usage. */
  maxTokens: number;
};

export type ChaosSelection = {
  mode: ChaosMode;
  target?: ChaosTarget;
};

export const DEFAULT_CAPS: ChaosCaps = {
  maxSteps: 12,
  maxSeconds: 180,
  maxCalls: 6,
  maxTokens: 40_000,
};

/**
 * A dry run cannot spend tokens. Scripted calls are free, so the call cap only
 * guards against a runaway loop; it must not starve the planned steps.
 */
export const DEFAULT_DRY_RUN_CAPS: ChaosCaps = {
  maxSteps: 8,
  maxSeconds: 120,
  maxCalls: 200,
  maxTokens: 0,
};

/**
 * Open-ended explore mode: an explorer model drives the UI. Tokens are real
 * usage (explorer responses plus the plugin session JSONL), not estimates.
 * One explorer call covers several steps; those calls and the plugin's own fit in maxCalls.
 */
export const DEFAULT_EXPLORE_CAPS: ChaosCaps = {
  maxSteps: 600,
  maxSeconds: 3600,
  maxCalls: 1200,
  maxTokens: 12_000_000,
};

/** A fuzz run is free, so only its time matters. */
export const DEFAULT_FUZZ_CAPS: ChaosCaps = {
  maxSteps: 400,
  maxSeconds: 600,
  maxCalls: 5_000,
  maxTokens: 0,
};

/** What a replay takes from the run it repeats: a fuzz run needs its offline setup and its seed. */
export function replayDefaults(planJson: string): { mode?: "fuzz"; seed?: number } {
  try {
    const plan = JSON.parse(planJson) as { mode?: unknown; seed?: unknown };
    return {
      ...(plan.mode === "fuzz" ? { mode: "fuzz" as const } : {}),
      ...(Number.isInteger(plan.seed) ? { seed: plan.seed as number } : {}),
    };
  } catch {
    return {};
  }
}

/** The only model a live chaos run may use unless the caller opts out. */
export const CHAOS_MODEL = "deepseek/deepseek-v4.1-flash";
const CHAOS_MODEL_ALLOW = /(^|\/)deepseek-v4\.1-flash(-\d+)?$/;

/**
 * Lock live chaos runs to DeepSeek V4.1 Flash. A shared `AGENTIC_CHAT_MODEL`
 * from `.env` or `openrouter/auto` can route to an expensive model, and a
 * long open-ended run multiplies that cost.
 */
export function assertChaosModel(model: string, allowAnyModel = false): string {
  const trimmed = model.trim();
  if (allowAnyModel || CHAOS_MODEL_ALLOW.test(trimmed)) return trimmed;
  throw new ChaosGuardError(
    `chaos runs are locked to ${CHAOS_MODEL}; got ${trimmed}. Pass --allow-any-model to override.`,
  );
}

/** The miner reads the whole run, so its findings count: no PASS with findings (H7). */
export function runVerdict(result: { failure?: string; code: number }, driver: string | undefined, mined: number | undefined): string {
  if (result.failure || result.code !== 0) return "INCONCLUSIVE";
  if (driver === "PASS" && (mined ?? 0) > 0) return "FINDINGS";
  return driver ?? "INCONCLUSIVE";
}

/** A run that executed fewer steps than this proved nothing: it is INCONCLUSIVE, not PASS. */
export const MIN_PASS_STEPS = 3;

export function monkeyVerdict(steps: ReadonlyArray<{ status: string }>, findings: number): "INCONCLUSIVE" | "FINDINGS" | "PASS" {
  const executed = steps.filter((step) => step.status !== "skipped").length;
  if (executed < MIN_PASS_STEPS && findings === 0) return "INCONCLUSIVE";
  return findings > 0 ? "FINDINGS" : "PASS";
}

export const TEMP_PREFIX = "chaos-monkey-";
export const SEED_MARKER = ".chaos-monkey-seed";

export class ChaosGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChaosGuardError";
  }
}

function positiveInt(name: string, value: string | number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ChaosGuardError(`${name} must be a positive integer, got ${String(value)}`);
  }
  return parsed;
}

/**
 * Parse the hard caps. `0` is allowed only for `maxTokens` in a dry run, where
 * the caller passes an explicit dry-run default. Every other zero or negative
 * value is rejected, so a typo cannot remove the cap.
 */
export function parseCaps(
  input: Partial<Record<keyof ChaosCaps, string | number>>,
  base: ChaosCaps = DEFAULT_CAPS,
): ChaosCaps {
  return {
    maxSteps: input.maxSteps === undefined ? base.maxSteps : positiveInt("maxSteps", input.maxSteps),
    maxSeconds: input.maxSeconds === undefined ? base.maxSeconds : positiveInt("maxSeconds", input.maxSeconds),
    maxCalls: input.maxCalls === undefined ? base.maxCalls : positiveInt("maxCalls", input.maxCalls),
    maxTokens: input.maxTokens === undefined ? base.maxTokens : positiveInt("maxTokens", input.maxTokens),
  };
}

export function selectMode(modeValue: string | undefined, targetValue: string | undefined): ChaosSelection {
  const raw = (modeValue ?? "smoke").trim().toLowerCase();
  if (raw === "focused" || raw === "generic") {
    throw new ChaosGuardError(`--mode ${raw} was removed (#393 T23); use --mode explore --live, or --mode smoke for a dry run`);
  }
  const mode = raw as ChaosMode;
  if (!CHAOS_MODES.includes(mode)) {
    throw new ChaosGuardError(`--mode must be one of ${CHAOS_MODES.join(", ")}, got ${modeValue}`);
  }
  if (targetValue !== undefined && targetValue !== "") {
    throw new ChaosGuardError("--target was removed with --mode focused (#393 T23); explore picks its own surfaces");
  }
  return { mode };
}

/**
 * Refuse anything that is not a fresh directory under the temp root with the
 * chaos prefix. This is the hard guard that keeps the driver out of a real
 * vault such as `~/MyTestVault`.
 */
export function assertSafeVaultPath(candidate: string, tempRoot: string = os.tmpdir()): string {
  if (!candidate.trim()) throw new ChaosGuardError("vault path is empty");

  const resolved = path.resolve(candidate);
  const root = path.resolve(tempRoot);
  const relative = path.relative(root, resolved);

  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ChaosGuardError(`refusing vault outside the temp root: ${resolved}`);
  }
  const segments = relative.split(path.sep);
  if (!segments.some((segment) => segment.startsWith(TEMP_PREFIX))) {
    throw new ChaosGuardError(`refusing vault without a ${TEMP_PREFIX} directory: ${resolved}`);
  }
  if (/(^|[/\\])(MyTestVault|\.obsidian)([/\\]|$)/i.test(resolved)) {
    throw new ChaosGuardError(`refusing a real Obsidian vault path: ${resolved}`);
  }

  return resolved;
}

/** The marker is written by the runner and must survive until cleanup. */
export function assertSeedMarker(markerPath: string, expected: string = "chaos-monkey"): void {
  let content: string;
  try {
    content = readFileSync(markerPath, "utf8");
  } catch {
    throw new ChaosGuardError(`refusing vault without a seed marker: ${markerPath}`);
  }
  if (content.trim() !== expected) {
    throw new ChaosGuardError(`refusing vault with an unexpected seed marker: ${markerPath}`);
  }
}

export const PLAN_VERSION = 1;

/**
 * Data contract between the runner and the in-app driver.
 * Secrets never enter this file; the driver reads the key from the environment.
 */
export type ChaosPlan = {
  version: typeof PLAN_VERSION;
  mode: ChaosMode;
  target?: ChaosTarget;
  caps: ChaosCaps;
  live: boolean;
  startedAt: number;
  outDir: string;
  cancelFile: string;
  seed: number;
  model: string;
  baseUrl: string;
  seededNotes: string[];
  mcpUrl?: string;
  /** Explore mode: the goal text the explorer follows. */
  charter?: string;
  /** Explore mode: replay these recorded decisions instead of asking the explorer. */
  replayFile?: string;
  /** Window size the runner records; the driver sizes the Obsidian windows to it. */
  size?: { width: number; height: number };
  /** Live runs refuse any model but CHAOS_MODEL unless this is true. */
  allowAnyModel?: boolean;
  /** Endpoint family for live calls; decides extra request headers. */
  llm?: "openrouter" | "opencode-go" | "opencode";
  /** `opencode`: the explorer and miner use the CLI. */
  backend?: "http" | "opencode";
  /** The plugin under test always uses an HTTP endpoint. */
  pluginBaseUrl?: string;
  pluginModel?: string;
  /** Stop at the first finding whose key is not in this list (the chaos score, #837). */
  untilFinding?: string[];
};

export type ChaosStopState = {
  startedAt: number;
  steps: number;
  calls: number;
  tokens: number;
  now?: number;
  canceled?: boolean;
};

export type ChaosStopDecision = { stop: false } | { stop: true; reason: string };

/** The single stop rule shared by the runner and the in-app driver. */
export function decideStop(caps: ChaosCaps, state: ChaosStopState): ChaosStopDecision {
  const now = state.now ?? Date.now();
  if (state.canceled) return { stop: true, reason: "canceled" };
  if (state.steps >= caps.maxSteps) return { stop: true, reason: "max-steps" };
  if ((now - state.startedAt) / 1000 >= caps.maxSeconds) return { stop: true, reason: "max-seconds" };
  if (state.calls >= caps.maxCalls) return { stop: true, reason: "max-calls" };
  if (state.tokens >= caps.maxTokens && caps.maxTokens > 0) return { stop: true, reason: "max-tokens" };
  return { stop: false };
}

/** Rough token estimate for prompt budget enforcement. */
export function estimateTokens(text: string, seconds = 0): number {
  return Math.ceil(text.length / 4) + Math.ceil(seconds * 4);
}

/** Remove every provided secret from a string. Never log the original. */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let redacted = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (!trimmed || trimmed.length < 4) continue;
    redacted = redacted.split(trimmed).join("[redacted]");
  }
  return redacted;
}

/**
 * When a run reads the plugin's usage from its sessions. A live run reads it after every step: any step can
 * start a billed turn, and the caps and the model lock must see it. Offline, every 10th step is enough.
 */
export function readsUsage(step: { live: boolean; byModel: boolean; step: number }): boolean {
  return step.live || step.byModel || step.step % 10 === 0;
}

/**
 * A fuzz run is not recorded, as ffmpeg takes CPU that the app needs; its replay is.
 * A real display holds the user's other windows and is recorded only when asked.
 */
export function recordsVideo(run: { mode: string; replay: boolean; realDisplay: boolean; asked: boolean }): boolean {
  return (run.mode !== "fuzz" || run.replay) && (!run.realDisplay || run.asked);
}
