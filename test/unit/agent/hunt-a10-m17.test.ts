import { describe, expect, it } from "vitest";
import { buildDoctorReport, type DoctorInput } from "../../../src/agent/doctor-report";
import type { AgentRuntimeDiagnostics } from "../../../src/agent/diagnostics";

function diagnostics(overrides: Partial<AgentRuntimeDiagnostics> = {}): AgentRuntimeDiagnostics {
  return {
    session: { id: "s1", path: "sessions/s1.jsonl", name: null, messageCount: 0 },
    provider: "openai-compatible",
    model: "",
    modelOverride: null,
    contextWindow: 0,
    thinkingLevel: "default",
    mode: "safe",
    approval: { perToolOverrides: 0 },
    tools: [],
    resources: { skillCount: 0, subagentCount: 0, hasInstructionsOverlay: false, lastReloadAt: null, mcpServers: [] },
    observability: { enabled: false, backend: "langfuse", endpointConfigured: false, payloadMode: "metadata", sampleRate: 100, exportHealth: { attemptedExports: 0, successfulExports: 0, failedExports: 0, droppedTraces: 0 } as never },
    state: { isStreaming: false, canUndo: false, lastError: null, contextPercent: null, compactionCount: 0, totalTokens: 0 },
    recentEvents: [],
    ...overrides,
  };
}

describe("hunt M17: empty model id", () => {
  it("/doctor names an empty model as a problem, like a missing key", () => {
    const input: DoctorInput = {
      diagnostics: diagnostics(),
      plugins: [],
      pluginsFolder: ".agentic-plugins",
      catalog: { fetchedAt: Date.now(), outdated: false, models: 0, lastError: null, failedAttempts: 0 },
      sessionCostUsd: 0,
      subagentCostUsd: 0,
      hasApiKey: true,
      builtinSkillNames: [],
    };
    const report = buildDoctorReport(input);
    expect(report.problems.map((problem) => problem.text).join("\n")).toMatch(/model/i);
    expect(report.status).not.toBe("ok");
  });
});
