import { formatUsd } from "../utils/format-usd";
import type { LoadedPlugin } from "../plugins/loader";
import type { ModelCatalogStatus } from "../llm/pricing-cache";
import type { CapabilityField, ModelCapabilities } from "../llm/capabilities";
import type { AgentRuntimeDiagnostics } from "./diagnostics";
import { formatMcpDiagnosticRows, mcpErrorText } from "./diagnostics";
import { isCostCapError } from "./error-classifier";

/**
 * `/doctor` as one object (U4 #17, owner decision 2026-11-21): problems first,
 * each with a fix; then the essentials; then folded sections. The same object
 * yields a small redacted `diagnostics` entry for the session, so the chaos
 * miner sees what `/doctor` saw.
 */

export type DoctorSeverity = "error" | "warn";

export interface DoctorProblem {
  /** Stable code for the miner and tests: `mcp_error`, `catalog_stale`, ... */
  code: string;
  severity: DoctorSeverity;
  text: string;
  fix: string;
}

export interface DoctorSection {
  title: string;
  /** Counts on the folded line: `3 loaded, 1 failed`. */
  summary: string;
  rows: Array<[string, string]>;
}

export interface DoctorReport {
  status: "ok" | "warn" | "error";
  problems: DoctorProblem[];
  essentials: Array<[string, string]>;
  /** Informational notes (not problems), e.g. a vault skill overriding a built-in. */
  notes: string[];
  sections: DoctorSection[];
}

export interface DoctorInput {
  diagnostics: AgentRuntimeDiagnostics;
  plugins: readonly LoadedPlugin[];
  pluginsFolder: string;
  catalog: ModelCatalogStatus;
  /** Session cost in USD, subagents included, and the subagent part. */
  sessionCostUsd: number;
  subagentCostUsd: number;
  /** True when the active model's cost is unknown (no price, or gateway omitted usage). */
  priceUnknown?: boolean;
  hasApiKey: boolean;
  /** Web access is on, but this search service has no API key. */
  webSearchWithoutKey?: string;
  /** Why this chat's profile cannot send (deleted or without a key); the chat asks for another one. */
  lostProfile?: string;
  builtinSkillNames: readonly string[];
  /** Legacy paths this load used (src/deprecations.ts); the next major removes them. */
  deprecations?: ReadonlyArray<{ id?: string; what: string; replacement?: string; removeIn: string }>;
  /** What is known about the active model and who said it (gateway probe, catalog, settings). */
  capabilities?: ModelCapabilities;
  /** Labels of the experimental features that are on. */
  experimentsOn?: readonly string[];
  now?: number;
}

/** A catalog older than this is a problem when its last fetch failed. */
const CATALOG_STALE_MS = 24 * 60 * 60 * 1000;

const STATUS_EMOJI: Record<DoctorReport["status"], string> = { ok: "✅", warn: "⚠️", error: "❌" };
const SEVERITY_EMOJI: Record<DoctorSeverity, string> = { error: "❌", warn: "⚠️" };

export function buildDoctorReport(input: DoctorInput): DoctorReport {
  const { diagnostics: d } = input;
  const now = input.now ?? Date.now();
  const problems: DoctorProblem[] = [];

  if (input.lostProfile) {
    problems.push({ code: "lost_profile", severity: "error", text: input.lostProfile, fix: "Run /model and pick a profile, or add its key in Settings → Models." });
  } else if (!input.hasApiKey && d.provider !== "ollama") {
    problems.push({ code: "no_api_key", severity: "error", text: `No API key for ${d.provider}.`, fix: "Settings → Models: add the key." });
  }
  if (!d.model.trim()) {
    problems.push({ code: "no_model", severity: "error", text: `No model is selected for ${d.provider}.`, fix: "Settings → Models: choose a model." });
  }
  // A disabled plugin is not used, so its failed load is not a problem (PR746-N4).
  const failedPlugins = input.plugins.filter((plugin) => plugin.auditStatus === "failed" && plugin.enabled !== false);
  for (const plugin of failedPlugins) {
    problems.push({
      code: "plugin_failed",
      severity: "warn",
      text: `Agent plugin "${plugin.name}" did not load.`,
      fix: `Open ${input.pluginsFolder}/${plugin.name} and fix its plugin.json, or disable it in Settings → Plugins.`,
    });
  }
  // A partial plugin loaded, but something was skipped (usually skills): say so
  // up front with the count and the first reason, not only in the folded section.
  // A disabled plugin is not used, so what it skipped is not a problem (PR745-N8).
  for (const plugin of input.plugins.filter((plugin) => plugin.auditStatus === "partial" && plugin.enabled !== false)) {
    const skillReports = plugin.skillReports ?? [];
    const reports = plugin.reports ?? [];
    // An MCP-only partial plugin has no skill report: name its own first reason (PR745-N3).
    const reasons = skillReports.length > 0 ? skillReports : [...reports.filter((report) => report.severity === "error"), ...reports];
    const reason = reasons[0]?.message ?? "part of it did not load";
    const skipped = skillReports.length === 1 ? "1 skill" : `${skillReports.length} skills`;
    problems.push({
      code: skillReports.length > 0 ? "skills_skipped" : "plugin_partial",
      severity: "warn",
      text:
        skillReports.length > 0
          ? `Agent plugin "${plugin.name}" skipped ${skipped}: ${reason}`
          : `Agent plugin "${plugin.name}" is only partially loaded: ${reason}`,
      fix: `Open ${input.pluginsFolder}/${plugin.name} and fix the skipped part, or disable it in Settings → Plugins.`,
    });
  }
  for (const server of d.resources.mcpServers.filter((entry) => entry.status === "error")) {
    problems.push({
      code: "mcp_error",
      severity: "warn",
      text: `MCP server "${server.serverName}" fails: ${mcpErrorText(server)}.`,
      fix: server.authType === "oauth" ? "Settings → MCP: sign in again." : "Settings → MCP: check the URL and the key, then Test.",
    });
  }
  // An enabled server that connects but exposes no tools is not "ok" (OWN-8).
  for (const server of d.resources.mcpServers.filter((entry) => entry.status === "ok" && entry.toolCount === 0)) {
    const hidden = server.remoteToolCount > 0;
    problems.push({
      code: "mcp_no_tools",
      severity: "warn",
      text: hidden
        ? `MCP server "${server.serverName}" is connected but all ${server.remoteToolCount} tools are hidden by your tool filter.`
        : `MCP server "${server.serverName}" is connected but exposes no tools.`,
      fix: hidden
        ? "Settings → MCP: adjust the enabled or disabled tool filters."
        : "Settings → MCP: Test connection; check its auth and URL.",
    });
  }
  if (d.state.lastError) {
    problems.push({ code: "last_error", severity: "warn", text: `The last run ended in an error: ${d.state.lastError}`, fix: lastErrorFix(d.state.lastError) });
  }
  if (input.webSearchWithoutKey) {
    problems.push({ code: "web_search_no_key", severity: "warn", text: "Web search has no API key.", fix: `Add the ${input.webSearchWithoutKey} key in the settings.` });
  }
  if (d.observability.enabled && !d.observability.endpointConfigured) {
    problems.push({
      code: "observability_endpoint",
      severity: "warn",
      text: "Observability is on but has no endpoint, so nothing is exported.",
      fix: "Settings → Advanced → Observability: add the endpoint, or turn it off.",
    });
  }
  if (d.observability.enabled && d.observability.exportHealth.failedExports > 0) {
    problems.push({
      code: "observability_export",
      severity: "warn",
      text: `Observability exports fail (${d.observability.exportHealth.failedExports}).`,
      fix: "Settings → Advanced → Observability: check the endpoint and keys.",
    });
  }
  if (d.provider === "openrouter") {
    const age = input.catalog.fetchedAt > 0 ? now - input.catalog.fetchedAt : Number.POSITIVE_INFINITY;
    const failed = input.catalog.lastError !== null;
    if (failed && (age > CATALOG_STALE_MS || input.catalog.outdated)) {
      const days = Number.isFinite(age) ? `${Math.max(1, Math.round(age / CATALOG_STALE_MS))} day${Math.round(age / CATALOG_STALE_MS) === 1 ? "" : "s"} old` : "missing";
      problems.push({
        code: "catalog_stale",
        severity: "warn",
        text: `Model list ${days}, last fetch failed (${input.catalog.lastError}). Prices and image support may be off.`,
        fix: "It retries on its own; check the network or proxy if this stays.",
      });
    }
  }

  let status: DoctorReport["status"] = "ok";
  if (problems.some((problem) => problem.severity === "error")) status = "error";
  else if (problems.length > 0) status = "warn";

  const priceUnknown = input.priceUnknown ?? Boolean(input.capabilities && !input.capabilities.price);
  const subagentCost = input.subagentCostUsd > 0 ? ` (subagents ${formatUsd(input.subagentCostUsd)})` : "";
  const costText = priceUnknown ? "unknown" : formatUsd(input.sessionCostUsd) + subagentCost;
  const essentials: Array<[string, string]> = [
    ["Model", `${d.provider} · ${d.model}`],
    ["Mode", d.mode + ownRules(d.approval.perToolOverrides)],
    // The active level, clamped to what the model supports (was in `/status`, U5 #4).
    ["Thinking", d.thinkingLevel],
    ["Context", d.state.contextPercent === null ? "unknown" : `${d.state.contextPercent}%`],
    ["Cost", costText],
    ...(input.experimentsOn?.length ? [["Experimental", input.experimentsOn.join(", ")] as [string, string]] : []),
  ];

  const overridden = input.plugins
    .filter((plugin) => plugin.enabled && !plugin.builtin)
    .flatMap((plugin) => plugin.skills.map((skill) => ({ plugin: plugin.name, skill: skill.name })))
    .filter((entry) => input.builtinSkillNames.includes(entry.skill));
  const leftoverNotes = input.plugins.filter((plugin) => plugin.builtin).flatMap((plugin) => plugin.reports.map((report) => `ℹ️ ${report.message}`));
  const notes = [
    // A leftover vault folder the builtins row ignores (#498).
    ...leftoverNotes,
    ...overridden.map((entry) => `ℹ️ The vault skill "${entry.skill}" (plugin ${entry.plugin}) overrides the built-in one.`),
    // The leftover report already names the folder: do not repeat it as a deprecation line (OWN-9).
    ...(input.deprecations ?? [])
      .filter((entry) => !(leftoverNotes.length > 0 && entry.id === "plugins-legacy-builtins-folder"))
      .map((entry) => {
        const use = entry.replacement ? " Use " + entry.replacement + "." : "";
        return `ℹ️ Deprecated, removed in ${entry.removeIn}: ${entry.what}.${use}`;
      }),
  ];

  const okPlugins = input.plugins.filter((plugin) => plugin.enabled !== false && plugin.auditStatus !== "failed").length;
  const mcp = d.resources.mcpServers;
  const mcpFailing = (server: (typeof mcp)[number]) =>
    server.status === "error" || (server.status === "ok" && server.toolCount === 0);
  const mcpOk = mcp.filter((server) => server.status === "ok" && server.toolCount > 0).length;
  const mcpDisabled = mcp.filter((server) => server.status === "disabled").length;
  const mcpFailed = mcp.filter(mcpFailing).length;
  const mcpSummaryParts = [`${mcpOk} ok`];
  if (mcpDisabled > 0) mcpSummaryParts.push(`${mcpDisabled} disabled`);
  if (mcpFailed > 0) mcpSummaryParts.push(`${mcpFailed} failing`);
  const sections: DoctorSection[] = [
    {
      title: "Session and cost",
      summary: `${d.session.messageCount} messages · ${priceUnknown ? "cost unknown" : formatUsd(input.sessionCostUsd)} · ${d.state.compactionCount} compactions`,
      rows: [
        ["Session", d.session.name ?? d.session.id ?? "(none)"],
        ["File", d.session.path ?? "(none)"],
        ["Tokens", d.state.totalTokens.toLocaleString("en-US")],
        ["Cost", priceUnknown ? "unknown" : formatUsd(input.sessionCostUsd)],
        ["Subagents", priceUnknown ? "unknown" : formatUsd(input.subagentCostUsd)],
        ["Compactions", String(d.state.compactionCount)],
        ["Last error", d.state.lastError ?? "(none)"],
        ["Undo available", d.state.canUndo ? "yes" : "no"],
      ],
    },
    ...(input.capabilities ? [modelCapabilitySection(input.capabilities)] : []),
    {
      title: "Plugins",
      summary: `${okPlugins} loaded${failedPlugins.length > 0 ? `, ${failedPlugins.length} failed` : ""} · ${d.resources.skillCount} skills`,
      rows: input.plugins.length === 0
        ? [["Plugins", `none in ${input.pluginsFolder}`]]
        : input.plugins.map((plugin): [string, string] => [
            plugin.name,
            `${plugin.enabled ? "on" : "off"} · ${plugin.auditStatus} · ${plugin.skills.length} skills`,
          ]),
    },
    {
      title: "MCP",
      summary: mcp.length === 0 ? "none" : mcpSummaryParts.join(", "),
      rows: mcp.length === 0 ? [["MCP", "(none)"]] : formatMcpDiagnosticRows(mcp),
    },
    {
      title: "Tools",
      summary: `${d.tools.length} active`,
      rows: [["Active", d.tools.join(", ") || "(none)"]],
    },
    {
      title: "Debug",
      summary: `${d.recentEvents.length} recent events`,
      rows: d.recentEvents.slice(-12).map((event, index): [string, string] => [`#${index + 1}`, event]),
    },
  ];

  return { status, problems, essentials, notes, sections };
}

function lastErrorFix(error: string): string {
  if (!isCostCapError(error)) return "Ask again, or switch the model.";
  if (error.includes("across all conversations")) return 'Raise "Spend cap, all conversations" in the settings.';
  return 'Raise "Spend cap per conversation" in the settings, or start a new chat.';
}

function ownRules(tools: number): string {
  if (tools === 0) return "";
  return tools === 1 ? " · 1 tool with its own rule" : ` · ${tools} tools with their own rules`;
}

export function modelCapabilitySection(caps: ModelCapabilities): DoctorSection {
  const from = (field: CapabilityField): string => (caps.sources[field] ? ` · ${caps.sources[field]}` : "");
  const unknown = "unknown";
  const levels = caps.levels
    ? caps.levels.join(", ") + (caps.canDisable ? " (can turn off)" : "") + (caps.defaultLevel ? `; default ${caps.defaultLevel}` : "")
    : caps.canDisable !== undefined
      ? caps.canDisable ? "on/off, no levels" : "on only, no levels"
      : unknown;
  const known = Object.keys(caps.sources).length;
  return {
    title: "Model capabilities",
    summary: known === 0 ? "nothing known" : `${known} of 6 known`,
    rows: [
      ["Reasoning", caps.reasoning + from("reasoning")],
      ["Effort levels", levels + from("levels")],
      ["Context window", (caps.contextWindow?.toLocaleString("en-US") ?? unknown) + from("contextWindow")],
      ["Max output", (caps.maxOutput?.toLocaleString("en-US") ?? unknown) + from("maxOutput")],
      ["Images", (caps.image === undefined ? unknown : caps.image ? "yes" : "no") + from("image")],
      ["Price", (caps.price ? `$${caps.price.input} in / $${caps.price.output} out per 1M` : unknown) + from("price")],
    ],
  };
}

/** The one-line status: `✅ All OK` or `⚠️ 2 problems`. */
export function doctorStatusLine(report: DoctorReport): string {
  if (report.problems.length === 0) return `${STATUS_EMOJI.ok} All OK`;
  const count = report.problems.length;
  return `${STATUS_EMOJI[report.status]} ${count} problem${count === 1 ? "" : "s"}`;
}

export function doctorProblemLine(problem: DoctorProblem): string {
  return `${SEVERITY_EMOJI[problem.severity]} ${problem.text}`;
}

/**
 * The redacted entry `/doctor` appends to the session: codes and counts only,
 * never URLs, keys, names, or error text.
 */
export interface DoctorDiagnosticsSummary {
  status: DoctorReport["status"];
  problems: string[];
  counts: {
    plugins: number;
    pluginsFailed: number;
    mcp: number;
    mcpFailed: number;
    tools: number;
    skills: number;
    messages: number;
    compactions: number;
  };
  contextPercent: number | null;
  catalogAgeHours: number | null;
}

export function doctorDiagnosticsSummary(report: DoctorReport, input: DoctorInput): DoctorDiagnosticsSummary {
  const d = input.diagnostics;
  const now = input.now ?? Date.now();
  return {
    status: report.status,
    problems: report.problems.map((problem) => problem.code),
    counts: {
      plugins: input.plugins.length,
      pluginsFailed: input.plugins.filter((plugin) => plugin.auditStatus === "failed" && plugin.enabled !== false).length,
      mcp: d.resources.mcpServers.length,
      mcpFailed: d.resources.mcpServers.filter((server) => server.status === "error" || (server.status === "ok" && server.toolCount === 0)).length,
      tools: d.tools.length,
      skills: d.resources.skillCount,
      messages: d.session.messageCount,
      compactions: d.state.compactionCount,
    },
    contextPercent: d.state.contextPercent,
    catalogAgeHours: input.catalog.fetchedAt > 0 ? Math.round((now - input.catalog.fetchedAt) / 3_600_000) : null,
  };
}
