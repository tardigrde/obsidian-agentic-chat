import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { deprecationsInUse } from "../deprecations";
import { experimentsOn } from "../experiments-availability";
import type { ModelCapabilities } from "../llm/capabilities";
import { modelCatalogStatus } from "../llm/pricing-cache";
import type { LoadedPlugin } from "../plugins/loader";
import type { AgenticChatSettings } from "../settings-schema";
import { BUILTIN_SKILL_NAMES } from "../skills/builtin-skills";
import type { AgentRuntimeDiagnostics } from "./diagnostics";
import type { DoctorInput } from "./doctor-report";
import { sumSubagentResultUsage } from "./session-usage";

/** What the report reads from one chat. `AgentService` is one. */
export interface DoctorSource {
  getRuntimeDiagnostics(): AgentRuntimeDiagnostics;
  getSessionUsage(): Usage;
  getMessages(): AgentMessage[];
  isSessionPriceUnknown(): boolean;
  hasProviderKey(): boolean;
  getActiveProfile(): { lost?: string };
  getActiveModelCapabilities(): ModelCapabilities;
}

function webSearchWithoutKey({ web }: AgenticChatSettings): string | undefined {
  if (!web.enabled || web.searchProvider === "searxng" || web.searchApiKey.trim()) return undefined;
  return web.searchProvider === "tavily" ? "Tavily" : "Brave";
}

/** The one input of the health report: `/doctor` and the `diagnostics` tool both read it, so they cannot drift apart. */
export function collectDoctorInput(source: DoctorSource, settings: AgenticChatSettings, plugins: readonly LoadedPlugin[]): DoctorInput {
  return {
    diagnostics: source.getRuntimeDiagnostics(),
    plugins,
    pluginsFolder: settings.plugins.folder || ".agentic-plugins",
    catalog: modelCatalogStatus(),
    sessionCostUsd: source.getSessionUsage().cost?.total ?? 0,
    subagentCostUsd: sumSubagentResultUsage(source.getMessages()).usage.cost.total,
    priceUnknown: source.isSessionPriceUnknown(),
    hasApiKey: source.hasProviderKey(),
    webSearchWithoutKey: webSearchWithoutKey(settings),
    lostProfile: source.getActiveProfile().lost,
    builtinSkillNames: BUILTIN_SKILL_NAMES,
    deprecations: deprecationsInUse(),
    capabilities: source.getActiveModelCapabilities(),
    experimentsOn: experimentsOn(settings).map((experiment) => experiment.label),
  };
}
