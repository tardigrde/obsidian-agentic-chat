import type { SettingDefinitionItem } from "obsidian";
import { type ApprovalPolicy, setPerToolApproval } from "./agent/approval";
import { controlDef, fieldControl, fieldNumberRow, headingRow, row } from "./settings-definition-kit";
import type { AgenticChatSettings } from "./settings-schema";
import { TOOL_CATALOG } from "./tools/tool-catalog";
import type { SettingsTabHost } from "./settings-tab-host";
import { EXPERIMENTS, experimentIssueUrl, isExperimentStoredOn, setExperimentEnabled, type Availability, type ExperimentDefinition, type ExperimentId, type ExperimentSettings } from "./experiments";
import { experimentAvailability, isExperimentOn } from "./experiments-availability";

export interface PerToolApprovalRow {
  toolName: string;
  label: string;
  mutating: boolean;
  /** The label on the dropdown's `default` option: the policy an unset tool really follows. */
  defaultLabel: string;
}

/** Read-only tools run unless overridden; mutating tools ask in Safe and run in YOLO (ADR 0017). */
export function defaultApprovalOptionLabel(mutating: boolean): string {
  return mutating ? "Default (ask)" : "Default (allow)";
}

/** One approval row per catalog tool, keyed by the tool name the gate reads. An experimental tool has a row only while its experiment is on. */
export function perToolApprovalRows(
  settings: ExperimentSettings = { experiments: {} },
  experimentOn: (id: ExperimentId) => boolean = (id) => isExperimentOn(settings, id),
): PerToolApprovalRow[] {
  return TOOL_CATALOG.filter((tool) => !tool.experiment || experimentOn(tool.experiment)).map((tool) => ({
    toolName: tool.name,
    label: tool.label,
    mutating: tool.mutating,
    defaultLabel: defaultApprovalOptionLabel(tool.mutating),
  }));
}

export function agentDefinitions(_settings: AgenticChatSettings, _host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    headingRow("Context window"),
    controlDef(
      "Auto-compaction",
      fieldControl("compaction.enabled"),
      "Summarize older turns automatically as the context window fills, so long conversations don't hit the " +
        "model limit or spike cost.",
    ),
  ];
}

export function approvalDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const items: SettingDefinitionItem[] = [
    row("Per-tool overrides", (setting) => {
      setting
        .setDesc(
          "Tools that change the vault ask in Safe mode and run in YOLO; read-only tools always run. " +
            "A row set to Allow, Ask, or Deny wins over the mode. A recursive delete always asks unless deletes are explicitly allowed.",
        )
        .setHeading();
    }),
  ];
  for (const tool of perToolApprovalRows(settings)) {
    items.push(
      row(tool.label, (setting) => {
        const detail =
          tool.toolName === "subagent"
            ? "dispatch is allowed; Ask shows an approval card first; Deny blocks it"
            : tool.toolName === "delete"
              ? "mutating; recursive delete always asks unless allowed"
              : tool.mutating
                ? "mutating"
                : "read-only";
        setting.setDesc(`${tool.toolName} · ${detail}`).addDropdown((dropdown) => {
          dropdown
            .addOption("default", tool.defaultLabel)
            .addOption("allow", "Allow")
            .addOption("ask", "Ask")
            .addOption("deny", "Deny")
            .setValue(settings.approval.perTool[tool.toolName] ?? "default")
            .onChange(async (value) => {
              setPerToolApproval(settings.approval, tool.toolName, value as ApprovalPolicy | "default");
              await host.save();
            });
        });
      }),
    );
  }
  return items;
}

export function notificationDefinitions(_settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    controlDef(
      "Background notifications",
      fieldControl("notifications.enabled"),
      "Show toasts for background signals (agent finished while you're elsewhere, context window filling, cost cap). Errors always show.",
    ),
    fieldNumberRow(host, "notifications.costAlertUsd", {
      name: "Cost alert (USD)",
      emptyValue: 0,
      desc: "Notify once when a conversation's cost crosses this amount. 0 disables.",
    }),
    fieldNumberRow(host, "notifications.costCapUsd", {
      name: "Spend cap per conversation (USD)",
      emptyValue: 0,
      desc:
        "Block new turns, and stop a turn already running, once this conversation's cost reaches this amount. " +
        "0 turns the cap off. Applies only to models with known pricing.",
    }),
    fieldNumberRow(host, "notifications.totalCapUsd", {
      name: "Spend cap, all conversations (USD)",
      emptyValue: 0,
      desc:
        "Block new turns, and stop a turn already running, once the total across all conversations reaches this amount. " +
        "The total counts from the first turn after you update the plugin, and never resets. 0 turns the cap off. " +
        "Applies only to models with known pricing.",
    }),
  ];
}

export const EXPERIMENTAL_SECTION_TEXT =
  "Experimental features can change or be removed in any release. Turn one on only to try it. " +
  "Their names and settings are not part of the stable 1.x contract until they graduate.";

/** One toggle per experiment. An experiment that cannot run here shows a disabled toggle and the reason. */
export function experimentalDefinitions(
  settings: AgenticChatSettings,
  host: SettingsTabHost,
  experiments: readonly ExperimentDefinition[] = EXPERIMENTS,
  availability: (id: ExperimentId) => Availability = experimentAvailability,
): SettingDefinitionItem[] {
  if (experiments.length === 0) return [];
  const items: SettingDefinitionItem[] = [row("", (setting) => void setting.setDesc(EXPERIMENTAL_SECTION_TEXT))];
  for (const experiment of experiments) {
    const status = availability(experiment.id);
    items.push(
      row(experiment.label, (setting) => {
        setting.setDesc(
          createFragment((fragment) => {
            fragment.appendText(`${experiment.description} `);
            fragment.createEl("a", { text: `Issue #${experiment.issue}`, href: experimentIssueUrl(experiment.issue) });
            fragment.appendText(".");
            if (!status.available) fragment.appendText(` Not available on this device: ${status.reason}`);
          }),
        );
        setting.addToggle((toggle) => {
          toggle
            .setValue(status.available && isExperimentStoredOn(settings, experiment.id))
            .setDisabled(!status.available)
            .onChange(async (value) => {
              setExperimentEnabled(settings, experiment.id, value);
              await host.save();
              // The approval section has a row for each tool of an experiment that is on.
              host.redraw();
            });
        });
      }),
    );
  }
  return items;
}
