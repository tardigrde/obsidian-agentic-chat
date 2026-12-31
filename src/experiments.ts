/**
 * Experimental features (ADR 0018): off by default, turned on in Settings →
 * Agent → Experimental, and outside the 1.x contract until they graduate.
 * Pure: whether an experiment can run on this device is in
 * `experiments-availability.ts`.
 */

export type ExperimentId = "codemode" | "auto-mode";

/** Stored next to the experiments, so it goes away with Auto mode: the user chose "Don't ask again" on its first switch. */
export const AUTO_MODE_CONFIRMED = "auto-mode-confirmed";

export type Availability = { available: true } | { available: false; reason: string };

export interface ExperimentDefinition {
  id: ExperimentId;
  label: string;
  description: string;
  /** The GitHub issue that tracks it. */
  issue: number;
  /** Built-in tool names it adds. */
  tools: readonly string[];
}

export const EXPERIMENTS: readonly ExperimentDefinition[] = Object.freeze([
  {
    id: "codemode",
    label: "Scripts (run_script)",
    description:
      "The agent can write a short program that calls several read-only tools and returns only the answer. " +
      "One card before the run lists the tools it will use. A script's built-in tools cannot change your vault; an MCP tool can, if its server can reach it.",
    issue: 597,
    tools: ["run_script"],
  },
  {
    id: "auto-mode",
    label: "Auto mode",
    description:
      "Adds a third mode, Auto, to the Safe/YOLO control. Before a card, a small model on OpenRouter checks if you asked for the change. " +
      "If it is sure, the change runs with no card. Needs an OpenRouter model in the chat. Your per-tool settings still win.",
    issue: 598,
    tools: [],
  },
]);

/** The stored part of the settings an experiment check reads. */
export interface ExperimentSettings {
  experiments: Readonly<Record<string, boolean>>;
}

export function experimentIssueUrl(issue: number): string {
  return `https://github.com/tardigrde/obsidian-agentic-chat/issues/${issue}`;
}

/** True when the user turned the experiment on. It runs only when it is also available. */
export function isExperimentStoredOn(settings: ExperimentSettings, id: ExperimentId): boolean {
  return Object.prototype.hasOwnProperty.call(settings.experiments, id) && settings.experiments[id] === true;
}

/** Turn an experiment on or off. Turning Auto off also resets its "Don't ask again" confirmation. */
export function setExperimentEnabled(
  settings: { experiments: Record<string, boolean> },
  id: ExperimentId,
  enabled: boolean,
): void {
  settings.experiments[id] = enabled;
  if (id === "auto-mode" && !enabled) delete settings.experiments[AUTO_MODE_CONFIRMED];
}

/** Every built-in tool an experiment adds: outside the contract until it graduates. */
export function experimentalToolNames(experiments: readonly ExperimentDefinition[] = EXPERIMENTS): ReadonlySet<string> {
  return new Set(experiments.flatMap((experiment) => experiment.tools));
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Load heal: keep every boolean entry, also for an id this build does not
 * know (an experiment from a newer build, or one that was removed), and drop
 * any other value.
 */
export function healExperiments(raw: unknown): Record<string, boolean> {
  const healed: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return healed;
  for (const [id, value] of Object.entries(raw)) {
    if (typeof value === "boolean" && !UNSAFE_KEYS.has(id)) healed[id] = value;
  }
  if (healed["auto-mode"] !== true) delete healed[AUTO_MODE_CONFIRMED];
  return healed;
}
