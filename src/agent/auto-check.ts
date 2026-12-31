import type { App } from "obsidian";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createProxiedFetcher } from "../mcp/fetcher";
import { createFetchFromWebFetcher } from "../mcp/fetch-adapter";
import { apiKeyForProfile, resolveProfile } from "../profile-settings";
import type { AgenticChatSettings } from "../settings-schema";
import { createObsidianFetcher } from "../tools/web-fetch";
import { callEffect } from "./auto-effect";
import type { Denials } from "./auto-history";
import { createAutoJudge, type AutoCheck, type AutoCheckContext } from "./auto-judge";
import { AUTO_REQUEST_TIMEOUT_MS, createOpenRouterAutoClassifier } from "./auto-request";
import { HTTP_REFERER, X_TITLE } from "./stream-runtime";

export interface AutoCheckDeps {
  app: App;
  getSettings: () => AgenticChatSettings;
  /** The profile the running turn uses: its provider already has this text, and its key pays for the check. */
  getProfileId: () => string;
  getMessages: () => readonly AgentMessage[];
  getDenials: () => Denials;
  getQueued: () => readonly string[];
  getInputVersion?: () => number;
  isPreparingInput?: () => boolean;
  recordCost: (usd: number) => void;
  isCapped: () => boolean;
  onUnreachable: () => void;
}

/** True when a chat on this profile can use Auto: the decision model runs on OpenRouter only. */
export function autoCanCheck(settings: AgenticChatSettings, profileId: string): boolean {
  return resolveProfile(settings, profileId)?.provider === "openrouter";
}

/** Auto mode's check, wired to one chat. */
export function createAutoCheck(deps: AutoCheckDeps): AutoCheck {
  const judge = createAutoJudge({
    getContext: () => ({ messages: deps.getMessages(), denials: deps.getDenials(), queued: deps.getQueued(), ...classifierFor(deps.getSettings(), deps.getProfileId()) }),
    getInputVersion: deps.getInputVersion,
    isPreparingInput: deps.isPreparingInput,
    recordCost: deps.recordCost,
    isCapped: deps.isCapped,
    onUnreachable: deps.onUnreachable,
  });
  return async ({ changes, ...call }, signal) => {
    const effect = await callEffect(deps.app, call, changes);
    return judge({ ...call, ...(effect ? { effect } : {}) }, signal);
  };
}

function classifierFor(settings: AgenticChatSettings, profileId: string): Pick<AutoCheckContext, "classify"> {
  const apiKey = autoCanCheck(settings, profileId) ? apiKeyForProfile(settings, profileId) : undefined;
  if (!apiKey) return {};
  // The same way out as the chat's own requests: a configured proxy carries both.
  const proxied = settings.network.proxyUrl
    ? { fetch: createFetchFromWebFetcher(createProxiedFetcher(settings.network, createObsidianFetcher(AUTO_REQUEST_TIMEOUT_MS))) }
    : {};
  return { classify: createOpenRouterAutoClassifier({ apiKey, headers: { "HTTP-Referer": HTTP_REFERER, "X-Title": X_TITLE }, ...proxied }) };
}
