import { describe, expect, it } from "vitest";
import type { AgentRuntimeDiagnostics } from "../../../src/agent/diagnostics";
import { buildDoctorReport, type DoctorInput } from "../../../src/agent/doctor-report";

const NOW = Date.parse("2026-11-21T12:00:00Z");

function diagnostics(): AgentRuntimeDiagnostics {
  return {
    session: { id: "s1", path: "sessions/s1.jsonl", name: "Plan", messageCount: 3 },
    provider: "openrouter",
    model: "acme/unknown-price",
    modelOverride: null,
    contextWindow: 128_000,
    thinkingLevel: "off",
    mode: "safe",
    approval: { perToolOverrides: 0 },
    tools: ["read"],
    resources: { skillCount: 0, subagentCount: 0, hasInstructionsOverlay: false, lastReloadAt: null, mcpServers: [] },
    observability: { enabled: false, backend: "langfuse", endpointConfigured: false, payloadMode: "metadata", sampleRate: 100, exportHealth: { attemptedExports: 0, successfulExports: 0, failedExports: 0, droppedTraces: 0 } as never },
    state: { isStreaming: false, canUndo: false, lastError: null, contextPercent: 10, compactionCount: 0, totalTokens: 1_000 },
    recentEvents: [],
  };
}

describe("M24: /doctor cost for an unknown-price model", () => {
  it("does not present a bare $0.00 cost when the price is unknown", () => {
    const input: DoctorInput = {
      diagnostics: diagnostics(),
      plugins: [],
      pluginsFolder: ".agentic-plugins",
      catalog: { fetchedAt: NOW, outdated: false, models: 10, lastError: null, failedAttempts: 0 },
      sessionCostUsd: 0,
      subagentCostUsd: 0,
      hasApiKey: true,
      builtinSkillNames: [],
      now: NOW,
      capabilities: { reasoning: "yes", sources: { reasoning: "OpenRouter catalog" } },
    };
    const report = buildDoctorReport(input);
    const costRows = [
      ...report.essentials.filter(([name]) => name === "Cost"),
      ...(report.sections.find((s) => s.title === "Session and cost")?.rows ?? []).filter(([name]) => name === "Cost"),
    ];
    expect(costRows.length).toBeGreaterThan(0);
    for (const [, value] of costRows) expect(value).toContain("unknown");
  });
});
