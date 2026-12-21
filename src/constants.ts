import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** Stable identifiers shared across the plugin. Must match manifest.json `id`. */
export const PLUGIN_ID = "agentic-chat";
export const VIEW_TYPE_AGENT_CHAT = `${PLUGIN_ID}-chat-view`;

/** Every thinking level, lowest first. The one list: settings, models, and evals use it. */
export const THINKING_LEVEL_ORDER: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * What the user picks: a level, `off` (reasoning disabled, where the model
 * can), or `default` (send nothing; the provider uses its own default).
 */
export type ThinkingChoice = "default" | ThinkingLevel;

/** Every thinking choice, in picker order. */
export const THINKING_CHOICE_ORDER: ThinkingChoice[] = ["default", ...THINKING_LEVEL_ORDER];

/** Where installed agent plugins live. The agent never writes here. */
export const DEFAULT_PLUGINS_FOLDER = ".agentic-plugins";

/** The non-empty key sent for a no-auth local server; it must never become an Authorization header. */
export const NO_API_KEY_PLACEHOLDER = "no-key";
