import type { AgentTool } from "@earendil-works/pi-agent-core";
import { errorMessage } from "../utils/errors";

/**
 * A call the tool already knows cannot work (the rename target exists, the file
 * to delete is not there, no edit matches). The tool gate asks `precheck` before
 * any approval card: a refusal fails the call at once with this reason, so the
 * user is never asked to approve something that must fail. A precheck reads
 * state only and never changes it; `null` means "go on", and the tool's own
 * `execute` still checks again.
 *
 * One exception: `write` records the previewed file content in memory, so
 * `execute` can refuse a write the file changed under while the card waited.
 * The record is pushed only after every refusal check passes, consumed
 * exactly once by `execute`, and dropped through `discardPrecheck` when the
 * gate blocks the call. A precheck must stay idempotent for every other
 * tool; only `write` records, and only once per call position in the gate.
 */
export type ToolPrecheck = (args: unknown, callId?: string) => Promise<string | null> | string | null;

/** Drop the state a passing precheck recorded for a call that will not execute (the gate blocked it). */
export type ToolPrecheckDiscard = (args: unknown, callId?: string) => void;

export type PrecheckableTool<P extends AgentTool["parameters"] = AgentTool["parameters"]> = AgentTool<P> & {
  precheck?: ToolPrecheck;
  discardPrecheck?: ToolPrecheckDiscard;
};

/** The precheck of the tool named `name`, if it has one. */
export function precheckFor(tools: readonly AgentTool[], name: string): ToolPrecheck | undefined {
  return (tools.find((tool) => tool.name === name) as PrecheckableTool | undefined)?.precheck;
}

/** Drop the recorded preview of the tool named `name`, if it has one. Called when the gate blocks a call whose precheck passed. */
export function discardPrecheckFor(tools: readonly AgentTool[], name: string, args: unknown, callId?: string): void {
  (tools.find((tool) => tool.name === name) as PrecheckableTool | undefined)?.discardPrecheck?.(args, callId);
}

/** Drop any preview recorded for `callId`, when the call ended without consuming it (SON-5). */
export function discardPrecheckForCall(tools: readonly AgentTool[], name: string, callId: string): void {
  (tools.find((tool) => tool.name === name) as PrecheckableTool | undefined)?.discardPrecheck?.(undefined, callId);
}

/** A precheck from a throwing check (the one `execute` runs too): the message when it throws, else null. */
export async function refusal(check: () => unknown): Promise<string | null> {
  try {
    await check();
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}
