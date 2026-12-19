import { describe, expect, it, vi } from "vitest";
import { renderItemsInto } from "../../src/settings-definition-kit";
import { McpSettingsSection } from "../../src/settings-mcp-section";
import { DEFAULT_SETTINGS } from "../../src/settings-schema";
import type { LoadedPlugin } from "../../src/plugins/loader";

function mcpServersText(): string {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.mcp.enabled = true;
  const disabled = {
    rootPath: ".agentic-plugins/demo-mcp",
    name: "demo-mcp",
    enabled: false,
    manifestProblem: null,
    skills: [],
    skillReports: [],
    mcpValidation: null,
    mcpServers: [{ id: "demo", name: "Demo", url: "https://mcp.example.com/mcp" }],
    reports: [],
    auditStatus: "ok",
  } as unknown as LoadedPlugin;
  const host = {
    app: {},
    plugin: { pluginService: { getLoaded: () => [disabled] }, settings },
    save: vi.fn(async () => undefined),
    getControlValue: () => undefined,
    setControlValue: vi.fn(async () => undefined),
    redraw: vi.fn(),
    ensurePluginsLoaded: vi.fn(),
    invalidatePluginLoad: vi.fn(),
  };
  const section = new McpSettingsSection(host as never);
  const item = section.definitions(settings).find((entry) => "name" in entry && entry.name === "MCP servers");
  expect(item).toBeDefined();
  const container = document.createElement("div");
  document.body.append(container);
  renderItemsInto(container, item ? [item] : []);
  return container.textContent ?? "";
}

describe("MCP settings section with a disabled package (A12-M28)", () => {
  it("does not say there are no MCP servers when a disabled package holds one", () => {
    const text = mcpServersText();
    expect(text).not.toContain("No MCP servers");
    expect(text).toMatch(/disabled/i);
    expect(text).toContain("demo-mcp");
  });
});
