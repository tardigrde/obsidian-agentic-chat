import { INTERRUPTED_APPROVAL_REASON, STOPPED_APPROVAL_REASON } from "./approval-outcomes";

/** The result texts of a call the user denied or stopped. */

export const DECLINED_REASON = "The user declined this action.";
export const DENIED_WITH_REASON_PREFIX = "The user denied this call. Their reason: ";
export const DECLINED_MCP_REASON = "The user declined this MCP tool call.";
/** Stop ended a running script (`run_script`). */
export const SCRIPT_STOPPED_REASON = "The script was stopped.";
/** Result texts of a call the user denied or stopped: expected, so not a failure. */
export const DENIED_OR_STOPPED_RESULTS: ReadonlySet<string> = new Set([
  DECLINED_REASON,
  DECLINED_MCP_REASON,
  STOPPED_APPROVAL_REASON,
  INTERRUPTED_APPROVAL_REASON,
  SCRIPT_STOPPED_REASON,
  // pi and the web tools, when Stop lands on a running call.
  "Operation aborted",
  "Aborted.",
  "Request was aborted.",
]);

/** Whether a result text says the user denied or stopped the call. */
export function isDeniedOrStoppedResult(result: string): boolean {
  const text = result.trim();
  return DENIED_OR_STOPPED_RESULTS.has(text) || text.startsWith(DENIED_WITH_REASON_PREFIX);
}
