/**
 * The contract between the tool-use runner and the WDIO spec that drives
 * Obsidian. The runner writes one `plan.json`; the spec executes it and writes
 * one run record per planned run; the runner reads the records back and grades
 * them. Both sides import these types, so the two processes cannot drift.
 *
 * Pure: no Obsidian, no filesystem, no network.
 */

import {
  type ObservedRun,
  type ObservedToolCall,
  type RunPricing,
  type RunUsage,
  type ThinkingLevelSource,
  type ToolUseBudgetCaps,
  type ToolUseCase,
  type ToolUseSettingValue,
  type ToolUseSuite,
  type ToolUseThinkingLevel,
  type ToolUseTurnLimits,
} from "./tool-use-core";
import { generateVault } from "./vault-generator";

/** POST here (same origin as the MCP fixture) to restore its per-run state, such as ticket statuses. */
export const MCP_FIXTURE_RESET_PATH = "/reset";

export const TOOL_USE_PLAN_VERSION = 1;

/** Replaced in a case prompt by the base URL of this run's fixture server. */
export const FIXTURE_PLACEHOLDER = "{{fixture}}";

/**
 * The one sampling temperature every live eval pins. The spec hands it to the
 * e2e build through `__AGENTIC_CHAT_EVAL_TEMPERATURE__`; a release build ignores
 * it and keeps the product default.
 */
export const EVAL_TEMPERATURE = 0;

export interface PlannedRun {
  caseId: string;
  /** 1-based run number within the case. */
  run: number;
}

export interface ToolUsePlan {
  version: typeof TOOL_USE_PLAN_VERSION;
  runId: string;
  suite: { name: string; description?: string; path: string };
  model: string;
  runsPerCase: number;
  /** Run-level reasoning level and where it came from (cli, env, suite, default). */
  thinkingLevel: ToolUseThinkingLevel;
  thinkingLevelSource: ThinkingLevelSource;
  /** Sampling temperature to pin; null = product default (no eval pin, the product-defaults lane). Absent = EVAL_TEMPERATURE. */
  temperature?: number | null;
  budget: ToolUseBudgetCaps;
  turn: ToolUseTurnLimits;
  prices: RunPricing;
  /** The commit the run measured; a baseline written later from this run uses it. */
  gitHead?: string;
  /** Base URL of the local fixture server; absent when no case needs it. */
  fixtureBaseUrl?: string;
  /** MCP endpoint of the local fake MCP server; absent when no case needs it. Its state resets per run (`MCP_FIXTURE_RESET_PATH`). */
  mcpFixtureUrl?: string;
  /** MCP endpoint of the filesystem server and the folder it serves; absent when no case has `seed.external`. */
  filesMcp?: { url: string; root: string };
  /** Responses endpoint (origin + path, no key) the product calls through its openai-compatible provider; absent = OpenRouter. */
  responsesEndpoint?: string;
  /**
   * Cases with the generated vault and the fixture URL already expanded. Each
   * case carries its effective `thinkingLevel` (a case pin wins over the run level).
   */
  cases: ToolUseCase[];
  runs: PlannedRun[];
  /** Obsidian instances that ran the plan side by side (#392 item 7); absent = 1. */
  parallel?: number;
  /** 1-based instance number when this plan is one shard of a parallel run. */
  shard?: number;
}

/** What the spec saw in one run. The runner grades it; the spec never does. */
export interface RunRecord {
  caseId: string;
  run: number;
  ms: number;
  usage: RunUsage;
  modelCalls: number;
  /** Level read from the session `thinking_level_change` entry, when present. Reporting only. */
  observedThinkingLevel?: string;
  observed: ObservedRun;
  /** The harness could not finish the run. The observation is best-effort. */
  error?: string;
  /** The budget cap that was reached before this run could start. */
  skippedBudget?: string;
}

export function emptyObservation(): ObservedRun {
  return { files: {}, paths: [], frontmatter: {}, links: {}, unresolvedLinks: {}, toolCalls: [], answer: "" };
}

export interface CaseSelection {
  /** Explicit case ids, in run order. Duplicates run once. */
  caseIds?: string[];
  /** Run the suite's own `smoke` slice. */
  smoke?: boolean;
  /** Run the suite's own `canary` slice. */
  canary?: boolean;
}

export function selectCases(suite: ToolUseSuite, selection: CaseSelection = {}): ToolUseCase[] {
  const byId = new Map(suite.cases.map((evalCase) => [evalCase.id, evalCase]));
  if (selection.smoke && selection.canary) throw new Error("--smoke cannot be combined with --canary; use one selector.");
  let sliceName: "smoke" | "canary" | undefined;
  if (selection.smoke) sliceName = "smoke";
  else if (selection.canary) sliceName = "canary";
  if (sliceName) {
    if (selection.caseIds?.length) throw new Error(`--${sliceName} cannot be combined with --case; use one selector.`);
    const slice = suite[sliceName];
    if (!slice?.length) {
      throw new Error(`Suite ${suite.name} defines no ${sliceName} slice. Add a "${sliceName}" list of case ids to the suite file.`);
    }
    // The validator has already checked every slice id against the cases.
    return slice.map((id) => byId.get(id) as ToolUseCase);
  }
  if (!selection.caseIds?.length) return suite.cases;
  const selected = new Map<string, ToolUseCase>();
  for (const id of selection.caseIds) {
    const evalCase = byId.get(id);
    if (!evalCase) throw new Error(`No tool-use case found with id: ${id}`);
    selected.set(id, evalCase);
  }
  return [...selected.values()];
}

/** Parses `--setting key=value` pairs: settings every case of one run gets, for example one arm of an A/B. */
export function parseRunSettings(pairs: readonly string[]): Record<string, ToolUseSettingValue> {
  const settings: Record<string, ToolUseSettingValue> = {};
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    const key = index > 0 ? pair.slice(0, index).trim() : "";
    if (!key) throw new Error(`--setting needs key=value, got ${JSON.stringify(pair)}.`);
    const raw = pair.slice(index + 1).trim();
    if (raw === "true" || raw === "false") settings[key] = raw === "true";
    else settings[key] = raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
  }
  return settings;
}

/** The run settings win over a case's own, so both arms differ only in them; the ids stay, so `--compare` pairs the arms. */
export function withRunSettings(cases: readonly ToolUseCase[], settings: Readonly<Record<string, ToolUseSettingValue>>): ToolUseCase[] {
  if (Object.keys(settings).length === 0) return [...cases];
  return cases.map((evalCase) => ({ ...evalCase, settings: { ...evalCase.settings, ...settings } }));
}

export function planRuns(cases: readonly ToolUseCase[], runsPerCase: number): PlannedRun[] {
  return cases.flatMap((evalCase) =>
    Array.from({ length: runsPerCase }, (_, index) => ({ caseId: evalCase.id, run: index + 1 })),
  );
}

/**
 * Split a plan over `instances` Obsidian instances for `--parallel` (#392
 * item 7). All runs of a case stay on one instance, so a case's runs share one
 * warm app and time per case stays comparable. A case weighs its run count
 * times its expected time (`caseMs`, the baseline median; 1 when unknown).
 * Cases go, heaviest first, to the instance with the least weight so far; ties
 * go to the lower instance. An instance with no case is dropped. Each shard
 * keeps the plan order of its runs.
 */
export function shardPlan(plan: ToolUsePlan, instances: number, caseMs: ReadonlyMap<string, number> = new Map()): ToolUsePlan[] {
  if (!Number.isInteger(instances) || instances < 1) throw new Error("--parallel must be an integer of at least 1.");
  const runsByCase = new Map<string, number>();
  for (const run of plan.runs) runsByCase.set(run.caseId, (runsByCase.get(run.caseId) ?? 0) + 1);
  const order = [...runsByCase.entries()].map(([caseId, count], index) => {
    const ms = caseMs.get(caseId);
    return { caseId, weight: count * (ms !== undefined && ms > 0 ? ms : 1), index };
  });
  order.sort((a, b) => b.weight - a.weight || a.index - b.index);
  const loads = Array.from({ length: Math.min(instances, order.length) }, () => ({ weight: 0, cases: new Set<string>() }));
  for (const entry of order) {
    const target = loads.reduce((best, load) => (load.weight < best.weight ? load : best), loads[0]);
    target.weight += entry.weight;
    target.cases.add(entry.caseId);
  }
  return loads.map((load, index) => ({
    ...plan,
    parallel: loads.length,
    shard: index + 1,
    cases: plan.cases.filter((evalCase) => load.cases.has(evalCase.id)),
    runs: plan.runs.filter((run) => load.cases.has(run.caseId)),
  }));
}

/**
 * Expand `seed.vault` into concrete notes. Case `seed.files` win over the
 * generated base, so a case can add or replace needles. Grading uses the same
 * expanded case, so `unchanged` sees the real seed and not only the
 * hand-written files.
 */
export function expandCaseSeed(evalCase: ToolUseCase): ToolUseCase {
  const vaultSeed = evalCase.seed.vault;
  if (!vaultSeed) return evalCase;
  const generated = generateVault(vaultSeed.size, vaultSeed.seed);
  const files = { ...generated.files, ...evalCase.seed.files };
  for (const binaryPath of Object.keys(evalCase.seed.binaryFiles)) {
    if (binaryPath in generated.files && !(binaryPath in evalCase.seed.files)) {
      throw new Error(`case ${evalCase.id}: binaryFiles path ${binaryPath} collides with a generated vault file.`);
    }
  }
  if (evalCase.activeNote && !(evalCase.activeNote in files)) {
    throw new Error(`case ${evalCase.id}: activeNote ${evalCase.activeNote} is not in the expanded seed.`);
  }
  return {
    ...evalCase,
    seed: {
      files,
      binaryFiles: evalCase.seed.binaryFiles,
      ...(evalCase.seed.external ? { external: evalCase.seed.external } : {}),
    },
  };
}

/** User turns the plan sends: a multi-turn run needs a turn timeout per turn. */
export function plannedTurnCount(plan: Pick<ToolUsePlan, "runs" | "cases">): number {
  const turns = new Map(plan.cases.map((evalCase) => [evalCase.id, evalCase.turns.length]));
  return plan.runs.reduce((sum, run) => sum + (turns.get(run.caseId) ?? 1), 0);
}

/**
 * True when a case needs the local fixture server: its prompt names the
 * fixture URL, or it turns web access on. A suite with neither starts no
 * server.
 */
export function needsFixture(cases: readonly ToolUseCase[]): boolean {
  return cases.some(
    (evalCase) => usesFixture(evalCase) || evalCase.settings?.["web.enabled"] === true,
  );
}

/**
 * True when a case needs the local fake MCP server: it turns MCP on for that
 * case with `"mcp.enabled": true`. A suite with no such case starts no server.
 */
export function needsMcpFixture(cases: readonly ToolUseCase[]): boolean {
  return cases.some((evalCase) => evalCase.settings?.["mcp.enabled"] === true);
}

/** True when a case seeds a folder for the filesystem MCP server (`seed.external`). */
export function needsFilesMcp(cases: readonly ToolUseCase[]): boolean {
  return cases.some((evalCase) => Object.keys(evalCase.seed.external ?? {}).length > 0);
}

/**
 * The fixture URL fields of a plan. A URL is written only when a selected case
 * needs that server, so a suite with no fixture case has neither field.
 */
export function fixturePlanFields(
  cases: readonly ToolUseCase[],
  urls: { web?: string; mcp?: string },
): Pick<ToolUsePlan, "fixtureBaseUrl" | "mcpFixtureUrl"> {
  return {
    ...(needsFixture(cases) && urls.web ? { fixtureBaseUrl: urls.web } : {}),
    ...(needsMcpFixture(cases) && urls.mcp ? { mcpFixtureUrl: urls.mcp } : {}),
  };
}

/**
 * Replace every `{{fixture}}` in the case prompts with the fixture server's
 * base URL. A prompt that names the fixture with no URL fails here instead of
 * sending the model a broken address.
 */
export function expandFixturePlaceholders(
  cases: readonly ToolUseCase[],
  baseUrl: string | undefined,
): ToolUseCase[] {
  return cases.map((evalCase) => {
    if (!usesFixture(evalCase)) return evalCase;
    if (!baseUrl) {
      throw new Error(
        `Case ${evalCase.id} uses ${FIXTURE_PLACEHOLDER} in its prompt, but no fixture server base URL is available.`,
      );
    }
    return { ...evalCase, turns: evalCase.turns.map((turn) => ({ ...turn, say: turn.say.replaceAll(FIXTURE_PLACEHOLDER, baseUrl) })) };
  });
}

function usesFixture(evalCase: ToolUseCase): boolean {
  return evalCase.turns.some((turn) => turn.say.includes(FIXTURE_PLACEHOLDER));
}

/**
 * Read one run record back from disk. The spec writes it, but a crash can
 * leave any shape behind, so every field is checked. A record that does not
 * name its run is rejected; the runner reports that run as a harness error.
 */
export function parseRunRecord(input: unknown, at: string): RunRecord {
  if (!isRecord(input)) throw new Error(`Run record is not an object: ${at}`);
  const caseId = typeof input.caseId === "string" ? input.caseId : "";
  const run = finiteNumber(input.run);
  if (!caseId || run === undefined) throw new Error(`Run record is missing caseId or run: ${at}`);
  if (!isRecord(input.observed)) throw new Error(`Run record has no observation: ${at}`);
  const observed = input.observed;
  return {
    caseId,
    run,
    ms: finiteNumber(input.ms) ?? 0,
    usage: usageValue(input.usage),
    modelCalls: finiteNumber(input.modelCalls) ?? 0,
    ...(typeof input.observedThinkingLevel === "string" && input.observedThinkingLevel
      ? { observedThinkingLevel: input.observedThinkingLevel }
      : {}),
    observed: {
      files: recordOf(observed.files, (value): value is string => typeof value === "string"),
      ...(Array.isArray(observed.paths) ? { paths: stringList(observed.paths) } : {}),
      frontmatter: recordOf(observed.frontmatter, isRecord),
      links: linkMap(observed.links),
      unresolvedLinks: linkMap(observed.unresolvedLinks),
      toolCalls: toolCalls(observed.toolCalls),
      ...(Array.isArray(observed.childToolCalls) ? { childToolCalls: toolCalls(observed.childToolCalls) } : {}),
      answer: typeof observed.answer === "string" ? observed.answer : "",
      ...(Array.isArray(observed.approvals)
        ? { approvals: stringList(observed.approvals).filter((entry) => entry === "allow" || entry === "deny") }
        : {}),
      ...(Array.isArray(observed.turns)
        ? {
            // A broken entry keeps its place, so turn N is still graded against turn N.
            turns: observed.turns.map((turn: unknown) => ({
              toolCalls: isRecord(turn) ? toolCalls(turn.toolCalls) : [],
              answer: isRecord(turn) && typeof turn.answer === "string" ? turn.answer : "",
            })),
          }
        : {}),
    },
    ...(typeof input.error === "string" && input.error ? { error: input.error } : {}),
    ...(typeof input.skippedBudget === "string" && input.skippedBudget
      ? { skippedBudget: input.skippedBudget }
      : {}),
  };
}

function recordOf<T>(input: unknown, accept: (value: unknown) => value is T): Record<string, T> {
  const output: Record<string, T> = {};
  if (!isRecord(input)) return output;
  for (const [key, value] of Object.entries(input)) {
    if (accept(value)) output[key] = value;
  }
  return output;
}

function stringList(input: unknown[]): string[] {
  return input.filter((value): value is string => typeof value === "string");
}

function linkMap(input: unknown): Record<string, string[]> {
  const lists = recordOf(input, (value): value is unknown[] => Array.isArray(value));
  return Object.fromEntries(Object.entries(lists).map(([from, targets]) => [from, stringList(targets)]));
}

function toolCalls(input: unknown): ObservedToolCall[] {
  if (!Array.isArray(input)) return [];
  return input.filter(isRecord).map((call) => ({
    name: typeof call.name === "string" ? call.name : "(unknown)",
    isError: call.isError === true,
    ...(typeof call.args === "string" ? { args: call.args.slice(0, 8000) } : {}),
    ...(typeof call.result === "string" ? { result: call.result.slice(0, 8000) } : {}),
    ...(typeof call.status === "string" ? { status: call.status } : {}),
    ...(call.viaScript === true ? { viaScript: true } : {}),
  }));
}

function usageValue(input: unknown): RunUsage {
  if (!isRecord(input)) return {};
  return {
    input: finiteNumber(input.input),
    output: finiteNumber(input.output),
    cacheRead: finiteNumber(input.cacheRead),
    cacheWrite: finiteNumber(input.cacheWrite),
    totalTokens: finiteNumber(input.totalTokens),
    billedUsd: finiteNumber(input.billedUsd),
  };
}

function finiteNumber(input: unknown): number | undefined {
  return typeof input === "number" && Number.isFinite(input) ? input : undefined;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}
