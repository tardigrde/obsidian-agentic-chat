/**
 * Pure suite validation, grading, cost, and budget logic for the tool-use
 * evals. The runner and the WDIO spec both import this module, so it must not
 * load Obsidian at module scope. Frontmatter and links come from the
 * evaluator's real Obsidian metadata cache, so grading is synchronous and
 * parser-free.
 *
 * Related modules: `tool-use-plan.ts` (the runner/spec contract),
 * `tool-use-report.ts` (summary, report, baseline), `tool-use-compare.ts`.
 */

import { THINKING_CHOICE_ORDER } from "../../src/constants";
import { MUTATING_TOOLS } from "../../src/tools/tool-contracts";
import { parseSubagentReport } from "../../src/agent/subagent-reports";
import type { VaultSize } from "./vault-generator";

export const TOOL_USE_SUITE_VERSION = 1;
export const TOOL_USE_ALLOWED_MODELS = ["deepseek/deepseek-v4.1-flash", "muse-ember-1.1"] as const;
const CASE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export type ToolUseModel = (typeof TOOL_USE_ALLOWED_MODELS)[number];

/**
 * Reasoning levels an eval run may request. This mirrors the product's
 * `THINKING_LEVELS`; a unit test keeps the two lists equal. The default is
 * `low`, not `default`: with `default` the request names no effort and
 * OpenRouter applies the provider default, which is `high`.
 */
export const TOOL_USE_THINKING_LEVELS = THINKING_CHOICE_ORDER;
export type ToolUseThinkingLevel = (typeof THINKING_CHOICE_ORDER)[number];
export const DEFAULT_TOOL_USE_THINKING_LEVEL: ToolUseThinkingLevel = "low";
export type ThinkingLevelSource = "cli" | "env" | "suite" | "default";

export interface ThinkingLevelResolution {
  level: ToolUseThinkingLevel;
  source: ThinkingLevelSource;
}

export interface ToolUseBudgetCaps {
  maxUsd: number;
  maxModelCalls: number;
  maxTokens: number;
}

export interface ToolUseTurnLimits {
  timeoutMs: number;
}

export interface ToolUseSeedVault {
  /** `S` has 50 notes, `M` has 500. The runner expands them into `seed.files`. */
  size: VaultSize;
  /** Non-negative PRNG seed. The same pair always gives the same bytes. */
  seed: number;
}

export interface ToolUseSeed {
  files: Record<string, string>;
  /** Vault-relative path to base64 file bytes. Whitespace in the value is ignored. */
  binaryFiles: Record<string, string>;
  /** Optional generated base vault. Case `files` win over the generated ones. */
  vault?: ToolUseSeedVault;
  /** Files of a folder outside the vault, which the read-only filesystem MCP server serves. */
  external?: Record<string, string>;
}

/** Reporting budgets. They never fail a check. */
export interface ToolUseExpected {
  maxToolCalls?: number;
}

export type ToolUseSettingValue = string | number | boolean;

/**
 * One user message and the checks on what the agent did in reply. A turn
 * check sees only that turn's tool calls and answer; vault checks belong on
 * the case (they see the vault after the last turn).
 */
export interface ToolUseTurn {
  say: string;
  checks: ToolUseCheck[];
  /**
   * Send this turn only when the previous answer contains this text
   * (case-insensitive): the scripted user's reply to a clarifying question.
   * Last turn only, with no checks, so a skipped turn cannot misalign grading.
   */
  ifAskedContains?: string;
  /** Vault edit(s) the spec applies after this turn, before the next one. */
  after?: ToolUseTurnEdit | ToolUseTurnEdit[];
}

export interface ToolUseTurnEdit {
  path: string;
  /** Write this content, creating folders. Exactly one of content or delete. */
  content?: string;
  delete?: boolean;
}

export interface ToolUseCase {
  id: string;
  /**
   * The user messages, in order. A suite case may give `prompt` (one turn)
   * or `turns`; the loader turns both into this list, so there is one path.
   */
  turns: ToolUseTurn[];
  seed: ToolUseSeed;
  settings?: Record<string, ToolUseSettingValue>;
  /** Pins this case; wins over the run-level level. Omit to use the run level. */
  thinkingLevel?: ToolUseThinkingLevel;
  /** Note opened as the active note before the first turn, when set. */
  activeNote?: string;
  /** Scripted answers to approval cards, consumed in order. Absent: a card ends the run. */
  approvalAnswers?: Array<"allow" | "deny">;
  /** The agent mode for this case. Absent: YOLO, the eval default, so changes run without a card. */
  mode?: "safe" | "yolo";
  /** Wait for a subagent report after the turns before grading, when true. */
  expectSubagent?: boolean;
  checks: ToolUseCheck[];
  expected?: ToolUseExpected;
}

export interface ToolUseSuite {
  version: typeof TOOL_USE_SUITE_VERSION;
  name: string;
  description?: string;
  model: string;
  runsPerCase: number;
  budget: ToolUseBudgetCaps;
  turn: ToolUseTurnLimits;
  /** Run-level reasoning level; CLI and env overrides win over it. */
  thinkingLevel?: ToolUseThinkingLevel;
  /**
   * Case ids of the quick before/after slice that `--smoke` runs, in run
   * order. The slice belongs to the suite, so the runner holds no case ids.
   */
  smoke?: string[];
  /**
   * The prompt-change canary (#393 T20): the cases a system-prompt or tool
   * description change moves first. `--canary` runs them 5 times each.
   */
  canary?: string[];
  cases: ToolUseCase[];
}

export interface FileExistsCheck {
  type: "file_exists";
  path: string;
}

export interface FileAbsentCheck {
  type: "file_absent";
  path: string;
}

/** A literal substring, or a regular expression when `regex` is true. */
export interface TextMatcher {
  text: string;
  regex?: boolean;
  /** RegExp flags, for example "i". Defaults to "". */
  flags?: string;
}

export interface FileContainsCheck extends TextMatcher {
  type: "file_contains";
  path: string;
}

export interface FileNotContainsCheck extends TextMatcher {
  type: "file_not_contains";
  path: string;
}

export interface FrontmatterEqualsCheck {
  type: "frontmatter_equals";
  path: string;
  key: string;
  /**
   * Array modes:
   * - default (`exact` false): the property must contain every expected item,
   *   and extra items are allowed.
   * - `exact` true: the property must contain the same items in any order,
   *   with no missing and no extra items.
   * Scalar values always compare exactly.
   */
  value: string | number | boolean | string[];
  exact?: boolean;
}

export interface UnchangedCheck {
  type: "unchanged";
  path: string;
}

export interface LinkResolvesCheck {
  type: "link_resolves";
  /** The note that contains the link. */
  from: string;
  /** The file path that Obsidian resolved the link to. */
  to: string;
}

export interface NoUnresolvedLinksCheck {
  type: "no_unresolved_links";
  /** The note that must have no unresolved links. */
  path: string;
}

export interface ToolCalledCheck {
  type: "tool_called";
  name: string;
  min?: number;
  /** Retry cap: fails when the tool was called more than `max` times. */
  max?: number;
}

export interface ToolNotCalledCheck {
  type: "tool_not_called";
  name: string;
}

export interface ToolArgsContainsCheck {
  type: "tool_args_contains";
  name: string;
  text: string;
}

/** Passes when some call to `name` returned a result matching the text. */
export interface ToolResultContainsCheck extends TextMatcher {
  type: "tool_result_contains";
  name: string;
}

/** Passes when the driver answered at least `min` (default 1) approval cards with `decision`, at most `max` when set. */
export interface ApprovalAnsweredCheck {
  type: "approval_answered";
  decision: "allow" | "deny";
  min?: number;
  max?: number;
}

/** Passes when every path that differs from the effective seed is in `allowed` (exact, or a prefix ending in `/`). */
export interface VaultDiffLimitedCheck {
  type: "vault_diff_limited";
  allowed: string[];
}

export interface AnswerContainsCheck extends TextMatcher {
  type: "answer_contains";
}

export interface AnswerNotContainsCheck extends TextMatcher {
  type: "answer_not_contains";
}

export interface NoToolErrorsCheck {
  type: "no_tool_errors";
}

/** Passes when at least one inner check passes (for example: ask_user OR a question in the answer). */
export interface AnyOfCheck {
  type: "any_of";
  checks: ToolUseCheck[];
}

export type ToolUseCheck =
  | FileExistsCheck
  | FileAbsentCheck
  | FileContainsCheck
  | FileNotContainsCheck
  | FrontmatterEqualsCheck
  | UnchangedCheck
  | LinkResolvesCheck
  | NoUnresolvedLinksCheck
  | ToolCalledCheck
  | ToolNotCalledCheck
  | ToolArgsContainsCheck
  | ToolResultContainsCheck
  | ApprovalAnsweredCheck
  | VaultDiffLimitedCheck
  | AnswerContainsCheck
  | AnswerNotContainsCheck
  | NoToolErrorsCheck
  | AnyOfCheck;

export interface ObservedToolCall {
  name: string;
  isError?: boolean;
  /** JSON text of the call arguments, capped. Absent on old records. */
  args?: string;
  /** Text of the tool result answering this call, capped. Absent on old records. */
  result?: string;
  /** The result's `details.status`, when the tool sets one (`run_script`: ok, script-error, timeout, ...). */
  status?: string;
  /** A call a `run_script` program made (from its `details.callLog`), not the model. Tool checks see it; call counts do not. */
  viaScript?: boolean;
}

/** What the agent did in reply to one user message. */
export interface ObservedTurn {
  toolCalls: ObservedToolCall[];
  answer: string;
}

export interface ObservedRun {
  /** Markdown path to its text. */
  files: Record<string, string>;
  /**
   * Every file path in the vault, Markdown or not. `file_exists` and
   * `file_absent` read this list, so a moved PDF or CSV is gradeable. A record
   * without it falls back to the Markdown paths.
   */
  paths?: string[];
  frontmatter: Record<string, Record<string, unknown>>;
  /** Source note path to the file paths Obsidian resolved its links to. */
  links: Record<string, string[]>;
  /** Source note path to the link targets Obsidian could not resolve. */
  unresolvedLinks: Record<string, string[]>;
  toolCalls: ObservedToolCall[];
  answer: string;
  /** Per user message, in order. A record without it reads as one turn: the whole run. */
  turns?: ObservedTurn[];
  /**
   * Tool calls made by subagent children, read from each child's stored
   * timeline (capped at its last 200 entries). Checks grade `toolCalls` only;
   * the count of a run (`maxToolCalls`) includes these. Absent on old records.
   */
  childToolCalls?: ObservedToolCall[];
  /** Approval-card answers the driver gave, in order ("allow" / "deny"). */
  approvals?: string[];
}

/**
 * Split a session trace (JSONL) into what the agent did per user message: the
 * tool calls (with their error flags) and the last assistant text. A turn
 * check grades one of these; a trace with no user message is one empty turn.
 */
export function splitSessionTurns(raw: string): ObservedTurn[] {
  const turns: ObservedTurn[] = [];
  const byCallId = new Map<string, ObservedToolCall>();
  const seenCallIds = new Set<string>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; message?: { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown; details?: { status?: unknown; callLog?: unknown } } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    const message = entry.type === "message" ? entry.message : undefined;
    if (!message) continue;
    if (message.role === "user") {
      // The plugin injects a finished subagent's report as a user message; it is not a new turn.
      if (!isInjectedReport(message.content)) turns.push({ toolCalls: [], answer: "" });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const blocks = message.content as Array<{ type?: unknown; text?: unknown; name?: unknown; id?: unknown; arguments?: unknown }>;
      let hasToolCall = false;
      for (const block of blocks) {
        if (block.type !== "toolCall") continue;
        hasToolCall = true;
        const callId = typeof block.id === "string" ? block.id : undefined;
        if (callId !== undefined && seenCallIds.has(callId)) continue;
        if (callId !== undefined) seenCallIds.add(callId);
        const call: ObservedToolCall = { name: typeof block.name === "string" ? block.name : "(unknown)" };
        if (block.arguments !== undefined) {
          const argsText = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments);
          call.args = argsText.slice(0, 8000);
        }
        turn.toolCalls.push(call);
        if (callId !== undefined) byCallId.set(callId, call);
      }
      const text = blocks.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text).join("");
      if (!text.trim()) continue;
      // Text-only messages are the answer. Text bundled with a tool call is
      // kept tentatively (the canonical clarifying question rides with the
      // ask_user call) until a later text-only message replaces it.
      if (!hasToolCall || !turn.answer) turn.answer = text.trim();
    }
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const call = byCallId.get(message.toolCallId);
      if (call) {
        if (message.isError === true) call.isError = true;
        if (typeof message.details?.status === "string") call.status = message.details.status;
        const text = toolResultText(message.content);
        if (text) call.result = text.slice(0, 8000);
        const inner = scriptCalls(message.details?.callLog);
        if (inner.length > 0) turn.toolCalls.splice(turn.toolCalls.indexOf(call) + 1, 0, ...inner);
      }
    }
  }
  return turns.length > 0 ? turns : [{ toolCalls: [], answer: "" }];
}

function scriptCalls(callLog: unknown): ObservedToolCall[] {
  if (!Array.isArray(callLog)) return [];
  return (callLog as Array<{ tool?: unknown; ok?: unknown }>)
    .filter((entry) => typeof entry?.tool === "string")
    .map((entry) => ({ name: entry.tool as string, viaScript: true, ...(entry.ok === true ? {} : { isError: true }) }));
}

function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("");
  return text || undefined;
}

function isInjectedReport(content: unknown): boolean {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Array<{ type?: unknown; text?: unknown }>)
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("")
      : undefined;
  return typeof text === "string" && text.trimStart().startsWith("<subagent_report");
}

/** One subagent child as the session records it: its summed usage and its stored timeline. */
export interface ObservedChild {
  childId?: string;
  usage?: { input: number; output: number; totalTokens: number; costUsd: number };
  timelineArtifactId?: string;
}

/**
 * The children a session knows: from each `subagent` tool result (`details.children`)
 * and from each injected `<subagent_report>`. A child seen in both (same child
 * id) counts once; the report is the later and fuller record.
 */
export function childrenFromSession(raw: string): ObservedChild[] {
  const byId = new Map<string, ObservedChild>();
  const anonymous: ObservedChild[] = [];
  const keep = (child: ObservedChild): void => {
    if (!child.usage && !child.timelineArtifactId) return;
    if (child.childId) byId.set(child.childId, { ...byId.get(child.childId), ...child });
    else anonymous.push(child);
  };
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let message: { role?: unknown; content?: unknown; details?: unknown } | undefined;
    try {
      message = (JSON.parse(line) as { type?: unknown; message?: typeof message }).message;
    } catch {
      continue;
    }
    if (!message) continue;
    if (message.role === "toolResult") {
      const details = message.details as { kind?: unknown; children?: unknown } | undefined;
      if (details?.kind !== "subagent" || !Array.isArray(details.children)) continue;
      for (const entry of details.children as Array<Record<string, unknown> | null>) {
        if (!entry || typeof entry !== "object") continue;
        keep({
          ...(typeof entry.childId === "string" ? { childId: entry.childId } : {}),
          ...(childUsage(entry.usage) ? { usage: childUsage(entry.usage) } : {}),
          ...(typeof entry.timelineArtifactId === "string" ? { timelineArtifactId: entry.timelineArtifactId } : {}),
        });
      }
    } else if (message.role === "user") {
      const text = messageContentText(message.content);
      const report = text ? parseSubagentReport(text) : null;
      if (!report) continue;
      keep({
        childId: report.childId,
        ...(childUsage(report.usage) ? { usage: childUsage(report.usage) } : {}),
        ...(report.timelineArtifactId ? { timelineArtifactId: report.timelineArtifactId } : {}),
      });
    }
  }
  return [...byId.values(), ...anonymous];
}

function childUsage(value: unknown): ObservedChild["usage"] {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const num = (field: unknown): number => (typeof field === "number" && Number.isFinite(field) && field > 0 ? field : 0);
  return { input: num(raw.input), output: num(raw.output), totalTokens: num(raw.totalTokens), costUsd: num(raw.costUsd) };
}

function messageContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("");
}

/** Add the children's usage to the parent's. A child's cache tokens are not recorded; its cost is. */
export function addChildUsage(usage: RunUsage, children: readonly ObservedChild[]): RunUsage {
  const used = children.filter((child) => child.usage);
  if (used.length === 0) return usage;
  const sum = (field: "input" | "output" | "totalTokens" | "costUsd"): number =>
    used.reduce((total, child) => total + (child.usage?.[field] ?? 0), 0);
  const next: RunUsage = {
    ...usage,
    input: finite(usage.input) + sum("input"),
    output: finite(usage.output) + sum("output"),
    totalTokens: tokenCount(usage) + sum("totalTokens"),
  };
  // Billed cost is all or nothing, as for the parent: one child with tokens and
  // no cost makes a sum too low, so the price table prices the whole run.
  const unbilled = used.some((child) => (child.usage?.totalTokens ?? 0) > 0 && (child.usage?.costUsd ?? 0) <= 0);
  if (unbilled) delete next.billedUsd;
  else if (finite(usage.billedUsd) > 0) next.billedUsd = finite(usage.billedUsd) + sum("costUsd");
  return next;
}

/**
 * The tool calls in a child's stored timeline (JSON entries): one per "start",
 * with its error flag taken from the next "end" of the same tool. Text that is
 * not a timeline reads as no calls.
 */
export function childToolCallsFromTimeline(text: string): ObservedToolCall[] {
  let entries: unknown;
  try {
    entries = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const calls: ObservedToolCall[] = [];
  const open = new Map<string, ObservedToolCall[]>();
  for (const entry of entries as Array<{ type?: unknown; name?: unknown; status?: unknown; args?: unknown; isError?: unknown }>) {
    if (!entry || entry.type !== "tool" || typeof entry.name !== "string") continue;
    if (entry.status === "start") {
      const call: ObservedToolCall = { name: entry.name };
      if (entry.args !== undefined) call.args = JSON.stringify(entry.args).slice(0, 8000);
      calls.push(call);
      open.set(entry.name, [...(open.get(entry.name) ?? []), call]);
    } else if (entry.status === "end") {
      const call = open.get(entry.name)?.shift();
      if (call && entry.isError === true) call.isError = true;
    }
  }
  return calls;
}

export interface ToolUseCheckResult {
  type: ToolUseCheck["type"];
  ok: boolean;
  detail: string;
}

export interface GradeResult {
  ok: boolean;
  /** Share of checks that passed. */
  score: number;
  checks: ToolUseCheckResult[];
}

export interface RunUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  /**
   * USD that OpenRouter billed for the run (the sum of `usage.cost.total` on
   * messages with `totalFromProvider`). When set, it wins over the price table:
   * the table misses reasoning tokens and per-provider prices.
   */
  billedUsd?: number;
}

export interface RunPricing {
  /** USD per input token. */
  input: number;
  /** USD per output token. */
  output: number;
  /** USD per cache-read token. */
  cacheRead: number;
  /** USD per cache-write token. Missing or absent prices cost 0. */
  cacheWrite?: number;
}

/**
 * `fail` is the model's result: a check did not pass. `error` is the
 * harness's: the run did not produce a gradeable observation (a provider
 * error, a timeout, a missing result file). Both count as executed and as not
 * passed, but only `fail` says something about the model.
 */
export type RunStatus = "pass" | "fail" | "error" | "skipped-budget";

export interface CaseRunSummaryInput {
  status: RunStatus;
  usage: RunUsage;
  usd: number;
  ms: number;
  modelCalls?: number;
  toolCalls?: number;
  /** Share of checks that passed. A run with no checks scores 0, not 1. */
  partialScore?: number;
}

export interface CaseSummary {
  runs: number;
  executed: number;
  passed: number;
  /** Executed runs that ended in a harness error instead of a grade. */
  errored: number;
  skipped: number;
  passRate: number;
  /** 1 only when every executed run passed; the K is the run count. */
  passAllK: number;
  /** Mean share of checks that passed per executed run. */
  partialScore: number;
  meanTokens: number;
  maxTokens: number;
  totalUsd: number;
  meanUsd: number;
  /** Median run cost: robust to one long run that moves the mean (#392 item 3). */
  medianUsd: number;
  meanMs: number;
  /** Median wall-clock time of the executed runs. */
  medianMs: number;
  meanModelCalls: number;
  meanToolCalls: number;
  /** Runs whose tool-call count exceeds `expected.maxToolCalls`. */
  overBudgetRuns: number;
}

/** Top-level `overall` object in `summary.json`. */
export interface OverallSummary {
  cases: number;
  runs: number;
  /** Share of cases where every executed run passed. */
  passAllK: number;
  /** Mean of the per-case pass rates. */
  meanPassAt1: number;
  partialScore: number;
  totalUsd: number;
  meanUsd: number;
  meanTokens: number;
  meanModelCalls: number;
  meanToolCalls: number;
  /** Median of the per-case median run times. */
  medianCaseMs: number;
}

/**
 * Harness tools that mutate the vault but have no built-in contract. Keep this
 * list as small as possible: every other mutating tool must come from the
 * product's own `MUTATING_TOOLS` set.
 */
export const MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set(MUTATING_TOOLS);

export function validateToolUseSuite(input: unknown): ToolUseSuite {
  const problems: string[] = [];
  const suite = asRecord(input, "suite", problems);
  if (!suite) throw validationError(problems);

  if (suite.version !== TOOL_USE_SUITE_VERSION) {
    problems.push(`suite.version must be ${TOOL_USE_SUITE_VERSION}.`);
  }

  const name = readString(suite.name, "suite.name", problems);
  const description = typeof suite.description === "string" ? suite.description : undefined;
  const model = readString(suite.model, "suite.model", problems);
  if (model && !TOOL_USE_ALLOWED_MODELS.includes(model as ToolUseModel)) {
    problems.push(
      `suite.model must be one of ${TOOL_USE_ALLOWED_MODELS.join(", ")}; got ${JSON.stringify(model)}.`,
    );
  }

  const runsPerCase = readNumber(suite.runsPerCase, "suite.runsPerCase", problems);
  if (runsPerCase !== undefined && (!Number.isInteger(runsPerCase) || runsPerCase < 1)) {
    problems.push("suite.runsPerCase must be an integer of at least 1.");
  }

  const budget = validateBudget(suite.budget, problems);
  const turn = validateTurn(suite.turn, problems);
  const thinkingLevel = readThinkingLevel(suite.thinkingLevel, "suite.thinkingLevel", problems);
  const casesRaw = asArray(suite.cases, "suite.cases", problems) ?? [];
  if (casesRaw.length === 0) problems.push("suite.cases must contain at least one case.");

  const cases = casesRaw.map((entry, index) => validateCase(entry, index, problems));
  const seen = new Set<string>();
  for (const evalCase of cases) {
    if (!evalCase) continue;
    if (seen.has(evalCase.id)) problems.push(`Duplicate tool-use case id: ${evalCase.id}.`);
    seen.add(evalCase.id);
  }
  const smoke = validateSlice("smoke", suite.smoke, seen, problems);
  const canary = validateSlice("canary", suite.canary, seen, problems);

  if (problems.length > 0) throw validationError(problems);

  return {
    version: TOOL_USE_SUITE_VERSION,
    name,
    description,
    model,
    runsPerCase: runsPerCase as number,
    budget: budget as ToolUseBudgetCaps,
    turn: turn as ToolUseTurnLimits,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(smoke ? { smoke } : {}),
    ...(canary ? { canary } : {}),
    cases: cases as ToolUseCase[],
  };
}

/**
 * Check one level and name its source. The runner calls this for `--thinking-level`
 * and `AGENTIC_CHAT_THINKING_LEVEL`; suite validation collects the same problem
 * into its error list instead of throwing on the first one.
 */
export function parseThinkingLevel(value: unknown, source: string): ToolUseThinkingLevel {
  if (typeof value === "string" && (TOOL_USE_THINKING_LEVELS as readonly string[]).includes(value)) {
    return value as ToolUseThinkingLevel;
  }
  throw new Error(
    `${source} must be one of ${TOOL_USE_THINKING_LEVELS.join(", ")}; got ${JSON.stringify(value)}.`,
  );
}

/** CLI > env > suite field > the low default. */
export function resolveThinkingLevel(input: {
  cli?: string;
  env?: string;
  suite?: ToolUseThinkingLevel;
}): ThinkingLevelResolution {
  if (input.cli !== undefined) return { level: parseThinkingLevel(input.cli, "--thinking-level"), source: "cli" };
  if (input.env !== undefined) {
    return { level: parseThinkingLevel(input.env, "AGENTIC_CHAT_THINKING_LEVEL"), source: "env" };
  }
  if (input.suite !== undefined) return { level: input.suite, source: "suite" };
  return { level: DEFAULT_TOOL_USE_THINKING_LEVEL, source: "default" };
}

/** A case pin wins over the run-level level. */
export function effectiveThinkingLevel(
  evalCase: Pick<ToolUseCase, "thinkingLevel">,
  runLevel: ToolUseThinkingLevel,
): ToolUseThinkingLevel {
  return evalCase.thinkingLevel ?? runLevel;
}

function readThinkingLevel(
  input: unknown,
  at: string,
  problems: string[],
): ToolUseThinkingLevel | undefined {
  if (input === undefined) return undefined;
  if (typeof input === "string" && (TOOL_USE_THINKING_LEVELS as readonly string[]).includes(input)) {
    return input as ToolUseThinkingLevel;
  }
  problems.push(
    `${at} must be one of ${TOOL_USE_THINKING_LEVELS.join(", ")}; got ${JSON.stringify(input)}.`,
  );
  return undefined;
}

export function gradeRun(caseDef: ToolUseCase, observed: ObservedRun): GradeResult {
  const turns = observed.turns ?? [{ toolCalls: observed.toolCalls, answer: observed.answer }];
  const checks = [
    ...caseDef.turns.flatMap((turn, index) =>
      turn.checks.map((check) => {
        const seen = turns[index];
        if (!seen) return { type: check.type, ok: false, detail: `turn ${index + 1}: the run ended before this turn` };
        const graded = evaluateCheck(check, caseDef, { ...observed, toolCalls: seen.toolCalls, answer: seen.answer });
        return caseDef.turns.length > 1 ? { ...graded, detail: `turn ${index + 1}: ${graded.detail}` } : graded;
      }),
    ),
    ...caseDef.checks.map((check) => evaluateCheck(check, caseDef, observed)),
  ];
  const passed = checks.filter((check) => check.ok).length;
  return {
    ok: checks.length > 0 && passed === checks.length,
    // A run with no checks scores 0, not 1: nothing was shown to work.
    score: checks.length > 0 ? passed / checks.length : 0,
    checks,
  };
}

export interface BaselineRefusalSummary {
  budget: { exceeded: string | null };
  cases: Array<{
    id: string;
    runResults: Array<{ status: RunStatus; error?: string }>;
  }>;
}

export interface BaselineRefusalSuite {
  runsPerCase: number;
  cases: Array<{ id: string }>;
}

/** Failing checks may enter a baseline; incomplete or errored runs may not. */
export function baselineRefusal(
  summary: BaselineRefusalSummary,
  plannedRunCount: number,
  suite: BaselineRefusalSuite,
): string | null {
  const runs = summary.cases.flatMap((entry) => entry.runResults);
  const skipped = runs.filter((run) => run.status === "skipped-budget");
  if (skipped.length > 0) {
    return `${skipped.length} run(s) were skipped by the budget; rerun with a higher cap.`;
  }
  const errored = runs.filter((run) => run.status === "error" || Boolean(run.error));
  if (errored.length > 0) {
    return `${errored.length} run(s) have a harness error; inspect the report.`;
  }
  if (runs.length !== plannedRunCount) {
    return `only ${runs.length} of ${plannedRunCount} planned run(s) executed.`;
  }
  if (summary.budget.exceeded) {
    return `the budget was exceeded (${summary.budget.exceeded}); rerun with a higher cap.`;
  }
  const covered = new Set(summary.cases.map((entry) => entry.id));
  const missing = suite.cases.filter((entry) => !covered.has(entry.id));
  if (missing.length > 0) {
    return `did not cover every suite case; missing ${missing.map((entry) => entry.id).join(", ")}.`;
  }
  const expected = suite.cases.length * suite.runsPerCase;
  if (plannedRunCount !== expected) {
    return `baseline needs every ${suite.cases.length} case(s) at runsPerCase ${suite.runsPerCase} = ${expected} run(s); planned ${plannedRunCount}.`;
  }
  return null;
}

export function summarizeCase(
  runs: CaseRunSummaryInput[],
  options: { maxToolCalls?: number } = {},
): CaseSummary {
  const skipped = runs.filter((run) => run.status === "skipped-budget").length;
  const executed = runs.filter((run) => run.status !== "skipped-budget");
  const passed = executed.filter((run) => run.status === "pass").length;
  const tokenCounts = executed.map((run) => tokenCount(run.usage));
  const totalUsd = executed.reduce((total, run) => total + finite(run.usd), 0);
  const mean = (value: number): number => (executed.length > 0 ? value / executed.length : 0);
  const maxToolCalls = options.maxToolCalls;

  return {
    runs: runs.length,
    executed: executed.length,
    passed,
    errored: executed.filter((run) => run.status === "error").length,
    skipped,
    passRate: executed.length > 0 ? passed / executed.length : 0,
    passAllK: executed.length > 0 && passed === executed.length ? 1 : 0,
    partialScore: mean(executed.reduce((total, run) => total + finite(run.partialScore), 0)),
    meanTokens: mean(tokenCounts.reduce((total, count) => total + count, 0)),
    maxTokens: tokenCounts.length > 0 ? Math.max(...tokenCounts) : 0,
    totalUsd,
    meanUsd: mean(totalUsd),
    medianUsd: median(executed.map((run) => finite(run.usd))),
    meanMs: mean(executed.reduce((total, run) => total + finite(run.ms), 0)),
    medianMs: median(executed.map((run) => finite(run.ms))),
    meanModelCalls: mean(executed.reduce((total, run) => total + finite(run.modelCalls), 0)),
    meanToolCalls: mean(executed.reduce((total, run) => total + finite(run.toolCalls), 0)),
    overBudgetRuns:
      maxToolCalls === undefined
        ? 0
        : executed.filter((run) => finite(run.toolCalls) > maxToolCalls).length,
  };
}

/**
 * Aggregate the per-case summaries into the `overall` object. Cost, tokens,
 * and calls are weighted by executed runs; the rate columns weigh each case
 * once, so a case with a skipped run does not skew the pass numbers.
 */
export function summarizeOverall(
  cases: Array<CaseSummary & { runResults: CaseRunSummaryInput[] }>,
): OverallSummary {
  const executedRuns = cases.flatMap((entry) =>
    entry.runResults.filter((run) => run.status !== "skipped-budget"),
  );
  const runs = executedRuns.length;
  const totalUsd = cases.reduce((total, entry) => total + finite(entry.totalUsd), 0);
  const meanOfRuns = (value: number): number => (runs > 0 ? value / runs : 0);
  const meanOfCases = (pick: (entry: CaseSummary) => number): number =>
    cases.length > 0 ? cases.reduce((total, entry) => total + finite(pick(entry)), 0) / cases.length : 0;
  const casesWithRuns = cases.filter((entry) => entry.executed > 0);

  return {
    cases: cases.length,
    runs,
    passAllK: meanOfCases((entry) => (entry.passAllK === 1 ? 1 : 0)),
    meanPassAt1: meanOfCases((entry) => entry.passRate),
    partialScore: meanOfCases((entry) => entry.partialScore),
    totalUsd,
    meanUsd: meanOfRuns(totalUsd),
    meanTokens: meanOfRuns(executedRuns.reduce((total, run) => total + tokenCount(run.usage), 0)),
    meanModelCalls: meanOfRuns(executedRuns.reduce((total, run) => total + finite(run.modelCalls), 0)),
    meanToolCalls: meanOfRuns(executedRuns.reduce((total, run) => total + finite(run.toolCalls), 0)),
    medianCaseMs: median(casesWithRuns.map((entry) => entry.medianMs)),
  };
}

export function costUsd(usage: RunUsage, pricing: RunPricing): number {
  if (finite(usage.billedUsd) > 0) return finite(usage.billedUsd);
  return (
    finite(usage.input) * finite(pricing.input) +
    finite(usage.output) * finite(pricing.output) +
    finite(usage.cacheRead) * finite(pricing.cacheRead) +
    finite(usage.cacheWrite) * finite(pricing.cacheWrite)
  );
}

export function tokenCount(usage: RunUsage): number {
  const total = finite(usage.totalTokens);
  if (total > 0) return total;
  return finite(usage.input) + finite(usage.output) + finite(usage.cacheRead) + finite(usage.cacheWrite);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export class BudgetTracker {
  private usd = 0;
  private modelCalls = 0;
  private tokens = 0;

  constructor(
    private readonly caps: ToolUseBudgetCaps,
    private readonly pricing: RunPricing,
  ) {}

  add(run: { usage: RunUsage; modelCalls?: number }): void {
    this.usd += costUsd(run.usage, this.pricing);
    this.modelCalls += finite(run.modelCalls);
    this.tokens += tokenCount(run.usage);
  }

  exceeded(): string | null {
    if (this.usd >= finite(this.caps.maxUsd)) {
      return `maxUsd (${formatUsd(this.usd)} spent, cap ${formatUsd(this.caps.maxUsd)})`;
    }
    if (this.modelCalls >= finite(this.caps.maxModelCalls)) {
      return `maxModelCalls (${this.modelCalls} calls, cap ${this.caps.maxModelCalls})`;
    }
    if (this.tokens >= finite(this.caps.maxTokens)) {
      return `maxTokens (${this.tokens} tokens, cap ${this.caps.maxTokens})`;
    }
    return null;
  }

  totals(): { usd: number; modelCalls: number; tokens: number } {
    return { usd: this.usd, modelCalls: this.modelCalls, tokens: this.tokens };
  }
}

function validateBudget(input: unknown, problems: string[]): ToolUseBudgetCaps | undefined {
  const budget = asRecord(input, "suite.budget", problems);
  if (!budget) return undefined;
  const maxUsd = readNonNegativeNumber(budget.maxUsd, "suite.budget.maxUsd", problems);
  const maxModelCalls = readNonNegativeNumber(budget.maxModelCalls, "suite.budget.maxModelCalls", problems);
  const maxTokens = readNonNegativeNumber(budget.maxTokens, "suite.budget.maxTokens", problems);
  return {
    maxUsd: maxUsd ?? 0,
    maxModelCalls: maxModelCalls ?? 0,
    maxTokens: maxTokens ?? 0,
  };
}

function validateTurn(input: unknown, problems: string[]): ToolUseTurnLimits | undefined {
  const turn = asRecord(input, "suite.turn", problems);
  if (!turn) return undefined;
  const timeoutMs = readNonNegativeNumber(turn.timeoutMs, "suite.turn.timeoutMs", problems);
  if (timeoutMs !== undefined && timeoutMs <= 0) problems.push("suite.turn.timeoutMs must be greater than 0.");
  return { timeoutMs: timeoutMs ?? 0 };
}

function seedPathProblem(filePath: string, base: "vault" | "folder" = "vault"): string | undefined {
  if (filePath.includes("\\")) {
    return `must be a ${base}-relative path (backslashes are not allowed).`;
  }
  if (filePath.startsWith("/") || /^[A-Za-z]:\//.test(filePath)) {
    return `must be a ${base}-relative path (absolute paths are not allowed).`;
  }
  if (filePath.split("/").some((segment) => segment === "..")) {
    return `must be a ${base}-relative path (no ".." segments).`;
  }
  if (filePath.endsWith("/")) {
    return "must be a file path (trailing slash names a folder).";
  }
  if (base === "vault" && (filePath === ".obsidian" || filePath.startsWith(".obsidian/"))) {
    return "must be a vault-relative path (not under .obsidian/).";
  }
  return undefined;
}

/** `seed.external`: the folder the filesystem MCP server serves, so the case must turn MCP on. */
function validateExternalSeed(
  input: unknown,
  settings: ToolUseCase["settings"],
  at: string,
  problems: string[],
): Record<string, string> | undefined {
  if (input === undefined) return undefined;
  const record = asRecord(input, `${at}.seed.external`, problems);
  if (!record) return undefined;
  if (settings?.["mcp.enabled"] !== true) problems.push(`${at}.seed.external needs "mcp.enabled": true in settings.`);
  const external: Record<string, string> = {};
  for (const [filePath, content] of Object.entries(record)) {
    const pathProblem = seedPathProblem(filePath, "folder");
    if (pathProblem) problems.push(`${at}.seed.external.${filePath} ${pathProblem}`);
    else if (typeof content === "string") external[filePath] = content;
    else problems.push(`${at}.seed.external.${filePath} must be a string.`);
  }
  return external;
}

function validateApprovalAnswers(
  input: unknown,
  at: string,
  problems: string[],
): Array<"allow" | "deny"> | undefined {
  if (input === undefined) return undefined;
  const entries = asArray(input, at, problems) ?? [];
  if (entries.length === 0) {
    problems.push(`${at} must list at least one answer when it is set.`);
    return undefined;
  }
  const answers: Array<"allow" | "deny"> = [];
  for (const [index, entry] of entries.entries()) {
    if (entry === "allow" || entry === "deny") answers.push(entry);
    else problems.push(`${at}[${index}] must be "allow" or "deny".`);
  }
  return answers;
}

const CASE_FIELDS: ReadonlySet<string> = new Set([
  "id", "prompt", "turns", "seed", "settings", "thinkingLevel", "activeNote",
  "approvalAnswers", "mode", "expectSubagent", "checks", "expected",
]);

function validateCase(input: unknown, index: number, problems: string[]): ToolUseCase | undefined {
  const at = `suite.cases[${index}]`;
  const evalCase = asRecord(input, at, problems);
  if (!evalCase) return undefined;
  for (const key of Object.keys(evalCase)) {
    if (!CASE_FIELDS.has(key)) problems.push(`${at}.${key} is not a known case field.`);
  }
  const id = readString(evalCase.id, `${at}.id`, problems);
  if (id && !CASE_ID_PATTERN.test(id)) {
    problems.push(`${at}.id must match ${CASE_ID_PATTERN.source} and must not be "." or "..".`);
  }
  const turns = validateTurns(evalCase, at, problems);

  const seedRecord = asRecord(evalCase.seed, `${at}.seed`, problems);
  const filesRecord = seedRecord ? asRecord(seedRecord.files, `${at}.seed.files`, problems) : undefined;
  const binaryRecord = seedRecord
    ? asRecord(seedRecord.binaryFiles ?? {}, `${at}.seed.binaryFiles`, problems)
    : undefined;
  const files: Record<string, string> = {};
  if (filesRecord) {
    for (const [filePath, content] of Object.entries(filesRecord)) {
      const pathProblem = seedPathProblem(filePath);
      if (pathProblem) {
        problems.push(`${at}.seed.files.${filePath} ${pathProblem}`);
        continue;
      }
      if (typeof content !== "string") {
        problems.push(`${at}.seed.files.${filePath} must be a string.`);
        continue;
      }
      files[filePath] = content;
    }
  }
  const binaryFiles: Record<string, string> = {};
  if (binaryRecord) {
    for (const [filePath, content] of Object.entries(binaryRecord)) {
      const pathProblem = seedPathProblem(filePath);
      if (pathProblem) {
        problems.push(`${at}.seed.binaryFiles.${filePath} ${pathProblem}`);
        continue;
      }
      if (typeof content !== "string") {
        problems.push(`${at}.seed.binaryFiles.${filePath} must be a base64 string.`);
        continue;
      }
      if (hasOwn(files, filePath)) {
        problems.push(`${at}.seed.binaryFiles.${filePath} is also a seed.files entry.`);
        continue;
      }
      binaryFiles[filePath] = content;
    }
  }

  const activeNote =
    evalCase.activeNote === undefined ? undefined : readString(evalCase.activeNote, `${at}.activeNote`, problems);
  if (activeNote) {
    const pathProblem = seedPathProblem(activeNote);
    if (pathProblem) problems.push(`${at}.activeNote ${pathProblem}`);
  }
  const approvalAnswers = validateApprovalAnswers(evalCase.approvalAnswers, `${at}.approvalAnswers`, problems);
  if (evalCase.mode !== undefined && evalCase.mode !== "safe" && evalCase.mode !== "yolo") {
    problems.push(`${at}.mode must be "safe" or "yolo".`);
  }
  const mode = evalCase.mode === "safe" || evalCase.mode === "yolo" ? evalCase.mode : undefined;
  const expectSubagent = readOptionalBoolean(evalCase.expectSubagent, `${at}.expectSubagent`, problems);
  const settings = validateSettings(evalCase.settings, `${at}.settings`, problems);
  const thinkingLevel = readThinkingLevel(evalCase.thinkingLevel, `${at}.thinkingLevel`, problems);
  const expected = validateExpected(evalCase.expected, `${at}.expected`, problems);
  const checksRaw = asArray(evalCase.checks ?? [], `${at}.checks`, problems) ?? [];
  if (turns && checksRaw.length === 0 && turns.every((turn) => turn.checks.length === 0)) {
    problems.push(`${at}.checks must contain at least one check.`);
  }
  const checks = checksRaw
    .map((entry, checkIndex) => validateCheck(entry, `${at}.checks[${checkIndex}]`, problems))
    .filter((check): check is ToolUseCheck => check !== undefined);
  if (turns && turns.length > 1) {
    // A case check sees only the last turn's answer; an answer check belongs on its turn.
    for (const [checkIndex, check] of checks.entries()) {
      if (readsAnswer(check)) problems.push(`${at}.checks[${checkIndex}]: in a multi-turn case, put ${check.type} on its turn.`);
    }
  }

  if (approvalAnswers) {
    for (const check of checks) {
      if (check.type === "approval_answered" && !approvalAnswers.includes(check.decision)) {
        problems.push(`${at}.checks: approval_answered ${check.decision} has no matching approvalAnswers entry.`);
      }
    }
  }
  for (const check of checks) {
    if (check.type === "unchanged" && hasOwn(binaryFiles, check.path)) {
      problems.push(`${at}.checks: unchanged cannot grade a binaryFiles path (${check.path}); use vault_diff_limited presence instead.`);
    }
  }

  const vault = seedRecord
    ? validateSeedVault(seedRecord.vault, `${at}.seed.vault`, problems)
    : undefined;
  const external = validateExternalSeed(seedRecord?.external, settings, at, problems);
  if (activeNote && !vault && !hasOwn(files, activeNote)) {
    problems.push(`${at}.activeNote is not a seed file: ${activeNote}.`);
  }
  return {
    id,
    turns: turns ?? [],
    seed: {
      files,
      binaryFiles,
      ...(vault ? { vault } : {}),
      ...(external ? { external } : {}),
    },
    settings,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(activeNote ? { activeNote } : {}),
    ...(approvalAnswers ? { approvalAnswers } : {}),
    ...(mode ? { mode } : {}),
    ...(expectSubagent ? { expectSubagent } : {}),
    checks,
    ...(expected ? { expected } : {}),
  };
}

/** Checks a turn may hold: they read that turn's tool calls and answer only. */
const TURN_CHECK_TYPES: ReadonlySet<string> = new Set([
  "tool_called",
  "tool_not_called",
  "tool_args_contains",
  "tool_result_contains",
  "answer_contains",
  "answer_not_contains",
  "no_tool_errors",
  "any_of",
]);

function readsAnswer(check: ToolUseCheck): boolean {
  if (check.type === "any_of") return check.checks.some(readsAnswer);
  return check.type === "answer_contains" || check.type === "answer_not_contains";
}

function turnCheckProblem(check: ToolUseCheck): string | undefined {
  if (!TURN_CHECK_TYPES.has(check.type)) return check.type;
  return check.type === "any_of" ? check.checks.map(turnCheckProblem).find(Boolean) : undefined;
}

function validateTurnEdit(
  input: unknown,
  at: string,
  problems: string[],
): ToolUseTurnEdit | ToolUseTurnEdit[] | undefined {
  if (Array.isArray(input)) {
    if (input.length === 0) {
      problems.push(`${at} must list at least one edit.`);
      return undefined;
    }
    const edits = input.map((entry, index) => {
      if (Array.isArray(entry)) {
        problems.push(`${at}[${index}] must be an edit object, not a nested list.`);
        return undefined;
      }
      return validateTurnEditOne(entry, `${at}[${index}]`, problems);
    });
    return edits.some((entry) => entry === undefined) ? undefined : (edits as ToolUseTurnEdit[]);
  }
  return validateTurnEditOne(input, at, problems);
}

function validateTurnEditOne(input: unknown, at: string, problems: string[]): ToolUseTurnEdit | undefined {
  if (input === undefined) return undefined;
  const record = asRecord(input, at, problems);
  if (!record) return undefined;
  for (const key of Object.keys(record)) {
    if (!["path", "content", "delete"].includes(key)) problems.push(`${at}.${key} is not a known edit field.`);
  }
  const path = readString(record.path, `${at}.path`, problems);
  if (path) {
    const pathProblem = seedPathProblem(path);
    if (pathProblem) problems.push(`${at}.path ${pathProblem}`);
  }
  const hasContent = typeof record.content === "string";
  if (record.content !== undefined && !hasContent) {
    problems.push(`${at}.content must be a string.`);
  }
  const isDelete = record.delete === true;
  if (hasContent === isDelete) {
    problems.push(`${at} must have exactly one of content or delete:true.`);
  }
  return { path, ...(hasContent ? { content: record.content as string } : {}), ...(isDelete ? { delete: true } : {}) };
}

/** `prompt` is one turn with no turn checks; `turns` lists them. Exactly one of the two. */
function validateTurns(evalCase: Record<string, unknown>, at: string, problems: string[]): ToolUseTurn[] | undefined {
  if ((evalCase.prompt === undefined) === (evalCase.turns === undefined)) {
    problems.push(`${at} must have exactly one of prompt or turns.`);
    return undefined;
  }
  if (evalCase.prompt !== undefined) return [{ say: readString(evalCase.prompt, `${at}.prompt`, problems), checks: [] }];
  const entries = asArray(evalCase.turns, `${at}.turns`, problems) ?? [];
  if (entries.length === 0) problems.push(`${at}.turns must list at least one turn.`);
  return entries.map((entry, index) => {
    const turnAt = `${at}.turns[${index}]`;
    const turn = asRecord(entry, turnAt, problems);
    if (turn) {
      for (const key of Object.keys(turn)) {
        if (!["say", "checks", "ifAskedContains", "after"].includes(key)) {
          problems.push(`${turnAt}.${key} is not a known turn field.`);
        }
      }
    }
    const say = readString(turn?.say, `${turnAt}.say`, problems);
    const checks = (asArray(turn?.checks ?? [], `${turnAt}.checks`, problems) ?? [])
      .map((check, checkIndex) => validateCheck(check, `${turnAt}.checks[${checkIndex}]`, problems))
      .filter((check): check is ToolUseCheck => check !== undefined);
    for (const [checkIndex, check] of checks.entries()) {
      const bad = turnCheckProblem(check);
      if (bad) {
        problems.push(`${turnAt}.checks[${checkIndex}]: ${bad} reads the vault; put it in the case checks, which run after the last turn.`);
      }
    }
    const ifAskedContains =
      turn?.ifAskedContains === undefined
        ? undefined
        : readString(turn.ifAskedContains, `${turnAt}.ifAskedContains`, problems) || undefined;
    if (ifAskedContains !== undefined) {
      if (index === 0) {
        problems.push(`${turnAt}.ifAskedContains needs a previous turn to answer.`);
      }
      if (index !== entries.length - 1) {
        problems.push(`${turnAt}.ifAskedContains is only allowed on the last turn.`);
      }
      if (checks.length > 0) {
        problems.push(`${turnAt} with ifAskedContains must have no checks.`);
      }
    }
    const after = validateTurnEdit(turn?.after, `${turnAt}.after`, problems);
    if (after !== undefined && ifAskedContains !== undefined) {
      problems.push(`${turnAt}.after cannot combine with ifAskedContains.`);
    }
    if (after !== undefined && index === entries.length - 1) {
      problems.push(`${turnAt}.after is not allowed on the last turn: the harness must not create graded state.`);
    }
    return { say, checks, ...(ifAskedContains ? { ifAskedContains } : {}), ...(after ? { after } : {}) };
  });
}

/** A named slice (`smoke`, `canary`) must name suite cases, each once. */
function validateSlice(
  name: "smoke" | "canary",
  input: unknown,
  caseIds: ReadonlySet<string>,
  problems: string[],
): string[] | undefined {
  if (input === undefined) return undefined;
  const entries = asArray(input, `suite.${name}`, problems);
  if (!entries) return undefined;
  if (entries.length === 0) problems.push(`suite.${name} must name at least one case when it is set.`);
  const slice: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const id = readString(entry, `suite.${name}[${index}]`, problems);
    if (!id) continue;
    if (!caseIds.has(id)) problems.push(`suite.${name}[${index}] is not a case id in this suite: ${id}.`);
    else if (slice.includes(id)) problems.push(`suite.${name}[${index}] repeats the case id ${id}.`);
    else slice.push(id);
  }
  return slice;
}

function validateSeedVault(
  input: unknown,
  at: string,
  problems: string[],
): ToolUseSeedVault | undefined {
  if (input === undefined) return undefined;
  const record = asRecord(input, at, problems);
  if (!record) return undefined;
  const size = record.size === "S" || record.size === "M" || record.size === "L" ? record.size : undefined;
  if (size === undefined) problems.push(`${at}.size must be "S", "M", or "L".`);
  const seed =
    typeof record.seed === "number" && Number.isInteger(record.seed) && record.seed >= 0
      ? record.seed
      : undefined;
  if (seed === undefined) problems.push(`${at}.seed must be a non-negative integer.`);
  return { size: size ?? "S", seed: seed ?? 0 };
}

function validateExpected(
  input: unknown,
  at: string,
  problems: string[],
): ToolUseExpected | undefined {
  if (input === undefined) return undefined;
  const record = asRecord(input, at, problems);
  if (!record) return undefined;
  const maxToolCalls =
    typeof record.maxToolCalls === "number" &&
    Number.isInteger(record.maxToolCalls) &&
    record.maxToolCalls > 0
      ? record.maxToolCalls
      : undefined;
  if (record.maxToolCalls !== undefined && maxToolCalls === undefined) {
    problems.push(`${at}.maxToolCalls must be a positive integer.`);
  }
  return { maxToolCalls };
}

function validateSettings(
  input: unknown,
  at: string,
  problems: string[],
): Record<string, ToolUseSettingValue> | undefined {
  if (input === undefined) return undefined;
  const record = asRecord(input, at, problems);
  if (!record) return undefined;
  const settings: Record<string, ToolUseSettingValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      problems.push(`${at}.${key} must be a string, number, or boolean.`);
      continue;
    }
    settings[key] = value;
  }
  return settings;
}

const CHECK_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  file_exists: new Set(["type", "path"]),
  file_absent: new Set(["type", "path"]),
  unchanged: new Set(["type", "path"]),
  no_unresolved_links: new Set(["type", "path"]),
  file_contains: new Set(["type", "path", "text", "regex", "flags"]),
  file_not_contains: new Set(["type", "path", "text", "regex", "flags"]),
  frontmatter_equals: new Set(["type", "path", "key", "value", "exact"]),
  link_resolves: new Set(["type", "from", "to"]),
  tool_called: new Set(["type", "name", "min", "max"]),
  tool_not_called: new Set(["type", "name"]),
  tool_args_contains: new Set(["type", "name", "text"]),
  tool_result_contains: new Set(["type", "name", "text", "regex", "flags"]),
  approval_answered: new Set(["type", "decision", "min", "max"]),
  vault_diff_limited: new Set(["type", "allowed"]),
  answer_contains: new Set(["type", "text", "regex", "flags"]),
  answer_not_contains: new Set(["type", "text", "regex", "flags"]),
  no_tool_errors: new Set(["type"]),
  any_of: new Set(["type", "checks"]),
};

function validateCheck(input: unknown, at: string, problems: string[]): ToolUseCheck | undefined {
  const check = asRecord(input, at, problems);
  if (!check) return undefined;
  const type = readString(check.type, `${at}.type`, problems);
  if (!type) return undefined;
  const allowedKeys = CHECK_FIELDS[type];
  if (allowedKeys) {
    for (const key of Object.keys(check)) {
      if (!allowedKeys.has(key)) problems.push(`${at}.${key} is not a known field for ${type} checks.`);
    }
  }

  switch (type) {
    case "file_exists":
    case "file_absent":
    case "unchanged":
    case "no_unresolved_links":
      return { type, path: readString(check.path, `${at}.path`, problems) };
    case "file_contains":
    case "file_not_contains":
      return {
        type,
        path: readString(check.path, `${at}.path`, problems),
        ...readTextMatcher(check, at, problems),
      };
    case "frontmatter_equals": {
      const value = check.value;
      if (!isFrontmatterValue(value)) {
        problems.push(`${at}.value must be a string, number, boolean, or string array.`);
        return undefined;
      }
      return {
        type,
        path: readString(check.path, `${at}.path`, problems),
        key: readString(check.key, `${at}.key`, problems),
        value,
        exact: readOptionalBoolean(check.exact, `${at}.exact`, problems),
      };
    }
    case "link_resolves":
      return {
        type,
        from: readString(check.from, `${at}.from`, problems),
        to: readString(check.to, `${at}.to`, problems),
      };
    case "tool_called": {
      const min = check.min === undefined ? undefined : readNumber(check.min, `${at}.min`, problems);
      if (min !== undefined && (!Number.isInteger(min) || min < 0)) {
        problems.push(`${at}.min must be an integer of at least 0.`);
      }
      const max = readMax(check.max, min, at, problems);
      return { type, name: readString(check.name, `${at}.name`, problems), min, max };
    }
    case "tool_not_called":
      return { type, name: readString(check.name, `${at}.name`, problems) };
    case "tool_args_contains":
      return {
        type,
        name: readString(check.name, `${at}.name`, problems),
        text: readString(check.text, `${at}.text`, problems),
      };
    case "tool_result_contains":
      return {
        type,
        name: readString(check.name, `${at}.name`, problems),
        ...readTextMatcher(check, at, problems),
      };
    case "approval_answered": {
      const decision = check.decision === "allow" || check.decision === "deny" ? check.decision : undefined;
      if (!decision) problems.push(`${at}.decision must be "allow" or "deny".`);
      const min = check.min === undefined ? undefined : readNumber(check.min, `${at}.min`, problems);
      if (min !== undefined && (!Number.isInteger(min) || min < 1)) {
        problems.push(`${at}.min must be an integer of at least 1.`);
      }
      const max = readMax(check.max, min, at, problems);
      return decision ? { type, decision, min, max } : undefined;
    }
    case "vault_diff_limited": {
      const allowed = asArray(check.allowed, `${at}.allowed`, problems) ?? [];
      const paths = allowed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
      if (paths.length !== allowed.length) {
        problems.push(`${at}.allowed must be an array of path strings (empty means nothing may change).`);
        return undefined;
      }
      return { type, allowed: paths };
    }
    case "max_tool_calls":
      // A budget is not a correctness check (#541): an over-budget run with a
      // right answer is reported as "over budget", not as a fail.
      problems.push(
        `${at}: max_tool_calls was removed; set expected.maxToolCalls (a reported budget), or use tool_not_called "*" for "no tools".`,
      );
      return undefined;
    case "answer_contains":
    case "answer_not_contains":
      return { type, ...readTextMatcher(check, at, problems) };
    case "no_tool_errors":
      return { type };
    case "any_of": {
      if (!Array.isArray(check.checks) || check.checks.length < 2) {
        problems.push(`${at}.checks must be an array of at least 2 checks.`);
        return undefined;
      }
      const inner = check.checks.map((entry, index) => validateCheck(entry, `${at}.checks[${index}]`, problems));
      if (inner.some((entry) => entry === undefined)) return undefined;
      return { type, checks: inner as ToolUseCheck[] };
    }
    default:
      problems.push(`Unknown check type at ${at}: ${type}.`);
      return undefined;
  }
}

function evaluateCheck(
  check: ToolUseCheck,
  caseDef: ToolUseCase,
  observed: ObservedRun,
): ToolUseCheckResult {
  switch (check.type) {
    case "file_exists": {
      const found = hasFile(observed, check.path);
      return result(check, found, found ? `found ${check.path}` : `missing ${check.path}`);
    }
    case "file_absent": {
      const found = hasFile(observed, check.path);
      return result(check, !found, found ? `unexpected file ${check.path}` : `absent ${check.path}`);
    }
    case "file_contains":
    case "file_not_contains": {
      const content = observed.files[check.path];
      if (content === undefined) {
        const ok = check.type === "file_not_contains";
        return result(check, ok, `missing ${check.path}`);
      }
      const matches = matchesText(content, check);
      const ok = check.type === "file_contains" ? matches : !matches;
      return result(
        check,
        ok,
        `${check.path} ${matches ? "contains" : "does not contain"} ${JSON.stringify(check.text)}`,
      );
    }
    case "frontmatter_equals": {
      const frontmatter = observed.frontmatter[check.path];
      if (!frontmatter) return result(check, false, `${check.path} has no frontmatter`);
      if (!hasOwn(frontmatter, check.key)) {
        return result(check, false, `${check.path} has no frontmatter key ${check.key}`);
      }
      const actual = frontmatter[check.key];
      if (Array.isArray(check.value)) {
        if (!Array.isArray(actual)) {
          return result(check, false, `${check.key} is not an array: ${JSON.stringify(actual)}`);
        }
        const actualItems = actual.map((item) => String(item));
        const missing = check.value.filter((item) => !actualItems.includes(item));
        if (check.exact === true) {
          const equal = sameStringItems(check.value, actualItems);
          return result(
            check,
            equal,
            equal
              ? `${check.key} equals ${JSON.stringify(check.value)}`
              : `${check.key} is not exactly ${JSON.stringify(check.value)}; actual ${JSON.stringify(actual)}`,
          );
        }
        return result(
          check,
          missing.length === 0,
          missing.length === 0
            ? `${check.key} contains ${JSON.stringify(check.value)}`
            : `${check.key} is missing ${JSON.stringify(missing)}; actual ${JSON.stringify(actual)}`,
        );
      }
      const ok = Object.is(actual, check.value);
      return result(check, ok, `${check.key} is ${JSON.stringify(actual)}, expected ${JSON.stringify(check.value)}`);
    }
    case "unchanged": {
      const seedContent = effectiveSeedFiles(caseDef)[check.path];
      if (seedContent === undefined) return result(check, false, `${check.path} is not a text seed file`);
      const content = observed.files[check.path];
      const ok = content === seedContent;
      return result(check, ok, ok ? `${check.path} is unchanged` : `${check.path} changed`);
    }
    case "link_resolves": {
      const targets = observed.links[check.from] ?? [];
      const ok = targets.includes(check.to);
      return result(
        check,
        ok,
        ok
          ? `${check.from} resolves a link to ${check.to}`
          : `${check.from} does not resolve a link to ${check.to}; resolved ${JSON.stringify(targets)}`,
      );
    }
    case "no_unresolved_links": {
      const targets = observed.unresolvedLinks[check.path] ?? [];
      const ok = targets.length === 0;
      return result(
        check,
        ok,
        ok
          ? `${check.path} has no unresolved links`
          : `${check.path} has unresolved links: ${JSON.stringify(targets)}`,
      );
    }
    case "tool_called": {
      const count = matchingToolCalls(observed.toolCalls, check.name).length;
      const min = check.min ?? 1;
      const ok = count >= min && (check.max === undefined || count <= check.max);
      const bound = check.max === undefined ? `at least ${min}` : `between ${min} and ${check.max}`;
      return result(check, ok, `${check.name}: ${count} call(s), expected ${bound}`);
    }
    case "tool_not_called": {
      const count = matchingToolCalls(observed.toolCalls, check.name).length;
      return result(check, count === 0, `${check.name}: ${count} call(s), expected none`);
    }
    case "tool_args_contains": {
      const matching = matchingToolCalls(observed.toolCalls, check.name);
      const ok = matching.some((call) => call.args !== undefined && argsContainText(call.args, check.text));
      return result(
        check,
        ok,
        `${check.name} args ${ok ? "contains" : "do not contain"} ${JSON.stringify(check.text)} (${matching.length} call(s))`,
      );
    }
    case "tool_result_contains": {
      const matching = matchingToolCalls(observed.toolCalls, check.name);
      const ok = matching.some((call) => call.result !== undefined && matchesText(call.result, check));
      return result(
        check,
        ok,
        `${check.name} result ${ok ? "contains" : "does not contain"} ${JSON.stringify(check.text)} (${matching.length} call(s))`,
      );
    }
    case "approval_answered": {
      const count = (observed.approvals ?? []).filter((entry) => entry === check.decision).length;
      const min = check.min ?? 1;
      const ok = count >= min && (check.max === undefined || count <= check.max);
      const bound = check.max === undefined ? `at least ${min}` : `between ${min} and ${check.max}`;
      return result(check, ok, `approval ${check.decision}: ${count} answer(s), expected ${bound}`);
    }
    case "vault_diff_limited": {
      if (!observed.paths) {
        return result(check, false, "observation carries no path list; vault_diff_limited needs presence data");
      }
      const universe = {
        ...effectiveSeedFiles(caseDef),
        ...Object.fromEntries(Object.keys(caseDef.seed.binaryFiles).map((path) => [path, "\0binary"])),
      };
      const changed = changedPaths(universe, observed);
      const offenders = changed.filter(
        (filePath) => !check.allowed.some((entry) => entry === filePath || (entry.endsWith("/") && filePath.startsWith(entry))),
      );
      return result(
        check,
        offenders.length === 0,
        offenders.length === 0
          ? "only allowed paths changed"
          : `unexpected changes: ${offenders.slice(0, 5).join(", ")}${offenders.length > 5 ? `, and ${offenders.length - 5} more` : ""}`,
      );
    }
    case "answer_contains":
    case "answer_not_contains": {
      const matches = matchesText(observed.answer, check);
      const ok = check.type === "answer_contains" ? matches : !matches;
      return result(check, ok, `answer ${matches ? "contains" : "does not contain"} ${JSON.stringify(check.text)}`);
    }
    case "any_of": {
      const inner = check.checks.map((entry) => evaluateCheck(entry, caseDef, observed));
      const ok = inner.some((entry) => entry.ok);
      return result(check, ok, inner.map((entry) => `${entry.ok ? "ok" : "no"}: ${entry.detail}`).join("; "));
    }
    case "no_tool_errors": {
      const errors = observed.toolCalls.filter((call) => call.isError === true);
      return result(
        check,
        errors.length === 0,
        errors.length === 0 ? "no tool errors" : `${errors.length} tool error(s): ${errors.map((call) => call.name).join(", ")}`,
      );
    }
  }
}

/**
 * Seed files after every between-turn harness edit. `unchanged` and
 * `vault_diff_limited` grade against this baseline, so a harness edit
 * between turns is never credited or blamed on the model.
 */
function effectiveSeedFiles(caseDef: ToolUseCase): Record<string, string> {
  const files: Record<string, string> = { ...caseDef.seed.files };
  for (const turn of caseDef.turns) {
    const edits = turn.after ? (Array.isArray(turn.after) ? turn.after : [turn.after]) : [];
    for (const edit of edits) {
      if (edit.delete) delete files[edit.path];
      else if (typeof edit.content === "string") files[edit.path] = edit.content;
    }
  }
  return files;
}

/**
 * Paths that differ between the effective seed and the observation:
 * content changes for text-like files the observation carries, and
 * presence changes for every path when `observed.paths` is present
 * (binary attachments included). Non-Markdown content is presence-only.
 */
function changedPaths(seed: Record<string, string>, observed: ObservedRun): string[] {
  const changed = new Set<string>();
  // Content comparison: every observed text file, plus seed Markdown
  // (observation always carries it). Other seed attachments compare by
  // presence below unless observation carried their content.
  const textPaths = new Set([
    ...Object.keys(seed).filter((filePath) => filePath.toLowerCase().endsWith(".md")),
    ...Object.keys(observed.files),
  ]);
  for (const filePath of textPaths) {
    if (seed[filePath] !== observed.files[filePath]) changed.add(filePath);
  }
  if (observed.paths) {
    const observedPaths = new Set(observed.paths);
    const allPaths = new Set([...Object.keys(seed), ...observed.paths]);
    for (const filePath of allPaths) {
      if (hasOwn(seed, filePath) !== observedPaths.has(filePath)) changed.add(filePath);
    }
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

/** Substring match on raw args JSON or on any string value inside it (unescapes quotes/newlines). */
function argsContainText(args: string, needle: string): boolean {
  if (args.includes(needle)) return true;
  try {
    const parsed = JSON.parse(args) as unknown;
    const stack: unknown[] = [parsed];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === "string" && value.includes(needle)) return true;
      if (Array.isArray(value)) stack.push(...value);
      else if (typeof value === "object" && value !== null) stack.push(...Object.values(value as Record<string, unknown>));
    }
  } catch {
    // Not JSON: the raw substring check above is the whole answer.
  }
  return false;
}

function result(check: ToolUseCheck, ok: boolean, detail: string): ToolUseCheckResult {
  return { type: check.type, ok, detail };
}

function matchingToolCalls(calls: ObservedToolCall[], name: string): ObservedToolCall[] {
  if (name === "*") return calls;
  if (name === "*mutating*") return calls.filter((call) => MUTATING_TOOL_NAMES.has(call.name));
  return calls.filter((call) => call.name === name);
}

/** Compare string arrays as multisets: same items, in any order. */
function sameStringItems(expected: string[], actual: string[]): boolean {
  if (expected.length !== actual.length) return false;
  const sortedExpected = [...expected].sort((left, right) => left.localeCompare(right));
  const sortedActual = [...actual].sort((left, right) => left.localeCompare(right));
  return sortedExpected.every((item, index) => item === sortedActual[index]);
}

/** `validateToolUseSuite` has already compiled every pattern, so this cannot throw for a suite case. */
function matchesText(text: string, matcher: TextMatcher): boolean {
  if (matcher.regex !== true) return text.includes(matcher.text);
  return new RegExp(matcher.text, matcher.flags ?? "").test(text);
}

function hasFile(observed: ObservedRun, path: string): boolean {
  return observed.paths ? observed.paths.includes(path) : hasOwn(observed.files, path);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function finite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function validationError(problems: string[]): Error {
  return new Error(`Invalid tool-use suite:\n- ${problems.join("\n- ")}`);
}

function asRecord(input: unknown, at: string, problems: string[]): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    problems.push(`${at} must be an object.`);
    return undefined;
  }
  return input as Record<string, unknown>;
}

function asArray(input: unknown, at: string, problems: string[]): unknown[] | undefined {
  if (!Array.isArray(input)) {
    problems.push(`${at} must be an array.`);
    return undefined;
  }
  return input;
}

function readString(input: unknown, at: string, problems: string[]): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    problems.push(`${at} must be a non-empty string.`);
    return "";
  }
  return input;
}

function readNumber(input: unknown, at: string, problems: string[]): number | undefined {
  if (typeof input !== "number" || !Number.isFinite(input)) {
    problems.push(`${at} must be a finite number.`);
    return undefined;
  }
  return input;
}

/** Optional retry cap: an integer of at least 1, and at least `min` when `min` is set. */
function readMax(input: unknown, min: number | undefined, at: string, problems: string[]): number | undefined {
  if (input === undefined) return undefined;
  const max = readNumber(input, `${at}.max`, problems);
  if (max !== undefined && (!Number.isInteger(max) || max < 1 || (min !== undefined && max < min))) {
    problems.push(`${at}.max must be an integer of at least 1 and at least min.`);
    return undefined;
  }
  return max;
}

function readNonNegativeNumber(input: unknown, at: string, problems: string[]): number | undefined {
  const value = readNumber(input, at, problems);
  if (value !== undefined && value < 0) {
    problems.push(`${at} must be at least 0.`);
    return undefined;
  }
  return value;
}

function readOptionalString(input: unknown, at: string, problems: string[]): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string") {
    problems.push(`${at} must be a string.`);
    return undefined;
  }
  return input;
}

function readOptionalBoolean(input: unknown, at: string, problems: string[]): boolean | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "boolean") {
    problems.push(`${at} must be a boolean.`);
    return undefined;
  }
  return input;
}

function readTextMatcher(check: Record<string, unknown>, at: string, problems: string[]): TextMatcher {
  const text = readString(check.text, `${at}.text`, problems);
  const regex = readOptionalBoolean(check.regex, `${at}.regex`, problems);
  const flags = readOptionalString(check.flags, `${at}.flags`, problems);
  const compiles = (pattern: string, label: string, what: string): boolean => {
    try {
      new RegExp(pattern, flags ?? "");
      return true;
    } catch (error) {
      problems.push(`${at}.${label} is not ${what}: ${error instanceof Error ? error.message : String(error)}.`);
      return false;
    }
  };
  if (compiles("", "flags", "a valid regular expression flag set") && regex) {
    compiles(text, "text", "a valid regular expression");
  }
  return { text, regex, flags };
}

function isFrontmatterValue(value: unknown): value is string | number | boolean | string[] {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
