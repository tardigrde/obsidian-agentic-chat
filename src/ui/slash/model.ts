import type { ThinkingChoice } from "../../constants";
import { apiKeyForProvider, DEFAULT_REQUEST_TIMEOUT_MS } from "../../settings-schema";
import { listOpenAICompatibleModels, listOpenRouterModels } from "../../llm/models";
import { createProxiedFetcher } from "../../mcp/fetcher";
import { urlWithUserinfo } from "../../utils/url";
import { errorMessage } from "../../utils/errors";
import { modelProviderLabel } from "../chrome-state";
import { ModelSuggestModal } from "../model-suggest-modal";
import type { SlashContext } from "./context";

export async function switchModel(ctx: SlashContext): Promise<void> {
  const { settings } = ctx.plugin;
  if (settings.provider === "ollama") {
    ctx.renderErrorMessage("Set the Ollama model in plugin settings.");
    return;
  }
  const provider = settings.provider;
  const apiKey = apiKeyForProvider(settings, provider);
  if (!apiKey) {
    ctx.renderErrorMessage(`Set your ${modelProviderLabel(provider)} API key in settings first.`);
    return;
  }
  const controller = new AbortController();
  // A closed view cancels its fetch; the request timeout also bounds it.
  ctx.register(() => controller.abort());
  try {
    const fetcher = createProxiedFetcher(settings.network);
    const models =
      provider === "openrouter"
        ? (
            await listOpenRouterModels(apiKey, {
              zdr: settings.privacy.requireZDR,
              denyDataCollection: settings.privacy.denyDataCollection,
              fetcher,
              timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
              signal: controller.signal,
            })
          )
            .filter((model) => model.supportsTools)
            .sort((a, b) => a.id.localeCompare(b.id))
        : (
            await listOpenAICompatibleModels(apiKey, {
              baseUrl: urlWithUserinfo(
                settings.openaiCompatibleBaseUrl,
                settings.openaiCompatibleBaseUrlCredentials,
              ),
              apiFormat: settings.openaiCompatibleApiFormat,
              fetcher,
              timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
              signal: controller.signal,
            })
          ).sort((a, b) => a.id.localeCompare(b.id));
    // The view closed while this list was loading: do not open a picker on it.
    if (controller.signal.aborted) return;
    new ModelSuggestModal(ctx.app, models, (model) => {
      void ctx.plugin.settingsStore.update((current) => {
        // The list was fetched for this provider; a later provider switch must not get its model.
        if (provider === "openrouter") current.openrouterModel = model.id;
        else current.openaiCompatibleModel = model.id;
      });
      ctx.syncChrome();
    }, `${modelProviderLabel(provider)} model`).open();
  } catch (error) {
    if (!controller.signal.aborted) ctx.renderErrorMessage(errorMessage(error));
  }
}

/** `/effort [level]`: no arg shows a picker; an arg sets your reasoning effort (persisted). */
export function runEffort(ctx: SlashContext, arg: string): void {
  ctx.clearEmptyState();
  if (!arg) {
    showEffortList(ctx);
    return;
  }
  const lower = arg.toLowerCase();
  const levels = ctx.service.getActiveThinkingLevels();
  const level = levels.find((id) => id === lower);
  if (!level) {
    ctx.renderErrorMessage(`Unknown or unsupported effort "${arg}". Options: ${levels.join(", ")}.`);
    return;
  }
  void chooseEffort(ctx, level);
}

/** Clickable effort picker. The subtitle warns that switching costs a one-time cache miss. */
export function showEffortList(ctx: SlashContext): void {
  const current = ctx.service.getActiveThinkingLevel();
  const levels = ctx.service.getActiveThinkingLevels();
  if (levels.length <= 1) {
    ctx.renderInfoMessage("Effort", [
      ["off", "The active model does not reason, so there is no effort to choose."],
    ]);
    return;
  }
  ctx.renderActionList(
    "Effort",
    `Reasoning effort for your messages · current: ${current}. ` +
      "default: the provider decides (nothing is sent); off: reasoning off, where the model can. " +
      "Changing it re-processes the prompt once (a cache miss) — affects cost.",
    levels.map((id) => ({
      label: id,
      detail: id === current ? "current" : "",
      icon: "gauge",
      onClick: () => void chooseEffort(ctx, id),
    })),
  );
}

/** Apply an effort level and remember it (persisted). */
export async function chooseEffort(ctx: SlashContext, level: ThinkingChoice): Promise<void> {
  if (ctx.service.isTurnInFlight()) {
    ctx.renderErrorMessage("Can't change effort while the agent is responding.");
    return;
  }
  try {
    await persistEffortLevel(ctx, level);
  } catch (error) {
    ctx.renderErrorMessage(
      `Could not save effort level: ${errorMessage(error)}`,
    );
    return;
  }
  ctx.renderInfoMessage("Effort", [
    [level, "Saved. Applies to your messages going forward; switching effort re-processes the prompt once (a cache miss) — affects cost."],
  ]);
}

/**
 * Persist the chosen effort level and repaint the knob. Rolls the setting
 * back if saving fails, so the UI never advertises a level that didn't stick.
 */
export async function persistEffortLevel(ctx: SlashContext, level: ThinkingChoice): Promise<void> {
  const previous = ctx.plugin.settings.thinkingLevel;
  if (previous === level) return;
  try {
    await ctx.plugin.settingsStore.update((settings) => {
      settings.thinkingLevel = level;
      // Repaint instantly; persistence lands in the background.
      ctx.syncChrome();
    });
  } catch (error) {
    ctx.plugin.settings.thinkingLevel = previous;
    ctx.syncChrome();
    throw error;
  }
}
