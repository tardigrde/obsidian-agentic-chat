import type { SettingDefinitionItem } from "obsidian";
import { type ApprovalPolicy, type ApprovalSettings, setPerToolApproval } from "./agent/approval";
import { boundedNumberRow, controlDef, headingRow, row } from "./settings-definition-kit";
import type { AgenticChatSettings } from "./settings-schema";
import { TOOL_CATALOG } from "./tools/tool-catalog";
import type { SettingsTabHost } from "./settings-tab-host";

export interface PerToolApprovalRow {
  toolName: string;
  label: string;
  mutating: boolean;
  /** The label on the dropdown's `default` option: the policy an unset tool really follows. */
  defaultLabel: string;
}

/**
 * Read-only tools run unless overridden; mutating tools follow the global
 * policy. A recursive delete still asks when that policy is allow.
 */
export function defaultApprovalOptionLabel(approval: ApprovalSettings, toolName: string, mutating: boolean): string {
  if (toolName === "delete" && approval.mutating === "allow") return "Default (allow, folders ask)";
  return `Default (${mutating ? approval.mutating : "allow"})`;
}

/** One approval row per catalog tool, keyed by the tool name the gate reads. */
export function perToolApprovalRows(settings: AgenticChatSettings): PerToolApprovalRow[] {
  return TOOL_CATALOG.map((tool) => ({
    toolName: tool.name,
    label: tool.label,
    mutating: tool.mutating,
    defaultLabel: defaultApprovalOptionLabel(settings.approval, tool.name, tool.mutating),
  }));
}

export function agentDefinitions(_settings: AgenticChatSettings, _host: SettingsTabHost): SettingDefinitionItem[] {
  return [
    headingRow("Context window"),
    controlDef(
      "Auto-compaction",
      { type: "toggle", key: "compaction.enabled" },
      "Summarize older turns automatically as the context window fills, so long conversations don't hit the " +
        "model limit or spike cost.",
    ),
  ];
}

export function approvalDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const items: SettingDefinitionItem[] = [
    controlDef(
      "Before mutating tools",
      {
        type: "dropdown",
        key: "approval.mutating",
        options: { allow: "Allow automatically", ask: "Ask each time", deny: "Deny (read-only mode)" },
      },
      "Gate tools that change the vault. Read-only tools always run. 'Ask' shows a confirm dialog.",
    ),
  ];

  items.push(
    row("Per-tool overrides", (setting) => {
      setting
        .setDesc(
          "Override allow/ask/deny for individual tools ('Default' follows the rule above; read-only tools always run). " +
          "Dispatch is allow/deny only, and a recursive delete always asks unless deletes are explicitly allowed.",
        )
        .setHeading();
    }),
  );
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

/** Upper bound for the cost rows: far above any real budget, so a typo like 1e21 is caught. */
const MAX_COST_USD = 1_000_000;

export function notificationDefinitions(settings: AgenticChatSettings, host: SettingsTabHost): SettingDefinitionItem[] {
  const save = (): Promise<void> => host.save();
  return [
    controlDef(
      "Background notifications",
      { type: "toggle", key: "notifications.enabled" },
      "Show toasts for background signals (agent finished while you're elsewhere, context window filling, cost cap). Errors always show.",
    ),
    boundedNumberRow({
      name: "Cost alert (USD)",
      emptyValue: 0,
      desc: "Notify once when a conversation's cost crosses this amount. 0 disables.",
      min: 0,
      max: MAX_COST_USD,
      decimals: true,
      get: () => settings.notifications.costAlertUsd,
      set: async (value) => {
        settings.notifications.costAlertUsd = value;
        await save();
      },
    }),
    boundedNumberRow({
      name: "Hard spend cap (USD)",
      emptyValue: 0,
      desc:
        "Block new turns, and stop a turn already running, once this conversation's cost reaches this amount. " +
        "0 turns the cap off. Applies only to models with known pricing.",
      min: 0,
      max: MAX_COST_USD,
      decimals: true,
      get: () => settings.notifications.costCapUsd,
      set: async (value) => {
        settings.notifications.costCapUsd = value;
        await save();
      },
    }),
    boundedNumberRow({
      name: "Spend cap, all conversations (USD)",
      emptyValue: 0,
      desc:
        "Block new turns, and stop a turn already running, once the total across all conversations reaches this amount. " +
        "The total counts from the first turn after you update the plugin, and never resets. 0 turns the cap off. " +
        "Applies only to models with known pricing.",
      min: 0,
      max: MAX_COST_USD,
      decimals: true,
      get: () => settings.notifications.totalCapUsd,
      set: async (value) => {
        settings.notifications.totalCapUsd = value;
        await save();
      },
    }),
  ];
}
