import { describe, expect, it } from "vitest";
import { createMcpServerSettings, type McpServerSettings } from "../../../src/mcp/settings";
import { McpSettingsSection } from "../../../src/settings-mcp-section";
import { DEFAULT_SETTINGS } from "../../../src/settings-schema";

/** Owner decision for A11-M11: a disabled MCP server offers no Refresh, because a refresh enables it. */

type Item = { render?: (setting: unknown, group: unknown) => void };

function buttonLabels(server: McpServerSettings): string[] {
  const labels: string[] = [];
  const settings = structuredClone(DEFAULT_SETTINGS);
  const section = new McpSettingsSection({ plugin: { settings } } as never) as unknown as {
    mcpToolApprovalDefinitions: (s: typeof settings, server: McpServerSettings) => Item[];
  };
  const button = {
    setButtonText: (label: string) => {
      labels.push(label);
      return button;
    },
    setDisabled: () => button,
    onClick: () => button,
  };
  const setting = {
    settingEl: { createDiv: () => undefined },
    setName: () => setting,
    setDesc: () => setting,
    setClass: () => setting,
    setHeading: () => setting,
    addButton: (build: (b: unknown) => void) => {
      build(button);
      return setting;
    },
  };
  const items = section.mcpToolApprovalDefinitions(settings, server);
  items[0]?.render?.(setting, undefined);
  return labels;
}

function server(enabled: boolean): McpServerSettings {
  return createMcpServerSettings({ id: "docs", name: "Docs", url: "https://mcp.example.com/mcp", enabled });
}

describe("A11-M11 Refresh tools", () => {
  it("is offered for an enabled server", () => {
    expect(buttonLabels(server(true))).toContain("Refresh tools");
  });

  it.fails("A11-M11: is not offered for a disabled server", () => {
    expect(buttonLabels(server(false))).not.toContain("Refresh tools");
  });
});
