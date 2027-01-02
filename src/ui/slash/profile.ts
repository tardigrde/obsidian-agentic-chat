import type { ChatBinding } from "../../agent/agent-chat-model";
import { apiKeyForProfile, listProfiles, profileModelConfig, profileName } from "../../profile-settings";
import { errorMessage } from "../../utils/errors";
import { ChoiceModal } from "../choice-modal";
import { modelProviderLabel } from "../chrome-state";
import { bindChatContext } from "../ownership";
import type { SlashContext } from "./context";
import { openDialog } from "../open-dialogs";

/** Let the user move this chat, and only this chat, to another saved profile (#673). */
export function pickProfile(ctx: SlashContext, binding: ChatBinding = ctx.service.chatBinding()): void {
  const settings = ctx.plugin.settings;
  const current = ctx.service.getActiveProfile().id;
  const choices = listProfiles(settings).map((profile) => {
    const model = profileModelConfig(settings, profile.id)?.modelId.trim();
    const missing = apiKeyForProfile(settings, profile.id) ? undefined : "no API key";
    return {
      title: profile.name,
      detail: [modelProviderLabel(profile.provider), model || "no model set", missing].filter(Boolean).join(" · "),
      badges: [...(profile.isDefault ? ["default"] : []), ...(profile.id === current ? ["this chat"] : [])],
      value: profile.id,
    };
  });
  openDialog(ctx, new ChoiceModal(ctx.app, "Pick a profile for this chat…", choices, (id) => void useProfile(ctx, id, binding)));
}

/** Move the chat to the profile's own model. The chat keeps its effort. */
export async function useProfile(ctx: SlashContext, id: string, binding?: ChatBinding): Promise<void> {
  const scope = bindChatContext(ctx);
  const settings = ctx.plugin.settings;
  const name = profileName(settings, id) ?? "This profile";
  const modelId = profileModelConfig(settings, id)?.modelId.trim();
  if (!apiKeyForProfile(settings, id)) {
    ctx.renderErrorMessage(`"${name}" has no API key. Add it in Settings → Models. This chat was not changed.`);
    return;
  }
  if (!modelId) {
    ctx.renderErrorMessage(`"${name}" has no model set. Set one in Settings → Models. This chat was not changed.`);
    return;
  }
  try {
    await scope.service.setActiveModel(id, modelId, binding);
  } catch (error) {
    scope.ifCurrent(() => ctx.renderErrorMessage(errorMessage(error)));
    return;
  }
  scope.ifCurrent(() => {
    ctx.syncChrome();
    ctx.renderInfoMessage("Model profile", [["This chat", `${name} · ${modelId}`]]);
  });
}
