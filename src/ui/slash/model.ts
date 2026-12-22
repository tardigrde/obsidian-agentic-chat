import type { ThinkingChoice } from "../../constants";
import { apiKeyForProfile, profileName, settingsForProfile } from "../../profile-settings";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../../settings-schema";
import { listOpenAICompatibleModels, listOpenRouterModels } from "../../llm/models";
import { createProxiedFetcher } from "../../mcp/fetcher";
import { urlWithUserinfo } from "../../utils/url";
import { errorMessage } from "../../utils/errors";
import { modelProviderLabel } from "../chrome-state";
import { ModelSuggestModal } from "../model-suggest-modal";
import type { SlashContext } from "./context";
import { pickProfile } from "./profile";

/**
 * `/model` and the model pill: this profile's models, with a way to another
 * profile on top. When there is no list to show (Ollama, a lost profile, no
 * key, a server that does not answer), the profiles are the choice.
 */
export async function switchModel(ctx: SlashContext): Promise<void> {
  const profileId = ctx.service.getActiveProfile().id;
  const settings = settingsForProfile(ctx.plugin.settings, profileId);
  if (!settings || settings.provider === "ollama") {
    pickProfile(ctx);
    return;
  }
  const provider = settings.provider;
  const name = profileName(settings, profileId) ?? modelProviderLabel(provider);
  const apiKey = apiKeyForProfile(settings, profileId);
  if (!apiKey) {
    ctx.renderErrorMessage(`Set your ${name} API key in settings first, or pick another profile.`);
    pickProfile(ctx);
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
      // The list was fetched for this profile; a later settings default change
      // must not move this chat to another profile's model.
      void ctx.service.setActiveModel(profileId, model.id, binding).then(
        () => ctx.syncChrome(),
        (error) => ctx.renderErrorMessage(errorMessage(error)),
      );
    }, `${name} model`, { currentProfile: name, open: () => pickProfile(ctx, binding) }).open();
  } catch (error) {
    if (controller.signal.aborted) return;
    ctx.renderErrorMessage(errorMessage(error));
    pickProfile(ctx, binding);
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
