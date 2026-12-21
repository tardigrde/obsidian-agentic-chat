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
  const settings = ctx.plugin.settings;
  const provider = ctx.service.getActiveProvider();
  if (provider === "ollama") {
    // Ollama has no model list here: /model moves this chat to the Ollama model
    // from settings, so a chat is never stuck on an older one.
    const modelId = settings.ollamaModel.trim();
    if (!modelId || modelId === ctx.service.getActiveModelId()) {
      ctx.renderErrorMessage("This chat uses the Ollama model from settings. Change it in plugin settings, then run /model here again.");
      return;
    }
    try {
      await ctx.service.setActiveModel("ollama", modelId);
    } catch (error) {
      ctx.renderErrorMessage(errorMessage(error));
      return;
    }
    ctx.syncChrome();
    ctx.renderInfoMessage("Model", [["This chat", `Ollama · ${modelId}`]]);
    return;
  }
  const apiKey = apiKeyForProvider(settings, provider);
  if (!apiKey) {
    ctx.renderErrorMessage(`Set your ${modelProviderLabel(provider)} API key in settings first.`);
    return;
  }
  // The pick is for the chat shown now; a swap during the fetch refuses it.
  const binding = ctx.service.chatBinding();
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
      // The list was fetched for this chat's provider; a later settings default
      // change must not move this chat to another provider's model.
      void ctx.service.setActiveModel(provider, model.id, binding).then(
        () => ctx.syncChrome(),
        (error) => ctx.renderErrorMessage(errorMessage(error)),
      );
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

/** Apply an effort level to this chat's saved session entries. */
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
 * Persist the chosen effort level in this chat only and repaint the knob.
 * Throws when the session cannot be written, so the caller can report it.
 */
export async function persistEffortLevel(ctx: SlashContext, level: ThinkingChoice): Promise<void> {
  await ctx.service.setActiveThinkingLevel(level);
  ctx.syncChrome();
}
