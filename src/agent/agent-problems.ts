import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "../session/jsonl";
import type { SubagentDetails, SubagentReport } from "../tools/subagent-tool";
import { collectCompactedChildRuns } from "./compaction";
import { messageText, parseSubagentReport, subagentRunKey } from "./subagent-reports";
import { addUsage, emptyUsage, fromChildUsage, toChildUsage, type ChildUsage } from "./usage";

/**
 * Problems the agent ran into, kept in the session file as `agent_problem`
 * entries (#578 SC-4): one entry per problem, each with a `category`. A reader
 * skips a category it does not know, and a build that does not know the entry
 * type keeps it (1.x keeps data it does not understand).
 */
export type AgentProblem = StoppedChildProblem | { category: string; [key: string]: unknown };

/**
 * A subagent stopped before it finished (its row's stop, the spend cap, a
 * closed tab, a reload). Its spend and stop reason lived only in memory until
 * its report reached the transcript, so a reload lost both.
 */
export interface StoppedChildProblem {
  category: "child_aborted";
  /** The `subagent` call that started the run: its row. */
  toolCallId: string;
  childId: string;
  agent: string;
  usage?: ChildUsage;
  summary?: string;
  model?: string;
  effort?: string;
  durationMs?: number;
  timelineArtifactId?: string;
}

/** The problem a settled child's report records, or undefined when it finished or failed. */
export function stoppedChildProblem(report: SubagentReport): StoppedChildProblem | undefined {
  const child = report.details.children[0];
  if (child?.status !== "aborted") return undefined;
  return {
    category: "child_aborted",
    toolCallId: report.toolCallId,
    childId: report.childId,
    agent: report.agent,
    ...(child.usage ? { usage: child.usage } : {}),
    ...(child.summary ? { summary: child.summary } : {}),
    ...(child.model ? { model: child.model } : {}),
    ...(child.effort ? { effort: child.effort } : {}),
    ...(child.durationMs !== undefined ? { durationMs: child.durationMs } : {}),
    ...(child.timelineArtifactId ? { timelineArtifactId: child.timelineArtifactId } : {}),
  };
}

/** Every problem recorded in a session, in file order; a malformed entry is skipped. */
export function agentProblemsFromEntries(entries: readonly SessionEntry[]): AgentProblem[] {
  const problems: AgentProblem[] = [];
  for (const entry of entries) {
    if (entry.type !== "agent_problem") continue;
    const problem = entry.problem as { category?: unknown } | undefined;
    if (typeof problem?.category === "string") problems.push(problem as AgentProblem);
  }
  return problems;
}

function isStoppedChild(problem: AgentProblem): problem is StoppedChildProblem {
  return (
    problem.category === "child_aborted" &&
    typeof problem.toolCallId === "string" &&
    typeof problem.childId === "string" &&
    typeof problem.agent === "string"
  );
}

/**
 * Stopped children whose report is not in the transcript. Once the report
 * lands (it waits for the next user message), the report counts and the
 * problem does not, so nothing is counted twice.
 */
export function unreportedStoppedChildren(problems: readonly AgentProblem[], messages: readonly AgentMessage[]): StoppedChildProblem[] {
  const reported = new Set<string>();
  for (const message of messages) {
    const report = message.role === "user" ? parseSubagentReport(messageText(message)) : null;
    if (report) reported.add(subagentRunKey(report.toolCallId, report.childId));
  }
  // One count per run: a run recorded twice (or reported) counts once at most.
  return problems.filter(isStoppedChild).filter((problem) => {
    const key = subagentRunKey(problem.toolCallId, problem.childId);
    if (reported.has(key)) return false;
    reported.add(key);
    return true;
  });
}

/** The stopped runs a transcript still carries: dispatch tool calls, reports, and runs a compaction summary folded in. */
export interface TranscriptChildRuns {
  toolCallIds: Set<string>;
  runKeys: Set<string>;
}

/** Every stopped-child run still present in `messages` (read defensively: stored JSONL is not validated). */
export function transcriptChildRuns(messages: readonly AgentMessage[]): TranscriptChildRuns {
  const toolCallIds = new Set<string>();
  const runKeys = new Set<string>();
  for (const run of collectCompactedChildRuns(messages)) runKeys.add(subagentRunKey(run.toolCallId, run.childId));
  for (const message of messages) {
    if (message.role === "assistant" || message.role === "toolResult") {
      const callId = (message as { toolCallId?: unknown }).toolCallId;
      if (typeof callId === "string") toolCallIds.add(callId);
      const content = (message as { content?: unknown }).content;
      if (message.role === "assistant" && Array.isArray(content)) {
        for (const block of content as Array<{ type?: unknown; id?: unknown }>) {
          if (block?.type === "toolCall" && typeof block.id === "string") toolCallIds.add(block.id);
        }
      }
    }
    if (message.role === "user") {
      const report = parseSubagentReport(messageText(message));
      if (report) runKeys.add(subagentRunKey(report.toolCallId, report.childId));
    }
  }
  return { toolCallIds, runKeys };
}

/**
 * Whether a recorded problem still belongs to the transcript. A problem whose dispatch a rewind dropped no longer
 * counts; anything this build does not understand is kept (1.x keeps data it does not understand).
 */
export function keepsStoppedChildProblem(problem: AgentProblem, runs: TranscriptChildRuns): boolean {
  if (!isStoppedChild(problem)) return true;
  return runs.toolCallIds.has(problem.toolCallId) || runs.runKeys.has(subagentRunKey(problem.toolCallId, problem.childId));
}

/** Run keys (call id + child id) of stopped-child problems this build counts. */
export function stoppedChildProblemKeys(problems: readonly AgentProblem[]): Set<string> {
  const keys = new Set<string>();
  for (const problem of problems) {
    if (isStoppedChild(problem)) keys.add(subagentRunKey(problem.toolCallId, problem.childId));
  }
  return keys;
}

/** The spend of stopped children not yet counted through their report. */
export function stoppedChildrenUsage(problems: readonly AgentProblem[], messages: readonly AgentMessage[]): Usage {
  const total = emptyUsage();
  const compacted = new Set(collectCompactedChildRuns(messages).map((run) => subagentRunKey(run.toolCallId, run.childId)));
  for (const problem of unreportedStoppedChildren(problems, messages)) {
    if (compacted.has(subagentRunKey(problem.toolCallId, problem.childId))) continue;
    if (problem.usage) addUsage(total, fromChildUsage(problem.usage));
  }
  return total;
}

/** The row a stopped child settles after a reload: stopped, with its spend and stop reason. */
export function stoppedChildDetails(problem: StoppedChildProblem): SubagentDetails {
  return {
    kind: "subagent",
    children: [
      {
        agent: problem.agent,
        task: "",
        status: "aborted",
        childId: problem.childId,
        summary: problem.summary ?? "Stopped before it finished.",
        ...(problem.model ? { model: problem.model } : {}),
        ...(problem.effort ? { effort: problem.effort } : {}),
        // Stored JSONL is not validated: a malformed number reaches the row as 0, never as text or Infinity.
        ...(problem.usage ? { usage: toChildUsage(fromChildUsage(problem.usage)) } : {}),
        ...(Number.isFinite(problem.durationMs) ? { durationMs: problem.durationMs } : {}),
        ...(typeof problem.timelineArtifactId === "string" ? { timelineArtifactId: problem.timelineArtifactId } : {}),
      },
    ],
  };
}

/**
 * A stopped child's spend and stop reason live in memory until its report
 * reaches the transcript (the next user message), so a reload lost them
 * (#578 SC-4). Record them in the session; once written, the entry counts
 * instead of the live spend (never both). A closing tab still records it.
 */
export function recordStoppedChild(
  report: SubagentReport,
  session: { appendAgentProblem(problem: Record<string, unknown>): Promise<string> },
  liveUsage: { settleSubagentUsage(childId: string): void },
): Promise<void> {
  const problem = stoppedChildProblem(report);
  if (!problem) return Promise.resolve();
  return session.appendAgentProblem({ ...problem }).then(
    () => liveUsage.settleSubagentUsage(problem.childId),
    (error: unknown) => console.warn("Agentic Chat: could not record a stopped subagent in the session.", error),
  );
}


/** Persist one billed child call; a failed write is a warning, never a failed turn. */
export function persistChildUsage(
  session: {
    getActiveSessionPath(): string | null;
    appendSubagentUsage(entry: { toolCallId: string; childId: string; usage: ChildUsage }): Promise<string>;
  },
  childId: string,
  toolCallId: string | undefined,
  usage: Usage,
): void {
  if (!toolCallId || session.getActiveSessionPath() === null) return;
  void session.appendSubagentUsage({ toolCallId, childId, usage: toChildUsage(usage) }).catch((error: unknown) => {
    console.warn("Agentic Chat: could not save subagent spend; the conversation total may be low after a restart.", error);
  });
}
