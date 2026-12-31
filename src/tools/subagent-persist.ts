import { redactText } from "../privacy/redaction";
import type { SubagentChildStatus, SubagentDetails } from "./subagent-types";

/** At most this many files a child read are cited under the parent's answer. */
export const MAX_CHILD_SOURCES = 20;

/**
 * Persisted shape: redacted, and without the volatile live fields (`transcript`,
 * `stopId`). It lands in `toolResult.details` for reload, with the child id and
 * the "Open full report" link kept (U5 #13); an allowlist stops new live fields.
 */
export function toPersistedChild(status: SubagentChildStatus): SubagentChildStatus {
  return {
    agent: redactText(String(status.agent ?? ""), { redactHighEntropy: true, maxLength: 120 }),
    task: redactText(String(status.task ?? ""), { redactHighEntropy: true, maxLength: 400 }),
    status: status.status,
    ...(status.summary ? { summary: redactText(status.summary, { redactHighEntropy: true, maxLength: 9000 }) } : {}),
    ...(status.model ? { model: String(status.model).slice(0, 120) } : {}),
    ...(status.effort ? { effort: String(status.effort).slice(0, 40) } : {}),
    ...(typeof status.durationMs === "number" ? { durationMs: status.durationMs } : {}),
    ...(status.usage ? { usage: status.usage } : {}),
    ...(status.childId ? { childId: String(status.childId).slice(0, 40) } : {}),
    ...(status.artifactId ? { artifactId: String(status.artifactId).slice(0, 120) } : {}),
    ...(status.timelineArtifactId ? { timelineArtifactId: String(status.timelineArtifactId).slice(0, 120) } : {}),
    ...(status.sources?.length ? { sources: status.sources.slice(0, MAX_CHILD_SOURCES).map((path) => String(path).slice(0, 300)) } : {}),
  };
}

export function persistedSnapshot(statuses: SubagentChildStatus[]): SubagentDetails {
  return { kind: "subagent", children: statuses.map(toPersistedChild) };
}

/**
 * The persisted shape of a finished `toolResult.details`, so the session file
 * stays small; undefined when there is nothing to strip. The live updates have
 * already shown the full transcript.
 */
export function withoutLiveFields(details: unknown): SubagentDetails | undefined {
  const { kind, children } = (details ?? {}) as { kind?: string; children?: SubagentChildStatus[] };
  if (kind !== "subagent" || !Array.isArray(children)) return undefined;
  return children.some((child) => child.transcript !== undefined || child.stopId !== undefined) ? persistedSnapshot(children) : undefined;
}
