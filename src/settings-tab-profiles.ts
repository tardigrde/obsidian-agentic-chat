import type { SettingDefinitionItem } from "obsidian";
import { THINKING_CHOICE_ORDER, type ThinkingChoice } from "./constants";
import { PROVIDERS, type ProviderId } from "./llm/models";
import {
  addProfile,
  defaultProfileId,
  deleteProfile,
  duplicateProfile,
  listProfiles,
  profileNameProblem,
  renameProfile,
  resolveProfile,
  setDefaultProfile,
  setProfileThinkingLevel,
} from "./profile-settings";
import { cleanProfileName, isStartingProfileId } from "./profiles";
import { clearProfileSecrets, ObsidianSecretStore } from "./secrets/secret-store";
import { headingRow, row, validatedTextRow } from "./settings-definition-kit";
import { PROVIDER_LABELS, type AgenticChatSettings } from "./settings-schema";
import type { SettingsTabHost } from "./settings-tab-host";
import { ChoiceModal } from "./ui/choice-modal";
import { confirmWithModal } from "./ui/confirm-modal";
import { openDialog } from "./ui/open-dialogs";

const PROVIDER_DETAILS: Record<ProviderId, string> = {
  openrouter: "Many hosted models with one key, with privacy routing",
  ollama: "Models on your own computer or network",
  "openai-compatible": "Any other gateway or server, by its base URL",
};

/** The profile of new chats, then the rows that choose, name, copy and delete a profile (#673). The provider's own rows follow them. */
export function profileDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const profiles = listProfiles(settings);
  const edited = profiles.find((profile) => profile.id === host.editedProfileId()) ?? profiles[0];
  const items: SettingDefinitionItem[] = [
    headingRow("New chats"),
    row("Default profile", (setting) => {
      setting
        .setDesc("New chats start with this profile. Existing chats keep their own; change one with /model or the model name in the chat.")
        .addDropdown((dropdown) => {
          for (const profile of profiles) dropdown.addOption(profile.id, profile.name);
          dropdown.setValue(defaultProfileId(settings)).onChange(async (id) => {
            // Shown before the save: a profile picked under "Profile" meanwhile stays.
            host.showProfile(id);
            await host.plugin.settingsStore.update((live) => setDefaultProfile(live, id));
            host.redraw();
          });
        });
    }),
    headingRow("Manage profiles"),
    row("Profile", (setting) => {
      setting
        .setDesc("A profile is one saved setup: provider, server, key, and model. The rows below belong to this profile only.")
        .addDropdown((dropdown) => {
          for (const profile of profiles) dropdown.addOption(profile.id, profile.isDefault ? `${profile.name} (default)` : profile.name);
          dropdown.setValue(edited.id).onChange((id) => host.showProfile(id));
        })
        .addButton((button) => button.setButtonText("Add profile").onClick(() => pickNewProvider(host)));
    }),
    validatedTextRow({
      name: "Name",
      desc: `Provider: ${PROVIDER_LABELS[edited.provider]}.`,
      // The save redraws the tab, because both lists above show the name.
      commitOn: "change",
      get: () => edited.name,
      canonical: cleanProfileName,
      validate: (raw) => {
        const message = profileNameProblem(host.plugin.settings, edited.id, raw);
        return message ? { ok: false, message } : { ok: true };
      },
      set: async (raw) => {
        await host.plugin.settingsStore.update((live) => renameProfile(live, edited.id, raw));
        host.redraw();
      },
    }),
    row("Copy or delete", (setting) => {
      setting
        .setDesc(`A copy does not include the API key or credentials in the URL.${edited.isDefault ? " To delete this profile, make another one the default first." : ""}`)
        .addButton((button) =>
          button.setButtonText("Duplicate").onClick(async () => {
            let copy: string | undefined;
            const saving = host.plugin.settingsStore.update((live) => {
              copy = duplicateProfile(live, edited.id);
              return copy !== undefined;
            });
            // Shown before the save, here and below: a profile picked meanwhile stays.
            if (copy) host.showProfile(copy);
            await saving;
            host.redraw();
          }),
        )
        .addButton((button) =>
          button
            .setButtonText("Delete")
            .setDestructive()
            .setDisabled(edited.isDefault)
            .onClick(() => removeProfile(host, edited.id, edited.name)),
        );
    }),
  ];
  items.push(effortDefinition(host, edited.id));
  return items;
}

function effortDefinition(host: SettingsTabHost, id: string): SettingDefinitionItem {
  return row("Effort", (setting) => {
    setting.setDesc("Reasoning effort of new chats with this profile. \"default\" lets the provider decide.").addDropdown((dropdown) => {
      for (const level of THINKING_CHOICE_ORDER) dropdown.addOption(level, level);
      dropdown.setValue(resolveProfile(host.plugin.settings, id)?.thinkingLevel ?? "default").onChange(async (level) => {
        await host.plugin.settingsStore.update((live) => setProfileThinkingLevel(live, id, level as ThinkingChoice));
      });
    });
  });
}

function pickNewProvider(host: SettingsTabHost): void {
  const choices = PROVIDERS.map((provider) => ({ title: PROVIDER_LABELS[provider], detail: PROVIDER_DETAILS[provider], value: provider }));
  openDialog(host.plugin, new ChoiceModal(host.app, "Which provider does the new profile use?", choices, (provider) => {
    let added = "";
    const saving = host.plugin.settingsStore.update((live) => {
      added = addProfile(live, provider);
    });
    host.showProfile(added);
    void saving.then(() => host.redraw());
  }));
}

async function removeProfile(host: SettingsTabHost, id: string, name: string): Promise<void> {
  const confirmed = await confirmWithModal(host.app, {
    title: `Delete "${name}"?`,
    message: "This deletes the profile, and its API key on this device. Chats that use it stay readable, but you must pick another profile before they can send again.",
    confirmText: "Delete profile",
    destructive: true,
  });
  if (!confirmed) return;
  const saving = host.plugin.settingsStore.update((live) => deleteProfile(live, id));
  host.showProfile(defaultProfileId(host.plugin.settings));
  const deleted = await saving;
  if (deleted && !isStartingProfileId(id)) clearProfileSecrets(id, new ObsidianSecretStore(host.app));
  host.redraw();
}
