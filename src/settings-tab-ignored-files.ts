import type { SettingDefinitionItem } from "obsidian";
import { validatedControlRow } from "./settings-definition-kit";
import type { AgenticChatSettings } from "./settings-schema";
import type { SettingsTabHost } from "./settings-tab-host";

export function ignoredFileDefinitions(_settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    // A rule the matcher would drop must not look saved: the field's check rejects it at once.
    validatedControlRow(host, {
      name: "Ignored paths",
      key: "ignoredGlobs",
      context: () => ({ configDir: host.app.vault.configDir }),
      desc:
        "Private rules, separated by commas or new lines. A path glob or name (Private/, *.secret.md, private), " +
        "a tag (#private, nested tags too), or a property (private=true; private= for any value). " +
        "The agent cannot read, list, search, or change matching notes, and is told they are private. " +
        "A private active note is never sent.",
      placeholder: "Private/, *.secret.md, #private, private=true",
      multiline: true,
      rows: 6,
      cls: "agentic-chat-system-prompt",
    }),
  ];
}
