import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import { wrapToolOutputTruncated } from "./tool-output-wrapper";

/** One text block for a message or tool result. */
export function textContent(text: string): TextContent {
  return { type: "text", text };
}

/**
 * The one tool-result envelope. Plain output is bounded by each tool before it
 * gets here; untrusted output adds the marker wrapper and its truncation budget.
 */
export function toolResult<TDetails = Record<string, unknown>>(
  text: string,
  details: TDetails = {} as TDetails,
): AgentToolResult<TDetails> {
  return { content: [textContent(text)], details };
}

export function untrustedToolResult<TDetails = Record<string, unknown>>(
  text: string,
  details: TDetails = {} as TDetails,
  toolName?: string,
  maxChars?: number,
): AgentToolResult<TDetails> {
  return {
    content: [textContent(wrapToolOutputTruncated(text, toolName, maxChars))],
    details,
  };
}

/**
 * Structured output for a script (`run_script`), next to the normal result. A
 * symbol key: JSON and structured clone skip it, so the model, the session
 * file, and the audit never see it, and a discrete call stays as it was.
 */
export const SCRIPT_DATA: unique symbol = Symbol("agentic-chat.scriptData");

export function withScriptData<T extends object>(result: T, data: Record<string, unknown>): T {
  (result as Record<symbol, unknown>)[SCRIPT_DATA] = data;
  return result;
}

/** The structured output a tool gave for scripts, if any. */
export function scriptDataOf(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== "object") return undefined;
  const data = (result as Record<symbol, unknown>)[SCRIPT_DATA];
  return data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
}
