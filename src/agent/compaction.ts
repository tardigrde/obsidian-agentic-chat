import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { collectArtifactIdsFromText } from "../artifacts/artifact-references";
import { textContent } from "../tools/result";
import { messageForModel, messageText, parseSubagentReport, subagentRunKey } from "./subagent-reports";

export { formatUsd } from "../utils/format-usd";

/**
 * Auto-compaction configuration. Fractions are of the model's context window.
 * Kept separate from the persisted settings shape (which stores percents) so this
 * module stays pure and testable without depending on `AgenticChatSettings`.
 */
export interface CompactionConfig {
  /** Enable automatic summarization of old turns as context fills. */
  enabled: boolean;
  /** Fill fraction (0–1) at which compaction triggers. */
  thresholdFraction: number;
  /** Fraction (0–1) of recent context to retain verbatim after compaction. */
  keepFraction: number;
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  enabled: true,
  thresholdFraction: 0.8,
  keepFraction: 0.3,
};

/** A decision to fold `summarize` into a summary and keep `keep` verbatim. */
export interface CompactionPlan {
  /** Older messages to fold into a single summary message. */
  summarize: AgentMessage[];
  /** Recent messages retained verbatim, beginning at a user-turn boundary. */
  keep: AgentMessage[];
  /** Estimated context tokens before compaction (for logging/notices). */
  tokensBefore: number;
}

export interface CompactionArtifactReference {
  id: string;
  citation?: string;
  sourceToolName?: string;
}

export interface CompactionManifest {
  artifacts: CompactionArtifactReference[];
}

/** A stopped run whose report a summary folds in; its spend moves into `compactedUsage`. */
export interface CompactedChildRun {
  toolCallId: string;
  childId: string;
}

const CJK_CHARS = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/gu;
const CJK_WEIGHT = 1 - 1 / 3.5;

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** CJK characters carry about one token each, not the Latin 3.5 chars/token (A06-M10). */
function estimateMessageUsage(message: AgentMessage): number {
  const modeled = messageForModel(message);
  const base = estimateMessageTokens(modeled);
  const content = (modeled as { content?: unknown }).content;
  let text = typeof content === "string" ? content : "";
  if (Array.isArray(content)) {
    text = content
      .map((block) => {
        const item = block as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
        if (item.type === "text") return textField(item.text);
        if (item.type === "thinking") return textField(item.thinking);
        if (item.type === "toolCall") return `${textField(item.name)}${JSON.stringify(item.arguments ?? {})}`;
        return "";
      })
      .join("\n");
  }
  const cjk = text.match(CJK_CHARS)?.length ?? 0;
  return base + (cjk > 0 ? Math.ceil(cjk * CJK_WEIGHT) : 0);
}

export function estimateContextUsage(messages: AgentMessage[]): number {
  return messages.reduce((total, message) => total + estimateMessageUsage(message), 0);
}

/**
 * Format a manual-compaction completion summary comparing context load before and
 * after the rewrite. The conversation numbers are what compaction changes; the
 * system prompt, tool schemas, and reply reserve are reported separately so a
 * total that barely moves is still explained. When the active model exposes a
 * context window the load is also shown as a percentage. Pure so it can be
 * unit-tested without UI.
 */
export function formatCompactionSummary(stats: {
  conversationBeforeTokens: number;
  conversationAfterTokens: number;
  overheadTokens: number;
  contextWindow: number;
}): string {
  const before = Math.round(stats.conversationBeforeTokens);
  const after = Math.round(stats.conversationAfterTokens);
  const overhead = Math.round(stats.overheadTokens);
  const fixed = `The system prompt, tool schemas, and reply reserve stay at ${overhead.toLocaleString()} tokens.`;
  const conversation = `Compacted. Conversation ${before.toLocaleString()} → ${after.toLocaleString()} estimated tokens`;
  if (stats.contextWindow > 0) {
    const beforePct = Math.round(((stats.conversationBeforeTokens + stats.overheadTokens) / stats.contextWindow) * 100);
    const afterPct = Math.round(((stats.conversationAfterTokens + stats.overheadTokens) / stats.contextWindow) * 100);
    return `${conversation} (context load ${beforePct}% → ${afterPct}%). ${fixed}`;
  }
  return `${conversation}. ${fixed}`;
}

/** Share of the window an overhead-triggered compaction must free to be worth a summary. */
const MIN_OVERHEAD_COMPACTION_GAIN = 0.1;

export type CompactionDueReason = "due" | "disabled" | "no_window" | "below_threshold" | "overhead_bound";

export interface CompactionDueCheck {
  reason: CompactionDueReason;
  transcriptTokens: number;
  /** Transcript plus request overhead: the same total the context bar shows. */
  loadTokens: number;
  thresholdTokens: number;
  keepBudgetTokens: number;
}

/**
 * Whether the context load has crossed the compaction threshold. `overheadTokens`
 * is the non-transcript load (system prompt, tool schemas, response reserve), so
 * the check uses the same total as the context bar.
 *
 * Compaction only folds the transcript. When the overhead is what pushes the
 * load past the threshold and the transcript already fits the keep budget,
 * folding it again cannot bring the load down, so it is reported as
 * `overhead_bound` instead of re-summarizing on every turn.
 */
export function checkCompactionDue(
  messages: AgentMessage[],
  contextWindow: number,
  config: CompactionConfig,
  overheadTokens = 0,
): CompactionDueCheck {
  const transcriptTokens = estimateContextUsage(messages);
  const loadTokens = transcriptTokens + Math.max(0, overheadTokens);
  const thresholdTokens = Math.max(0, contextWindow) * config.thresholdFraction;
  const keepBudgetTokens = Math.max(0, contextWindow * config.keepFraction);
  const base = { transcriptTokens, loadTokens, thresholdTokens, keepBudgetTokens };
  if (!config.enabled) return { ...base, reason: "disabled" };
  if (contextWindow <= 0) return { ...base, reason: "no_window" };
  if (loadTokens <= thresholdTokens) return { ...base, reason: "below_threshold" };
  // Overhead-driven compaction must free a real share, or a fresh summary re-triggers every turn.
  const reclaimableTokens = transcriptTokens - keepBudgetTokens;
  if (transcriptTokens <= thresholdTokens && reclaimableTokens < contextWindow * MIN_OVERHEAD_COMPACTION_GAIN) {
    return { ...base, reason: "overhead_bound" };
  }
  return { ...base, reason: "due" };
}

/**
 * Decide whether and how to compact. Returns `null` when compaction is not due
 * (see {@link checkCompactionDue}) or there aren't at least two user turns to
 * split (one to summarize, one to keep).
 *
 * The cut point is always a user-message boundary, so assistant/tool-result pairs
 * are never orphaned and the retained messages remain a valid model context.
 */
export function planCompaction(
  messages: AgentMessage[],
  contextWindow: number,
  config: CompactionConfig,
  overheadTokens = 0,
): CompactionPlan | null {
  const due = checkCompactionDue(messages, contextWindow, config, overheadTokens);
  if (due.reason !== "due") return null;
  const tokensBefore = due.transcriptTokens;

  const userIndices = messages.flatMap((message, index) => (message.role === "user" ? [index] : []));
  // Need a turn to summarize (index 0) and at least one later turn to keep.
  if (userIndices.length < 2) return null;

  const keepBudget = due.keepBudgetTokens;
  // Suffix sums of per-message token estimates, so each candidate's kept-token
  // total is an O(1) lookup (keeps the whole scan O(N), not O(N²)).
  const suffixTokens = new Array<number>(messages.length + 1);
  suffixTokens[messages.length] = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    suffixTokens[i] = suffixTokens[i + 1] + estimateMessageUsage(messages[i]);
  }
  // Candidate cut points are user boundaries after the first turn. Pick the
  // earliest cut whose retained tokens fit the keep budget (i.e. retain as much
  // recent history as fits); fall back to keeping only the final turn.
  const candidates = userIndices.slice(1);
  let cut = candidates[candidates.length - 1];
  for (const candidate of candidates) {
    if (suffixTokens[candidate] <= keepBudget) {
      cut = candidate;
      break;
    }
  }

  const summarize = messages.slice(0, cut);
  const keep = messages.slice(cut);
  if (summarize.length === 0 || keep.length === 0) return null;
  return { summarize, keep, tokensBefore };
}

/**
 * Wrap a summary string as a user message that replaces compacted history. A user
 * message converts cleanly for every provider and reads to the model as prior
 * context; the marker makes it identifiable in the transcript and on reload.
 */
export function buildSummaryMessage(
  summary: string,
  timestamp: number,
  compactedUsage?: Usage,
  compactionManifest?: CompactionManifest,
  compactedChildRuns?: CompactedChildRun[],
): AgentMessage {
  const manifest = compactionManifest && hasCompactionManifestEntries(compactionManifest) ? compactionManifest : undefined;
  const summaryWithManifest = appendCompactionManifest(summary, manifest);
  const childRuns = compactedChildRuns && compactedChildRuns.length > 0 ? compactedChildRuns : undefined;
  return {
    role: "user",
    content: [
      textContent(`${SUMMARY_PREFIX}${summaryWithManifest}\n${SUMMARY_SUFFIX}`),
    ],
    timestamp,
    // Carried on the message (not just in memory) so the dropped turns' usage
    // survives JSONL reload and conversation rewind. See AgentService.getSessionUsage.
    ...(compactedUsage ? { compactedUsage } : {}),
    ...(manifest ? { compactionManifest: manifest } : {}),
    // A stopped child's report folded in here counts through `compactedUsage`;
    // its `agent_problem` entry must stop counting (#632). This marker is
    // load-bearing across versions: an older build does not write it, so after
    // a downgrade compaction and a re-upgrade the spend can count twice.
    ...(childRuns ? { compactedChildRuns: childRuns } : {}),
  };
}

/** Usage of the turns folded into a summary message, if recorded. */
export function getCompactedUsage(message: AgentMessage): Usage | undefined {
  if (!isSummaryMessage(message)) return undefined;
  return (message as { compactedUsage?: Usage }).compactedUsage ?? undefined;
}

/** The stopped runs a summary message folded in, if recorded. */
export function getCompactedChildRuns(message: AgentMessage): CompactedChildRun[] {
  if (!isSummaryMessage(message)) return [];
  const runs = (message as { compactedChildRuns?: unknown }).compactedChildRuns;
  if (!Array.isArray(runs)) return [];
  return runs.filter(
    (run): run is CompactedChildRun =>
      typeof run === "object" &&
      run !== null &&
      typeof (run as { toolCallId?: unknown }).toolCallId === "string" &&
      typeof (run as { childId?: unknown }).childId === "string",
  );
}

/**
 * Every stopped run a compaction summary folds in. The summary carries the
 * report's usage, so the run must not count through its `agent_problem` entry
 * too. Pure: the same rule runs on a live turn and after a reload (#632).
 */
export function collectCompactedChildRuns(messages: readonly AgentMessage[]): CompactedChildRun[] {
  const runs = new Map<string, CompactedChildRun>();
  for (const message of messages) {
    for (const run of getCompactedChildRuns(message)) runs.set(subagentRunKey(run.toolCallId, run.childId), run);
    const report = message.role === "user" ? parseSubagentReport(messageText(message)) : null;
    if (!report) continue;
    const run = { toolCallId: report.toolCallId, childId: report.childId };
    runs.set(subagentRunKey(run.toolCallId, run.childId), run);
  }
  return [...runs.values()];
}

export function getCompactionManifest(message: AgentMessage): CompactionManifest | undefined {
  if (!isSummaryMessage(message)) return undefined;
  const manifest = (message as { compactionManifest?: CompactionManifest }).compactionManifest;
  return manifest && hasCompactionManifestEntries(manifest) ? manifest : undefined;
}

export function collectCompactionManifest(messages: AgentMessage[]): CompactionManifest {
  const artifacts = new Map<string, CompactionArtifactReference>();

  for (const message of messages) {
    mergeCompactionManifest({ artifacts }, getCompactionManifest(message));
    collectMessageManifest({ artifacts }, message);
  }

  return {
    artifacts: [...artifacts.values()],
  };
}

const SUMMARY_PREFIX = "Earlier conversation was summarized to save context:\n\n<conversation-summary>\n";
const LEGACY_AUTO_SUMMARY_PREFIX = "Earlier conversation was automatically summarized to save context:\n\n<conversation-summary>\n";
const LEGACY_SUMMARY_PREFIX = "<conversation-summary>";
const SUMMARY_SUFFIX = "</conversation-summary>";

/** True when a message is a compaction summary produced by {@link buildSummaryMessage}. */
export function isSummaryMessage(message: AgentMessage): boolean {
  if (message.role !== "user") return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  // The producer (or an older stored summary) wraps the whole text; quoted tags
  // inside user prose are not a summary (A06-M16).
  return content.some((block) => {
    if (typeof block !== "object" || block === null) return false;
    const value = block as { type?: unknown; text?: unknown };
    return (
      value.type === "text" &&
      typeof value.text === "string" &&
      value.text.endsWith(SUMMARY_SUFFIX) &&
      (value.text.startsWith(SUMMARY_PREFIX) ||
        value.text.startsWith(LEGACY_AUTO_SUMMARY_PREFIX) ||
        value.text.startsWith(LEGACY_SUMMARY_PREFIX))
    );
  });
}

function appendCompactionManifest(summary: string, manifest: CompactionManifest | undefined): string {
  const trimmed = summary.trim();
  if (!manifest) return trimmed;
  const manifestText = formatCompactionManifestMarkdown(manifest);
  return manifestText ? `${trimmed}\n\n${manifestText}` : trimmed;
}

function formatCompactionManifestMarkdown(manifest: CompactionManifest): string {
  const lines: string[] = [];
  if (manifest.artifacts.length > 0) {
    lines.push("## Preserved Artifact References");
    for (const artifact of manifest.artifacts) {
      const citation = artifact.citation ?? `artifact:${artifact.id}`;
      const source = artifact.sourceToolName ? ` (source tool: ${artifact.sourceToolName})` : "";
      lines.push(`- ${citation}${source}`);
    }
  }
  return lines.join("\n");
}

function hasCompactionManifestEntries(manifest: CompactionManifest): boolean {
  return manifest.artifacts.length > 0;
}

function mergeCompactionManifest(
  target: {
    artifacts: Map<string, CompactionArtifactReference>;
  },
  manifest: CompactionManifest | undefined,
): void {
  if (!manifest) return;
  for (const artifact of manifest.artifacts) addArtifactReference(target.artifacts, artifact);
}

function collectMessageManifest(
  target: {
    artifacts: Map<string, CompactionArtifactReference>;
  },
  message: AgentMessage,
): void {
  const record = message as unknown as Record<string, unknown>;
  const details = record.details && typeof record.details === "object" ? (record.details as Record<string, unknown>) : {};
  const toolName = typeof record.toolName === "string" ? record.toolName : undefined;
  const sourceArtifactId = stringValue(details.sourceArtifactId) ?? stringValue(details.artifactId);
  const sourceArtifactCitation = stringValue(details.sourceArtifactCitation);
  if (sourceArtifactId) {
    addArtifactReference(target.artifacts, {
      id: sourceArtifactId,
      citation: sourceArtifactCitation,
      sourceToolName: toolName,
    });
  }
  for (const id of collectArtifactIdsFromText(messageContentText(message))) {
    addArtifactReference(target.artifacts, { id, sourceToolName: toolName });
  }
}

function addArtifactReference(
  artifacts: Map<string, CompactionArtifactReference>,
  artifact: CompactionArtifactReference,
): void {
  const existing = artifacts.get(artifact.id);
  artifacts.set(artifact.id, {
    id: artifact.id,
    citation: artifact.citation ?? existing?.citation,
    sourceToolName: artifact.sourceToolName ?? existing?.sourceToolName,
  });
}

function messageContentText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("\n");
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
