import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import AgenticChatPlugin from "../../../src/main";
import { DEPRECATIONS } from "../../../src/deprecations";
import { experimentalToolNames } from "../../../src/experiments";
import { PluginService } from "../../../src/plugins/service";
import { DEFAULT_SETTINGS, mergeSettings } from "../../../src/settings-schema";
import { TOOL_CATALOG } from "../../../src/tools/tool-catalog";
import { SLASH_COMMANDS } from "../../../src/ui/commands";
import { FakeApp } from "../../helpers/fake-vault";

vi.mock("../../../src/llm/pricing-cache", () => ({ initPricingCache: () => undefined }));

/**
 * The 1.x contract (docs/development/contract.md): names a user typed, bound,
 * or stored. The snapshot only grows during 1.x. A name may leave the code only
 * as an `alias` entry in src/deprecations.ts that lists it, so it keeps working.
 * Refresh after adding a name: CONTRACT_UPDATE=1 npx vitest run --config config/vitest.config.ts test/unit/settings/contract.test.ts
 */
const SNAPSHOT = path.join("test", "fixtures", "contract", "1.x.json");

/** Stored values a user picked; each must load unchanged. */
const SETTING_VALUES: Record<string, readonly string[]> = {
  provider: ["openrouter", "ollama", "openai-compatible"],
  openaiCompatibleApiFormat: ["chat-completions", "responses"],
  thinkingLevel: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  "web.searchProvider": ["tavily", "brave", "searxng"],
  "observability.backend": ["langfuse", "otlp"],
  "observability.payloadMode": ["metadata", "redacted-previews", "full-content"],
};

type Contract = Record<string, string[]>;

function settingKeys(value: unknown, prefix = ""): string[] {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, child]) => settingKeys(child, prefix ? `${prefix}.${key}` : key));
  }
  return [prefix];
}

/** Load the real plugin once and record what it registers with Obsidian. */
async function registeredNames(): Promise<{ commandIds: string[]; viewTypes: string[]; protocolActions: string[] }> {
  const app = new FakeApp();
  const workspace = app.workspace as unknown as Record<string, unknown>;
  workspace.on = () => undefined;
  workspace.getLeavesOfType = () => [];
  (app.vault as unknown as { on: () => void }).on = () => undefined;
  (app as unknown as { secretStorage: unknown }).secretStorage = { getSecret: () => "", setSecret: () => undefined };
  const plugin = new (AgenticChatPlugin as unknown as new () => AgenticChatPlugin)();
  const target = plugin as unknown as Record<string, unknown>;
  target.app = app;
  target.manifest = { id: "agentic-chat", dir: ".obsidian/plugins/agentic-chat" };
  target.loadData = async () => null;
  target.saveData = async () => undefined;
  const names = { commandIds: [] as string[], viewTypes: [] as string[], protocolActions: [] as string[] };
  target.addCommand = (command: { id: string }) => names.commandIds.push(command.id);
  target.registerView = (type: string) => names.viewTypes.push(type);
  target.registerObsidianProtocolHandler = (action: string) => names.protocolActions.push(action);
  for (const method of ["addRibbonIcon", "addSettingTab", "registerEvent"]) target[method] = () => undefined;
  const service = new PluginService(app as unknown as App, () => plugin.settings, () => plugin.saveSettings());
  service.ensureMySkillsMaterialized = async () => false;
  target.pluginService = service;
  await plugin.onload();
  return names;
}

async function currentContract(): Promise<Contract> {
  const registered = await registeredNames();
  const sorted = (values: string[]) => [...new Set(values)].sort();
  return {
    // The plugin id prefixes every command ID (hotkeys) and names the data folder.
    pluginId: [JSON.parse(readFileSync("manifest.json", "utf8")).id as string],
    // An experiment's tools are outside the contract until it graduates (ADR 0018).
    tools: sorted(TOOL_CATALOG.filter((tool) => !experimentalToolNames().has(tool.name)).map((tool) => tool.name)),
    slashCommands: sorted(SLASH_COMMANDS.map((command) => command.name)),
    commandIds: sorted(registered.commandIds),
    viewTypes: sorted(registered.viewTypes),
    protocolActions: sorted(registered.protocolActions),
    settingKeys: sorted(settingKeys(DEFAULT_SETTINGS)),
    settingValues: sorted(Object.entries(SETTING_VALUES).flatMap(([key, values]) => values.map((value) => `${key}=${value}`))),
  };
}

/** Names an alias entry keeps working, or a migration entry reads and rewrites on load, as "<group>:<name>". */
function aliasNames(): Set<string> {
  return new Set(
    Object.values(DEPRECATIONS as Record<string, { kind: string; names?: readonly string[] }>)
      .filter((entry) => entry.kind === "alias" || entry.kind === "migration")
      .flatMap((entry) => entry.names ?? []),
  );
}

describe("1.x contract", () => {
  it("keeps every name in the snapshot, and the snapshot lists every current name", async () => {
    const current = await currentContract();
    const snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Contract;
    const aliases = aliasNames();
    const removed: string[] = [];
    const added: string[] = [];
    for (const group of new Set([...Object.keys(snapshot), ...Object.keys(current)])) {
      const was = new Set(snapshot[group] ?? []);
      const now = new Set(current[group] ?? []);
      for (const name of was) if (!now.has(name) && !aliases.has(`${group}:${name}`)) removed.push(`${group}:${name}`);
      for (const name of now) if (!was.has(name)) added.push(`${group}:${name}`);
    }
    expect(removed, "a 1.x name was removed or renamed: keep it working with an alias entry, or migrate it on load with a migration entry, in src/deprecations.ts").toEqual([]);
    // Update mode records additions only: a removal failed above, before any write.
    if (process.env.CONTRACT_UPDATE === "1" && added.length > 0) {
      const merged = Object.fromEntries(
        Object.keys({ ...snapshot, ...current }).map((group) => [
          group,
          [...new Set([...(snapshot[group] ?? []), ...(current[group] ?? [])])].sort(),
        ]),
      );
      writeFileSync(SNAPSHOT, `${JSON.stringify(merged, null, 2)}\n`);
      return;
    }
    expect(added, "a new name: run CONTRACT_UPDATE=1 npx vitest run --config config/vitest.config.ts test/unit/settings/contract.test.ts and commit the snapshot").toEqual([]);
  });

  it("loads every stored setting value a user could pick, unchanged", () => {
    for (const [key, values] of Object.entries(SETTING_VALUES)) {
      for (const value of values) {
        const [head, leaf] = key.split(".");
        const stored = leaf ? { [head]: { [leaf]: value } } : { [head]: value };
        const merged = mergeSettings(stored) as unknown as Record<string, Record<string, unknown> | unknown>;
        const loaded = leaf ? (merged[head] as Record<string, unknown>)[leaf] : merged[head];
        expect(loaded, `${key}=${value}`).toBe(value);
      }
    }
  });

  it("keeps a per-tool approval for every built-in tool", () => {
    for (const tool of TOOL_CATALOG) {
      for (const policy of ["allow", "ask", "deny"]) {
        const merged = mergeSettings({ approval: { mutating: "ask", perTool: { [tool.name]: policy } } } as never);
        expect(merged.approval.perTool[tool.name], `${tool.name}=${policy}`).toBe(policy);
      }
    }
  });
});
