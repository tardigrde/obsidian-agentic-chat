import { describe, expect, it } from "vitest";
import { collectDoctorInput, type DoctorSource } from "../../../src/agent/doctor-input";
import { buildDoctorReport } from "../../../src/agent/doctor-report";
import { doctorReportForModel } from "../../../src/agent/doctor-for-model";
import { buildRuntimeDiagnostics } from "../../../src/agent/diagnostics";
import { DEFAULT_SETTINGS, type AgenticChatSettings } from "../../../src/settings-schema";

/** Web access that is on but has no key failed only when the agent searched (rc.3 owner test, F5). */

function inputFor(web: Partial<AgenticChatSettings["web"]>) {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), openrouterApiKey: "k" };
  Object.assign(settings.web, web);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const source = {
    getRuntimeDiagnostics: () =>
      buildRuntimeDiagnostics({
        settings, mode: "safe", sessionInfo: undefined, sessionPath: null, tools: [], resourcesReloadedAt: null, contextWindow: null, thinkingLevel: "off", isStreaming: false,
        canUndo: false, lastError: undefined, contextFraction: undefined, compactionCount: 0, usage, recentEvents: [],
        resources: { skills: [], subagents: [], instructionsOverlay: "", mcpDiagnostics: [] } as never,
        observabilityHealth: { failedExports: 0 } as never,
      }),
    getSessionUsage: () => usage,
    getMessages: () => [],
    isSessionPriceUnknown: () => false,
    hasProviderKey: () => true,
    getActiveProfile: () => ({}),
    getActiveModelCapabilities: () => ({ reasoning: "unknown", sources: {} }),
  } as unknown as DoctorSource;
  return collectDoctorInput(source, settings, []);
}

const webProblem = (web: Partial<AgenticChatSettings["web"]>) => {
  const problem = buildDoctorReport(inputFor(web)).problems.find((entry) => entry.code === "web_search_no_key");
  return problem && `${problem.text} ${problem.fix}`;
};

describe("/doctor and web search", () => {
  it("names the missing key of the chosen search service", () => {
    expect(webProblem({ enabled: true, searchProvider: "brave", searchApiKey: "" })).toBe("Web search has no API key. Add the Brave key in the settings.");
    expect(webProblem({ enabled: true, searchProvider: "tavily", searchApiKey: " " })).toBe("Web search has no API key. Add the Tavily key in the settings.");
  });

  it("is quiet when web access is off, the key is there, or the service needs none", () => {
    expect(webProblem({ enabled: false, searchProvider: "brave", searchApiKey: "" })).toBeUndefined();
    expect(webProblem({ enabled: true, searchProvider: "brave", searchApiKey: "set" })).toBeUndefined();
    expect(webProblem({ enabled: true, searchProvider: "searxng", searchApiKey: "" })).toBeUndefined();
  });

  it("tells the model the same, and never that there was no last error", () => {
    const text = doctorReportForModel(inputFor({ enabled: true, searchProvider: "brave", searchApiKey: "" }), { secrets: [], isIgnored: () => false, loadedAt: null });
    expect(text).toContain("Web search has no API key. Fix: Add the Brave key in the settings.");
    expect(text).toContain("- Last error: not shown here");
  });
});
