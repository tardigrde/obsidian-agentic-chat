import { describe, expect, it } from "vitest";
import { buildDoctorReport, type DoctorInput } from "../../../src/agent/doctor-report";
import { providerErrorHint } from "../../../src/agent/provider-error-text";
import { authorFromValue } from "../../../src/plugins/manifest-author";
import { apiKeyForProvider, DEFAULT_SETTINGS } from "../../../src/settings-schema";
import { resolve, suggest, type AcContext, type AcQuery } from "../../../src/ui/autocomplete";
import { visibleCommands } from "../../../src/ui/commands";

/** Follow-ups of the #745 review, fixed before 1.3.1-rc.1 (PR745-N2..N9). */

const mentionContext = (paths: string[]): AcContext => ({
  commands: visibleCommands(),
  skills: [],
  files: paths.map((path) => ({ path, type: "file" as const })),
});
const mention = (query: string): AcQuery => ({ kind: "mention", range: [0, query.length + 1], query });

describe("#-named note mentions", () => {
  it("PR745-N6: a part-typed #-named note is offered as the plain note, not a heading", () => {
    const items = suggest(mention("rg2/n#2"), mentionContext(["rg2/n#2.md"]));
    expect(items[0]).toMatchObject({ value: "rg2/n#2.md", label: "n#2.md" });
  });

  it("PR745-N7: a block reference ends at the first space; the prose stays in the composer", () => {
    const query = mention("rg2/n#2.md^a1 quote it");
    const items = suggest(query, mentionContext(["rg2/n#2.md"]));
    expect(items[0]).toMatchObject({ value: "rg2/n#2.md^a1" });
    const out = resolve("@rg2/n#2.md^a1 quote it", query, items[0]);
    expect(out.attach).toBe("rg2/n#2.md^a1");
    expect(out.text).toBe(" quote it");
  });

  it("PR745-N2: an accented #-named note matches in both Unicode forms", () => {
    const composed = String.fromCharCode(0xe9); // e with acute, one code point
    const decomposed = "e" + String.fromCharCode(0x301); // e plus a combining acute
    const nfc = "rg2/caf" + composed + "#2.md";
    const nfd = "rg2/caf" + decomposed + "#2.md";
    for (const [stored, typed] of [[nfc, nfd], [nfd, nfc]]) {
      const query = mention(typed + " quote it");
      const items = suggest(query, mentionContext([stored]));
      expect(items[0]?.value).toBe(stored);
      expect(resolve("@" + typed + " quote it", query, items[0]).text).toBe(" quote it");
    }
  });
});

describe("/doctor partial plugins", () => {
  const input = (plugin: Record<string, unknown>): DoctorInput =>
    ({
      diagnostics: {
        session: { id: "s1", path: "sessions/s1.jsonl", name: "Plan", messageCount: 1 },
        provider: "ollama",
        model: "m",
        thinkingLevel: "off",
        mode: "safe",
        approval: { perToolOverrides: 0 },
        tools: ["read"],
        resources: { skillCount: 0, subagentCount: 0, hasInstructionsOverlay: false, lastReloadAt: null, mcpServers: [] },
        observability: { enabled: false, exportHealth: { failedExports: 0 } },
        state: { isStreaming: false, canUndo: false, lastError: null, contextPercent: 1, compactionCount: 0, totalTokens: 10 },
        recentEvents: [],
      },
      plugins: [{ name: "pkg", builtin: false, auditStatus: "partial", skills: [], skillReports: [], reports: [], ...plugin }],
      pluginsFolder: ".agentic-plugins",
      catalog: { fetchedAt: Date.now(), outdated: false, models: 0, lastError: null, failedAttempts: 0 },
      sessionCostUsd: 0,
      subagentCostUsd: 0,
      hasApiKey: true,
      builtinSkillNames: [],
      now: Date.now(),
    }) as unknown as DoctorInput;

  it("PR745-N8: a disabled plugin with skipped skills is not a problem", () => {
    const report = buildDoctorReport(input({ enabled: false, skillReports: [{ severity: "error", message: "skill skipped" }] }));
    expect(report.problems.filter((problem) => problem.text.includes('"pkg"'))).toEqual([]);
  });

  it("PR745-N3: an MCP-only partial plugin names its own reason, not skipped skills", () => {
    const report = buildDoctorReport(
      input({ enabled: true, reports: [{ severity: "warning", message: 'MCP server "x" has no url and was skipped.' }] }),
    );
    const text = report.problems.map((problem) => problem.text).join("\n");
    expect(text).toContain('MCP server "x" has no url');
    expect(text).not.toContain("some skills were skipped");
  });
});

describe("provider error hint spellings", () => {
  it("PR746-N2: ignores a non-status number in parentheses and reads Error 401", () => {
    expect(providerErrorHint("Read (404 lines) from the note")).toBeUndefined();
    expect(providerErrorHint("Error 401: Unauthorized")).toMatch(/API key/);
  });

  it("PR745-N9: reads the status in the common spellings", () => {
    expect(providerErrorHint("openai-compatible API error (401) Unauthorized")).toMatch(/API key/);
    expect(providerErrorHint("Request failed with status 429")).toMatch(/Wait/);
    expect(providerErrorHint("HTTP 503 Service Unavailable")).toMatch(/provider has a problem/);
    expect(providerErrorHint("Tool failed after 500 ms")).toBeUndefined();
    expect(providerErrorHint("Read 404 lines from the note")).toBeUndefined();
  });
});

describe("manifest author", () => {
  it("PR745-N5: a deeply nested author array does not overflow the stack", () => {
    let value: unknown = "Deep";
    for (let depth = 0; depth < 100_000; depth += 1) value = [value];
    expect(() => authorFromValue(value)).not.toThrow();
    expect(authorFromValue(["Ann", { name: "Bob" }])).toEqual({ name: "Ann" });
  });
});

describe("empty API key for a local OpenAI-compatible server", () => {
  it("PR745-N4: a base URL without http(s) never counts as local", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.openaiCompatibleApiKey = "";
    for (const url of ["api.venice.ai:443/api/v1", "localhost:8000/v1"]) {
      settings.openaiCompatibleBaseUrl = url;
      expect(apiKeyForProvider(settings, "openai-compatible")).toBeUndefined();
    }
    settings.openaiCompatibleBaseUrl = "http://localhost:8000/v1";
    expect(apiKeyForProvider(settings, "openai-compatible")).toBe("no-key");
  });
});
