import type { AgentTool } from "@earendil-works/pi-agent-core";
import { errorMessage } from "../utils/errors";

/**
 * A call the tool already knows cannot work (the rename target exists, the file
 * to delete is not there, no edit matches). The tool gate asks `precheck` before
 * any approval card: a refusal fails the call at once with this reason, so the
 * user is never asked to approve something that must fail. A precheck reads
 * state only and never changes it; `null` means "go on", and the tool's own
 * `execute` still checks again.
 */
export type ToolPrecheck = (args: unknown) => Promise<string | null> | string | null;

export type PrecheckableTool<P extends AgentTool["parameters"] = AgentTool["parameters"]> = AgentTool<P> & {
  precheck?: ToolPrecheck;
};

/** The precheck of the tool named `name`, if it has one. */
export function precheckFor(tools: readonly AgentTool[], name: string): ToolPrecheck | undefined {
  return (tools.find((tool) => tool.name === name) as PrecheckableTool | undefined)?.precheck;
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
