import type { SettingDefinitionItem } from "obsidian";
import { validatedTextRow } from "./settings-definition-kit";
import { validateIgnoreRules } from "./settings-validation";
import type { AgenticChatSettings } from "./settings-schema";
import type { SettingsTabHost } from "./settings-tab-host";

export function ignoredFileDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    validatedTextRow({
      name: "Ignored paths",
      desc:
        "Private rules, separated by commas or new lines. A path glob or name (Private/, *.secret.md, private), " +
        "a tag (#private, nested tags too), or a property (private=true; private= for any value). " +
        "The agent cannot read, list, search, or change matching notes, and is told they are private. " +
        "A private active note is never sent.",
      placeholder: "Private/, *.secret.md, #private, private=true",
      multiline: true,
      rows: 6,
      cls: "agentic-chat-system-prompt",
      get: () => settings.ignoredGlobs,
      // A rule the matcher would drop must not look saved: reject it at once.
      validate: (raw) => validateIgnoreRules(raw, host.app.vault.configDir),
      set: async (raw) => {
        settings.ignoredGlobs = raw;
        await host.save();
      },
    }),
  ];
}
