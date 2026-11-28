import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** Stable identifiers shared across the plugin. Must match manifest.json `id`. */
export const PLUGIN_ID = "agentic-chat";
export const VIEW_TYPE_AGENT_CHAT = `${PLUGIN_ID}-chat-view`;

/** Every thinking level, lowest first. The one list: settings, models, and evals use it. */
export const THINKING_LEVEL_ORDER: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Where installed agent plugins live. The agent never writes here. */
export const DEFAULT_PLUGINS_FOLDER = ".agentic-plugins";
