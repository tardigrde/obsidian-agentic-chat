import type { ChildUsage } from "../agent/usage";
import type { SubagentTranscriptEntry } from "./subagent-timeline";

/** Live status of one dispatched child, streamed to the UI and returned as details. */
export interface SubagentChildStatus {
  agent: string;
  task: string;
  status: "queued" | "running" | "done" | "error" | "aborted";
  /** Final summary text (or the error message) once the child settles. */
  summary?: string;
  /** Resolved model id the child ran on (S5). */
  model?: string;
  /** Resolved effort choice the child ran on: `default`, `off`, or a level (S5). */
  effort?: string;
  /** Id used to abort just this child (its child id). */
  stopId?: string;
  /** The child id the model uses for continue/stop (`sa-3`). */
  childId?: string;
  /** A long report kept whole: the artifact id the user can open. */
  artifactId?: string;
  /** Vault files the child read (U5 #14): the parent's answer cites them. */
  sources?: string[];
  /** The child read more files than `sources` holds. */
  sourcesCut?: boolean;
  /** The child's compact timeline, kept as an artifact so the row shows it after a reload (U5 #12). */
  timelineArtifactId?: string;
  /** Live transcript accumulated while the child runs. */
  transcript?: SubagentTranscriptEntry[];
  /** Wall-clock runtime of the child session, set once it settles. */
  durationMs?: number;
  /** Token/cost usage of the child session, set when the provider reports it. */
  usage?: ChildUsage;
}

/** Structured details payload for the subagent tool result, consumed by the UI. */
export interface SubagentDetails {
  kind: "subagent";
  children: SubagentChildStatus[];
}
