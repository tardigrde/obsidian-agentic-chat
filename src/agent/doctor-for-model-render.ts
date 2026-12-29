import type { McpErrorCategory } from "../mcp/errors";
import type { McpServerDiagnostic } from "../mcp/tools";
import type { LoadedPlugin } from "../plugins/loader";
import type { PluginReportItem } from "../plugins/manifest";
import { formatUsd } from "../utils/format-usd";
import type { IgnoreMatcher } from "../vault/ignore";
import { modelCapabilitySection, type DoctorInput, type DoctorProblem, type DoctorSection } from "./doctor-report";

const PRIVATE_PATH = "[private path]";
const CATALOG_STALE_MS = 24 * 60 * 60 * 1000;

export interface ModelSanitizer {
  isIgnored: IgnoreMatcher;
  name: (raw: string) => string;
  scrub: (raw: string) => string;
  failure: (error?: string, category?: McpErrorCategory) => string;
}

export interface ProjectedPlugin {
  name: string;
  builtin: boolean;
  enabled: boolean;
  auditStatus: LoadedPlugin["auditStatus"];
  skillNames: string[];
  skillReports: string[];
  reports: string[];
}

export interface ProjectedServer {
  name: string;
  url: string;
  status: McpServerDiagnostic["status"];
  error?: string;
  authType: McpServerDiagnostic["authType"];
  approval: McpServerDiagnostic["approval"];
  checkedAt: string;
  toolCount: number;
  remoteToolCount: number;
  hiddenToolNames: string[];
  oauth?: {
    hasAccessToken: boolean;
    hasRefreshToken: boolean;
    expiresAt: string | null;
    hasScope: boolean;
    issuer?: string;
  };
}

export interface DoctorProjection {
  input: DoctorInput;
  loadedAt: string | null;
  pluginsFolder: string;
  model: string;
  lostProfile: string | undefined;
  plugins: readonly ProjectedPlugin[];
  privateCount: number;
  servers: readonly ProjectedServer[];
  sanitize: ModelSanitizer;
}

/**
 * Fail-closed projection for plugin/skill loader report items: only allowlisted
 * report formats pass through with their variable slots sanitized. Any unknown
 * or future message format falls back to a static generic summary so untrusted
 * manifest or parser text can never leak to the model.
 */
export function projectPluginReport(item: PluginReportItem, rootPath: string, sanitize: ModelSanitizer): string {
  const message = item.message;
  const skillReport = projectSkillReport(message, rootPath, sanitize);
  if (skillReport !== null) return skillReport;

  const leftover = /^The folder (.+) is a leftover from an old version and is ignored\. If you edited a skill there, move it to my-skills first; then you can delete the folder\.$/.exec(message);
  if (leftover) {
    const folder = sanitize.isIgnored(leftover[1]) ? PRIVATE_PATH : sanitize.name(leftover[1]);
    return `The folder ${folder} is a leftover from an old version and is ignored. If you edited a skill there, move it to my-skills first; then you can delete the folder.`;
  }

  const manifestReport = projectManifestReport(message, sanitize);
  if (manifestReport !== null) return manifestReport;

  return item.severity === "error"
    ? "a configuration error prevented part of this plugin from loading."
    : "a configuration warning was reported.";
}

function projectSkillReport(message: string, rootPath: string, sanitize: ModelSanitizer): string | null {
  const skillFile = /^(skills\/([^/]+)\/SKILL\.md)/.exec(message);
  if (!skillFile) return null;
  const [, relPath, skillDir] = skillFile;
  if (sanitize.isIgnored(`${rootPath}/${relPath}`) || sanitize.isIgnored(relPath)) {
    return "a skill with an ignored path did not load.";
  }
  const safePath = `skills/${sanitize.name(skillDir)}/SKILL.md`;
  if (message === `${relPath} is missing; skill skipped.`) {
    return `${safePath} is missing; skill skipped.`;
  }
  const nameMismatch = new RegExp(`^${escapeRegExp(relPath)}: name "([\\s\\S]*)" must match the skill directory name; skill skipped\\.$`).exec(message);
  if (nameMismatch) {
    return `${safePath}: name "${sanitize.name(nameMismatch[1])}" must match the skill directory name; skill skipped.`;
  }
  const yamlStart = message.indexOf("frontmatter is not valid YAML (");
  if (yamlStart >= 0) {
    const position = / at line \d+, column \d+/.exec(message.slice(yamlStart))?.[0] ?? "";
    return `${safePath}: frontmatter is not valid YAML${position}. Skill skipped.`;
  }
  return `${safePath}: skill did not load.`;
}

function projectManifestReport(message: string, sanitize: ModelSanitizer): string | null {
  if (message.startsWith('mcp.json "$schema"')) {
    return 'mcp.json "$schema" does not match the plugin manifest version.';
  }
  if (message.startsWith("plugin.json targets unsupported Agent Plugins schema ")) {
    return "plugin.json targets an unsupported Agent Plugins schema.";
  }
  const serverTransport = /^mcp\.json server "([\s\S]*)" has unknown transport type "[\s\S]*"\.$/.exec(message);
  if (serverTransport) {
    return `mcp.json server "${sanitize.name(serverTransport[1])}" has an unknown transport type.`;
  }
  const fieldMatch = /^mcp\.json field "([\s\S]*)" is not known to this version; ignored\.$/.exec(message);
  if (fieldMatch) {
    return `mcp.json field "${sanitize.name(fieldMatch[1])}" is not known to this version; ignored.`;
  }
  const serverSimple = /^mcp\.json server "([\s\S]*)" (is not an object; skipped\.|is invalid; skipped\.)$/.exec(message);
  if (serverSimple) {
    return `mcp.json server "${sanitize.name(serverSimple[1])}" ${serverSimple[2]}`;
  }
  return null;
}

export function renderDoctorForModel(projection: DoctorProjection): string {
  const { input, loadedAt, pluginsFolder, model, lostProfile, plugins, privateCount, servers, sanitize } = projection;
  const now = input.now ?? Date.now();
  const problems = buildProblems(input, plugins, servers, pluginsFolder, lostProfile, sanitize, now);
  const priceUnknown = input.priceUnknown ?? Boolean(input.capabilities && !input.capabilities.price);
  const essentials = buildEssentials(input, model, priceUnknown, sanitize);
  const notes = buildNotes(input, plugins, sanitize);
  const sections = buildSections(input, plugins, servers, pluginsFolder, priceUnknown);

  const rows = (entries: ReadonlyArray<[string, string]>): string[] => entries.map(([key, text]) => `- ${key}: ${text}`);
  const lines = [
    problems.length === 0 ? "Status: no problems found." : `Status: ${problems.length} problem(s).`,
    ...problems.map((problem) => `- ${problem.severity}: ${problem.text} Fix: ${problem.fix}`),
    "",
    `Plugins and MCP servers as loaded at ${loadedAt ?? "(not loaded yet)"}. They load again when the user sends the next message, so a fix shows then, not in this turn.`,
    "The error of an earlier message and the full error text of a server are not in this report. The chat and /doctor show them to the user, so ask for them if you need them.",
    "",
    "## Overview",
    ...rows(essentials),
    ...notes.map((note) => `- Note: ${note}`),
    ...(privateCount > 0 ? [`- Note: ${privateCount} agent plugin(s) in an ignored folder are not shown.`] : []),
  ];
  // Before the details: the tool cuts a long report at its end.
  const hidden = servers.filter((server) => server.hiddenToolNames.length > 0);
  if (hidden.length > 0) {
    lines.push("", "## MCP tools the user's filter hides", ...hidden.map((server) => `- ${server.name}: ${server.hiddenToolNames.join(", ")}`));
  }
  for (const section of sections) lines.push("", `## ${section.title} (${section.summary})`, ...rows(section.rows));
  return lines.join("\n");
}

function buildEssentials(input: DoctorInput, model: string, priceUnknown: boolean, sanitize: ModelSanitizer): Array<[string, string]> {
  const { diagnostics: d } = input;
  const subagentCost = input.subagentCostUsd > 0 ? ` (subagents ${formatUsd(input.subagentCostUsd)})` : "";
  const costText = priceUnknown ? "unknown" : formatUsd(input.sessionCostUsd) + subagentCost;
  const modeText = d.approval.perToolOverrides > 0 ? `${d.mode} · ${d.approval.perToolOverrides} per-tool rows` : d.mode;
  const contextText = d.state.contextPercent === null ? "unknown" : `${d.state.contextPercent}%`;
  const rows: Array<[string, string]> = [
    ["Model", `${d.provider} · ${model}`],
    ["Mode", modeText],
    ["Thinking", d.thinkingLevel],
    ["Context", contextText],
    ["Cost", costText],
  ];
  if (input.experimentsOn?.length) {
    rows.push(["Experimental", input.experimentsOn.map((label) => sanitize.scrub(label)).join(", ")]);
  }
  return rows;
}

function buildNotes(input: DoctorInput, plugins: readonly ProjectedPlugin[], sanitize: ModelSanitizer): string[] {
  const overridden = plugins
    .filter((plugin) => plugin.enabled && !plugin.builtin)
    .flatMap((plugin) => plugin.skillNames.map((skill) => ({ plugin: plugin.name, skill })))
    .filter((entry) => input.builtinSkillNames.includes(entry.skill));
  const leftoverNotes = plugins.filter((plugin) => plugin.builtin).flatMap((plugin) => plugin.reports.map((report) => `ℹ️ ${report}`));
  const deprecations = (input.deprecations ?? [])
    .filter((entry) => !(leftoverNotes.length > 0 && entry.id === "plugins-legacy-builtins-folder"))
    .map((entry) => {
      const use = entry.replacement ? ` Use ${sanitize.scrub(entry.replacement)}.` : "";
      return `ℹ️ Deprecated, removed in ${entry.removeIn}: ${sanitize.scrub(entry.what)}.${use}`;
    });
  return [
    ...leftoverNotes,
    ...overridden.map((entry) => `ℹ️ The vault skill "${entry.skill}" (plugin ${entry.plugin}) overrides the built-in one.`),
    ...deprecations,
  ];
}

function buildSections(
  input: DoctorInput,
  plugins: readonly ProjectedPlugin[],
  servers: readonly ProjectedServer[],
  pluginsFolder: string,
  priceUnknown: boolean,
): DoctorSection[] {
  const { diagnostics: d } = input;
  const okPlugins = plugins.filter((plugin) => plugin.enabled && plugin.auditStatus !== "failed").length;
  const failedPlugins = plugins.filter((plugin) => plugin.enabled && plugin.auditStatus === "failed").length;
  const failedSuffix = failedPlugins > 0 ? `, ${failedPlugins} failed` : "";
  const mcpOk = servers.filter((server) => server.status === "ok" && server.toolCount > 0).length;
  const mcpDisabled = servers.filter((server) => server.status === "disabled").length;
  const mcpFailed = servers.filter((server) => server.status === "error" || (server.status === "ok" && server.toolCount === 0)).length;
  const mcpSummary = formatMcpSummary(servers.length, mcpOk, mcpDisabled, mcpFailed);
  const costSummary = priceUnknown ? "cost unknown" : formatUsd(input.sessionCostUsd);

  return [
    {
      title: "Session and cost",
      summary: `${d.session.messageCount} messages · ${costSummary} · ${d.state.compactionCount} compactions`,
      rows: [
        ["Tokens", d.state.totalTokens.toLocaleString("en-US")],
        ["Cost", priceUnknown ? "unknown" : formatUsd(input.sessionCostUsd)],
        ["Subagents", priceUnknown ? "unknown" : formatUsd(input.subagentCostUsd)],
        ["Compactions", String(d.state.compactionCount)],
        ["Last error", "(none)"],
        ["Undo available", d.state.canUndo ? "yes" : "no"],
      ],
    },
    ...(input.capabilities ? [modelCapabilitySection(input.capabilities)] : []),
    {
      title: "Plugins",
      summary: `${okPlugins} loaded${failedSuffix} · ${d.resources.skillCount} skills`,
      rows:
        plugins.length === 0
          ? [["Plugins", `none in ${pluginsFolder}`]]
          : plugins.map((plugin): [string, string] => [
              plugin.name,
              `${plugin.enabled ? "on" : "off"} · ${plugin.auditStatus} · ${plugin.skillNames.length} skills`,
            ]),
    },
    {
      title: "MCP",
      summary: mcpSummary,
      rows:
        servers.length === 0
          ? [["MCP", "(none)"]]
          : servers.flatMap((server): Array<[string, string]> => [
              [`MCP server: ${server.name}`, formatProjectedServerStatus(server)],
              [`MCP URL: ${server.name}`, server.url],
              [`MCP auth: ${server.name}`, formatProjectedServerAuth(server)],
            ]),
    },
  ];
}

function formatMcpSummary(total: number, ok: number, disabled: number, failed: number): string {
  if (total === 0) return "none";
  const parts = [`${ok} ok`];
  if (disabled > 0) parts.push(`${disabled} disabled`);
  if (failed > 0) parts.push(`${failed} failing`);
  return parts.join(", ");
}

function buildProblems(
  input: DoctorInput,
  plugins: readonly ProjectedPlugin[],
  servers: readonly ProjectedServer[],
  pluginsFolder: string,
  lostProfile: string | undefined,
  sanitize: ModelSanitizer,
  now: number,
): DoctorProblem[] {
  return [
    ...buildModelProblems(input, lostProfile),
    ...buildPluginProblems(plugins, pluginsFolder),
    ...buildServerProblems(servers),
    ...buildInfraProblems(input, sanitize, now),
  ];
}

function buildModelProblems(input: DoctorInput, lostProfile: string | undefined): DoctorProblem[] {
  const { diagnostics: d } = input;
  const problems: DoctorProblem[] = [];
  if (lostProfile) {
    problems.push({ code: "lost_profile", severity: "error", text: lostProfile, fix: "Run /model and pick a profile, or add its key in Settings → Models." });
  } else if (!input.hasApiKey && d.provider !== "ollama") {
    problems.push({ code: "no_api_key", severity: "error", text: `No API key for ${d.provider}.`, fix: "Settings → Models: add the key." });
  }
  if (!d.model.trim()) {
    problems.push({ code: "no_model", severity: "error", text: `No model is selected for ${d.provider}.`, fix: "Settings → Models: choose a model." });
  }
  return problems;
}

function buildPluginProblems(plugins: readonly ProjectedPlugin[], pluginsFolder: string): DoctorProblem[] {
  const problems: DoctorProblem[] = [];
  for (const plugin of plugins.filter((entry) => entry.auditStatus === "failed" && entry.enabled)) {
    problems.push({
      code: "plugin_failed",
      severity: "warn",
      text: `Agent plugin "${plugin.name}" did not load.`,
      fix: `Open ${pluginsFolder}/${plugin.name} and fix its plugin.json, or disable it in Settings → Plugins.`,
    });
  }
  for (const plugin of plugins.filter((entry) => entry.auditStatus === "partial" && entry.enabled)) {
    const reason = (plugin.skillReports.length > 0 ? plugin.skillReports[0] : plugin.reports[0]) ?? "part of it did not load";
    const skipped = plugin.skillReports.length === 1 ? "1 skill" : `${plugin.skillReports.length} skills`;
    problems.push({
      code: plugin.skillReports.length > 0 ? "skills_skipped" : "plugin_partial",
      severity: "warn",
      text:
        plugin.skillReports.length > 0
          ? `Agent plugin "${plugin.name}" skipped ${skipped}: ${reason}`
          : `Agent plugin "${plugin.name}" is only partially loaded: ${reason}`,
      fix: `Open ${pluginsFolder}/${plugin.name} and fix the skipped part, or disable it in Settings → Plugins.`,
    });
  }
  return problems;
}

function buildServerProblems(servers: readonly ProjectedServer[]): DoctorProblem[] {
  const problems: DoctorProblem[] = [];
  for (const server of servers.filter((entry) => entry.status === "error")) {
    problems.push({
      code: "mcp_error",
      severity: "warn",
      text: `MCP server "${server.name}" fails: ${server.error ?? "the request failed"}.`,
      fix: server.authType === "oauth" ? "Settings → MCP: sign in again." : "Settings → MCP: check the URL and the key, then Test.",
    });
  }
  for (const server of servers.filter((entry) => entry.status === "ok" && entry.toolCount === 0)) {
    const hidden = server.remoteToolCount > 0;
    problems.push({
      code: "mcp_no_tools",
      severity: "warn",
      text: hidden
        ? `MCP server "${server.name}" is connected but all ${server.remoteToolCount} tools are hidden by your tool filter.`
        : `MCP server "${server.name}" is connected but exposes no tools.`,
      fix: hidden
        ? "Settings → MCP: adjust the enabled or disabled tool filters."
        : "Settings → MCP: Test connection; check its auth and URL.",
    });
  }
  return problems;
}

function buildInfraProblems(input: DoctorInput, sanitize: ModelSanitizer, now: number): DoctorProblem[] {
  const { diagnostics: d } = input;
  const problems: DoctorProblem[] = [];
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
  if (d.provider === "openrouter" && input.catalog.lastError !== null) {
    const age = input.catalog.fetchedAt > 0 ? now - input.catalog.fetchedAt : Number.POSITIVE_INFINITY;
    if (age > CATALOG_STALE_MS || input.catalog.outdated) {
      const days = formatCatalogAge(age);
      problems.push({
        code: "catalog_stale",
        severity: "warn",
        text: `Model list ${days}, last fetch failed (${sanitize.failure(input.catalog.lastError)}). Prices and image support may be off.`,
        fix: "It retries on its own; check the network or proxy if this stays.",
      });
    }
  }
  return problems;
}

function formatCatalogAge(ageMs: number): string {
  if (!Number.isFinite(ageMs)) return "missing";
  const rounded = Math.round(ageMs / CATALOG_STALE_MS);
  const count = Math.max(1, rounded);
  const unit = rounded === 1 ? "day" : "days";
  return `${count} ${unit} old`;
}

function formatProjectedServerStatus(server: ProjectedServer): string {
  if (server.status === "ok") {
    if (server.toolCount > 0) return `ok (${server.toolCount} tools)`;
    if (server.remoteToolCount > 0) return `all ${server.remoteToolCount} tools are hidden by your tool filter`;
    return "connected, exposes no tools";
  }
  if (server.status === "disabled") return "disabled";
  return `error: ${server.error ?? "the request failed"}`;
}

function formatProjectedServerAuth(server: ProjectedServer): string {
  const prefix = `type=${server.authType}, approval=${server.approval}, checked=${server.checkedAt}`;
  if (server.authType !== "oauth") return prefix;
  const oauth = server.oauth;
  if (!oauth) return `${prefix}, token=unknown`;
  return (
    `${prefix}, ` +
    `access=${oauth.hasAccessToken ? "yes" : "no"}, ` +
    `refresh=${oauth.hasRefreshToken ? "yes" : "no"}, ` +
    `expires=${oauth.expiresAt ?? "unknown"}, ` +
    `scope=${oauth.hasScope ? "(set)" : "(none)"}, ` +
    `issuer=${oauth.issuer ?? "(unknown)"}`
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
