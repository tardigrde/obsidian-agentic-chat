import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import { redactText, redactValue } from "../privacy/redaction";

/** Single line in a child's live transcript. */
export type SubagentTranscriptEntry =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; status: "start" | "end"; args?: unknown; isError?: boolean };

/** Most timeline entries kept for a reload; the live row shows all of them. */
const MAX_TIMELINE_ENTRIES = 200;

/**
 * The child's timeline is live-only in the row; it is stored as a compact
 * artifact (tool lines only, no tool results or streamed text) so the row can
 * show it again after a reload. The model never reads it. Null without a store.
 */
export async function keepTimeline(
  store: ToolArtifactStoreLike | undefined,
  agent: string,
  transcript: SubagentTranscriptEntry[] | undefined,
  sourceToolName: string,
): Promise<string | null> {
  if (!store || !transcript || transcript.length === 0) return null;
  const toolEntries = transcript.filter(
    (entry): entry is Extract<SubagentTranscriptEntry, { type: "tool" }> => entry.type === "tool",
  );
  if (toolEntries.length === 0) return null;
  const merged: SubagentTranscriptEntry[] = toolEntries.map((entry) => ({
    type: "tool",
    name: entry.name,
    status: entry.status,
    ...(entry.args !== undefined ? { args: entry.args } : {}),
    ...(entry.isError ? { isError: true } : {}),
  }));
  try {
    const artifact = await store.writeArtifact({
      label: `${agent} subagent timeline`,
      sourceToolName,
      text: JSON.stringify(redactValueForTimeline(merged.slice(-MAX_TIMELINE_ENTRIES))),
      contentType: "application/json",
    });
    return artifact.id;
  } catch {
    return null;
  }
}

function redactValueForTimeline(entries: SubagentTranscriptEntry[]): SubagentTranscriptEntry[] {
  return entries.map((entry) => {
    if (entry.type === "text") return { type: "text", text: redactText(entry.text, { redactHighEntropy: true, maxLength: 4_000 }) };
    if (entry.args === undefined) return entry;
    return { ...entry, args: redactValue(entry.args, { redactHighEntropy: true, maxLength: 500, maxDepth: 4, maxArrayLength: 20, maxObjectKeys: 20 }) };
  });
}
